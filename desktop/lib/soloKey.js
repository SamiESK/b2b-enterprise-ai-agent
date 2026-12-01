/**
 * soloKey.js — one key on its own as a hotkey.
 *
 * The keys: the RIGHT-side modifiers, Right Option / Alt, Right Command / Win,
 * Right Control and Right Shift. The left ones are in every everyday shortcut
 * (⌘C, Ctrl+V, Shift and a letter), so one of them alone would fire all day;
 * the right-side ones are rarely used, which is why voice apps use them to
 * talk. A non-typing key alone (F8, Insert) is an ordinary hotkey already
 * (lib/shortcuts.js) and needs nothing here.
 *
 * It fires only when the key is used ALONE: another key or a click while it is
 * held means a shortcut (Right ⌘ and C), and nothing fires.
 *   'press' the voice hotkeys (lib/voiceGesture.js decides hold, double-tap or
 *           one tap): onPress once the key has been down alone for HOLD_MS,
 *           or at its release if that came first, and onRelease when it comes
 *           up. A press within againWithinMs of a quick one is reported at
 *           once: it is the second tap of a double-tap, and HOLD_MS of waiting
 *           would carry it past the double-tap window
 *   'hold'  held alone for HOLD_MS → fire
 *   'tap'   the strip toggle: pressed and let go alone within TAP_MAX_MS →
 *           fire, on the release
 *
 * Pure: no uiohook, no electron. lib/shortcuts.js feeds it key events. Dual
 * life, like lib/phraseMatch.js: a module in the main process, and a classic
 * script in the setup window (window.QMSoloKey), whose recorder names the keys
 * the same way. The Vite pages hold the same table in src/shared/solo-keys.js
 * (a test keeps the two equal).
 */
(function () {
'use strict';

const HOLD_MS = 150;
const TAP_MAX_MS = 600;

// The stored names, by platform: the words the keyboard has on it.
const SOLO_KEYS = [
  { mod: 'alt',   side: 'AltRight',     mac: 'RightOption',  win: 'RightAlt',   macLabel: 'Right Option',  winLabel: 'Right Alt',
    aliases: ['rightoption', 'rightalt', 'altright', 'optionright'] },
  { mod: 'meta',  side: 'MetaRight',    mac: 'RightCommand', win: 'RightWin',   macLabel: 'Right Command', winLabel: 'Right Win',
    aliases: ['rightcommand', 'rightcmd', 'rightmeta', 'rightwin', 'rightsuper', 'metaright', 'commandright'] },
  { mod: 'ctrl',  side: 'ControlRight', mac: 'RightControl', win: 'RightCtrl',  macLabel: 'Right Control', winLabel: 'Right Ctrl',
    aliases: ['rightcontrol', 'rightctrl', 'ctrlright', 'controlright'] },
  { mod: 'shift', side: 'ShiftRight',   mac: 'RightShift',   win: 'RightShift', macLabel: 'Right Shift',   winLabel: 'Right Shift',
    aliases: ['rightshift', 'shiftright'] },
];

/** The solo key a stored name stands for ("RightOption", "rightalt", …), or null. */
function soloKeyByName(name) {
  const n = String(name || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  return SOLO_KEYS.find((k) => k.aliases.includes(n)) || null;
}

/** The solo key a DOM KeyboardEvent.code stands for ("AltRight"), or null. */
function soloKeyByCode(code) {
  return SOLO_KEYS.find((k) => k.side === code) || null;
}

/** The name to store for this platform. */
function soloKeyToken(key, platform) {
  return key ? (platform === 'darwin' ? key.mac : key.win) : null;
}

/** "Right Option" on a Mac, "Right Alt" elsewhere. */
function soloKeyLabel(key, platform) {
  return key ? (platform === 'darwin' ? key.macLabel : key.winLabel) : '';
}

/**
 * One solo-key hotkey's state.
 * @param {{ keycode: number, mode: () => 'press'|'hold'|'tap', onFire?: (press: { downAt: number }) => void,
 *           onPress?: (press: { downAt: number }) => void, onRelease?: (up: { upAt: number }) => void,
 *           quickTapMs?: number, againWithinMs?: number,
 *           setTimer?: Function, clearTimer?: Function, now?: () => number }} o
 *        onFire / onPress are told when the key went DOWN: a hold fires
 *        HOLD_MS later, and the recording reaches back to the key-down
 *        (lib/readyMic.js).
 */
function createSoloKey({ keycode, mode, onFire = () => {}, onPress = () => {}, onRelease = () => {}, onSpoil = () => {},
  quickTapMs = 300, againWithinMs = 0,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
  let down = false;
  let downAt = 0;
  let spoiled = false;
  let fired = false;
  let timer = null;
  let ignoreUntil = 0;
  let ownKeys = null;          // QuickMind's own keystroke in flight: these codes
  let ownUntil = 0;            // are not the user's until then (ignoreKeysFor)
  let quickUpAt = -Infinity;   // 'press': when the last quick press came up

  const stopTimer = () => { if (timer) { clearTimer(timer); timer = null; } };
  const reset = () => { stopTimer(); down = false; spoiled = false; fired = false; };
  // 'press': a key already reported, then joined by another, was a shortcut
  // all along (Right ⌥ held, then Z for ⌥Z): onSpoil, once, so the take it
  // began can go.
  const spoil = () => {
    if (!down) return;
    const first = !spoiled;
    spoiled = true; stopTimer();
    if (first && fired && mode() === 'press') onSpoil({ downAt });
  };

  return {
    keycode,
    /**
     * A key went down. `othersHeld`: another modifier was already held when
     * this one went down (Left ⌘ then Right ⌥ is a combination, not a solo
     * key). Returns true on a fresh press of the solo key itself.
     */
    keydown(code, { othersHeld = false } = {}) {
      if (code === keycode) {
        if (down) return false;                     // the key's own auto-repeat
        down = true; downAt = now(); fired = false; spoiled = !!othersHeld;
        const m = mode();
        if (!spoiled && m === 'press' && downAt - quickUpAt <= againWithinMs) {
          fired = true;
          onPress({ downAt });
        } else if (!spoiled && (m === 'hold' || m === 'press')) {
          timer = setTimer(() => {
            timer = null;
            if (!down || spoiled) return;
            fired = true;
            if (m === 'press') onPress({ downAt }); else onFire({ downAt });
          }, HOLD_MS);
        }
        return true;
      }
      // A key with no code (Windows' menu mask, below) is not the user's.
      if (!code || now() < ignoreUntil) return false;
      // Nor is QuickMind's own copy (the selection read's ⌘C / Ctrl+C) while
      // it is in flight: to a held key, any other key means a shortcut, and
      // that copy dropped every held Right ⌘ command take (2026-11-05).
      if (ownKeys && ownKeys.has(code) && now() < ownUntil) return false;
      spoil();
      return false;
    },
    keyup(code) {
      if (code !== keycode || !down) return;
      const held = now() - downAt;
      const wasSpoiled = spoiled;
      const wasFired = fired;
      const at = downAt;
      reset();
      const m = mode();
      if (m === 'press') {
        if (!wasFired && wasSpoiled) return;        // a shortcut, never reported
        if (!wasFired) onPress({ downAt: at });     // alone, and up before HOLD_MS
        if (held <= quickTapMs) quickUpAt = now();
        onRelease({ upAt: now() });
        return;
      }
      if (!wasSpoiled && !wasFired && held <= TAP_MAX_MS && m === 'tap') onFire({ downAt: now() - held });
    },
    /** A click while the key is held (Right ⌘-click) is not a solo press. */
    mousedown() { spoil(); },
    /** QuickMind is about to press a key itself: it must not count as the user's. */
    ignoreForeignFor(ms) { ignoreUntil = now() + ms; },
    /** QuickMind is pressing THESE keys for the next `ms`: they are not the
     *  user's, every other key still is (Right ⌘ then Z stays a shortcut). */
    ignoreKeysFor(codes, ms) { ownKeys = new Set(codes || []); ownUntil = now() + ms; },
    reset,
    get down() { return down; },
  };
}

const API = {
  HOLD_MS, TAP_MAX_MS, SOLO_KEYS,
  soloKeyByName, soloKeyByCode, soloKeyToken, soloKeyLabel, createSoloKey,
};
if (typeof window !== 'undefined') window.QMSoloKey = API;
if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
