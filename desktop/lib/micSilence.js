'use strict';

/**
 * micSilence.js — is the microphone delivering anything at all?
 *
 * A 13-minute call on the Mac's speakers saved with only the other person in
 * it. The log said `mic reached 0.0s`: the mic channel never produced one line.
 * Not the echo gate (it never even locked, which it does within seconds when a
 * working mic hears the speakers) — the mic was feeding silence: another input
 * device selected, the input muted, or the device held by something else.
 * Nothing said so until the notes came out one-sided.
 *
 * A working microphone is never silent. Even in a quiet room its noise floor
 * sits around −60 dBFS, and while the far end is talking through the speakers
 * it hears that too. So: once the far end has spoken for a while, a mic whose
 * loudest 20 ms frame is still below −74 dBFS (or that has sent no audio at
 * all) is not working, and the user should hear about it while the meeting is
 * still on.
 *
 * Input is the loudness envelope both engines already produce for the echo
 * gate: 0.5·ln(mean square + 1e-8) per 20 ms frame (Envelope.swift, echoGate.js),
 * so digital silence is ≈ −9.21 and a room's noise floor ≈ −6.9.
 *
 * Pure: feed it envelope batches, ask it for a verdict.
 */

const FRAME_SEC = 0.02;
// −46 dBFS: a frame of far-end speech, not line noise.
const FAR_SPEECH = Math.log(10 ** (-46 / 20));
// −74 dBFS: below any real microphone's noise floor.
const MIC_DEAD = Math.log(10 ** (-74 / 20));
// How much far-end speech must have been heard before a silent mic counts.
const FAR_SPEECH_NEEDED_SEC = 30;

const toDb = (e) => (Number.isFinite(e) ? Math.round((20 * e) / Math.LN10) : null);

class MicSilence {
  constructor() {
    this.micFrames = 0;
    this.micPeak = -Infinity;
    this.farSpeechFrames = 0;
    this.verdict = null;        // null | 'no-mic-audio'
  }

  /** One envelope batch: channel 'mic' | 'far', e = per-frame log amplitudes. */
  feed(channel, e) {
    if (!Array.isArray(e)) return;
    if (channel === 'mic') {
      this.micFrames += e.length;
      for (const v of e) if (Number.isFinite(v) && v > this.micPeak) this.micPeak = v;
    } else {
      for (const v of e) if (Number.isFinite(v) && v > FAR_SPEECH) this.farSpeechFrames++;
    }
  }

  /**
   * 'no-mic-audio' once, the first time the far end has spoken long enough and
   * the mic is still dead (or absent); null otherwise, and on every later call.
   */
  check() {
    if (this.verdict) return null;
    if (this.farSpeechFrames * FRAME_SEC < FAR_SPEECH_NEEDED_SEC) return null;
    if (this.micFrames > 0 && this.micPeak > MIC_DEAD) return null;
    this.verdict = 'no-mic-audio';
    return this.verdict;
  }

  /** For the log line and the diagnostics bundle. */
  summary() {
    return {
      micSec: Math.round(this.micFrames * FRAME_SEC),
      micPeakDb: toDb(this.micPeak),
      farSpeechSec: Math.round(this.farSpeechFrames * FRAME_SEC),
      verdict: this.verdict,
    };
  }
}

module.exports = { MicSilence, FAR_SPEECH, MIC_DEAD, FAR_SPEECH_NEEDED_SEC };
