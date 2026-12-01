'use strict';
/**
 * soundWarm — when a key press should wake the sound output (lib/uiSound.js
 * warm()). Pure, for lib/shortcuts.js and its tests.
 *
 * Chromium lets the speakers sleep after 30 silent seconds, and the next sound
 * waits for them to wake. A hotkey is a modifier and then a key, so the
 * modifier going down is a beat of warning: these decide which modifiers count
 * (the ones the command and dictation hotkeys use) and how often (once a
 * second at most, since modifiers are pressed all day).
 */

const WARM_EVERY_MS = 1000;

/**
 * The modifiers whose press wakes the sound: every one any hotkey needs.
 * @param {Array<{ctrl,alt,shift,meta}>} needs  each hotkey's modifier requirement
 */
function warmModsFor(needs) {
  const out = { ctrl: false, alt: false, shift: false, meta: false };
  for (const n of needs || []) {
    if (!n) continue;
    for (const k of Object.keys(out)) out[k] = out[k] || !!n[k];
  }
  return out;
}

/** Should a press of `mod` ('ctrl' | 'alt' | 'shift' | 'meta') wake the sound now? */
function shouldWarmSound(mod, warmMods, now, last) {
  return !!(mod && warmMods && warmMods[mod]) && now - (last || 0) >= WARM_EVERY_MS;
}

module.exports = { WARM_EVERY_MS, warmModsFor, shouldWarmSound };
