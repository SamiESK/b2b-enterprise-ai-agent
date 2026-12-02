'use strict';

const FRAME_SEC = 0.02;
const HP_SEC = 0.25;
const MAX_LAG_SEC = 5;
const LAG_WINDOW_SEC = 120;
const LAG_REFRESH_SEC = 2;
const MIN_LAG_COVERAGE_SEC = 8;
const MIN_SEGMENT_SEC = 0.5;
const LAG_JITTER_FRAMES = 2;
const EPS2 = 1e-8;
const FLOOR_LOG_E = 0.5 * Math.log(EPS2);
const LOCK_Z = 6;
const ECHO_R = 0.65;

function pearson(x, xo, xe, y, yo, mask, mo) {
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let k = 0; k < xe - xo; k++) {
    if (mask && !mask[mo + k]) continue;
    const a = x[xo + k], b = y[yo + k];
    n++; sx += a; sy += b; sxx += a * a; syy += b * b; sxy += a * b;
  }
  if (n < 2) return 0;
  const vx = sxx - (sx * sx) / n, vy = syy - (sy * sy) / n;
  if (vx <= 1e-9 || vy <= 1e-9) return 0;
  return (sxy - (sx * sy) / n) / Math.sqrt(vx * vy);
}

class EchoGate {
  constructor(opts = {}) {
    this.sampleRate = opts.sampleRate || 16000;
    this.frameSec = opts.frameSec || FRAME_SEC;
    this.frameSamples = Math.round(this.sampleRate * this.frameSec);
    this.maxLagFrames = Math.round((opts.maxLagSec || MAX_LAG_SEC) / this.frameSec);
    this.echoR = Number.isFinite(opts.echoR) ? opts.echoR : ECHO_R;
    this.lockZ = Number.isFinite(opts.lockZ) ? opts.lockZ : LOCK_Z;
    this._minSegFrames = Math.round(MIN_SEGMENT_SEC / this.frameSec);
    this._minLagCovFrames = Math.round((opts.minLagCoverageSec || MIN_LAG_COVERAGE_SEC) / this.frameSec);
    this._lagWindowFrames = Math.round(LAG_WINDOW_SEC / this.frameSec);
    this._lagRefreshFrames = Math.round(LAG_REFRESH_SEC / this.frameSec);
    this._hpFrames = Math.max(1, Math.round((opts.hpSec || HP_SEC) / this.frameSec));
    this._ch = { mic: this._channel(), far: this._channel() };
    this._lag = null;
    this._lagAtMicFrames = -1;
  }

  _channel() {
    return { env: new Float32Array(4096), raw: new Float32Array(4096), n: 0, sumSq: 0, count: 0, carryByte: null, hpSum: 0 };
  }

  feed(channel, buf) {
    const c = this._ch[channel];
    if (!c || !buf || !buf.length) return;
    let b = buf;
    if (c.carryByte != null) { b = Buffer.concat([Buffer.from([c.carryByte]), buf]); c.carryByte = null; }
    const n = b.length >> 1;
    for (let i = 0; i < n; i++) {
      const v = b.readInt16LE(i * 2) / 32768;
      c.sumSq += v * v;
      if (++c.count === this.frameSamples) {
        this._pushFrame(c, 0.5 * Math.log(c.sumSq / c.count + EPS2));
        c.sumSq = 0; c.count = 0;
      }
    }
    if (b.length & 1) c.carryByte = b[b.length - 1];
  }

  feedEnvelope(channel, t0Sec, logEs) {
    const c = this._ch[channel];
    if (!c || !Array.isArray(logEs) || !logEs.length || !Number.isFinite(t0Sec)) return;
    const idx = Math.max(0, Math.round(t0Sec / this.frameSec));
    let k = 0;
    if (idx < c.n) { k = c.n - idx; if (k >= logEs.length) return; }
    while (c.n < idx) this._pushFrame(c, FLOOR_LOG_E);
    for (; k < logEs.length; k++) {
      const v = Number(logEs[k]);
      this._pushFrame(c, Number.isFinite(v) ? v : FLOOR_LOG_E);
    }
  }

  _pushFrame(c, logE) {
    if (c.n === c.env.length) {
      const g = new Float32Array(c.env.length * 2); g.set(c.env); c.env = g;
      const h = new Float32Array(c.raw.length * 2); h.set(c.raw); c.raw = h;
    }
    c.raw[c.n] = logE;
    c.hpSum += logE;
    const k = c.n - this._hpFrames;
    if (k >= 0) c.hpSum -= c.raw[k];
    const span = Math.min(c.n + 1, this._hpFrames);
    c.env[c.n++] = logE - c.hpSum / span;
  }

  coverage(channel) {
    const c = this._ch[channel];
    return c ? c.n * this.frameSec : 0;
  }

  lag() {
    return this._lag ? { lagSec: this._lag.frames * this.frameSec, r: this._lag.r, z: this._lag.z, locked: this._lag.locked } : null;
  }

  _scanLag() {
    const mic = this._ch.mic, far = this._ch.far;
    const i1 = mic.n, i0 = Math.max(0, i1 - this._lagWindowFrames);
    const f0 = Math.max(0, i0 - this.maxLagFrames), f1 = Math.min(far.n, i1 + this.maxLagFrames);
    if (f1 - f0 < this._minLagCovFrames) return null;
    const sorted = far.raw.slice(f0, f1).sort();
    const thr = (sorted[Math.floor(sorted.length * 0.1)] + sorted[Math.floor(sorted.length * 0.9)]) / 2;
    const act = new Uint8Array(f1 - f0);
    const cum = new Int32Array(f1 - f0 + 1);
    for (let j = f0; j < f1; j++) { act[j - f0] = far.raw[j] > thr ? 1 : 0; cum[j - f0 + 1] = cum[j - f0] + act[j - f0]; }
    const rs = [];
    let best = null;
    for (let L = -this.maxLagFrames; L <= this.maxLagFrames; L++) {
      const a = Math.max(i0, f0 + L), b = Math.min(i1, f1 + L);
      if (b <= a || cum[b - L - f0] - cum[a - L - f0] < this._minLagCovFrames) continue;
      const r = pearson(mic.env, a, b, far.env, a - L, act, a - L - f0);
      rs.push(r);
      if (!best || r > best.r) best = { frames: L, r };
    }
    if (!best) return null;
    const rsorted = rs.slice().sort((x, y) => x - y);
    const med = rsorted[rsorted.length >> 1];
    const mad = rs.map((r) => Math.abs(r - med)).sort((x, y) => x - y)[rs.length >> 1] * 1.4826;
    best.z = mad > 1e-9 ? (best.r - med) / mad : 0;
    best.locked = best.z >= this.lockZ && best.r > 0;
    return best;
  }

  _maybeScanLag() {
    const mic = this._ch.mic, far = this._ch.far;
    if (Math.min(mic.n, far.n) < this._minLagCovFrames) return;
    if (this._lag && mic.n - this._lagAtMicFrames < this._lagRefreshFrames) return;
    this._lagAtMicFrames = mic.n;
    const scan = this._scanLag();
    if (scan) this._lag = scan;
  }

  score(startSec, endSec) {
    const mic = this._ch.mic, far = this._ch.far;
    const i0 = Math.max(0, Math.floor(startSec / this.frameSec));
    const i1 = Math.min(mic.n, Math.ceil(endSec / this.frameSec));
    if (i1 - i0 < this._minSegFrames) return { ready: false, hold: false, echo: false, r: 0, reason: 'short' };
    this._maybeScanLag();
    if (!this._lag || !this._lag.locked) return { ready: false, hold: false, echo: false, r: 0, reason: 'no-lock' };
    const L = this._lag.frames;
    const needFar = i1 - L + LAG_JITTER_FRAMES;
    if (far.n < needFar) return { ready: false, hold: true, echo: false, r: 0, reason: 'far-behind', needFarSec: needFar * this.frameSec, lagSec: L * this.frameSec };
    let r = -1;
    for (let j = L - LAG_JITTER_FRAMES; j <= L + LAG_JITTER_FRAMES; j++) {
      const a = Math.max(i0, j), b = Math.min(i1, far.n + j);
      if (b - a < this._minSegFrames) continue;
      r = Math.max(r, pearson(mic.env, a, b, far.env, a - j));
    }
    if (r < 0) r = 0;
    return { ready: true, hold: false, echo: r >= this.echoR, r, lagSec: L * this.frameSec };
  }
}

module.exports = { EchoGate, ECHO_R, LOCK_Z, FRAME_SEC, MAX_LAG_SEC, EPS2, FLOOR_LOG_E, _internal: { pearson } };
