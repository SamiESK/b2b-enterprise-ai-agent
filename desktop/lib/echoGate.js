'use strict';
// Mic-bleed gate for the whisper meeting engine.
//
// With speakers instead of headphones the microphone hears the far end, so the
// mic whisper channel transcribes the other people and labels them "Me" — and
// the saved transcript then calls that "Speaker 1". Matching the TEXT against
// the far-end channel cannot fix it: that only works when the far end happened
// to transcribe the same window the same way, and one low-confidence drop on
// either side (routine) leaves the mic copy with no twin.
//
// The audio is the reliable signal. Both PCM feeds (16 kHz mono s16le) pass
// through the main process; this module keeps a coarse envelope per channel —
// one value per FRAME_SEC of audio, on that channel's own byte-count clock,
// which is the clock the whisper child stamps its segments with, so a
// segment's [start, end] indexes the envelope directly.
//
// The two clocks are offset: the captures start at different moments (the
// system-audio capture typically lands ~0.5–1 s after the mic's) and the
// speaker → room → mic path adds more. That lag is MEASURED FROM THE
// RECORDING: the lag at which the two envelopes correlate best over the recent
// audio, measured on the frames where the far end is speaking (the only ones
// that can carry bleed, so the user's own turns do not dilute it). It counts
// as found ("locked") only when that peak stands out from the correlations at
// every other lag by LOCK_Z robust standard deviations — the spread of chance
// alignments in THIS recording, not a fixed similarity — because two unrelated
// voices do line up by chance over a few seconds, and a gate that scored
// against a chance lag would drop the user's own lines. The scan is repeated
// as audio accumulates, so a late-starting capture and clock drift are
// followed, and a chance peak dissolves as the window grows.
//
// A mic segment is bleed when, at the locked lag, its loudness curve follows
// the far end's: the Pearson correlation of the two envelopes over the
// segment's span. A correlation is dimensionless and level-free (it does not
// care that the bleed is 6 dB below the direct feed), so there is no loudness
// number per setup. Headphones: no lock, nothing is dropped. Speakers: far-end
// speech heard through the mic tracks the far end closely, and the user's own
// voice — even over the far end — pulls the mic curve away from it.
//
// Fail-open by construction: anything the gate cannot score (too short, no
// lock yet, the far-end audio for that span not here yet) is KEPT, which is
// exactly today's behaviour.
//
// TWO WAYS IN. The whisper engine's PCM passes through Node, so `feed()` builds
// the envelope from the bytes. The macOS native engine self-captures and hands
// Node only text — which is why it had no gate at all, and a YouTube video
// through the speakers came out twice, once as "others" and once, garbled, as
// "Me". Its helper now measures the same per-frame log-energy itself
// (Envelope.swift) and streams it; `feedEnvelope()` takes those frames onto
// the same envelope, so one gate — one set of thresholds, this one test
// suite — serves both engines.

const FRAME_SEC = 0.02;           // syllable rate is 3–8 Hz; 50 frames/s samples it well
const HP_SEC = 0.25;              // envelope detail slower than this is removed before correlating (see feed)
const MAX_LAG_SEC = 5;            // how far apart the two capture clocks may sit
const LAG_WINDOW_SEC = 120;       // the lag is scanned over this much recent audio
const LAG_REFRESH_SEC = 2;        // …and rescanned after this much new mic audio
const MIN_LAG_COVERAGE_SEC = 8;   // no lag counts before it covers this much FAR-END SPEECH (see _scanLag; below it chance peaks rival real ones)
const MIN_SEGMENT_SEC = 0.5;      // a shorter span cannot support a correlation → kept
const LAG_JITTER_FRAMES = 2;      // per-segment score tolerates ±this much from the estimate
const EPS2 = 1e-8;                // log floor (amplitude 1e-4 ≈ −80 dBFS), under any room's noise
const FLOOR_LOG_E = 0.5 * Math.log(EPS2);   // a frame of digital silence, as feed() would score it
// The lag peak must stand this many robust SDs above the other lags' correlations
// to count as the two channels being coupled at all. Measured on synthetic
// meetings (echo-gate.test.js has the generator), scanning every second of the
// first 40 s across 16 seeds: real bleed locks at 16–24 s of audio with z ≥ 6
// on arrival and ≥ 8 by 60 s, at bleed levels from −7 to −26 dB, in rooms up to
// RT60 1 s, with the user on up to half of the conversation; two unrelated
// voices (headphones) never pass 4.5.
const LOCK_Z = 6;
// A mic segment whose envelope follows the far end's at least this closely is
// the speakers, not the user. Same measurements: bleed ≥ 0.80 over a 6 s span
// in every room and level tried; the user talking over the far end at once
// (double talk) peaks at 0.48 at equal loudness and 0.60 with the user 10 dB
// under their own voice. Every verdict logs its r so the real distribution
// shows up in the terminal.
const ECHO_R = 0.65;

// Pearson r of x[xo, xe) against y[yo, yo + (xe − xo)), optionally over only
// the k where mask[mo + k] is set. A flat side (digital silence on the far end
// while the user talks) has no variance → 0, not NaN.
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
    this._lag = null;          // { frames, r, z, locked } — mic[i] ↔ far[i − frames]
    this._lagAtMicFrames = -1; // mic coverage when the last scan ran
  }

  _channel() {
    return { env: new Float32Array(4096), raw: new Float32Array(4096), n: 0, sumSq: 0, count: 0, carryByte: null, hpSum: 0 };
  }

  // Append PCM (s16le) to a channel's envelope. Chunk boundaries are arbitrary:
  // a frame in progress carries over, and so does a split sample.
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

  // Append envelope frames the CAPTURE PROCESS measured — the macOS native
  // engine, whose audio never reaches this process (the Swift helper's
  // Envelope.swift computes the same per-frame log-energy this file computes
  // from PCM). `t0Sec` is the time of `logEs[0]` on that channel's segment
  // clock: a gap before it is filled with the floor so frame index stays
  // time / FRAME_SEC, and an overlap (a resent batch) is skipped. Same
  // high-pass, same envelope, same gate.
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

  // One frame of log-energy onto a channel, through the high-pass.
  _pushFrame(c, logE) {
    if (c.n === c.env.length) {
      const g = new Float32Array(c.env.length * 2); g.set(c.env); c.env = g;
      const h = new Float32Array(c.raw.length * 2); h.set(c.raw); c.raw = h;
    }
    // Keep the SYLLABLE-RATE detail only: the log-energy minus its own
    // trailing mean over HP_SEC. Phrase-level on/off (who is talking when,
    // the pauses) is what two unrelated voices line up on by chance over a
    // few seconds — and on a level-free curve a faint, unrelated far-end
    // bed looks like a full speaker. The 3–8 Hz modulation of the actual
    // syllables is what only a copy of the same sound shares. Both channels
    // get the identical causal filter, so the lag between them is unchanged.
    c.raw[c.n] = logE;
    c.hpSum += logE;
    const k = c.n - this._hpFrames;
    if (k >= 0) c.hpSum -= c.raw[k];
    const span = Math.min(c.n + 1, this._hpFrames);
    c.env[c.n++] = logE - c.hpSum / span;
  }

  // Seconds of envelope on a channel's own clock.
  coverage(channel) {
    const c = this._ch[channel];
    return c ? c.n * this.frameSec : 0;
  }

  // The current clock-offset estimate (mic time minus far time), or null.
  // `locked` is whether it stands out enough to score against.
  lag() {
    return this._lag ? { lagSec: this._lag.frames * this.frameSec, r: this._lag.r, z: this._lag.z, locked: this._lag.locked } : null;
  }

  // Correlate the two envelopes at every lag over the recent window; the peak
  // and how far it stands above the rest (median / MAD, so the peak itself and
  // its neighbours do not inflate the spread).
  _scanLag() {
    const mic = this._ch.mic, far = this._ch.far;
    const i1 = mic.n, i0 = Math.max(0, i1 - this._lagWindowFrames);
    // Only frames where the FAR END is speaking can carry bleed. The user's own
    // turns (far end quiet) add mic variance that no lag explains, and with the
    // user on 30% of the conversation that alone pulled a window-wide r under
    // the echo threshold — the lag was right, the gate just would not lock. So
    // the scan is masked to the far end's own activity: frames whose raw
    // log-energy sits above the midpoint of that channel's 10th and 90th
    // percentiles over the window. Speech vs. floor is bimodal, so the midpoint
    // falls between the two whatever the far end's share of the time; a far end
    // that never speaks (headphones, muted) has no gap for it to fall into and
    // correlates on nothing.
    const f0 = Math.max(0, i0 - this.maxLagFrames), f1 = Math.min(far.n, i1 + this.maxLagFrames);
    if (f1 - f0 < this._minLagCovFrames) return null;
    const sorted = far.raw.slice(f0, f1).sort();
    const thr = (sorted[Math.floor(sorted.length * 0.1)] + sorted[Math.floor(sorted.length * 0.9)]) / 2;
    const act = new Uint8Array(f1 - f0);
    const cum = new Int32Array(f1 - f0 + 1);        // prefix count, so a lag's coverage is O(1)
    for (let j = f0; j < f1; j++) { act[j - f0] = far.raw[j] > thr ? 1 : 0; cum[j - f0 + 1] = cum[j - f0] + act[j - f0]; }
    const rs = [];
    let best = null;
    for (let L = -this.maxLagFrames; L <= this.maxLagFrames; L++) {
      const a = Math.max(i0, f0 + L), b = Math.min(i1, f1 + L);   // mic[i] needs far[i − L]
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
    // The newest scan always wins: it covers the most audio, so a chance peak
    // from early on dissolves and a real one only sharpens.
    const scan = this._scanLag();
    if (scan) this._lag = scan;
  }

  // Score a mic segment [startSec, endSec] on the mic clock.
  //   ready  — false when the gate cannot decide (keep the segment)
  //   hold   — with ready:false: the far-end audio for this span is still on
  //            its way, so a short wait may make it decidable
  //   r      — envelope correlation at the locked lag
  //   echo   — ready && r ≥ echoR: the mic was following the speakers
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
