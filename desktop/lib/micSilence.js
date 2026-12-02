'use strict';


const FRAME_SEC = 0.02;
const FAR_SPEECH = Math.log(10 ** (-46 / 20));
const MIC_DEAD = Math.log(10 ** (-74 / 20));
const FAR_SPEECH_NEEDED_SEC = 30;

const toDb = (e) => (Number.isFinite(e) ? Math.round((20 * e) / Math.LN10) : null);

class MicSilence {
  constructor() {
    this.micFrames = 0;
    this.micPeak = -Infinity;
    this.farSpeechFrames = 0;
    this.verdict = null;
  }

  feed(channel, e) {
    if (!Array.isArray(e)) return;
    if (channel === 'mic') {
      this.micFrames += e.length;
      for (const v of e) if (Number.isFinite(v) && v > this.micPeak) this.micPeak = v;
    } else {
      for (const v of e) if (Number.isFinite(v) && v > FAR_SPEECH) this.farSpeechFrames++;
    }
  }

  check() {
    if (this.verdict) return null;
    if (this.farSpeechFrames * FRAME_SEC < FAR_SPEECH_NEEDED_SEC) return null;
    if (this.micFrames > 0 && this.micPeak > MIC_DEAD) return null;
    this.verdict = 'no-mic-audio';
    return this.verdict;
  }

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
