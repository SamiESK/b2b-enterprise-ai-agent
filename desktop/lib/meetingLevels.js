'use strict';

/**
 * meetingLevels.js — how loud each side of a meeting is, for the pill's
 * waveform while a meeting records.
 *
 * Two engines, two shapes of input, one output:
 *   - the native (mac) engine sends loudness ENVELOPES: 0.5·ln(mean square)
 *     per 20 ms frame, i.e. the natural log of the RMS amplitude — NOT dBFS
 *     (Envelope.swift; silence ≈ −9.2, a room ≈ −6.9, speech ≈ −3). They come
 *     in batches of 25 frames every 0.5 s. Fed with feedEnvelope().
 *     (The first version read them as dBFS: every frame was far above the
 *     "loud" end, so the pill's wave sat pinned at full and never followed
 *     the audio.)
 *   - the whisper engine hands main the raw PCM (16-bit little-endian mono),
 *     fed with feedPcm().
 * Out comes onLevel(channel, level, seq) with channel 'far' (the others) or
 * 'mic' (you) and level in 0..1. PCM reports at most `hz` times a second (the
 * peak since the last report, so a short word still shows). An envelope batch
 * reports once, with `seq` = its levels every 40 ms, for the pill to replay
 * over the half second the batch covers — smooth motion instead of a twitch
 * every 0.5 s.
 *
 * −60 dBFS and below reads as silence (0), −15 dBFS and above as full (1):
 * a room's noise floor stays flat, a normal voice fills most of the bar.
 * Pure (a clock can be passed in): tested in lib/__tests__/meeting-levels.test.js.
 */

const FLOOR_DB = -60;
const CEIL_DB = -15;

function dbToLevel(db) {
  if (!Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(1, (db - FLOOR_DB) / (CEIL_DB - FLOOR_DB)));
}

/** 0.5·ln(mean square) (the envelope's unit) → dBFS. */
function lnAmpToDb(e) {
  return Number.isFinite(e) ? (20 * e) / Math.LN10 : -Infinity;
}

/** dBFS of a 16-bit little-endian PCM buffer (RMS); -Infinity when silent. */
function pcmDb(input) {
  // Chunks arrive over IPC as a Buffer, a Uint8Array or an ArrayBuffer.
  let buf = input;
  if (buf && !Buffer.isBuffer(buf)) {
    // Tag check, not instanceof: a buffer from another context (IPC) fails instanceof.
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
      // A whole envelope batch: report it at once, with its shape.
      c.last = this._now(); c.peak = 0;
      if (this._onLevel) { try { this._onLevel(channel === 'mic' ? 'mic' : 'far', level, seq); } catch { /* the pill never stops a recording */ } }
      return;
    }
    if (level > c.peak) c.peak = level;
    const t = this._now();
    if (t - c.last < this._gapMs) return;
    c.last = t;
    const v = Math.round(c.peak * 100) / 100;
    c.peak = 0;
    if (this._onLevel) { try { this._onLevel(channel === 'mic' ? 'mic' : 'far', v); } catch { /* the pill never stops a recording */ } }
  }

  /** Frames in dBFS. */
  feedDb(channel, dbs) {
    if (!Array.isArray(dbs) || !dbs.length) return;
    let max = -Infinity;
    for (const d of dbs) if (Number.isFinite(d) && d > max) max = d;
    this._push(channel, dbToLevel(max));
  }

  /** A batch of envelope frames (native engine): 0.5·ln(mean square) each,
   *  20 ms apart. Pairs are merged (their peak), so `seq` steps every 40 ms. */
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

  /** A chunk of 16-bit PCM (whisper engine). */
  feedPcm(channel, buf) {
    this._push(channel, dbToLevel(pcmDb(buf)));
  }
}

module.exports = { MeetingLevels, dbToLevel, lnAmpToDb, pcmDb, FLOOR_DB, CEIL_DB, SEQ_STEP_MS: 40 };
