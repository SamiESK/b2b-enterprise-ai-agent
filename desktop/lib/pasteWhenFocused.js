'use strict';
// ── PASTE ONCE THE APP HAS THE KEYBOARD BACK ──────────────────────────────────
//
// QuickDot pastes its answer into the app the selection is in. It closed its
// window and then waited a flat 400 ms before sending ⌘V / Ctrl+V, on every
// action (2026-11-05: "it is slow. the processing time of a quickdot
// actions"). The app is back in front long before that: on Windows the dot
// never takes the focus, and on a Mac the dot hands it back as it closes.
//
// So the wait ends when `targetHasFocus()` says the app has it, plus a short
// settle for the app to take the keystroke, and never later than the old 400
// ms. When focus cannot be told (no Accessibility grant, no window to ask
// about), it is the old 400 ms exactly.

const POLL_MS = 15;
const SETTLE_MS = 50;
const MAX_MS = 400;

/**
 * Call `go` once the app the paste is for has the focus.
 * @param {{ targetHasFocus: () => (boolean|null), log?: (line: string) => void,
 *           now?: () => number, setTimer?: Function }} o
 *        targetHasFocus: true / false, or null when it cannot be told
 * @param {() => void} go
 */
function whenFocusIsBack(o, go) {
  const { targetHasFocus, log, now = Date.now, setTimer = setTimeout } = o || {};
  const t0 = now();
  const say = (line) => { try { if (log) log(line); } catch { /* a log line never stops the paste */ } };
  const tick = () => {
    let has = null;
    try { has = targetHasFocus ? targetHasFocus() : null; } catch { has = null; }
    const waited = now() - t0;
    if (has === true) {
      say(`focus is back after ${waited} ms; pasting in ${SETTLE_MS} ms`);
      setTimer(go, SETTLE_MS);
    } else if (has == null) {
      say(`cannot tell where the focus is; pasting after ${MAX_MS} ms`);
      setTimer(go, Math.max(0, MAX_MS - waited));
    } else if (waited >= MAX_MS) {
      say(`focus not back after ${waited} ms; pasting anyway`);
      go();
    } else {
      setTimer(tick, POLL_MS);
    }
  };
  tick();
}

module.exports = { whenFocusIsBack, POLL_MS, SETTLE_MS, MAX_MS };
