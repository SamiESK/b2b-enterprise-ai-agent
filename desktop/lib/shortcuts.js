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

const _voicePresses = createPressGate();

const SOLO_CODE_BY_SIDE = {
  AltRight: UiohookKey.AltRight,
  MetaRight: UiohookKey.MetaRight,
  ControlRight: UiohookKey.CtrlRight,
  ShiftRight: UiohookKey.ShiftRight,
};
const SOLO_CODES = new Set(Object.values(SOLO_CODE_BY_SIDE));
const FN_CODE = 0x1F063;

const KEY_NAME_TO_CODE = (() => {
  const m = {};
  for (const c of 'abcdefghijklmnopqrstuvwxyz') m[c] = UiohookKey[c.toUpperCase()];
  for (const c of '0123456789') m[c] = UiohookKey[c];
  for (let i = 1; i <= 24; i++) m[`f${i}`] = UiohookKey[`F${i}`];
  for (let i = 0; i <= 9; i++) m[`numpad${i}`] = UiohookKey[`Numpad${i}`];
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
  for (const k of SOLO_KEYS) for (const a of k.aliases) m[a] = SOLO_CODE_BY_SIDE[k.side];
  return m;
})();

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
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') CODE_TO_LABEL[UiohookKey[c]] = c;
for (const c of '0123456789') CODE_TO_LABEL[UiohookKey[c]] = c;
for (let i = 1; i <= 24; i++) CODE_TO_LABEL[UiohookKey[`F${i}`]] = `F${i}`;
for (let i = 0; i <= 9; i++) CODE_TO_LABEL[UiohookKey[`Numpad${i}`]] = `Num${i}`;
for (const k of SOLO_KEYS) CODE_TO_LABEL[SOLO_CODE_BY_SIDE[k.side]] = soloKeyLabel(k, process.platform);

const MOUSE_BUTTON_LABELS = { 1: 'LClick', 2: 'RClick', 3: 'MClick', 4: 'Mouse 4', 5: 'Mouse 5', 6: 'Mouse 6', 7: 'Mouse 7' };

const MODIFIER_CODES = new Set([
  UiohookKey.Ctrl, UiohookKey.CtrlRight,
  UiohookKey.Alt, UiohookKey.AltRight,
  UiohookKey.Shift, UiohookKey.ShiftRight,
  UiohookKey.Meta, UiohookKey.MetaRight,
]);

const _mods = { ctrl: false, alt: false, shift: false, meta: false };

function updateModState(keycode, down) {
  if (keycode === UiohookKey.Ctrl  || keycode === UiohookKey.CtrlRight)  _mods.ctrl  = down;
  if (keycode === UiohookKey.Alt   || keycode === UiohookKey.AltRight)   _mods.alt   = down;
  if (keycode === UiohookKey.Shift || keycode === UiohookKey.ShiftRight) _mods.shift = down;
  if (keycode === UiohookKey.Meta  || keycode === UiohookKey.MetaRight)  _mods.meta  = down;
}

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
    try { win.webContents.send('sound-warm'); } catch { }
  }
}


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
    if (lower === 'shit') { mods.add('shift'); continue; }
    if (MOD_NAMES.has(lower)) { mods.add(lower); continue; }
    const mouseMatch = lower.match(/^mouse(\d+)$/);
    if (mouseMatch) { mouseButton = parseInt(mouseMatch[1], 10); continue; }
    keyName = lower;
  }

  if (keyName === 'fn' || keyName === 'globe') {
    return mods.size === 0 && !mouseButton ? { mods, keycode: FN_CODE, mouseButton: null, solo: true, fn: true } : null;
  }
  const keycode = keyName ? (KEY_NAME_TO_CODE[keyName] ?? null) : null;
  if (keycode && SOLO_CODES.has(keycode)) return { mods, keycode, mouseButton: null, solo: true };
  if (!keycode && !mouseButton) {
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

  const cur = ev
    ? { ctrl: !!ev.ctrlKey, alt: !!ev.altKey, shift: !!ev.shiftKey, meta: !!ev.metaKey }
    : _mods;

  return need.ctrl === cur.ctrl &&
         need.alt   === cur.alt  &&
         need.shift === cur.shift &&
         need.meta  === cur.meta;
}

let _hotkeys = [];

let _chordWatchers = [];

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
  _chordWatchers = _chordWatchers.filter(w => w.id !== id);
  _chordWatchers.push({ id, need: _normalizeModRequirement(modsSet), engaged: false, onEngage, onDisengage });
}

function clearChordHotkeys() {
  _chordWatchers = [];
}

let _soloHotkeys = [];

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

function _soloKeyHeld(id) {
  const s = _soloHotkeys.find((x) => x.id === id);
  return !!(s && s.sm.down);
}

function clearSoloHotkeys() {
  for (const s of _soloHotkeys) s.sm.reset();
  _soloHotkeys = [];
}

function _maskMenuRelease(s) {
  if (process.platform !== 'win32') return;
  if (s.sm.keycode !== UiohookKey.AltRight && s.sm.keycode !== UiohookKey.MetaRight) return;
  try {
    s.sm.ignoreForeignFor(80);
    require('./winFocus').sendKey(0xE8);
  } catch { }
}

const OWN_COPY_MAX_MS = 3000;
const OWN_COPY_GRACE_MS = 250;
function _ownCopyKeys() { return [UiohookKey.C, UiohookKey.Meta, UiohookKey.Ctrl]; }

function _whileOwnCopy(work) {
  const mark = (ms) => { for (const s of _soloHotkeys) s.sm.ignoreKeysFor(_ownCopyKeys(), ms); };
  mark(OWN_COPY_MAX_MS);
  let result;
  try { result = Promise.resolve(work()); } catch (e) { mark(OWN_COPY_GRACE_MS); return Promise.reject(e); }
  return result.finally(() => mark(OWN_COPY_GRACE_MS));
}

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

let _dispatchInstalled = false;

function ensureDispatch() {
  if (_dispatchInstalled) return;
  _dispatchInstalled = true;

  require('./fnKey').onChange(({ down }) => {
    if (state.shortcutCaptureActive) return;
    for (const s of _soloHotkeys) {
      if (s.sm.keycode !== FN_CODE) continue;
      if (down) s.sm.keydown(FN_CODE, { othersHeld: _mods.ctrl || _mods.alt || _mods.shift || _mods.meta });
      else s.sm.keyup(FN_CODE);
    }
  });

  uIOhook.on('keydown', (e) => {
    updateModState(e.keycode, true);
    if (!state.shortcutCaptureActive && MODIFIER_CODES.has(e.keycode)) _maybeWarmSound(e.keycode);
    if (!state.shortcutCaptureActive) _checkChordWatchers();
    for (const s of _soloHotkeys) {
      if (state.shortcutCaptureActive) { s.sm.reset(); continue; }
      const fresh = s.sm.keydown(e.keycode, { othersHeld: e.keycode === s.sm.keycode && _othersHeldFor(e.keycode, e) });
      if (fresh) _maskMenuRelease(s);
    }

    if (state.shortcutCaptureActive) {
      if (e.keycode !== UiohookKey.Escape) return;
    }

    if (e.keycode === UiohookKey.Enter || e.keycode === UiohookKey.NumpadEnter) {
      if (state.lastDictationPaste && !_mods.ctrl && !_mods.alt && !_mods.meta && !_mods.shift
          && (Date.now() - state.lastDictationPaste.time < 120_000)) {
        console.log('[Dictionary] Enter detected — checking for corrections');
        try { require('electron').ipcMain.emit('_dict-enter-pressed'); } catch {}
      }
    }

    if ((_mods.ctrl || _mods.meta) && !state.clipboardBusy &&
        (e.keycode === UiohookKey.C || e.keycode === UiohookKey.V || e.keycode === UiohookKey.X)) {
      state.userClipboardActive = true;
      if (state._clipboardCooldownTimer) clearTimeout(state._clipboardCooldownTimer);
      state._clipboardCooldownTimer = setTimeout(() => {
        state.userClipboardActive = false;
        state._clipboardCooldownTimer = null;
      }, 1500);
    }

    if (e.keycode === UiohookKey.Escape) {
      cancelViaEscape('uiohook');
    }

    if (MODIFIER_CODES.has(e.keycode)) return;
    for (const hk of _hotkeys) {
      if (hk.parsed.mouseButton !== null) continue;
      if (hk.parsed.keycode === e.keycode && modsMatch(hk.parsed, e)) {
        if (hk.press) { _watchRelease(hk.id, hk.parsed, hk.release); hk.press(Date.now()); break; }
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
    for (const w of [..._releaseWatch.values()]) if (!w.poll && w.keycode === e.keycode) w.fire();
  });

  uIOhook.on('mousedown', (e) => {
    for (const s of _soloHotkeys) s.sm.mousedown();
    if (state.shortcutCaptureActive) return;
    for (const hk of _hotkeys) {
      if (hk.parsed.mouseButton === null) continue;
      if (hk.parsed.mouseButton === e.button && modsMatch(hk.parsed, e)) {
        if (hk.press) { hk.press(Date.now()); break; }
        const now = Date.now();
        if (now - (hk._lastFired || 0) < 300) break;
        hk._lastFired = now;
        hk.callback();
        break;
      }
    }
  });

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
      title: 'Meeting is using the mic',
      sub: 'Stop it to dictate',
    });
  } catch (e) {
    console.log('[shortcuts] could not announce the blocked mic:', e && e.message);
  }
}

function isAnyPillRecording() {
  if (state.meetingRecording) {
    _announceMicBlocked();
    return true;
  }
  if (state.stripMicRecording) return true;
  if (state.pillListening) return true;
  return !!state.floatingPillRecording;
}

function _voicePressAllowed(kind, which) {
  if (_voicePresses.allow(kind)) return true;
  console.log(`[shortcuts] ${which} hotkey: a ${kind} pressed too soon after the last — ignored`);
  return false;
}

function _pillStillAnswering(which) {
  if (!state.pillBusy) return false;
  console.log(`[shortcuts] ${which} hotkey: the pill is still answering — ignored`);
  return true;
}

function _toPill(channel, payload) {
  const w = state.miniStripWindow;
  if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
}

function sendHandsFreeStop(takeId = 0) {
  _toPill('hands-free-stop', { t0: Date.now(), takeId });
}

const _releaseWatch = new Map();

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
    } catch { w.poll = null; }
  }
  _releaseWatch.set(id, w);
}

const _voiceStarts = { command: () => false, dictation: () => false };
const _voiceShape = { command: 'accel', dictation: 'accel' };
const _voiceIds = { command: 'main', dictation: 'dictation' };
const _voiceGestures = {};
let _voiceTakeSeq = 0;
let _voiceLastStarted = 0;
let _voiceStore = null;
const VOICE_TAP_HINTS = 3;

const COMBO_WINDOW_MS = 800;
let _voiceDroppedAt = 0;

function _dropHeldSoloTakes(except) {
  let dropped = false;
  for (const [w, g] of Object.entries(_voiceGestures)) {
    if (w === except || g.phase === 'idle' || !_soloKeyHeld(_voiceIds[w])) continue;
    if (g.abandon({ maxAgeMs: COMBO_WINDOW_MS })) dropped = true;
  }
  return dropped;
}

function watchedNotRegistered(p) {
  return !!p && (p.solo || (p.keycode === null && p.mouseButton === null));
}

function _accessibilityOn() {
  try { return require('./permissionGuard').status('accessibility') === 'granted'; } catch { return true; }
}

function _voiceSeesRelease(which) {
  if (_voiceShape[which] !== 'accel' || process.platform !== 'darwin') return true;
  return _accessibilityOn();
}

function _voiceGesture(which) {
  if (_voiceGestures[which]) return _voiceGestures[which];
  _voiceGestures[which] = createVoiceGesture({
    newTakeId: () => ++_voiceTakeSeq,
    othersTake: () => {
      if (_dropHeldSoloTakes(which)) return false;
      if (Date.now() - _voiceDroppedAt < 600) return false;
      return isAnyPillRecording();
    },
    canSeeRelease: () => _voiceSeesRelease(which),
    onStart: (p) => {
      const ok = _voiceStarts[which](p) === true;
      if (ok) _voiceLastStarted = p.takeId;
      if (ok && !_voiceSeesRelease(which)) { try { require('./permissionGuard').guard('accessibility'); } catch {} }
      return ok;
    },
    onAbandon: ({ takeId }) => {
      _voiceDroppedAt = Date.now();
      _voicePresses.reset();
      console.log(`[voice] ${which}: its key was part of a shortcut, so the take is dropped`);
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
      if (state.stripRelayMode) _toPill('strip-show-processing');
    },
  });
  return _voiceGestures[which];
}

function voiceTakeEnded(takeId) {
  if (!takeId) return;
  for (const g of Object.values(_voiceGestures)) g.ended(takeId);
}

function voiceTakeSuperseded(takeId) {
  return !!takeId && takeId < _voiceLastStarted;
}

function uiohookKeyToVk(uiohookCode) {
  const map = {
    57: 0x20,
    28: 0x0D,
    1:  0x1B,
    15: 0x09,
    59: 0x70,
    60: 0x71,
    61: 0x72,
    62: 0x73,
    63: 0x74,
    64: 0x75,
    65: 0x76,
    66: 0x77,
    67: 0x78,
    68: 0x79,
    87: 0x7A,
    88: 0x7B,
    [UiohookKey.AltRight]: 0xA5,
    [UiohookKey.CtrlRight]: 0xA3,
    [UiohookKey.ShiftRight]: 0xA1,
    [UiohookKey.MetaRight]: 0x5C,
  };
  if (map[uiohookCode]) return map[uiohookCode];

  try {
    const { UiohookKey } = require('uiohook-napi');
    for (const [name, code] of Object.entries(UiohookKey)) {
      if (code === uiohookCode) {
        if (name.length === 1) return name.charCodeAt(0);
        if (name.startsWith('F') && name.length <= 3) {
          const n = parseInt(name.slice(1));
          if (n >= 1 && n <= 24) return 0x6F + n;
        }
      }
    }
  } catch {}

  return null;
}

let _escGuardArmed = false;
let _escGuardSafety = null;
let _lastEscCancel = 0;
const _escClaims = new Map();

const ESC_GUARD_MAX_MS = 10 * 60_000;

function cancelViaEscape(source) {
  const now = Date.now();
  if (now - _lastEscCancel < 250) return;
  _lastEscCancel = now;
  if (_ownEscape.take()) return;
  for (const onEscape of [..._escClaims.values()]) { try { onEscape(source); } catch {} }

  const win = state.miniStripWindow && !state.miniStripWindow.isDestroyed()
    ? state.miniStripWindow : null;
  if (win) {
    win.webContents.send('pill-cancel-via-escape');
    setDictationRecording(false);
  }
  state.activeAiStreamAborted = true;
  state.aiStreamAbortedTurn = state.pillTurnSeq;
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

function disarmEscapeGuard() {
  if (_escClaims.size) return;
  if (_escGuardSafety) { clearTimeout(_escGuardSafety); _escGuardSafety = null; }
  if (!_escGuardArmed) return;
  _escGuardArmed = false;
  try { globalShortcut.unregister('Escape'); } catch (e) { console.warn('[esc-guard] unregister threw:', e.message); }
}

function claimEscape(owner, onEscape) {
  _escClaims.set(owner, onEscape);
  return armEscapeGuard();
}

function releaseEscape(owner) {
  _escClaims.delete(owner);
  if (!_escClaims.size && !state.floatingPillRecording) disarmEscapeGuard();
}

const _ownEscape = createOwnKeys();

function _unholdEscapeKey() {
  _escGuardArmed = false;
  try { globalShortcut.unregister('Escape'); } catch (e) { console.warn('[esc-guard] unregister threw:', e.message); }
}

function _holdEscapeKeyAgain() {
  if (_escClaims.size || state.floatingPillRecording) { armEscapeGuard(); return; }
  if (_escGuardSafety) { clearTimeout(_escGuardSafety); _escGuardSafety = null; }
}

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
  _micFirst.press();
  state.miniStripWindow.webContents.send('pill-start-recording', { ...config, t0: config.t0 || Date.now() });
  setDictationRecording(true, config.mode);
  try { require('../ipc/pill').pauseMedia(config.t0); } catch {}
  _micFirst.after(() => {
    try {
      const pill = require('../ipc/pill');
      pill.captureFieldContext();
    } catch {}
  });
  return true;
}

// ── Registration ──────────────────────────────────────────────────────────────

const MAC_DEFAULT_MAIN_SHORTCUT = 'RightCommand';
const MAC_DEFAULT_DICTATION_SHORTCUT = 'Fn';
const WIN_DEFAULT_MAIN_SHORTCUT = 'RightCtrl';
const WIN_DEFAULT_DICTATION_SHORTCUT = 'RightAlt';
const WIN_ALTGR_DEFAULT_MAIN_SHORTCUT = 'Ctrl+Win';
const WIN_ALTGR_DEFAULT_DICTATION_SHORTCUT = 'RightCtrl';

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
  const rawShortcut = usableHotkey(store.get('shortcut'), 'main');

  globalShortcut.unregisterAll();
  if (_escGuardArmed) {
    _escGuardArmed = false;
    if (_escGuardSafety) { clearTimeout(_escGuardSafety); _escGuardSafety = null; }
    if (state.floatingPillRecording) armEscapeGuard();
  }

  _hotkeys = [];
  clearChordHotkeys();
  clearSoloHotkeys();
  if (_escClaims.size && !_escGuardArmed) armEscapeGuard();

  if (state.isOnboarding()) {
    if (state.registerOnboardingHotkeys) state.registerOnboardingHotkeys();
    return;
  }

  ensureDispatch();
  _voiceStore = store;

  function addHotkey(id, rawStr, parsed, callback, { press, release, spoiled } = {}) {
    if (!parsed) return null;
    const voice = typeof press === 'function';
    if (parsed.solo) {
      if (voice) registerSoloPressHotkey(id, parsed.keycode, press, release, spoiled);
      else registerSoloHotkey(id, parsed.keycode, () => 'tap', callback);
      return 'solo';
    }
    if (parsed.mouseButton === null && parsed.keycode === null) {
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
      return 'accel';
    }
    _hotkeys.push({ id, parsed, callback, press, release });
    return 'uiohook';
  }

  function addVoiceHotkey(which, id, rawStr, parsed) {
    const g = _voiceGesture(which);
    const press = (t) => { if (!state.shortcutCaptureActive) g.press(t || Date.now()); };
    const release = (t) => { if (!state.shortcutCaptureActive) g.release(t || Date.now()); };
    const spoiled = () => g.abandon({ maxAgeMs: COMBO_WINDOW_MS });
    _voiceShape[which] = addHotkey(id, rawStr, parsed, null, { press, release, spoiled }) === 'accel' ? 'accel' : 'uiohook';
  }

  const mainParsed = parseHotkeyStr(rawShortcut);
  if (mainParsed) {
    _voiceStarts.command = ({ downAt, takeId } = {}) => {
        const t0 = downAt || Date.now();
        if (_pillStillAnswering('command')) return false;
        if (state._selectionLock) return false;
        if (!_voicePressAllowed('start', 'command')) return false;

        const { guard } = require('./permissionGuard');
        if (!guard('microphone')) return false;

        if (state.pillViewMode === 'expanded') {
          if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return false;
          state.stripRelayMode = true;
          state.currentPillMode = 'command';
          state.miniStripWindow.webContents.send('strip-cmd-listening');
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
          state.pendingScreenContext = '';
          state.pendingScreenContextPromise = (state.screenContextEnabled === false ? Promise.resolve('') : _micFirst.later(() => captureScreenContextFromActiveWindow()).then((v) => v || '')).catch(() => '');
          return true;
        }

        if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return false;
        state.currentPillMode = 'command';
        const _fg = (() => { try { return process.platform === 'win32' ? require('./winFocus').captureFocus() : null; } catch { return null; } })();
        if (process.platform === 'darwin') { try { require('./focusTracker').captureLastFocusedApp(); } catch {} }
        const _fgApp = (_fg && _fg.hwnd && Array.isArray(state.recentApps))
          ? (state.recentApps.find(a => a.hwnd === _fg.hwnd)?.displayName || null) : null;
        state.cmdOriginTarget = {
          hwnd: (_fg && _fg.hwnd) || state.lastFocusedApp?.hwnd || null,
          focusedControl: (_fg && _fg.focusedControl) || state.lastFocusedApp?.focusedControl || null,
          app: _fgApp || (() => { try { return require('../ipc/pill').getFocusedAppName(); } catch { return ''; } })(),
          ts: Date.now(),
        };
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
        _micFirst.after(() => {
          try {
            expandStrip(store, { screenContext: '', mode: 'command', hidden: true });
          } catch (e) {
            console.error('[shortcuts] expandStrip error:', e.message);
          }
        });
        state.pendingScreenContext = '';
        state.pendingScreenContextPromise = (state.screenContextEnabled === false ? Promise.resolve('') : _micFirst.later(() => captureScreenContextFromActiveWindow()).then((v) => v || '')).catch(() => '');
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

        _micFirst.later(() => _whileOwnCopy(() => getSelectedText())).then(selectedText => {
          console.log(`[shortcuts] command hotkey: selectedText=${selectedText ? `"${selectedText.slice(0,40)}" (${selectedText.length})` : 'NONE'} stripExists=${!!(state.miniStripWindow && !state.miniStripWindow.isDestroyed())}`);
          if (selectedText) {
            state.pendingScreenContext = selectedText;
            state.pendingHighlightedText = selectedText;
            state.lastHighlightText = selectedText;
            state.pendingScreenContextPromise = null;
            state.lastConversation = [];
            state.lastImportedConversationMeta = null;
            if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
              console.log('[shortcuts] command hotkey: sent strip-screen-context to strip');
              state.miniStripWindow.webContents.send('strip-screen-context', selectedText);
            }
          }
        }).catch(() => {});
        return true;
    };
    addVoiceHotkey('command', 'main', rawShortcut, mainParsed);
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
    store.set('dictationShortcut', rawDict);
  }
  if (dictParsed) {
    _voiceStarts.dictation = ({ downAt, takeId } = {}) => {
        const t0 = downAt || Date.now();
        if (_pillStillAnswering('dictation')) return false;
        if (!_voicePressAllowed('start', 'dictation')) return false;
        const { guard: _guard } = require('./permissionGuard');
        if (!_guard('microphone')) return false;
        if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return false;
        const { captureLastFocusedApp } = require('./focusTracker');
        state.currentPillMode = 'dictation';
        captureLastFocusedApp();
        return triggerFloatingPill({ mode: 'dictation', voiceMode: 'hold', takeId, appName:(() => { try { return require('../ipc/pill').getFocusedAppName(); } catch { return ''; } })(), contextLabel: 'Listening\u2026', t0 });
    };
    addVoiceHotkey('dictation', 'dictation', rawDict, dictParsed);
  } else {
    console.error(`[shortcuts] Dictation hotkey registration failed even with default ${DEFAULT_DICTATION_SHORTCUT}`);
  }

  _warmMods = warmModsFor([mainParsed, dictParsed].filter((p) => p && p.mods && !p.fn).map((p) => (p.solo
    ? { ctrl: false, alt: false, shift: false, meta: false, [_modName(p.keycode)]: true }
    : _normalizeModRequirement(p.mods))));

  const stripSettings = store.get('stripSettings', {});
  const rawStrip = (stripSettings.stripHotkey || '').trim();
  const stripParsed = rawStrip ? parseHotkeyStr(rawStrip) : null;
  if (stripParsed) {
    addHotkey('strip', rawStrip, stripParsed, () => togglePill(store));
  }

  try {
    require('./fnKey').want('hotkey', [mainParsed, dictParsed, stripParsed].some((p) => !!(p && p.fn)));
  } catch (e) {
    console.warn(`[shortcuts] Fn key watch: ${e && e.message}`);
  }

  if (process.platform === 'darwin') {
    const waiting = [['Command', rawShortcut, mainParsed], ['Dictation', rawDict, dictParsed]]
      .filter(([, , p]) => watchedNotRegistered(p))
      .map(([name, raw]) => `${name} (${hotkeyLabel(raw)})`);
    if (waiting.length && !_accessibilityOn()) {
      console.log(`[shortcuts] ${waiting.join(' and ')} wait for Accessibility: off, so they cannot fire yet`);
    }
  }

  try { if (state.registerQuickDotShortcuts) state.registerQuickDotShortcuts(); } catch {}
}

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

function accelKeyToUiohookCode(keyName) {
  return KEY_NAME_TO_CODE[keyName?.toLowerCase()] ?? null;
}

function _canonicalHotkey(str) {
  const parsed = parseHotkeyStr(normalizeShortcutTypo(str || ''));
  if (!parsed) return null;
  const need = _normalizeModRequirement(parsed.mods);
  const mods = ['ctrl', 'alt', 'shift', 'meta'].filter(k => need[k]);
  const key = parsed.mouseButton !== null ? `mouse${parsed.mouseButton}` : `k${parsed.keycode}`;
  return mods.sort().join('+') + '+' + key;
}

const CHORD_CAPABLE_TARGETS = new Set(['main', 'dict']);
const SOLO_CAPABLE_TARGETS = new Set(['main', 'dict', 'strip']);

function _soloKeysSentence() {
  return process.platform === 'darwin'
    ? 'Right Option, Right Command, Right Control or Right Shift'
    : 'Right Alt, Right Ctrl or Right Shift';
}

function validateHotkey(store, targetId, candidateStr) {
  const canon = _canonicalHotkey(candidateStr);
  if (!canon) return { ok: false, message: 'That key combination isn’t recognized.' };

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

  if (_preParsed && _preParsed.solo) {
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

  const parsed = parseHotkeyStr(normalizeShortcutTypo(candidateStr));
  if (parsed && parsed.mouseButton === null && !_isChordOnly && !parsed.solo) {
    const accel = toElectronAccelerator(candidateStr);
    const ownCurrent = slots[targetId] ? _canonicalHotkey(slots[targetId].value) : null;
    if (accel && ownCurrent !== canon) {
      let free = false;
      try { free = globalShortcut.register(accel, () => {}); } catch { }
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
