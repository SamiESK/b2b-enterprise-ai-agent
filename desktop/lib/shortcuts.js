'use strict';

const { globalShortcut } = require('electron');
const { uIOhook, UiohookKey } = require('uiohook-napi');
const state = require('./appState');
const { setDictationRecording } = require('./dictationState');
const { createOwnKeys, pressOwnKey } = require('./ownKeys');
const { SOLO_KEYS, soloKeyLabel, createSoloKey } = require('./soloKey');
const { micFirst: _micFirst } = require('./micFirst');
const { createPressGate } = require('./pressGate');
const { createVoiceGesture, DOUBLE_GAP_MS, TAP_MAX_MS: GESTURE_TAP_MS } = require('./voiceGesture');

const { togglePill, expandStrip } = require('./windowManager');

// How often Command and Dictation are listened to: one gate for both, since
// either one starts or stops the same pill (lib/pressGate.js).
const _voicePresses = createPressGate();

// The right-side modifiers, each a hotkey on its own (lib/soloKey.js), by
// their DOM side name → uiohook code.
const SOLO_CODE_BY_SIDE = {
  AltRight: UiohookKey.AltRight,
  MetaRight: UiohookKey.MetaRight,
  ControlRight: UiohookKey.CtrlRight,
  ShiftRight: UiohookKey.ShiftRight,
};
const SOLO_CODES = new Set(Object.values(SOLO_CODE_BY_SIDE));
// The Fn (🌐) key, a Mac's: uiohook has no code for it (lib/fnKey.js watches
// it), so it gets one of its own that no real key uses. Stored as "Fn".
const FN_CODE = 0x1F063;

// ── Key name → uiohook code ───────────────────────────────────────────────────
// Maps display/format names to UiohookKey codes.
// Supports letters, digits, F-keys, specials, punctuation.
const KEY_NAME_TO_CODE = (() => {
  const m = {};
  // Letters
  for (const c of 'abcdefghijklmnopqrstuvwxyz') m[c] = UiohookKey[c.toUpperCase()];
  // Top-row digits
  for (const c of '0123456789') m[c] = UiohookKey[c];
  // Function keys F1–F24
  for (let i = 1; i <= 24; i++) m[`f${i}`] = UiohookKey[`F${i}`];
  // Numpad digits
  for (let i = 0; i <= 9; i++) m[`numpad${i}`] = UiohookKey[`Numpad${i}`];
  // Named specials
  Object.assign(m, {
    space: UiohookKey.Space,
    enter: UiohookKey.Enter, return: UiohookKey.Enter,
    escape: UiohookKey.Escape, esc: UiohookKey.Escape,
    tab: UiohookKey.Tab,
    backspace: UiohookKey.Backspace,
    delete: UiohookKey.Delete, del: UiohookKey.Delete,
    insert: UiohookKey.Insert,
    home: UiohookKey.Home,
    end: UiohookKey.End,
    pageup: UiohookKey.PageUp,
    pagedown: UiohookKey.PageDown,
    arrowup: UiohookKey.ArrowUp, up: UiohookKey.ArrowUp,
    arrowdown: UiohookKey.ArrowDown, down: UiohookKey.ArrowDown,
    arrowleft: UiohookKey.ArrowLeft, left: UiohookKey.ArrowLeft,
    arrowright: UiohookKey.ArrowRight, right: UiohookKey.ArrowRight,
    capslock: UiohookKey.CapsLock,
    printscreen: UiohookKey.PrintScreen,
    scrolllock: UiohookKey.ScrollLock,
    numlock: UiohookKey.NumLock,
    numpadmultiply: UiohookKey.NumpadMultiply,
    numpadadd: UiohookKey.NumpadAdd,
    numpadsubtract: UiohookKey.NumpadSubtract,
    numpaddecimal: UiohookKey.NumpadDecimal,
    numpaddivide: UiohookKey.NumpadDivide,
    numpadenter: UiohookKey.NumpadEnter,
    // Punctuation — both the DOM event.code name and the visible character
    backquote: UiohookKey.Backquote, '`': UiohookKey.Backquote, '~': UiohookKey.Backquote,
    minus: UiohookKey.Minus, '-': UiohookKey.Minus,
    equal: UiohookKey.Equal, '=': UiohookKey.Equal,
    bracketleft: UiohookKey.BracketLeft, '[': UiohookKey.BracketLeft, '{': UiohookKey.BracketLeft,
    bracketright: UiohookKey.BracketRight, ']': UiohookKey.BracketRight, '}': UiohookKey.BracketRight,
    backslash: UiohookKey.Backslash, '\\': UiohookKey.Backslash, '|': UiohookKey.Backslash,
    semicolon: UiohookKey.Semicolon, ';': UiohookKey.Semicolon, ':': UiohookKey.Semicolon,
    quote: UiohookKey.Quote, "'": UiohookKey.Quote, '"': UiohookKey.Quote,
    comma: UiohookKey.Comma, ',': UiohookKey.Comma, '<': UiohookKey.Comma,
    period: UiohookKey.Period, '.': UiohookKey.Period, '>': UiohookKey.Period,
    slash: UiohookKey.Slash, '/': UiohookKey.Slash, '?': UiohookKey.Slash,
  });
  // A right-side modifier on its own: "RightOption", "RightAlt", "RightCtrl"…
  for (const k of SOLO_KEYS) for (const a of k.aliases) m[a] = SOLO_CODE_BY_SIDE[k.side];
  return m;
})();

// Reverse map: uiohook code → human-readable label
const CODE_TO_LABEL = {
  [UiohookKey.Space]: 'Space',
  [UiohookKey.Enter]: 'Enter',
  [UiohookKey.Escape]: 'Esc',
  [UiohookKey.Tab]: 'Tab',
  [UiohookKey.Backspace]: 'Backspace',
  [UiohookKey.Delete]: 'Delete',
  [UiohookKey.Insert]: 'Insert',
  [UiohookKey.Home]: 'Home',
  [UiohookKey.End]: 'End',
  [UiohookKey.PageUp]: 'PageUp',
  [UiohookKey.PageDown]: 'PageDown',
  [UiohookKey.ArrowUp]: '↑',
  [UiohookKey.ArrowDown]: '↓',
  [UiohookKey.ArrowLeft]: '←',
  [UiohookKey.ArrowRight]: '→',
  [UiohookKey.CapsLock]: 'CapsLock',
  [UiohookKey.PrintScreen]: 'PrintScreen',
  [UiohookKey.ScrollLock]: 'ScrollLock',
  [UiohookKey.NumLock]: 'NumLock',
  [UiohookKey.Backquote]: '`',
  [UiohookKey.Minus]: '-',
  [UiohookKey.Equal]: '=',
  [UiohookKey.BracketLeft]: '[',
  [UiohookKey.BracketRight]: ']',
  [UiohookKey.Backslash]: '\\',
  [UiohookKey.Semicolon]: ';',
  [UiohookKey.Quote]: "'",
  [UiohookKey.Comma]: ',',
  [UiohookKey.Period]: '.',
  [UiohookKey.Slash]: '/',
};
// Letters
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') CODE_TO_LABEL[UiohookKey[c]] = c;
// Digits
for (const c of '0123456789') CODE_TO_LABEL[UiohookKey[c]] = c;
// F-keys
for (let i = 1; i <= 24; i++) CODE_TO_LABEL[UiohookKey[`F${i}`]] = `F${i}`;
// Numpad
for (let i = 0; i <= 9; i++) CODE_TO_LABEL[UiohookKey[`Numpad${i}`]] = `Num${i}`;
// The right-side modifiers on their own: "Right Option" on a Mac, "Right Alt" elsewhere
for (const k of SOLO_KEYS) CODE_TO_LABEL[SOLO_CODE_BY_SIDE[k.side]] = soloKeyLabel(k, process.platform);

// Export so the settings IPC can send it to the renderer for capture UI
const MOUSE_BUTTON_LABELS = { 1: 'LClick', 2: 'RClick', 3: 'MClick', 4: 'Mouse 4', 5: 'Mouse 5', 6: 'Mouse 6', 7: 'Mouse 7' };

// ── Modifier key codes ────────────────────────────────────────────────────────
const MODIFIER_CODES = new Set([
  UiohookKey.Ctrl, UiohookKey.CtrlRight,
  UiohookKey.Alt, UiohookKey.AltRight,
  UiohookKey.Shift, UiohookKey.ShiftRight,
  UiohookKey.Meta, UiohookKey.MetaRight,
]);

// Live modifier state (updated by uiohook keydown/keyup)
const _mods = { ctrl: false, alt: false, shift: false, meta: false };

function updateModState(keycode, down) {
  if (keycode === UiohookKey.Ctrl  || keycode === UiohookKey.CtrlRight)  _mods.ctrl  = down;
  if (keycode === UiohookKey.Alt   || keycode === UiohookKey.AltRight)   _mods.alt   = down;
  if (keycode === UiohookKey.Shift || keycode === UiohookKey.ShiftRight) _mods.shift = down;
  if (keycode === UiohookKey.Meta  || keycode === UiohookKey.MetaRight)  _mods.meta  = down;
}

// ── Waking the sound before the hotkey lands ────────────────────────────────
// The start sound waits on the speakers whenever Chromium has let them sleep,
// which it does after 30 silent seconds (lib/uiSound.js warm()). A hotkey is a
// modifier and then a key, so the modifier going down is a beat of warning:
// wake the output then, and the key finds it ready. Which modifiers, and how
// often, is lib/soundWarm.js.
const { warmModsFor, shouldWarmSound } = require('./soundWarm');
let _warmMods = { ctrl: false, alt: false, shift: false, meta: false };
let _lastWarm = 0;

function _modName(keycode) {
  if (keycode === UiohookKey.Ctrl  || keycode === UiohookKey.CtrlRight)  return 'ctrl';
  if (keycode === UiohookKey.Alt   || keycode === UiohookKey.AltRight)   return 'alt';
  if (keycode === UiohookKey.Shift || keycode === UiohookKey.ShiftRight) return 'shift';
  if (keycode === UiohookKey.Meta  || keycode === UiohookKey.MetaRight)  return 'meta';
  return null;
}

function _maybeWarmSound(keycode) {
  const now = Date.now();
  if (!shouldWarmSound(_modName(keycode), _warmMods, now, _lastWarm)) return;
  _lastWarm = now;
  const win = state.miniStripWindow;
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('sound-warm'); } catch { /* a missed warm costs a few ms, never the hotkey */ }
  }
}

// ── Hotkey string parsing ─────────────────────────────────────────────────────

// 'win' / 'super' are the Windows key — the same modifier as 'meta'. The
// onboarding recorder writes it as "Super" and the Windows default is written
// "Ctrl+Win"; without these the parser read either as a KEY and the hotkey
// silently failed to register.
const MOD_NAMES = new Set(['ctrl','control','alt','option','shift','cmd','command','meta','win','super','commandorcontrol','cmdorctrl']);

/**
 * Parse a hotkey string into a structured object.
 * Examples:
 *   "Ctrl+Space"     → { mods: Set{'ctrl'}, keycode: 57, mouseButton: null }
 *   "Alt+`"          → { mods: Set{'alt'},  keycode: 41, mouseButton: null }
 *   "Mouse4"         → { mods: Set{},       keycode: null, mouseButton: 4 }
 *   "Ctrl+Mouse5"    → { mods: Set{'ctrl'}, keycode: null, mouseButton: 5 }
 */
function parseHotkeyStr(str) {
  if (!str || typeof str !== 'string') return null;
  const parts = str.trim().split('+').map(p => p.trim());
  const mods = new Set();
  let keyName = null;
  let mouseButton = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'shit') { mods.add('shift'); continue; } // typo fix
    if (MOD_NAMES.has(lower)) { mods.add(lower); continue; }
    const mouseMatch = lower.match(/^mouse(\d+)$/);
    if (mouseMatch) { mouseButton = parseInt(mouseMatch[1], 10); continue; }
    keyName = lower; // last non-modifier non-mouse part
  }

  // The Fn (🌐) key on its own: a solo key fed by lib/fnKey.js. Only alone;
  // with other keys it is the keyboard's own layer (Fn+Delete, Fn+arrows).
  if (keyName === 'fn' || keyName === 'globe') {
    return mods.size === 0 && !mouseButton ? { mods, keycode: FN_CODE, mouseButton: null, solo: true, fn: true } : null;
  }
  const keycode = keyName ? (KEY_NAME_TO_CODE[keyName] ?? null) : null;
  // One right-side modifier on its own (lib/soloKey.js): watched by
  // registerSoloHotkey, never handed to globalShortcut.
  if (keycode && SOLO_CODES.has(keycode)) return { mods, keycode, mouseButton: null, solo: true };
  if (!keycode && !mouseButton) {
    // A pure modifier "chord" (e.g. "Ctrl+Alt", no actual key) is not
    // registerable via globalShortcut/RegisterHotKey — there is no OS-level
    // way to ask for "just hold these modifiers". It IS a valid push-to-talk
    // / hands-free trigger via direct modifier-state watching instead (see
    // registerChordHotkey) — return it as a distinguishable shape rather
    // than null so callers can route it there. The "at least two modifiers"
    // safety floor (a single bare modifier is too easy to trigger by
    // accident) is enforced by validateHotkey, which also knows which
    // targets are chord-capable — not here.
    return mods.size > 0 ? { mods, keycode: null, mouseButton: null } : null;
  }
  return { mods, keycode, mouseButton };
}

/**
 * Resolve a parsed hotkey's raw mod-name Set (which may hold any of several
 * synonyms — 'ctrl'/'control', 'meta'/'cmd'/'command', 'commandorcontrol', …)
 * down to the four booleans every consumer actually needs. One place for this
 * synonym resolution — modsMatch, _canonicalHotkey, and the chord watcher
 * below all shared their own copy of it before this.
 * CommandOrControl = Ctrl on Windows/Linux, Meta on macOS.
 */
function _normalizeModRequirement(m) {
  const isMac = process.platform === 'darwin';
  return {
    ctrl:  m.has('ctrl') || m.has('control') || (!isMac && (m.has('commandorcontrol') || m.has('cmdorctrl'))),
    alt:   m.has('alt') || m.has('option'),
    shift: m.has('shift'),
    meta:  m.has('meta') || m.has('cmd') || m.has('command') || m.has('win') || m.has('super') || (isMac && (m.has('commandorcontrol') || m.has('cmdorctrl'))),
  };
}

/**
 * Check if current modifier state matches what the parsed hotkey requires.
 */
function modsMatch(parsed, ev) {
  const need = _normalizeModRequirement(parsed.mods);

  // Prefer the EVENT's own modifier flags — the tracked _mods state goes stale
  // when a keyup is missed (UAC prompts, remote desktop, sleep/wake), which
  // left hotkeys silently dead until the modifier was pressed once more.
  const cur = ev
    ? { ctrl: !!ev.ctrlKey, alt: !!ev.altKey, shift: !!ev.shiftKey, meta: !!ev.metaKey }
    : _mods;

  return need.ctrl === cur.ctrl &&
         need.alt   === cur.alt  &&
         need.shift === cur.shift &&
         need.meta  === cur.meta;
}

// ── Dispatch table ────────────────────────────────────────────────────────────
// Each entry: { parsed, callback, id }
let _hotkeys = [];

// ── Modifier-only "chord" hotkeys (Command / Dictation, no real key) ─────────
// globalShortcut/RegisterHotKey structurally require a non-modifier key —
// there is no OS-level way to register "just hold these modifiers". A chord
// (e.g. "Ctrl+Alt") is instead watched directly against the live _mods state
// this file already tracks from uiohook (updateModState, above): it ENGAGES
// the instant exactly the required modifiers become held (nothing more,
// nothing less) and DISENGAGES the moment any of them lifts. For the voice
// hotkeys engaging is the key going down and disengaging the key coming up
// (addHotkey → the hotkey's gesture, lib/voiceGesture.js), so a chord is held
// and double-tapped like any other key.
let _chordWatchers = []; // { id, need: {ctrl,alt,shift,meta}, engaged, onEngage, onDisengage }

function _chordMatches(need) {
  return need.ctrl === _mods.ctrl && need.alt === _mods.alt &&
         need.shift === _mods.shift && need.meta === _mods.meta;
}

function _checkChordWatchers() {
  for (const w of _chordWatchers) {
    const matches = _chordMatches(w.need);
    if (matches && !w.engaged) {
      w.engaged = true;
      console.log(`[shortcuts] chord '${w.id}' engaged`);
      w.onEngage();
    } else if (!matches && w.engaged) {
      w.engaged = false;
      console.log(`[shortcuts] chord '${w.id}' disengaged`);
      w.onDisengage();
    }
  }
}

function registerChordHotkey(id, modsSet, onEngage, onDisengage) {
  _chordWatchers = _chordWatchers.filter(w => w.id !== id); // replace any existing registration for this slot
  _chordWatchers.push({ id, need: _normalizeModRequirement(modsSet), engaged: false, onEngage, onDisengage });
}

function clearChordHotkeys() {
  _chordWatchers = [];
}

// ── Solo-key hotkeys: one right-side modifier on its own (lib/soloKey.js) ────
// Watched here from uiohook like the chords, never handed to globalShortcut
// (which cannot take a modifier alone). Each fires only when its key is used
// ALONE, so Right ⌘ and C stays a copy.
let _soloHotkeys = []; // { id, sm }

/** Was another modifier already held when this solo key went down? */
function _othersHeldFor(keycode, ev) {
  const own = _modName(keycode);
  return (own !== 'ctrl' && !!ev.ctrlKey) || (own !== 'alt' && !!ev.altKey)
    || (own !== 'shift' && !!ev.shiftKey) || (own !== 'meta' && !!ev.metaKey);
}

function registerSoloHotkey(id, keycode, mode, callback) {
  _soloHotkeys = _soloHotkeys.filter((s) => s.id !== id);
  _soloHotkeys.push({
    id,
    sm: createSoloKey({
      keycode,
      mode,
      onFire: () => {
        if (state.shortcutCaptureActive) return;
        console.log(`[shortcuts] solo key '${id}' fired (${mode()})`);
        callback();
      },
    }),
  });
}

// A voice hotkey on one key: its key-down and key-up go to the hotkey's
// gesture (lib/voiceGesture.js), which tells a hold from a double-tap. The
// key-down it reports is WHEN THE KEY WENT DOWN, which is where the take
// begins (the pill reaches back to it, lib/readyMic.js), though the report
// comes HOLD_MS later, once the key has proved to be alone.
function registerSoloPressHotkey(id, keycode, press, release, spoiled) {
  _soloHotkeys = _soloHotkeys.filter((s) => s.id !== id);
  _soloHotkeys.push({
    id,
    sm: createSoloKey({
      keycode,
      mode: () => 'press',
      quickTapMs: GESTURE_TAP_MS,
      againWithinMs: DOUBLE_GAP_MS,
      onPress: ({ downAt }) => {
        if (state.shortcutCaptureActive) return;
        console.log(`[shortcuts] solo key '${id}' down`);
        press(downAt);
      },
      onRelease: ({ upAt }) => {
        if (state.shortcutCaptureActive) return;
        release(upAt);
      },
      onSpoil: () => { if (typeof spoiled === 'function') spoiled(); },
    }),
  });
}

/** Is this voice hotkey a solo key that is down right now? */
function _soloKeyHeld(id) {
  const s = _soloHotkeys.find((x) => x.id === id);
  return !!(s && s.sm.down);
}

function clearSoloHotkeys() {
  for (const s of _soloHotkeys) s.sm.reset();
  _soloHotkeys = [];
}

// Windows opens the menu bar when Alt is let go on its own, and the Start
// menu for the Windows key. A key that means nothing (0xE8, the mask
// AutoHotkey uses for the same thing), pressed while it is held, turns the
// release into a combination. Pressed at once, so a tap and a hold are both
// covered; the watcher does not count it as the user's key.
function _maskMenuRelease(s) {
  if (process.platform !== 'win32') return;
  if (s.sm.keycode !== UiohookKey.AltRight && s.sm.keycode !== UiohookKey.MetaRight) return;
  try {
    s.sm.ignoreForeignFor(80);
    require('./winFocus').sendKey(0xE8);
  } catch { /* the menu may open; the hotkey still works */ }
}

// ── QUICKMIND'S OWN COPY IS NOT THE USER'S SHORTCUT ─────────────────────────
// A command take reads the text selected in the app in front with a copy
// (lib/clipboard.js getSelectedText): System Events' "keystroke c using
// command down" on a Mac (the left ⌘, then C), Ctrl+C through SendInput on
// Windows. The key hook sees that copy like any key, and to a solo key held
// down another key means "this was a shortcut", so a held Right ⌘ command take
// was dropped the moment its own selection read copied (2026-11-05: "if I
// hold right command, it opens the pill and then drops it back down"; a
// double-tap's key is up by then, and Dictation reads no selection). While the
// read runs, and a moment after for a late hook event, those three keys are
// not the user's; every other key still is (Right ⌘ then Z stays a shortcut).
const OWN_COPY_MAX_MS = 3000;    // the read gives up on its own first (2 s Mac, 1.5 s Windows)
const OWN_COPY_GRACE_MS = 250;   // a hook event can arrive after the read settles
function _ownCopyKeys() { return [UiohookKey.C, UiohookKey.Meta, UiohookKey.Ctrl]; }

function _whileOwnCopy(work) {
  const mark = (ms) => { for (const s of _soloHotkeys) s.sm.ignoreKeysFor(_ownCopyKeys(), ms); };
  mark(OWN_COPY_MAX_MS);
  let result;
  try { result = Promise.resolve(work()); } catch (e) { mark(OWN_COPY_GRACE_MS); return Promise.reject(e); }
  return result.finally(() => mark(OWN_COPY_GRACE_MS));
}

// Build a stable display string from a parsed hotkey
function hotkeyLabel(str) {
  const parsed = parseHotkeyStr(str);
  if (!parsed) return str || '';
  if (parsed.fn) return 'Fn';
  const parts = [];
  if (parsed.mods.has('ctrl') || parsed.mods.has('control') || parsed.mods.has('cmdorctrl') || parsed.mods.has('commandorcontrol')) parts.push('Ctrl');
  if (parsed.mods.has('alt') || parsed.mods.has('option')) parts.push('Alt');
  if (parsed.mods.has('shift')) parts.push('Shift');
  if (parsed.mods.has('meta') || parsed.mods.has('cmd') || parsed.mods.has('command') || parsed.mods.has('win') || parsed.mods.has('super')) parts.push(process.platform === 'win32' ? 'Win' : 'Meta');
  if (parsed.mouseButton !== null) parts.push(MOUSE_BUTTON_LABELS[parsed.mouseButton] || `Mouse ${parsed.mouseButton}`);
  else if (parsed.keycode !== null) parts.push(CODE_TO_LABEL[parsed.keycode] || `Key(${parsed.keycode})`);
  return parts.join('+');
}

// ── uiohook dispatch listeners (installed once) ───────────────────────────────
let _dispatchInstalled = false;

function ensureDispatch() {
  if (_dispatchInstalled) return;
  _dispatchInstalled = true;

  // Fn (🌐): its downs and ups come from lib/fnKey.js, not uiohook, and go to
  // whichever solo hotkey is Fn. Another key while it is down reaches that
  // hotkey below like any other (Fn+Delete is the keyboard's, not ours).
  require('./fnKey').onChange(({ down }) => {
    if (state.shortcutCaptureActive) return;   // a recorder has it
    for (const s of _soloHotkeys) {
      if (s.sm.keycode !== FN_CODE) continue;
      if (down) s.sm.keydown(FN_CODE, { othersHeld: _mods.ctrl || _mods.alt || _mods.shift || _mods.meta });
      else s.sm.keyup(FN_CODE);
    }
  });

  uIOhook.on('keydown', (e) => {
    updateModState(e.keycode, true);
    if (!state.shortcutCaptureActive && MODIFIER_CODES.has(e.keycode)) _maybeWarmSound(e.keycode);
    // Suppressed while the user is actively RECORDING a new shortcut in the
    // settings UI — otherwise holding the combo to record it would also
    // engage whatever chord hotkey is already live (this one, or a stale
    // previous registration for the same slot being replaced).
    if (!state.shortcutCaptureActive) _checkChordWatchers();
    // Solo keys see every key: their own (press) and any other (a shortcut).
    for (const s of _soloHotkeys) {
      if (state.shortcutCaptureActive) { s.sm.reset(); continue; }
      const fresh = s.sm.keydown(e.keycode, { othersHeld: e.keycode === s.sm.keycode && _othersHeldFor(e.keycode, e) });
      if (fresh) _maskMenuRelease(s);
    }

    if (state.shortcutCaptureActive) {
      if (e.keycode !== UiohookKey.Escape) return;
    }

    // ── Dictionary: Enter triggers correction check ───────────────────────
    // When user presses Enter after editing a dictated text, grab the field
    // content before the app sends it. Runs only if a dictation was recently
    // pasted (state.lastDictationPaste is set).
    if (e.keycode === UiohookKey.Enter || e.keycode === UiohookKey.NumpadEnter) {
      if (state.lastDictationPaste && !_mods.ctrl && !_mods.alt && !_mods.meta && !_mods.shift
          && (Date.now() - state.lastDictationPaste.time < 120_000)) {
        console.log('[Dictionary] Enter detected — checking for corrections');
        try { require('electron').ipcMain.emit('_dict-enter-pressed'); } catch {}
      }
    }

    // ── Clipboard coordination: detect user Ctrl+C / Ctrl+V ────────────────
    // When the user (not QuickMind) uses the clipboard, suppress all QM
    // clipboard operations for 1.5s to prevent interference.
    if ((_mods.ctrl || _mods.meta) && !state.clipboardBusy &&
        (e.keycode === UiohookKey.C || e.keycode === UiohookKey.V || e.keycode === UiohookKey.X)) {
      state.userClipboardActive = true;
      if (state._clipboardCooldownTimer) clearTimeout(state._clipboardCooldownTimer);
      state._clipboardCooldownTimer = setTimeout(() => {
        state.userClipboardActive = false;
        state._clipboardCooldownTimer = null;
      }, 1500);
    }

    // Escape cancels active recording — works globally regardless of focused app.
    if (e.keycode === UiohookKey.Escape) {
      cancelViaEscape('uiohook');
      // Don't return — let Escape propagate to other handlers (e.g. close modals)
    }

    if (MODIFIER_CODES.has(e.keycode)) return;
    for (const hk of _hotkeys) {
      if (hk.parsed.mouseButton !== null) continue;
      if (hk.parsed.keycode === e.keycode && modsMatch(hk.parsed, e)) {
        // A voice hotkey: every down goes to its gesture, which tells the
        // key's own auto-repeat from a second press (lib/voiceGesture.js) —
        // a debounce here would eat the second tap of a double-tap.
        if (hk.press) { _watchRelease(hk.id, hk.parsed, hk.release); hk.press(Date.now()); break; }
        // Debounce OS auto-repeat and accidental double-presses: holding the
        // combo used to re-fire the callback every repeat tick (open/close/
        // open for toggles). One fire per 300ms per hotkey.
        const now = Date.now();
        if (now - (hk._lastFired || 0) < 300) break;
        hk._lastFired = now;
        hk.callback();
        break;
      }
    }
  });

  uIOhook.on('keyup', (e) => {
    updateModState(e.keycode, false);
    if (!state.shortcutCaptureActive) _checkChordWatchers();
    if (!state.shortcutCaptureActive) for (const s of _soloHotkeys) s.sm.keyup(e.keycode);
    // A voice key coming up (_watchRelease; Windows polls instead).
    for (const w of [..._releaseWatch.values()]) if (!w.poll && w.keycode === e.keycode) w.fire();
  });

  uIOhook.on('mousedown', (e) => {
    for (const s of _soloHotkeys) s.sm.mousedown();   // Right ⌘-click is not a solo press
    if (state.shortcutCaptureActive) return;
    for (const hk of _hotkeys) {
      if (hk.parsed.mouseButton === null) continue;
      if (hk.parsed.mouseButton === e.button && modsMatch(hk.parsed, e)) {
        if (hk.press) { hk.press(Date.now()); break; }   // a voice hotkey: its gesture decides
        const now = Date.now();
        if (now - (hk._lastFired || 0) < 300) break; // double-click guard
        hk._lastFired = now;
        hk.callback();
        break;
      }
    }
  });

  // A voice hotkey on a mouse button is held and double-clicked like a key.
  uIOhook.on('mouseup', (e) => {
    if (state.shortcutCaptureActive) return;
    for (const hk of _hotkeys) {
      if (hk.release && hk.parsed.mouseButton !== null && hk.parsed.mouseButton === e.button) { hk.release(Date.now()); break; }
    }
  });
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function normalizeShortcutTypo(str) {
  if (typeof str !== 'string') return str;
  return str.replace(/\bShit\b/gi, 'Shift');
}

/**
 * Don't re-announce the blocked mic on every press.
 *
 * The hotkey is the natural thing to lean on when nothing happens, so it gets
 * pressed repeatedly — and each press re-pushed the same notification. Even
 * with the card's redraw fixed, a message that re-fires four times a second is
 * a message the user cannot read and a queue that cannot drain.
 *
 * Slightly longer than the card's own 2.6s hold, so the cooldown ends after
 * the sentence has left rather than while it is still up.
 */
const MIC_BLOCKED_COOLDOWN_MS = 3200;
let _micBlockedAt = 0;

function _announceMicBlocked() {
  const t = Date.now();
  if (t - _micBlockedAt < MIC_BLOCKED_COOLDOWN_MS) return;
  _micBlockedAt = t;
  try {
    require('../ipc/pill').notify({
      tier: 'informational',
      tone: 'amber',
      icon: 'micOff',
      key: 'mic-blocked',
      // SHORT ENOUGH NOT TO WRAP. `.qn-card` is a 46px capsule with
      // `white-space: nowrap`; wrapping is its degraded path, and the box is
      // measured with title and sub laid INLINE, so both halves have to be
      // short — not just each one on its own.
      title: 'Meeting is using the mic',
      sub: 'Stop it to dictate',
    });
  } catch (e) {
    console.log('[shortcuts] could not announce the blocked mic:', e && e.message);
  }
}

function isAnyPillRecording() {
  if (state.meetingRecording) {
    // ── WHY THE HOTKEY DID NOTHING ──────────────────────────────────────────
    // Through main's `notify()`, like every other notification: it used to send
    // `pill-meeting-blocked` to the strip, which could only ever reach the
    // collapsed pill. Going through notify() means it reaches the SHADE when
    // the strip is open too. Throttled — see _announceMicBlocked.
    _announceMicBlocked();
    return true;
  }
  if (state.stripMicRecording) return true;
  // The pill's own LISTENING, mirrored from the renderer. A recording its
  // buttons started never sets floatingPillRecording, so a hotkey pressed
  // during one went out as a second START: a screen capture, a Cmd+C into the
  // app in front and a new paste target, for a press that meant "stop".
  if (state.pillListening) return true;
  return !!state.floatingPillRecording;
}

// ── A MASHED HOTKEY ──────────────────────────────────────────────────────────
// Command and Dictation reached their callbacks on every press. Mashed, they
// flipped start, stop, start faster than a recording can open its mic or a
// stop can flush its last 300ms, and the pill drew one state over another
// ("Nothing heard" on top of the listening pill). The pill now takes any
// order of presses (floating-btn.js); these two keep the presses it is sent
// to ones a person means.
function _voicePressAllowed(kind, which) {
  if (_voicePresses.allow(kind)) return true;
  console.log(`[shortcuts] ${which} hotkey: a ${kind} pressed too soon after the last — ignored`);
  return false;
}

// The pill is still answering the last command (S.BUSY, mirrored from the
// renderer). It refuses a start then, as it always has, but everything a start
// does in here first would land on THAT turn: its paste target
// (cmdOriginTarget), the conversation, a Cmd+C into the app in front.
function _pillStillAnswering(which) {
  if (!state.pillBusy) return false;
  console.log(`[shortcuts] ${which} hotkey: the pill is still answering — ignored`);
  return true;
}

function _toPill(channel, payload) {
  const w = state.miniStripWindow;
  if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
}

/** Finish the take `takeId` names (0: whatever the pill is recording). */
function sendHandsFreeStop(takeId = 0) {
  _toPill('hands-free-stop', { t0: Date.now(), takeId });
}

// ── WHEN A VOICE KEY COMES UP ─────────────────────────────────────────────────
// Any press of Command or Dictation may turn out to be a hold, so every press
// of a key-combination hotkey arms a watcher for its key; chords, solo keys
// and mouse buttons report their own ups. macOS: uiohook's keyup of the key.
// Windows: GetAsyncKeyState every 20 ms. Auto-repeat sends keyup/keydown PAIRS
// there while a key is held, so a keyup means nothing on its own; and 20, not
// 50, because the poll IS the stop sound's latency on Windows.
const _releaseWatch = new Map();   // hotkey id → { keycode, poll, fire }

function _unwatchRelease(id) {
  const w = _releaseWatch.get(id);
  if (!w) return;
  if (w.poll) clearInterval(w.poll);
  _releaseWatch.delete(id);
}

function _watchRelease(id, parsed, onRelease) {
  _unwatchRelease(id);
  if (!parsed || parsed.keycode == null || typeof onRelease !== 'function') return;
  const w = { keycode: parsed.keycode, poll: null, fire: null };
  w.fire = () => {
    if (_releaseWatch.get(id) !== w) return;
    _unwatchRelease(id);
    try { onRelease(Date.now()); } catch (e) { console.warn(`[voice] ${id}: the release went wrong: ${e && e.message}`); }
  };
  const vk = process.platform === 'win32' ? uiohookKeyToVk(parsed.keycode) : 0;
  if (vk) {
    try {
      const { getAsyncKeyState } = require('./winFocus');
      w.poll = setInterval(() => {
        let held = false;
        try { held = !!(getAsyncKeyState(vk) & 0x8000); } catch { held = false; }
        if (!held) w.fire();
      }, 20);
    } catch { w.poll = null; }   // then uiohook's keyup, as on macOS
  }
  _releaseWatch.set(id, w);
}

// ── HOLD TO TALK, DOUBLE-TAP FOR HANDS-FREE (lib/voiceGesture.js) ───────────
// "if you hold it, its push to talk", and a double-tap is hands-free. One
// gesture per voice hotkey, made once and fed by whatever shape the hotkey has
// (registerShortcut binds what a start does). It replaced the Voice input mode
// setting: the press decides now.
const _voiceStarts = { command: () => false, dictation: () => false };
const _voiceShape = { command: 'accel', dictation: 'accel' };
const _voiceIds = { command: 'main', dictation: 'dictation' };   // the hotkey ids
const _voiceGestures = {};
let _voiceTakeSeq = 0;
let _voiceLastStarted = 0;
let _voiceStore = null;
// A lone tap says how the key works this many times, then just goes.
const VOICE_TAP_HINTS = 3;

// ── A SOLO KEY THAT WAS PART OF A SHORTCUT ───────────────────────────────────
// "the command mode isnt registering only dictation does": Dictation on Right
// Option, Command on ⌥Z pressed with the right Option key. Held alone for
// HOLD_MS the solo key starts a dictation (that is what makes it holdable),
// so by the time Z arrived a take was running and Command's press counted as
// "stop the other take" — Command never started. Either way the OS delivers it
// (Z to the solo watcher first, or Command's press first), a solo take whose
// key turns out to be part of a shortcut within COMBO_WINDOW_MS is dropped
// without a word, and Command starts. An older one is someone talking: it
// stays, and a press still stops it.
const COMBO_WINDOW_MS = 800;
let _voiceDroppedAt = 0;

/** Drop the young take of any other voice hotkey whose solo key is held. */
function _dropHeldSoloTakes(except) {
  let dropped = false;
  for (const [w, g] of Object.entries(_voiceGestures)) {
    if (w === except || g.phase === 'idle' || !_soloKeyHeld(_voiceIds[w])) continue;
    if (g.abandon({ maxAgeMs: COMBO_WINDOW_MS })) dropped = true;
  }
  return dropped;
}

/** One key on its own, Fn or a modifier chord: watched from the key hook, never
 *  handed to globalShortcut. */
function watchedNotRegistered(p) {
  return !!p && (p.solo || (p.keycode === null && p.mouseButton === null));
}

function _accessibilityOn() {
  try { return require('./permissionGuard').status('accessibility') === 'granted'; } catch { return true; }
}

// A key combination arrives through globalShortcut, which never says the key
// came up: that is uiohook's to see (or the poll's, on Windows), and on a Mac
// uiohook needs Accessibility. Without it a take locks hands-free the moment
// it starts — press to start, press to stop — never a hold nothing can end.
function _voiceSeesRelease(which) {
  if (_voiceShape[which] !== 'accel' || process.platform !== 'darwin') return true;
  return _accessibilityOn();
}

function _voiceGesture(which) {
  if (_voiceGestures[which]) return _voiceGestures[which];
  _voiceGestures[which] = createVoiceGesture({
    newTakeId: () => ++_voiceTakeSeq,
    othersTake: () => {
      // The other hotkey's solo key is held: this press is a shortcut made with
      // it, and its take was never meant (above).
      if (_dropHeldSoloTakes(which)) return false;
      // …or was just dropped for that, and the pill has not said so yet.
      if (Date.now() - _voiceDroppedAt < 600) return false;
      return isAnyPillRecording();
    },
    canSeeRelease: () => _voiceSeesRelease(which),
    onStart: (p) => {
      const ok = _voiceStarts[which](p) === true;
      if (ok) _voiceLastStarted = p.takeId;
      // Hold needs the key's release: say so, once a boot.
      if (ok && !_voiceSeesRelease(which)) { try { require('./permissionGuard').guard('accessibility'); } catch {} }
      return ok;
    },
    onAbandon: ({ takeId }) => {
      _voiceDroppedAt = Date.now();
      _voicePresses.reset();   // the start that follows is the one the person meant
      console.log(`[voice] ${which}: its key was part of a shortcut, so the take is dropped`);
      // replaced: the take after it owns the paste target and the music now,
      // so the pill does not cancel the command on its way out.
      _toPill('pill-tap-alone', { takeId, hint: false, replaced: true });
    },
    onLock: ({ takeId, auto }) => {
      console.log(`[voice] ${which}: hands-free (${auto ? 'no key releases to see' : 'double-tap'})`);
      _toPill('pill-lock-hands-free', { takeId });
    },
    onHoldEnd: ({ takeId, missed }) => {
      console.log(`[voice] ${which}: let go, push to talk ends${missed ? ' (its release went unseen; this press ends it)' : ''}`);
      _toPill('ptt-stop', { t0: Date.now(), takeId });
    },
    onTapAlone: ({ takeId }) => {
      let shown = 0;
      try { shown = Number(_voiceStore && _voiceStore.get('voiceTapHints', 0)) || 0; } catch { shown = 0; }
      const hint = shown < VOICE_TAP_HINTS;
      if (hint) { try { _voiceStore.set('voiceTapHints', shown + 1); } catch {} }
      console.log(`[voice] ${which}: one tap, thrown away${hint ? ' (with the hint)' : ''}`);
      _toPill('pill-tap-alone', { takeId, hint });
    },
    onStop: ({ takeId, reason }) => {
      if (reason === 'other' && !_voicePressAllowed('stop', which)) return;
      console.log(`[voice] ${which}: stop (${reason === 'other' ? 'pressed while another take records' : 'pressed again'})`);
      sendHandsFreeStop(takeId);
      // "Processing…" on the open strip at once, so the press shows.
      if (state.stripRelayMode) _toPill('strip-show-processing');
    },
  });
  return _voiceGestures[which];
}

/** The pill finished or dropped a take (floating-pill-idle / -start-refused):
 *  the gesture that started it lets go. A late one names a take long gone. */
function voiceTakeEnded(takeId) {
  if (!takeId) return;   // a take no gesture started (the pill's own buttons)
  for (const g of Object.values(_voiceGestures)) g.ended(takeId);
}

/** Did a newer take start after `takeId`? Then the pill's word that `takeId`
 *  ended arrives late, and the music and the recording are the newer one's. */
function voiceTakeSuperseded(takeId) {
  return !!takeId && takeId < _voiceLastStarted;
}

// Map uiohook keycodes to Windows virtual key codes for GetAsyncKeyState
function uiohookKeyToVk(uiohookCode) {
  // UiohookKey values → Windows VK codes
  const map = {
    57: 0x20,  // Space
    28: 0x0D,  // Enter
    1:  0x1B,  // Escape
    15: 0x09,  // Tab
    59: 0x70,  // F1
    60: 0x71,  // F2
    61: 0x72,  // F3
    62: 0x73,  // F4
    63: 0x74,  // F5
    64: 0x75,  // F6
    65: 0x76,  // F7
    66: 0x77,  // F8
    67: 0x78,  // F9
    68: 0x79,  // F10
    87: 0x7A,  // F11
    88: 0x7B,  // F12
    // The right-side modifiers, a hotkey on their own (lib/soloKey.js): the
    // side's own VK, so the left key held does not count as this one held.
    [UiohookKey.AltRight]: 0xA5,    // VK_RMENU
    [UiohookKey.CtrlRight]: 0xA3,   // VK_RCONTROL
    [UiohookKey.ShiftRight]: 0xA1,  // VK_RSHIFT
    [UiohookKey.MetaRight]: 0x5C,   // VK_RWIN
    // Letters A-Z: uiohook 30-44 → VK 0x41-0x5A (approximate, varies)
    // Numbers 0-9: uiohook 2-11 → VK 0x30-0x39
  };
  // Letters: uiohook keycodes for A=30, B=48, C=46, etc. (scan codes, not sequential)
  // Simpler: check if it's a common key
  if (map[uiohookCode]) return map[uiohookCode];

  // For keys not in the map, try the UiohookKey constants
  try {
    const { UiohookKey } = require('uiohook-napi');
    for (const [name, code] of Object.entries(UiohookKey)) {
      if (code === uiohookCode) {
        // Convert name to VK: 'Space'→0x20, 'A'→0x41, etc.
        if (name.length === 1) return name.charCodeAt(0); // single letter/digit
        if (name.startsWith('F') && name.length <= 3) {
          const n = parseInt(name.slice(1));
          if (n >= 1 && n <= 24) return 0x6F + n;
        }
      }
    }
  } catch {}

  return null;
}

// ── ESCAPE, WHILE THE MIC IS LIVE ────────────────────────────────────────────
//
// THE CARET WENT OUT. Cancel a dictation with Escape and the text field you
// were dictating into loses its insertion point, so the undo toast's Restore
// has nothing to paste into.
//
// Nothing here was stealing focus. uiohook is a LISTENER — it cannot swallow a
// key — and the strip is a non-focusable NSPanel, so it cannot become key even
// if it wanted to. The app underneath was simply receiving the same Escape and
// doing what Escape means to it: blur the field. Re-activating the app (which
// the paste helper already does) brings the app forward but cannot reinstate a
// first responder the app itself resigned.
//
// globalShortcut CAN swallow it — that is the difference between the two APIs,
// and this file already relies on it for the hotkeys (see registerShortcut).
// So Escape is claimed for exactly as long as the mic is live, which is exactly
// the window in which Escape means "cancel this dictation" and nothing else.
// Outside that window the key is the app's again, untouched.
//
// The uiohook handler stays: it is the fallback when the registration is
// refused (another app may already own bare Escape), and on macOS uiohook's
// event tap still sees keys globalShortcut consumed — so both paths can fire
// for one press, and cancelViaEscape de-duplicates them.
let _escGuardArmed = false;
let _escGuardSafety = null;
let _lastEscCancel = 0;
// Holders of Escape besides dictation: a QuickMind Assistant run (ADR 0025)
// claims it for the life of the run, so Esc in any app stops the run. Each
// holder gets the press; the key goes back only once nobody holds it.
const _escClaims = new Map();   // owner → onEscape(source)

// No dictation runs for this long. A registration that outlives one is a bug
// somewhere upstream, and the cost of that bug is Escape not working ANYWHERE,
// so it self-releases rather than waiting to be noticed.
const ESC_GUARD_MAX_MS = 10 * 60_000;

function cancelViaEscape(source) {
  // Both the suppressor and the listener can see the same keypress.
  const now = Date.now();
  if (now - _lastEscCancel < 250) return;
  _lastEscCancel = now;
  // QuickMind's own Esc (pressOwnEscape, e.g. the Assistant closing an app's
  // Find): it was for the app, so it stops nothing and cancels nothing.
  if (_ownEscape.take()) return;
  for (const onEscape of [..._escClaims.values()]) { try { onEscape(source); } catch {} }

  const win = state.miniStripWindow && !state.miniStripWindow.isDestroyed()
    ? state.miniStripWindow : null;
  if (win) {
    win.webContents.send('pill-cancel-via-escape');
    setDictationRecording(false);
  }
  // Recording+transcription being done doesn't mean command mode is done —
  // once the transcript hands off to pill-start-stream (ipc/pill.js), the
  // AI response keeps streaming (and typing into the target app) even
  // after the pill itself has reset to idle above. This only reset the
  // PILL's own state, so the response kept going regardless of Escape —
  // abort the stream too, same as the strip's own stop button does
  // (strip:cancel-stream tears down this exact shared handle).
  state.activeAiStreamAborted = true;
  state.aiStreamAbortedTurn = state.pillTurnSeq;  // aim the stop at the turn that is live NOW
  if (state.activeAiStreamReq) {
    try { state.activeAiStreamReq.destroy(); } catch {}
    state.activeAiStreamReq = null;
  }
  if (source !== 'uiohook') console.log(`[esc-guard] cancel via ${source}`);
}

/** Claim Escape for the duration of a recording. Idempotent. */
function armEscapeGuard() {
  if (_escGuardArmed) return true;
  let ok = false;
  try { ok = globalShortcut.register('Escape', () => cancelViaEscape('globalShortcut')); }
  catch (e) { console.warn('[esc-guard] register threw:', e.message); }
  if (!ok) {
    // Not fatal, and not silent: the uiohook path still cancels, the user just
    // keeps the old behaviour of the app seeing Escape too.
    console.warn('[esc-guard] could not claim Escape — the focused app will still receive it');
    return false;
  }
  _escGuardArmed = true;
  clearTimeout(_escGuardSafety);
  _escGuardSafety = setTimeout(() => {
    console.warn('[esc-guard] still armed after 10 min — releasing Escape (a recording never reported its end)');
    _escClaims.clear();
    disarmEscapeGuard();
  }, ESC_GUARD_MAX_MS);
  return true;
}

/** Give Escape back to whatever the user is actually using. Idempotent. */
function disarmEscapeGuard() {
  if (_escClaims.size) return;   // still held: an Assistant run is live
  if (_escGuardSafety) { clearTimeout(_escGuardSafety); _escGuardSafety = null; }
  if (!_escGuardArmed) return;
  _escGuardArmed = false;
  try { globalShortcut.unregister('Escape'); } catch (e) { console.warn('[esc-guard] unregister threw:', e.message); }
}

/**
 * Hold Escape for `owner` until releaseEscape(owner): every press anywhere
 * calls onEscape (and still cancels a live dictation, as before). Returns
 * whether the key could be claimed; the uiohook path delivers presses either
 * way.
 */
function claimEscape(owner, onEscape) {
  _escClaims.set(owner, onEscape);
  return armEscapeGuard();
}

/** Let go of Escape for `owner`; the key goes back once nothing else holds it. */
function releaseEscape(owner) {
  _escClaims.delete(owner);
  if (!_escClaims.size && !state.floatingPillRecording) disarmEscapeGuard();
}

// ── QUICKMIND'S OWN ESCAPE ───────────────────────────────────────────────────
// The Assistant presses Esc itself, to close an app's Find once it has found
// the text to change (ADR 0025). 2026-10-12: that press stopped the run that
// made it. uiohook saw it like any other, and the claim held for the run
// turned it into "the user pressed Esc". Now the press is announced first and
// the listener skips it (lib/ownKeys.js), and the key itself is let go of
// until the press has gone by, so the app gets it instead of the claim.
const _ownEscape = createOwnKeys();

function _unholdEscapeKey() {
  _escGuardArmed = false;
  try { globalShortcut.unregister('Escape'); } catch (e) { console.warn('[esc-guard] unregister threw:', e.message); }
}

function _holdEscapeKeyAgain() {
  if (_escClaims.size || state.floatingPillRecording) { armEscapeGuard(); return; }
  if (_escGuardSafety) { clearTimeout(_escGuardSafety); _escGuardSafety = null; }
}

/** Press Esc for the app in front, as QuickMind: `press` makes the keystroke. */
function pressOwnEscape(press) {
  return pressOwnKey(press, {
    own: _ownEscape,
    held: () => _escGuardArmed,
    unhold: _unholdEscapeKey,
    hold: _holdEscapeKeyAgain,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

function triggerFloatingPill(config) {
  if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return false;
  // THE START GOES OUT FIRST. The strip plays the start sound the moment this
  // lands, and everything below used to run before it: on macOS each of the
  // field read and the media pause launches an osascript, on the main thread,
  // so the sound waited on process launches the user cannot hear. They need
  // nothing from the strip, so they start right after.
  //
  // The field read AFTER THE MIC IS OPEN, not right after (lib/micFirst.js).
  // The pill's getUserMedia waits on this thread, and the field read is a
  // synchronous Accessibility call that can hold it for as long as the app in
  // front takes to answer: the mic opened that much later, and the first
  // words were gone.
  //
  // THE MUSIC STOPS NOW, beside the mic opening. Held behind the mic and the
  // field read, it played into the first words for half a second to a second
  // ("if there is no audio to pause, it's perfect"). Here the pause only reads
  // CoreAudio (a millisecond or two) and launches its helper; a take that never
  // starts goes idle, and the idle resumes it.
  _micFirst.press();
  state.miniStripWindow.webContents.send('pill-start-recording', { ...config, t0: config.t0 || Date.now() });
  setDictationRecording(true, config.mode);
  try { require('../ipc/pill').pauseMedia(config.t0); } catch {}
  _micFirst.after(() => {
    try {
      const pill = require('../ipc/pill');
      pill.captureFieldContext(); // native UIA helper / koffi; osascript on macOS
    } catch {}
  });
  return true;
}

// ── Registration ──────────────────────────────────────────────────────────────

// ── THE TWO SHIPPED DEFAULTS ─────────────────────────────────────────────────
// Defined ONCE here and imported everywhere else (main.js seeds the store from
// these, ipc/settings.js defaults from them, the onboarding tour displays
// them). They used to be five separate string literals that drifted.
//
// ONE KEY EACH, held to talk and double-tapped for hands-free (ADR 0036), and
// per platform, because the keyboards differ (2026-11-02, ADR 0036 addendum):
//
// macOS — Fn (🌐) for Dictation, Right ⌘ for Command. Fn is the key Wispr
// Flow and macOS's own dictation taught people to hold; it types nothing, and
// while QuickMind uses it its tap no longer opens the emoji picker
// (lib/fnKey.js). Right ⌘ alone does nothing in macOS, and with another key it
// is still ⌘ (lib/soloKey.js fires only on the key used alone). Both are
// watched, not registered, so they need Accessibility; setup asks for it.
// Before: ⌥Z and ⌥Space, which cost "Ω" and the non-breaking space.
//
// Windows — Right Alt for Dictation, Right Ctrl for Command. Neither does
// anything alone (the menu bar a Right Alt release would open is masked,
// _maskMenuRelease). Fn cannot be a hotkey on Windows: its keyboards keep it in
// the hardware. ON A LAYOUT WITH AltGr Right Alt is AltGr, which types @ and €
// and comes with a Left Ctrl of Windows' own, so it is never alone there
// (lib/keyboardLayout.js): Right Ctrl takes Dictation and Command is Ctrl+Win,
// a modifier chord every keyboard has. Before: Ctrl+1 (a browser's first tab)
// and Ctrl+Win.
//
// These apply to NEW installs: electron-store writes its defaults into the
// user's config on first launch, so existing users keep what they have.
const MAC_DEFAULT_MAIN_SHORTCUT = 'RightCommand';
const MAC_DEFAULT_DICTATION_SHORTCUT = 'Fn';
const WIN_DEFAULT_MAIN_SHORTCUT = 'RightCtrl';
const WIN_DEFAULT_DICTATION_SHORTCUT = 'RightAlt';
const WIN_ALTGR_DEFAULT_MAIN_SHORTCUT = 'Ctrl+Win';
const WIN_ALTGR_DEFAULT_DICTATION_SHORTCUT = 'RightCtrl';

/** The two defaults for a platform, and for a Windows layout with AltGr. Pure. */
function defaultHotkeys(platform, { altGr = false } = {}) {
  if (platform === 'darwin') return { main: MAC_DEFAULT_MAIN_SHORTCUT, dictation: MAC_DEFAULT_DICTATION_SHORTCUT };
  if (altGr) return { main: WIN_ALTGR_DEFAULT_MAIN_SHORTCUT, dictation: WIN_ALTGR_DEFAULT_DICTATION_SHORTCUT };
  return { main: WIN_DEFAULT_MAIN_SHORTCUT, dictation: WIN_DEFAULT_DICTATION_SHORTCUT };
}

/**
 * A keyboard without the default's key (an external keyboard on a Mac has no
 * 🌐 key that macOS sees; some Windows laptops have a Copilot key where Right
 * Ctrl was): what setup offers instead, in order. The first that is not the
 * other hotkey's is taken. Pure.
 */
function hotkeyAlternatives(platform) {
  return platform === 'darwin'
    ? { main: ['RightControl', 'Alt+Z'], dictation: ['RightOption', 'Alt+Space'] }
    : { main: ['Ctrl+Win', 'Ctrl+1'], dictation: ['Ctrl+Win', 'Ctrl+1'] };
}

const _defaults = defaultHotkeys(process.platform, { altGr: process.platform === 'win32' && require('./keyboardLayout').usesAltGr() });
const DEFAULT_MAIN_SHORTCUT = _defaults.main;
const DEFAULT_DICTATION_SHORTCUT = _defaults.dictation;

/**
 * The hotkey a slot really uses here: what is stored, unless this platform
 * cannot watch it. Hotkeys follow an account to every computer it signs in on
 * (ipc/settings.js), so a Mac's Fn reaches Windows, where nothing can see Fn;
 * that slot then works on this platform's default, and the stored choice is
 * left alone for the Mac it came from. Pure but for the Fn check.
 */
function usableHotkey(raw, slot) {
  const fallback = slot === 'dictation' ? DEFAULT_DICTATION_SHORTCUT : DEFAULT_MAIN_SHORTCUT;
  const value = normalizeShortcutTypo(raw || fallback);
  const p = parseHotkeyStr(value);
  if (p && p.fn) {
    let ok = false;
    try { ok = require('./fnKey').available(); } catch { ok = false; }
    if (!ok) return fallback;
  }
  return value;
}

function registerShortcut(store, { getSelectedText, captureScreenContextFromActiveWindow }) {
  // What this platform can watch: a Mac's Fn synced to Windows works there on
  // Windows' own default (usableHotkey).
  const rawShortcut = usableHotkey(store.get('shortcut'), 'main');

  // Unregister any previous globalShortcut registrations
  globalShortcut.unregisterAll();
  // …which takes the Escape guard with it. Drop the bookkeeping to match, or
  // arm() would early-return on a claim the OS no longer holds and the
  // suppression would be silently dead for the rest of the recording.
  if (_escGuardArmed) {
    _escGuardArmed = false;
    if (_escGuardSafety) { clearTimeout(_escGuardSafety); _escGuardSafety = null; }
    if (state.floatingPillRecording) armEscapeGuard();   // a live recording still wants it
  }

  // Replace dispatch table — any previously registered uiohook hotkeys are cleared
  _hotkeys = [];
  clearChordHotkeys();
  clearSoloHotkeys();
  // A live QuickMind Assistant run holds Escape too (claimEscape), and the
  // unregisterAll above took it: claim it back for the rest of the run.
  if (_escClaims.size && !_escGuardArmed) armEscapeGuard();

  // While onboarding is in progress the real command/dictation hotkeys must stay
  // OFF — pressing them should only drive the onboarding demo, never fire actual
  // recording or open the strip. We DO re-register the onboarding forwarding
  // hotkeys (the unregisterAll above just cleared them) so pressing the hotkey
  // still advances the tour. complete-onboarding re-registers the real ones.
  if (state.isOnboarding()) {
    if (state.registerOnboardingHotkeys) state.registerOnboardingHotkeys();
    return;
  }

  ensureDispatch();
  _voiceStore = store;

  // Route keyboard shortcuts through globalShortcut (which suppresses the keystroke
  // system-wide so it doesn't type into focused text fields) and mouse-button shortcuts
  // through uiohook (globalShortcut cannot handle mouse buttons). A voice hotkey
  // passes `press`/`release` instead of a callback: every shape reports when its
  // key goes down and comes up. Returns how the hotkey is watched.
  function addHotkey(id, rawStr, parsed, callback, { press, release, spoiled } = {}) {
    if (!parsed) return null;
    const voice = typeof press === 'function';
    if (parsed.solo) {
      // One right-side modifier on its own: watched, not registered (it is not
      // swallowed either; alone, it does nothing in the app in front).
      if (voice) registerSoloPressHotkey(id, parsed.keycode, press, release, spoiled);
      else registerSoloHotkey(id, parsed.keycode, () => 'tap', callback);
      return 'solo';
    }
    if (parsed.mouseButton === null && parsed.keycode === null) {
      // A pure modifier chord (e.g. "Ctrl+Win"): globalShortcut cannot take
      // one, so it is watched from the modifier state. Engaging it is the key
      // going down; letting any of it go is the key coming up.
      if (voice) {
        registerChordHotkey(id, parsed.mods, () => press(Date.now()), () => release(Date.now()));
        return 'chord';
      }
      console.warn(`[shortcuts] addHotkey('${id}'): a modifier-only chord ("${rawStr}") only works for Command and Dictation.`);
      return null;
    }
    if (parsed.mouseButton !== null) {
      _hotkeys.push({ id, parsed, callback, press, release });
      return 'mouse';
    }
    const accel = toElectronAccelerator(rawStr);
    const onKey = voice
      ? () => { if (state.shortcutCaptureActive) return; _watchRelease(id, parsed, release); press(Date.now()); }
      : () => { if (!state.shortcutCaptureActive) callback(); };
    if (accel && globalShortcut.register(accel, onKey)) {
      // registered — event will be consumed by Electron, won't reach text fields
      return 'accel';
    }
    // fallback: use uiohook if globalShortcut rejects the combo
    _hotkeys.push({ id, parsed, callback, press, release });
    return 'uiohook';
  }

  // Command and Dictation: whatever shape the hotkey has, its downs and ups go
  // to the hotkey's gesture (lib/voiceGesture.js), which starts, locks and
  // ends the takes.
  function addVoiceHotkey(which, id, rawStr, parsed) {
    const g = _voiceGesture(which);
    const press = (t) => { if (!state.shortcutCaptureActive) g.press(t || Date.now()); };
    const release = (t) => { if (!state.shortcutCaptureActive) g.release(t || Date.now()); };
    // A solo key joined by another key was a shortcut: its young take goes.
    const spoiled = () => g.abandon({ maxAgeMs: COMBO_WINDOW_MS });
    _voiceShape[which] = addHotkey(id, rawStr, parsed, null, { press, release, spoiled }) === 'accel' ? 'accel' : 'uiohook';
  }

  // ─ 1) Main shortcut ────────────────────────────────────────────────────────
  const mainParsed = parseHotkeyStr(rawShortcut);
  if (mainParsed) {
    // A Command take, from the first key-down. Whether it is held or goes
    // hands-free is the gesture's to say; this only starts it, and says
    // whether it started.
    _voiceStarts.command = ({ downAt, takeId } = {}) => {
        const t0 = downAt || Date.now();   // the key going down: where the take begins, and the start sound's timing log
        if (_pillStillAnswering('command')) return false;
        // Ignore rapid repeat/double-press while a clipboard capture is already in flight
        if (state._selectionLock) return false;
        if (!_voicePressAllowed('start', 'command')) return false;

        // JIT permission gate (macOS): the mic for the recording itself.
        // Denials explain once per boot.
        const { guard } = require('./permissionGuard');
        if (!guard('microphone')) return false;

        // Strip is already expanded — show its listening UI, record via it.
        // pillViewMode is the source of truth here — isVisible()/isMinimized()
        // no longer distinguish collapsed from expanded (the window is
        // on-screen in both states now).
        if (state.pillViewMode === 'expanded') {
          if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return false;
          state.stripRelayMode = true;
          state.currentPillMode = 'command';
          // Show the strip's listening pill UI
          state.miniStripWindow.webContents.send('strip-cmd-listening');
          // Trigger pill recording. It pauses media itself: a second pause here
          // was a second play/pause key on macOS, so the music paused and
          // resumed at once, and the "resume" after the command paused it.
          // Every hotkey take begins as a hold; a double-tap locks it
          // hands-free afterwards (pill-lock-hands-free).
          triggerFloatingPill({
            mode: 'command',
            voiceMode: 'hold',
            takeId,
            appName: (() => { try { return require('../ipc/pill').getFocusedAppName(); } catch { return ''; } })(),
            screenContext: '',
            contextLabel: 'Listening\u2026',
            conversation: [],
            t0,
          });
          // After the mic is open (lib/micFirst.js): the capture launches
          // helpers of its own, and its synchronous part holds this thread.
          state.pendingScreenContext = '';
          state.pendingScreenContextPromise = (state.screenContextEnabled === false ? Promise.resolve('') : _micFirst.later(() => captureScreenContextFromActiveWindow()).then((v) => v || '')).catch(() => '');
          // No more showInactive() re-show here: it's the same window the
          // strip is already showing in, not a separate pill window that
          // needed re-revealing alongside it.
          return true;
        }

        if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return false;
        state.currentPillMode = 'command';
        // Fire pill recording immediately — no blocking wait for selected text,
        // nor for the screen capture, which starts once the start is out.
        // Snapshot the ORIGIN field now — the paste at stream-end targets THIS,
        // not whatever the user happens to be focused on minutes later. This is
        // what lets the user fire a command and walk away.
        // Target the LIVE foreground window (Win32 GetForegroundWindow), NOT
        // state.lastFocusedApp — the focus tracker lags, so moving Slack→Outlook
        // and immediately firing a command left lastFocusedApp on Slack and the
        // reply pasted into the wrong app. captureFocus() reads the actual
        // foreground + focused control right now, matching the screen capture.
        const _fg = (() => { try { return process.platform === 'win32' ? require('./winFocus').captureFocus() : null; } catch { return null; } })();
        // macOS has no hwnd to read: record the app in front now, natively, so
        // the origin below is this command's app and not the one an earlier
        // hotkey left on state.lastFocusedApp.
        if (process.platform === 'darwin') { try { require('./focusTracker').captureLastFocusedApp(); } catch {} }
        const _fgApp = (_fg && _fg.hwnd && Array.isArray(state.recentApps))
          ? (state.recentApps.find(a => a.hwnd === _fg.hwnd)?.displayName || null) : null;
        state.cmdOriginTarget = {
          hwnd: (_fg && _fg.hwnd) || state.lastFocusedApp?.hwnd || null,
          focusedControl: (_fg && _fg.focusedControl) || state.lastFocusedApp?.focusedControl || null,
          app: _fgApp || (() => { try { return require('../ipc/pill').getFocusedAppName(); } catch { return ''; } })(),
          ts: Date.now(),
        };
        // …and the browser TAB it is in: the paste puts that tab back in front
        // first, so the answer never lands in a tab the user moved to while it
        // was written (lib/pasteOrigin.js).
        try { require('./pasteOrigin').recordOriginTab(state.cmdOriginTarget, { state }); } catch {}
        triggerFloatingPill({
          mode: 'command',
          voiceMode: 'hold',
          takeId,
          appName: (() => { try { return require('../ipc/pill').getFocusedAppName(); } catch { return ''; } })(),
          screenContext: '',
          contextLabel: 'Listening\u2026',
          conversation: [],
          t0,
        });
        // Everything slow starts once the MIC IS OPEN (lib/micFirst.js), not
        // merely once the start is out: the pill's getUserMedia waits on this
        // thread. The strip (window work), the screen capture (helpers of its
        // own), the UIA probe and the selection read.
        //
        // The strip expands outside the globalShortcut callback, which is what
        // nextTick was for: resizing or focusing a window inside one crashed.
        // No more pre-warm: the singleton already exists (createPillWindow at
        // startup), so there's nothing to build in the background before
        // pill-start-stream (after transcription) expands it for real.
        _micFirst.after(() => {
          try {
            expandStrip(store, { screenContext: '', mode: 'command', hidden: true });
          } catch (e) {
            console.error('[shortcuts] expandStrip error:', e.message);
          }
        });
        state.pendingScreenContext = '';
        state.pendingScreenContextPromise = (state.screenContextEnabled === false ? Promise.resolve('') : _micFirst.later(() => captureScreenContextFromActiveWindow()).then((v) => v || '')).catch(() => '');
        // Probe editability while the user speaks/types — the paste then skips
        // its ~400ms post-stream UIA probe when this already said "editable".
        if (process.platform === 'win32') {
          const _snap = state.cmdOriginTarget;
          _micFirst.after(() => {
            try {
              require('./winFocus').isFocusedControlEditableUIA()
                .then((r) => { if (state.cmdOriginTarget === _snap) state.cmdOriginTarget.editable = r; })
                .catch(() => {});
            } catch {}
          });
        }

        // Fetch selected text async — if found, send to strip for chip display.
        // Its copy keystroke is QuickMind's, not a shortcut made with a held
        // voice key (_whileOwnCopy).
        _micFirst.later(() => _whileOwnCopy(() => getSelectedText())).then(selectedText => {
          console.log(`[shortcuts] command hotkey: selectedText=${selectedText ? `"${selectedText.slice(0,40)}" (${selectedText.length})` : 'NONE'} stripExists=${!!(state.miniStripWindow && !state.miniStripWindow.isDestroyed())}`);
          if (selectedText) {
            state.pendingScreenContext = selectedText;
            state.pendingHighlightedText = selectedText; // flag: this is user-highlighted, not screen capture
            state.lastHighlightText = selectedText;      // replay provenance (commandContext: Screen Context off)
            state.pendingScreenContextPromise = null;
            state.lastConversation = [];
            state.lastImportedConversationMeta = null;
            // Send to strip so "Highlighted Text" chip appears while recording
            if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
              console.log('[shortcuts] command hotkey: sent strip-screen-context to strip');
              state.miniStripWindow.webContents.send('strip-screen-context', selectedText);
            }
          }
        }).catch(() => {});
        return true;
    };
    addVoiceHotkey('command', 'main', rawShortcut, mainParsed);
    // console.log('[shortcuts] Main hotkey registered:', hotkeyLabel(rawShortcut));
  } else {
    console.error('[shortcuts] Could not parse main hotkey:', rawShortcut);
  }

  // ─ 2) Dictation shortcut ──────────────────────────────────────────────────
  const _rawDictStored = usableHotkey(store.get('dictationShortcut'), 'dictation');
  let rawDict = _rawDictStored;
  let dictParsed = parseHotkeyStr(rawDict);
  if (!dictParsed) {
    console.error('[shortcuts] Could not parse dictation shortcut:', JSON.stringify(rawDict), `— falling back to ${DEFAULT_DICTATION_SHORTCUT}`);
    rawDict = DEFAULT_DICTATION_SHORTCUT;
    dictParsed = parseHotkeyStr(rawDict);
    // Persist the corrected value so the settings UI shows the right shortcut
    store.set('dictationShortcut', rawDict);
  }
  if (dictParsed) {
    // A Dictation take, from the first key-down (lib/voiceGesture.js decides
    // hold or hands-free). Says whether it started.
    _voiceStarts.dictation = ({ downAt, takeId } = {}) => {
        const t0 = downAt || Date.now();   // the key going down: where the take begins, and the start sound's timing log
        if (_pillStillAnswering('dictation')) return false;
        if (!_voicePressAllowed('start', 'dictation')) return false;
        // Same JIT gates as command mode — never start an unstoppable recording.
        const { guard: _guard } = require('./permissionGuard');
        if (!_guard('microphone')) return false;
        if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return false;
        const { captureLastFocusedApp } = require('./focusTracker');
        state.currentPillMode = 'dictation';
        // The app to paste back into, before the start goes out, so the app
        // name below is THIS dictation's: in-process on Windows, natively on
        // macOS (a millisecond; its osascript fallback waits until the start
        // is out — lib/focusTracker.js).
        captureLastFocusedApp();
        return triggerFloatingPill({ mode: 'dictation', voiceMode: 'hold', takeId, appName:(() => { try { return require('../ipc/pill').getFocusedAppName(); } catch { return ''; } })(), contextLabel: 'Listening\u2026', t0 });
    };
    addVoiceHotkey('dictation', 'dictation', rawDict, dictParsed);
    // console.log('[shortcuts] Dictation hotkey registered:', hotkeyLabel(rawDict));
  } else {
    console.error(`[shortcuts] Dictation hotkey registration failed even with default ${DEFAULT_DICTATION_SHORTCUT}`);
  }

  // The modifiers whose press wakes the sound (see _maybeWarmSound). A solo
  // key is its own modifier: its press is the beat before it fires.
  _warmMods = warmModsFor([mainParsed, dictParsed].filter((p) => p && p.mods && !p.fn).map((p) => (p.solo
    ? { ctrl: false, alt: false, shift: false, meta: false, [_modName(p.keycode)]: true }
    : _normalizeModRequirement(p.mods))));

  // ─ 3) Strip toggle ────────────────────────────────────────────────────────
  const stripSettings = store.get('stripSettings', {});
  const rawStrip = (stripSettings.stripHotkey || '').trim();
  const stripParsed = rawStrip ? parseHotkeyStr(rawStrip) : null;
  if (stripParsed) {
    addHotkey('strip', rawStrip, stripParsed, () => togglePill(store));
    // console.log('[shortcuts] Strip hotkey registered:', hotkeyLabel(rawStrip));
  }

  // Fn (🌐) is one of these keys: watch it, and keep it from the system (the
  // emoji picker) while it is QuickMind's (lib/fnKey.js). Otherwise let it go.
  try {
    require('./fnKey').want('hotkey', [mainParsed, dictParsed, stripParsed].some((p) => !!(p && p.fn)));
  } catch (e) {
    console.warn(`[shortcuts] Fn key watch: ${e && e.message}`);
  }

  // A key that is watched rather than registered (one key on its own, Fn, a
  // modifier chord) is seen on a Mac only through Accessibility: say which
  // hotkeys wait for it. Finish setup lists it ("Your hotkey in every app"),
  // and the input hook starts the moment it is on (ipc/auth.js permissions:done).
  if (process.platform === 'darwin') {
    const waiting = [['Command', rawShortcut, mainParsed], ['Dictation', rawDict, dictParsed]]
      .filter(([, , p]) => watchedNotRegistered(p))
      .map(([name, raw]) => `${name} (${hotkeyLabel(raw)})`);
    if (waiting.length && !_accessibilityOn()) {
      console.log(`[shortcuts] ${waiting.join(' and ')} wait for Accessibility: off, so they cannot fire yet`);
    }
  }

  // ─ 4) Restore QuickDot action hotkeys ───────────────────────────────────────
  // globalShortcut.unregisterAll() at the top of this function wipes EVERY global
  // shortcut, including QuickDot's (Alt+1/2/3…). At startup QuickDot registers on
  // app-ready, then this function runs and clears it — so the action hotkeys did
  // nothing after a fresh launch and only came back once the user re-saved a preset
  // (which re-registers them). Re-register here so every registerShortcut call
  // (startup, settings change, login) leaves QuickDot intact, regardless of ordering.
  // No-op during onboarding (the function guards on state.isOnboarding internally).
  try { if (state.registerQuickDotShortcuts) state.registerQuickDotShortcuts(); } catch {}
}

// ── Legacy: toElectronAccelerator kept for any callers still using it ─────────
function toElectronAccelerator(str) {
  if (!str || typeof str !== 'string') return '';
  const s = str.trim().replace(/\s+/g, '');
  if (!s) return '';
  const modifiers = new Set(['ctrl','control','alt','shift','option','cmd','command','meta','win','super','commandorcontrol','cmdorctrl']);
  const toPart = (key) => {
    const k = key.trim().toLowerCase();
    if (k === 'shit') return 'Shift';
    if (k === 'ctrl' || k === 'control') return 'Control';
    if (k === 'alt' || k === 'option') return 'Alt';
    if (k === 'shift') return 'Shift';
    // 'cmd'/'command' is the Mac-only accelerator token — leave it as-is.
    // 'meta' must NOT be collapsed into it: Electron's own 'Meta' token is
    // the cross-platform one (Cmd on macOS, the Windows key elsewhere), and
    // rewriting it to 'Command' silently registered with no modifier at all
    // on Windows (Electron accepts "Command" there as a harmless no-op
    // rather than rejecting it — this failed with no error of any kind).
    if (k === 'cmd' || k === 'command') return 'Command';
    if (k === 'meta' || k === 'win' || k === 'super') return 'Meta';
    if (k === 'commandorcontrol' || k === 'cmdorctrl') return 'CommandOrControl';
    if (k === 'space') return 'Space';
    if (k === 'enter' || k === 'return') return 'Enter';
    return k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1).toLowerCase();
  };
  const parts = s.split('+').map(toPart).filter(Boolean);
  const hasKey = parts.some(p => !modifiers.has(p.toLowerCase()));
  if (!hasKey) return parts.join('+') + '+Space';
  return parts.join('+');
}

// Legacy — kept for any remaining callers
function accelKeyToUiohookCode(keyName) {
  return KEY_NAME_TO_CODE[keyName?.toLowerCase()] ?? null;
}

// ── Hotkey conflict validation ────────────────────────────────────────────────
// Canonical form for comparing two hotkey strings regardless of spelling
// ("Ctrl+Space" vs "CommandOrControl+Space" on Windows, etc.).
function _canonicalHotkey(str) {
  const parsed = parseHotkeyStr(normalizeShortcutTypo(str || ''));
  if (!parsed) return null;
  const need = _normalizeModRequirement(parsed.mods);
  const mods = ['ctrl', 'alt', 'shift', 'meta'].filter(k => need[k]);
  // A chord-only combo (parsed.keycode === null, no mouse button) still gets
  // a distinct, stable key here ('knull') — two chords only compare equal
  // when their MODIFIER sets also match, so duplicate detection across slots
  // still works correctly for them.
  const key = parsed.mouseButton !== null ? `mouse${parsed.mouseButton}` : `k${parsed.keycode}`;
  return mods.sort().join('+') + '+' + key;
}

/**
 * Validate a candidate hotkey for a slot ('main' | 'dict' | 'strip' | 'preset')
 * BEFORE it's saved. Catches:
 *  1. duplicates of another QuickMind hotkey (previously both actions fired on
 *     one press — the duplicate silently fell back to the uiohook path, which
 *     still sees keys globalShortcut consumed);
 *  2. keyboard combos already registered OS-wide (by another app, or by a
 *     QuickDot preset), probed via a throwaway globalShortcut registration.
 * Returns { ok: true } or { ok: false, message }.
 */
// Slots whose press is a "hold" gesture (push-to-talk / hands-free voice
// modes both live here) rather than a discrete toggle action — the only ones
// a modifier-only chord (e.g. "Ctrl+Alt") makes sense for. 'strip' is a
// plain window-toggle hotkey with no engage/disengage handling at all, so a
// chord saved there would silently never fire.
const CHORD_CAPABLE_TARGETS = new Set(['main', 'dict']);
// Slots a solo key (one right-side modifier, lib/soloKey.js) can drive: the
// two voice hotkeys and the strip toggle. QuickDot presets go to the OS as
// accelerators, which cannot be a modifier alone.
const SOLO_CAPABLE_TARGETS = new Set(['main', 'dict', 'strip']);

/** The right-side keys that work on their own, as this platform names them. */
function _soloKeysSentence() {
  return process.platform === 'darwin'
    ? 'Right Option, Right Command, Right Control or Right Shift'
    : 'Right Alt, Right Ctrl or Right Shift';
}

function validateHotkey(store, targetId, candidateStr) {
  const canon = _canonicalHotkey(candidateStr);
  if (!canon) return { ok: false, message: 'That key combination isn’t recognized.' };

  // A pure modifier chord parses successfully (see parseHotkeyStr) but is
  // only actually WIRED UP for main/dict (registerShortcut routes it to
  // registerChordHotkey instead of globalShortcut) — reject it everywhere
  // else, and require at least two modifiers even where it IS supported: a
  // single held LEFT modifier (e.g. just Alt) is far too easy to trigger by
  // accident while doing completely unrelated things (menus, Alt-Tab, …).
  // One key on its own is the right-side one (a solo key, below).
  const _preParsed = parseHotkeyStr(normalizeShortcutTypo(candidateStr));
  const _isChordOnly = !!_preParsed && _preParsed.keycode === null && _preParsed.mouseButton === null;
  if (_isChordOnly) {
    if (_preParsed.mods.size < 2) {
      return { ok: false, message: `One key on its own works when it is a right-side one: ${_soloKeysSentence()}. The left ones are part of everyday shortcuts.` };
    }
    if (!CHORD_CAPABLE_TARGETS.has(targetId)) {
      return { ok: false, message: 'That key combination isn’t recognized.' };
    }
  }

  // A solo key: alone, and only where it is watched.
  if (_preParsed && _preParsed.solo) {
    // Fn is watched on a Mac only (lib/fnKey.js); Windows keyboards keep it
    // in the hardware.
    if (_preParsed.fn && !require('./fnKey').available()) {
      return { ok: false, message: 'The Fn key works as a shortcut on a Mac.' };
    }
    if (_preParsed.mods.size > 0) {
      return { ok: false, message: `${hotkeyLabel(candidateStr).split('+').pop()} works on its own: press it without other keys.` };
    }
    if (!SOLO_CAPABLE_TARGETS.has(targetId)) {
      return { ok: false, message: 'A QuickDot shortcut needs a key combination, like Alt+1.' };
    }
  }

  // System-reserved combos. On macOS these REGISTER "successfully" but the OS
  // intercepts them first (registering ⌘Space works and Spotlight still wins,
  // silently) — so the availability probe below can't catch them. Windows
  // mostly fails these at registration, but the explicit message beats a
  // generic failure.
  const RESERVED = process.platform === 'darwin'
    ? {
        'Command+Space':   'macOS Spotlight',
        'Control+Space':   'macOS input-source switching',
        'Command+Tab':     'the macOS app switcher',
        'Command+Shift+3': 'macOS screenshots',
        'Command+Shift+4': 'macOS screenshots',
        'Command+Shift+5': 'macOS screen recording',
      }
    : {
        'Meta+L':   'the Windows lock screen',
        'Alt+Tab':  'the Windows app switcher',
        'Meta+Tab': 'Windows Task View',
      };
  for (const [combo, owner] of Object.entries(RESERVED)) {
    if (_canonicalHotkey(combo) === canon) {
      return { ok: false, message: `That combination is reserved by ${owner}.` };
    }
  }

  const stripSettings = store.get('stripSettings', {});
  const slots = {
    main:  { label: 'the Command hotkey',   value: usableHotkey(store.get('shortcut'), 'main') },
    dict:  { label: 'the Dictation hotkey', value: usableHotkey(store.get('dictationShortcut'), 'dictation') },
    strip: { label: 'the Strip toggle',     value: (stripSettings.stripHotkey || '').trim() },
  };
  for (const [id, slot] of Object.entries(slots)) {
    if (id === targetId || !slot.value) continue;
    if (_canonicalHotkey(slot.value) === canon) {
      return { ok: false, message: `Already used by ${slot.label}. Pick a different combination.` };
    }
  }

  // OS-level probe — keyboard combos only (mouse hotkeys aren't OS-registered,
  // and neither is a chord — it's never handed to globalShortcut at all, see
  // registerChordHotkey, so probing it here would test the wrong thing).
  const parsed = parseHotkeyStr(normalizeShortcutTypo(candidateStr));
  if (parsed && parsed.mouseButton === null && !_isChordOnly && !parsed.solo) {
    const accel = toElectronAccelerator(candidateStr);
    const ownCurrent = slots[targetId] ? _canonicalHotkey(slots[targetId].value) : null;
    // Re-saving a slot's existing combo is always fine — we hold it ourselves.
    if (accel && ownCurrent !== canon) {
      let free = false;
      try { free = globalShortcut.register(accel, () => {}); } catch { /* invalid accel */ }
      if (free) {
        globalShortcut.unregister(accel);
      } else {
        return { ok: false, message: 'That combination is taken — by another app, a system shortcut, or a QuickDot preset.' };
      }
    }
  }
  return { ok: true };
}

module.exports = {
  armEscapeGuard,
  disarmEscapeGuard,
  claimEscape,
  releaseEscape,
  pressOwnEscape,
  normalizeShortcutTypo,
  toElectronAccelerator,
  validateHotkey,
  isAnyPillRecording,
  sendHandsFreeStop,
  voiceTakeEnded,
  voiceTakeSuperseded,
  accelKeyToUiohookCode,
  triggerFloatingPill,
  registerShortcut,
  parseHotkeyStr,
  hotkeyLabel,
  KEY_NAME_TO_CODE,
  CODE_TO_LABEL,
  MOUSE_BUTTON_LABELS,
  DEFAULT_MAIN_SHORTCUT,
  DEFAULT_DICTATION_SHORTCUT,
  MAC_DEFAULT_MAIN_SHORTCUT, MAC_DEFAULT_DICTATION_SHORTCUT,
  WIN_DEFAULT_MAIN_SHORTCUT, WIN_DEFAULT_DICTATION_SHORTCUT,
  WIN_ALTGR_DEFAULT_MAIN_SHORTCUT, WIN_ALTGR_DEFAULT_DICTATION_SHORTCUT,
  defaultHotkeys,
  hotkeyAlternatives,
  usableHotkey,
  watchedNotRegistered,
};
