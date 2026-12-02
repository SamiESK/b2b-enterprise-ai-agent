'use strict';


const START_GAP_MS = 400;
const STOP_GAP_MS = 150;

function createPressGate({ startGapMs = START_GAP_MS, stopGapMs = STOP_GAP_MS, now = Date.now } = {}) {
  let last = -Infinity;
  return {
    allow(kind) {
      const t = now();
      const gap = kind === 'stop' ? stopGapMs : startGapMs;
      if (t - last < gap) return false;
      last = t;
      return true;
    },
    reset() { last = -Infinity; },
  };
}

module.exports = { START_GAP_MS, STOP_GAP_MS, createPressGate };
