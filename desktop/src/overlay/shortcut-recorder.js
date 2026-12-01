/* ══ SHORTCUT RECORDER ══
   Supports ANY keyboard key + mouse buttons (side buttons, etc.)
   Uses event.code (physical key) for keyboard — covers ~, `, [, ], ; etc.
   Uses mousedown for mouse buttons (1-7).
   Storage format: "Ctrl+Shift+`"  or  "Mouse4"  or  "Alt+Mouse5"
══ */
import { State } from './state.js';
import { $ } from './utils.js';
import { autoSaveSettings } from './settings.js';
import { SOLO_KEYS, soloTokenForCode, isLeftModifierCode, soloLabelForToken, soloKeysSentence } from '../shared/solo-keys.js';

// Map DOM event.code → the storage key name used in parseHotkeyStr
export const SC_CODE_MAP = {
  Space: 'Space', Enter: 'Enter', Escape: 'Escape', Tab: 'Tab',
  Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
  CapsLock: 'CapsLock', PrintScreen: 'PrintScreen', ScrollLock: 'ScrollLock', NumLock: 'NumLock',
  Backquote: '`', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
  NumpadMultiply: 'NumpadMultiply', NumpadAdd: 'NumpadAdd',
  NumpadSubtract: 'NumpadSubtract', NumpadDecimal: 'NumpadDecimal',
  NumpadDivide: 'NumpadDivide', NumpadEnter: 'NumpadEnter',
};
// Add Key{A-Z} → letter
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') SC_CODE_MAP['Key' + c] = c;
// Add Digit{0-9} → digit
for (const c of '0123456789') SC_CODE_MAP['Digit' + c] = c;
// Add Numpad{0-9}
for (let i = 0; i <= 9; i++) SC_CODE_MAP['Numpad' + i] = 'Numpad' + i;
// Add F1–F24
for (let i = 1; i <= 24; i++) SC_CODE_MAP['F' + i] = 'F' + i;

const SC_MOUSE_LABELS = { 1: 'LClick', 2: 'RClick', 3: 'Middle', 4: 'Mouse 4', 5: 'Mouse 5', 6: 'Mouse 6', 7: 'Mouse 7' };

const _isMac = window.electronAPI?.platform === 'darwin';

// The recognized modifier names this recorder ever stores. 'Command' is the
// Mac-only Electron accelerator token, used only on macOS (see the Meta
// capture below); 'Meta' is Electron's actual cross-platform modifier (Cmd on
// macOS, the Windows key elsewhere) and is what Windows/Linux store instead —
// both are listed here so a modifier held on EITHER platform is recognized
// as a modifier, not mistaken for "the key" once a real key follows it.
const MOD_NAMES = ['Ctrl', 'Shift', 'Alt', 'Command', 'Meta'];

export function fmtParts() {
  const mods = MOD_NAMES, m = [], k = [];
  State.shortcutParts.forEach(p => { if (mods.includes(p)) m.push(p); else k.push(p); });
  return m.concat(k).join(' + ');
}

// Display-only formatting for the live recorder UI. fmtParts() above stays
// the raw, UNTRANSLATED source of the canonical string that actually gets
// saved and registered — 'Meta' must reach that as literally "Meta" (see the
// capture comment above). But showing that same raw token to a user reads as
// meaningless jargon ("hold Ctrl + Meta"?) — a Windows/Linux user's own
// modifier key is Windows, not Meta. 'Command' needs no translation; it only
// ever appears when captured on macOS, where the word is already familiar.
function fmtPartsDisplay() {
  const mods = MOD_NAMES, m = [], k = [];
  State.shortcutParts.forEach(p => { if (mods.includes(p)) m.push(p); else k.push(p); });
  return m.concat(k).map(p => soloLabelForToken(p, _isMac) || (p === 'Meta' ? 'Win' : p)).join(' + ');
}

export function openSCModal(t, lbl, cur) {
  State.shortcutTarget = t; State.isRecordingShortcut = true; State.shortcutParts = new Set();
  if (cur) cur.split('+').map(s => s.trim()).filter(Boolean).forEach(p => State.shortcutParts.add(p));
  $('scModalTitle').textContent = 'Record: ' + lbl;
  $('scDisplay').textContent = fmtPartsDisplay() || 'Press any key or mouse button…';
  if ($('scWarning')) $('scWarning').style.display = 'none';
  $('scModal').style.display = 'flex';
  // Blur the app behind the modal — matches the QuickDot/Dictionary/Snippets create dialogs.
  document.querySelector('.main')?.classList.add('qd-blurred');
  document.querySelector('.sidebar')?.classList.add('qd-blurred');
  try { window.electronAPI.beginShortcutCapture(); } catch {}
}

// Bare keys that are SAFE to bind without a modifier: they don't produce
// characters and are rarely used by other software, so swallowing them
// system-wide doesn't break typing (this is how Wispr-style single-key
// triggers work). Everything else bare — letters, digits, Space, navigation
// keys — would hijack normal typing and stays blocked.
const SAFE_BARE_KEYS = new Set([
  'PrintScreen', 'ScrollLock', 'Pause', 'Insert',
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  // A right-side modifier on its own (lib/soloKey.js): types nothing, and
  // fires only when used alone.
  ...SOLO_KEYS.flatMap((k) => [k.mac, k.win]),
  // The Fn (🌐) key on a Mac (lib/fnKey.js): types nothing either.
  'Fn',
]);

function isBareKey() {
  const mods = new Set(MOD_NAMES);
  const parts = [...State.shortcutParts];
  const hasModifier = parts.some(p => mods.has(p));
  const hasMouse = parts.some(p => p.startsWith('Mouse'));
  if (State.shortcutParts.size === 0 || hasModifier || hasMouse) return false;
  // A single non-typing key (F8, Insert, …) is a legitimate binding.
  return !parts.every(p => SAFE_BARE_KEYS.has(p));
}

function updateSCWarning() {
  const w = $('scWarning');
  if (!w) return;
  // Remember the original (bare-key) warning copy so conflict messages don't
  // permanently overwrite it.
  if (w.dataset.orig === undefined) w.dataset.orig = w.textContent;
  if (isBareKey()) { w.textContent = w.dataset.orig; w.style.display = ''; }
  else w.style.display = 'none';
}

function showSCConflict(message) {
  const w = $('scWarning');
  if (!w) return;
  if (w.dataset.orig === undefined) w.dataset.orig = w.textContent;
  w.textContent = message;
  w.style.display = '';
}

export async function closeSCModal(save) {
  if (save && isBareKey()) {
    updateSCWarning();
    return;
  }
  // Pre-save conflict check: duplicates of another QuickMind hotkey, or a
  // combo already registered OS-wide. On conflict the modal stays open with
  // the reason shown, so a broken binding can never be saved.
  if (save && State.shortcutParts.size > 0) {
    const v = fmtParts().replace(/ \+ /g, '+');
    try {
      const res = await window.electronAPI.validateShortcut(State.shortcutTarget, v);
      if (res && res.ok === false) { showSCConflict(res.message || 'That combination is unavailable.'); return; }
    } catch { /* validation unavailable — allow the save */ }
  }
  $('scModal').style.display = 'none';
  document.querySelector('.main')?.classList.remove('qd-blurred');
  document.querySelector('.sidebar')?.classList.remove('qd-blurred');
  if (save) {
    const v = fmtParts().replace(/ \+ /g, '+');
    if (State.shortcutTarget === 'main') { $('setShortcut').value = v; try { $('qmSetShortcut').value = v; } catch {} }
    else if (State.shortcutTarget === 'dict') { $('setDictation').value = v; try { $('qmSetDictation').value = v; } catch {} }
    else if (State.shortcutTarget === 'strip') { $('setStripToggle').value = v; try { $('qmSetStripToggle').value = v; } catch {} }
    else if (State.shortcutTarget === 'preset') {
      // Update preset shortcut via the quickdot module's callback
      if (typeof window._qm_updatePresetShortcut === 'function') window._qm_updatePresetShortcut(v);
    }
    if (State.shortcutTarget !== 'preset') autoSaveSettings();
  }
  State.isRecordingShortcut = false; State.shortcutTarget = null; State.shortcutParts = new Set();
  try { window.electronAPI.endShortcutCapture(); } catch {}
}

// Expose for QuickDot preset shortcut editing
window._qm_openSCModal = openSCModal;

$('setShortcut').addEventListener('click', () => openSCModal('main', 'Global Shortcut', $('setShortcut').value));
$('setDictation').addEventListener('click', () => openSCModal('dict', 'Dictation Shortcut', $('setDictation').value));
$('setStripToggle').addEventListener('click', () => openSCModal('strip', 'Strip Toggle', $('setStripToggle').value));

// New settings UI shortcut inputs
try { $('qmSetShortcut').addEventListener('click', () => openSCModal('main', 'Global Shortcut', $('qmSetShortcut').value)); } catch {}
try { $('qmSetDictation').addEventListener('click', () => openSCModal('dict', 'Dictation Shortcut', $('qmSetDictation').value)); } catch {}
try { $('qmSetStripToggle').addEventListener('click', () => openSCModal('strip', 'Strip Toggle', $('qmSetStripToggle').value)); } catch {}
$('scCancel').addEventListener('click', () => closeSCModal(false));
$('scSave').addEventListener('click', () => closeSCModal(true));
$('scClear').addEventListener('click', () => { State.shortcutParts = new Set(); $('scDisplay').textContent = 'Press any key or mouse button…'; if ($('scWarning')) $('scWarning').style.display = 'none'; });

// ONE KEY ON ITS OWN: a modifier pressed and let go with nothing else held is
// a solo key when it is a right-side one ("RightOption"), and is explained
// when it is a left one (they are in every everyday shortcut). Known only at
// the release, so the keys held right now are tracked.
const _held = new Set();
let _soloCandidate = null;

window.addEventListener('keyup', e => {
  const wasAlone = _soloCandidate && e.code === _soloCandidate;
  _held.delete(e.code);
  if (!State.isRecordingShortcut || !wasAlone || _held.size) return;
  _soloCandidate = null;
  const token = soloTokenForCode(e.code, _isMac);
  if (token) {
    State.shortcutParts = new Set([token]);
    $('scDisplay').textContent = fmtPartsDisplay();
    updateSCWarning();
  } else if (isLeftModifierCode(e.code)) {
    showSCConflict(soloKeysSentence(_isMac));
  }
});

// THE FN (🌐) KEY, on a Mac. No page sees it, so main watches it while a
// shortcut is recorded (lib/fnKey.js) and says when it goes down and comes up.
// Pressed and let go with nothing else, it is recorded as "Fn"; with another
// key it is the keyboard's own layer (Fn+Delete), and nothing is recorded.
let _fnAlone = false;
try {
  window.electronAPI.onShortcutFnCapture?.(({ down } = {}) => {
    if (!State.isRecordingShortcut) return;
    if (down) { _fnAlone = _held.size === 0; return; }
    if (!_fnAlone) return;
    _fnAlone = false;
    _soloCandidate = null;
    State.shortcutParts = new Set(['Fn']);
    $('scDisplay').textContent = fmtPartsDisplay();
    updateSCWarning();
  });
} catch { /* an older preload */ }

// Keyboard capture — uses event.code for physical key position
window.addEventListener('keydown', e => {
  if (!State.isRecordingShortcut) return;
  e.preventDefault();
  _fnAlone = false;   // Fn with another key is not Fn alone
  if (!e.repeat) _held.add(e.code);
  if (e.code === 'Escape') { closeSCModal(false); return; }
  if (e.code === 'Enter') { closeSCModal(true); return; }
  if (e.code === 'Backspace' && !e.ctrlKey && !e.altKey && !e.metaKey) {
    State.shortcutParts = new Set(); $('scDisplay').textContent = 'Press any key or mouse button…'; return;
  }
  const isModCode = ['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'].includes(e.code);
  // A modifier with nothing else held may turn out to be a solo key (keyup).
  if (!e.repeat) _soloCandidate = isModCode && _held.size === 1 ? e.code : null;

  if (isModCode) {
    let modName;
    if (e.code.startsWith('Control')) modName = 'Ctrl';
    else if (e.code.startsWith('Shift')) modName = 'Shift';
    else if (e.code.startsWith('Alt')) modName = 'Alt';
    // 'Command' is Mac-only in Electron's accelerator syntax — storing it on
    // Windows/Linux silently registers with NO modifier at all (Electron
    // accepts "Command" there as a harmless no-op token rather than
    // rejecting it, so this failed completely silently). 'Meta' is
    // Electron's real cross-platform token for this key.
    else if (e.code.startsWith('Meta')) modName = _isMac ? 'Command' : 'Meta';
    // Any number of modifiers may combine (Ctrl+Alt+Shift+Meta+key) — the
    // old 2-part cap made combos like Ctrl+Shift+Space impossible to record.
    if (modName) State.shortcutParts.add(modName);
  } else {
    // Exactly one non-modifier key — a new key replaces the previous one.
    const keyName = SC_CODE_MAP[e.code] || e.code;
    const mods = new Set(MOD_NAMES);
    State.shortcutParts.forEach(p => { if (!mods.has(p)) State.shortcutParts.delete(p); });
    State.shortcutParts.add(keyName);
  }
  $('scDisplay').textContent = fmtPartsDisplay() || 'Press any key or mouse button…';
  updateSCWarning();
});

// Mouse button capture — forwarded from main process via uiohook (bypasses Chromium interception)
window.electronAPI.onShortcutMouseCapture(({ button }) => {
  if (!State.isRecordingShortcut) return;
  if (button <= 3) return;
  _soloCandidate = null;   // Alt+Mouse4 is a combination, not a solo Alt
  const mods = new Set(MOD_NAMES);
  State.shortcutParts.forEach(p => { if (!mods.has(p)) State.shortcutParts.delete(p); });
  State.shortcutParts.add('Mouse' + button); // combines with any modifiers held
  $('scDisplay').textContent = fmtPartsDisplay() || 'Press any key or mouse button…';
});
