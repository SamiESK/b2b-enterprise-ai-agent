'use strict';
const { powerMonitor } = require('electron');

const IDLE_AFTER_S = 180;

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
  } catch { }
}

function isActive() {
  _hook();
  if (_locked) return false;
  try { return powerMonitor.getSystemIdleTime() < IDLE_AFTER_S; }
  catch { return true; }
}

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
