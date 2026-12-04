'use strict';

const SHOWN_KEY = 'voiceOffHints';
const TIMES = 3;
const GAP_MS = 700;

let _lastAt = -Infinity;

function companyName() {
  try { const b = require('./brand').get(); return (b && b.enterprise && b.name) || ''; } catch { return ''; }
}

function item(name = companyName()) {
  return {
    tier: 'informational',
    tone: 'neutral',
    icon: 'micOff',
    key: 'voice-off',
    title: name ? `Voice is off for ${name}` : 'Voice is off for your organization',
    sub: 'Type in the strip instead',
  };
}

function onKey({ store, notify, now = Date.now() } = {}) {
  if (now - _lastAt < GAP_MS) return false;
  let shown = 0;
  try { shown = Number(store && store.get(SHOWN_KEY, 0)) || 0; } catch { shown = 0; }
  if (shown >= TIMES) return false;
  _lastAt = now;
  try { store.set(SHOWN_KEY, shown + 1); } catch { }
  try { notify(item()); } catch { return false; }
  console.log(`[voice] off for this organization: notice ${shown + 1} of ${TIMES}`);
  return true;
}

function _reset() { _lastAt = -Infinity; }

module.exports = { SHOWN_KEY, TIMES, GAP_MS, item, onKey, _reset };
