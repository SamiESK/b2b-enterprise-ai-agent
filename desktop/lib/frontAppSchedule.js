'use strict';

/**
 * frontAppSchedule — when the macOS front-app check reads (lib/focusTracker.js).
 *
 * A read is one AppleScript: a process launched, System Events asked, and the
 * app in front asked for its focused window's title. It ran every 1.1 s for as
 * long as QuickMind ran, and with a browser in front each read also fetched the
 * tab's address with a second AppleScript. The owner's Mac felt it
 * (2026-11-05: "it slows my machine down ... framerate"; 24 AppleScript
 * launches in 10 seconds while QuickMind's own processes were too quiet to
 * show in `top`).
 *
 * Now a read happens only when something can have changed:
 *   · the app in front is another process: a check in this process every
 *     half second (macSelection.frontmostPid), which launches nothing and asks
 *     no app anything;
 *   · the user clicked or pressed a key with ⌘ ⌃ or ⌥ (a tab, a window or a
 *     document can come to the front that way): 350 ms after it;
 *   · nothing for 4 s: a title that changed by itself (a page that loaded).
 * Never closer together than 1.1 s, the old rhythm. While the in-process
 * check cannot answer (no Accessibility, or it was too slow once and was
 * given up), a read on the first tick 1.1 s after the last: every 1.5 s,
 * near the old pace, so nothing is missed.
 */

const TICK_MS = 500;
const MIN_GAP_MS = 1100;
const HINT_DELAY_MS = 350;
const KEEPALIVE_MS = 4000;

function createFrontAppSchedule({ minGapMs = MIN_GAP_MS, hintDelayMs = HINT_DELAY_MS, keepaliveMs = KEEPALIVE_MS } = {}) {
  let lastReadAt = -Infinity;
  let lastPid;              // undefined until the in-process check first answers
  let wantAt = Infinity;    // a read is wanted at or after this time
  return {
    /** The user did something that can change the window or tab in front. */
    hint(now) { wantAt = Math.min(wantAt, now + hintDelayMs); },

    /**
     * One tick. `pid` is the app in front, or null when it cannot be known.
     * True when a read should start now; the caller then calls started().
     */
    due(now, pid) {
      if (pid == null) return now - lastReadAt >= minGapMs;      // blind: the old rhythm
      if (pid !== lastPid) { lastPid = pid; wantAt = Math.min(wantAt, now); }
      if (now - lastReadAt < minGapMs) return false;
      return now >= wantAt || now - lastReadAt >= keepaliveMs;
    },

    /** A read started: the next one waits for its own reason. */
    started(now) { lastReadAt = now; wantAt = Infinity; },
  };
}

module.exports = { createFrontAppSchedule, TICK_MS, MIN_GAP_MS, HINT_DELAY_MS, KEEPALIVE_MS };
