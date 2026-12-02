'use strict';


function billedDictationSeconds(rawText, clientDurationSeconds, { maxWordsPerSecond, capSeconds }) {
  const dur = Number(clientDurationSeconds);
  const clientSeconds = Number.isFinite(dur) && dur > 0 ? dur : 0;
  const words = String(rawText || '').trim().split(/\s+/).filter(Boolean).length;
  const floorSeconds = maxWordsPerSecond > 0 ? words / maxWordsPerSecond : 0;
  return Math.min(Math.max(clientSeconds, floorSeconds), capSeconds);
}

module.exports = { billedDictationSeconds };
