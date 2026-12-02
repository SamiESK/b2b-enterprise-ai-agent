'use strict';


const TICK_MS = 500;
const MIN_GAP_MS = 1100;
const HINT_DELAY_MS = 350;
const KEEPALIVE_MS = 4000;

function createFrontAppSchedule({ minGapMs = MIN_GAP_MS, hintDelayMs = HINT_DELAY_MS, keepaliveMs = KEEPALIVE_MS } = {}) {
  let lastReadAt = -Infinity;
  let lastPid;
  let wantAt = Infinity;
  return {
    hint(now) { wantAt = Math.min(wantAt, now + hintDelayMs); },

    due(now, pid) {
      if (pid == null) return now - lastReadAt >= minGapMs;
      if (pid !== lastPid) { lastPid = pid; wantAt = Math.min(wantAt, now); }
      if (now - lastReadAt < minGapMs) return false;
      return now >= wantAt || now - lastReadAt >= keepaliveMs;
    },

    started(now) { lastReadAt = now; wantAt = Infinity; },
  };
}

module.exports = { createFrontAppSchedule, TICK_MS, MIN_GAP_MS, HINT_DELAY_MS, KEEPALIVE_MS };
