'use strict';


const FLOOR_DB = -60;
const CEIL_DB = -15;

function dbToLevel(db) {
  if (!Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(1, (db - FLOOR_DB) / (CEIL_DB - FLOOR_DB)));
}

function lnAmpToDb(e) {
  return Number.isFinite(e) ? (20 * e) / Math.LN10 : -Infinity;
}

function pcmDb(input) {
  let buf = input;
  if (buf && !Buffer.isBuffer(buf)) {
    if (Object.prototype.toString.call(buf) === '[object ArrayBuffer]') buf = Buffer.from(buf);
    else if (ArrayBuffer.isView(buf)) buf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    else return -Infinity;
  }
  if (!buf || buf.length < 2) return -Infinity;
  const n = Math.floor(buf.length / 2);
  let sum = 0;
  for (let i = 0; i < n; i++) { const s = buf.readInt16LE(i * 2) / 32768; sum += s * s; }
  const rms = Math.sqrt(sum / n);
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

class MeetingLevels {
  constructor({ onLevel, hz = 12, now = () => Date.now() } = {}) {
    this._onLevel = typeof onLevel === 'function' ? onLevel : null;
    this._gapMs = 1000 / hz;
    this._now = now;
    this._ch = { far: { peak: 0, last: 0 }, mic: { peak: 0, last: 0 } };
  }

  _push(channel, level, seq) {
    const c = this._ch[channel === 'mic' ? 'mic' : 'far'];
    if (seq) {
      c.last = this._now(); c.peak = 0;
      if (this._onLevel) { try { this._onLevel(channel === 'mic' ? 'mic' : 'far', level, seq); } catch { } }
      return;
    }
    if (level > c.peak) c.peak = level;
    const t = this._now();
    if (t - c.last < this._gapMs) return;
    c.last = t;
    const v = Math.round(c.peak * 100) / 100;
    c.peak = 0;
    if (this._onLevel) { try { this._onLevel(channel === 'mic' ? 'mic' : 'far', v); } catch { } }
  }

  feedDb(channel, dbs) {
    if (!Array.isArray(dbs) || !dbs.length) return;
    let max = -Infinity;
    for (const d of dbs) if (Number.isFinite(d) && d > max) max = d;
    this._push(channel, dbToLevel(max));
  }

  feedEnvelope(channel, logEs) {
    if (!Array.isArray(logEs) || !logEs.length) return;
    const seq = [];
    for (let i = 0; i < logEs.length; i += 2) {
      const a = dbToLevel(lnAmpToDb(logEs[i]));
      const b = i + 1 < logEs.length ? dbToLevel(lnAmpToDb(logEs[i + 1])) : 0;
      seq.push(Math.round(Math.max(a, b) * 100) / 100);
    }
    this._push(channel, Math.max(...seq), seq);
  }

  feedPcm(channel, buf) {
    this._push(channel, dbToLevel(pcmDb(buf)));
  }
}

module.exports = { MeetingLevels, dbToLevel, lnAmpToDb, pcmDb, FLOOR_DB, CEIL_DB, SEQ_STEP_MS: 40 };
