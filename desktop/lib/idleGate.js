'use strict';
// idleGate — one place background pollers ask "is the user actually here?".
// When the machine is idle, locked, or asleep, recurring work (tab enumeration,
// foreground-app polling, osascript spawns) is wasted CPU and battery. Pollers
// that must keep running regardless — meeting detection, live-notes ticks while
// recording — simply don't consult this gate.
const { powerMonitor } = require('electron');

const IDLE_AFTER_S = 180; // 3 min without input = idle

let _locked = false;
let _hooked = false;
function _hook() {
  if (_hooked) return;
  _hooked = true;
  try {
    powerMonitor.on('lock-screen',   () => { _locked = true; });
    powerMonitor.on('unlock-screen', () => { _locked = false; });
    powerMonitor.on('suspend',       () => { _locked = true; });
    powerMonitor.on('resume',        () => { _locked = false; });
  } catch { /* before app ready — isActive() still works via getSystemIdleTime */ }
}

function isActive() {
  _hook();
  if (_locked) return false;
  try { return powerMonitor.getSystemIdleTime() < IDLE_AFTER_S; }
  catch { return true; } // can't tell — assume active, never starve a feature
}

/** Per-poller gate: returns true when the tick should run, and logs once on
 *  each pause/resume transition so the log shows WHY a poller went quiet. */
function makeGate(name) {
  let wasActive = true;
  return () => {
    const active = isActive();
    if (active !== wasActive) {
      console.log(`[idleGate] ${name}: ${active ? 'resumed' : 'paused (user idle/locked)'}`);
      wasActive = active;
    }
    return active;
  };
}

/** setInterval with a random start offset (so pollers don't all fire in the
 *  same tick) and idle gating. Returns a stop function. */
function idleAwareInterval(name, fn, intervalMs, { jitterRatio = 0.15 } = {}) {
  const gate = makeGate(name);
  let handle = null;
  const jitter = Math.round(intervalMs * jitterRatio * Math.random());
  const start = setTimeout(() => {
    handle = setInterval(() => { if (gate()) fn(); }, intervalMs);
  }, jitter);
  return () => { clearTimeout(start); if (handle) clearInterval(handle); };
}

module.exports = { isActive, makeGate, idleAwareInterval, IDLE_AFTER_S };
