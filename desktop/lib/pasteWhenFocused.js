'use strict';

const POLL_MS = 15;
const SETTLE_MS = 50;
const MAX_MS = 400;

function whenFocusIsBack(o, go) {
  const { targetHasFocus, log, now = Date.now, setTimer = setTimeout } = o || {};
  const t0 = now();
  const say = (line) => { try { if (log) log(line); } catch { } };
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
