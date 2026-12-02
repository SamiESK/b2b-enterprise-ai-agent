'use strict';

const WARM_EVERY_MS = 1000;

function warmModsFor(needs) {
  const out = { ctrl: false, alt: false, shift: false, meta: false };
  for (const n of needs || []) {
    if (!n) continue;
    for (const k of Object.keys(out)) out[k] = out[k] || !!n[k];
  }
  return out;
}

function shouldWarmSound(mod, warmMods, now, last) {
  return !!(mod && warmMods && warmMods[mod]) && now - (last || 0) >= WARM_EVERY_MS;
}

module.exports = { WARM_EVERY_MS, warmModsFor, shouldWarmSound };
