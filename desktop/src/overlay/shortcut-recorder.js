import { State } from './state.js';
import { $ } from './utils.js';
import { autoSaveSettings } from './settings.js';
import { SOLO_KEYS, soloTokenForCode, isLeftModifierCode, soloLabelForToken, soloKeysSentence } from '../shared/solo-keys.js';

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
for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') SC_CODE_MAP['Key' + c] = c;
for (const c of '0123456789') SC_CODE_MAP['Digit' + c] = c;
for (let i = 0; i <= 9; i++) SC_CODE_MAP['Numpad' + i] = 'Numpad' + i;
for (let i = 1; i <= 24; i++) SC_CODE_MAP['F' + i] = 'F' + i;

const SC_MOUSE_LABELS = { 1: 'LClick', 2: 'RClick', 3: 'Middle', 4: 'Mouse 4', 5: 'Mouse 5', 6: 'Mouse 6', 7: 'Mouse 7' };

const _isMac = window.electronAPI?.platform === 'darwin';

const MOD_NAMES = ['Ctrl', 'Shift', 'Alt', 'Command', 'Meta'];

export function fmtParts() {
  const mods = MOD_NAMES, m = [], k = [];
  State.shortcutParts.forEach(p => { if (mods.includes(p)) m.push(p); else k.push(p); });
  return m.concat(k).join(' + ');
}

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
  document.querySelector('.main')?.classList.add('qd-blurred');
  document.querySelector('.sidebar')?.classList.add('qd-blurred');
  try { window.electronAPI.beginShortcutCapture(); } catch {}
}

const SAFE_BARE_KEYS = new Set([
  'PrintScreen', 'ScrollLock', 'Pause', 'Insert',
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  ...SOLO_KEYS.flatMap((k) => [k.mac, k.win]),
  'Fn',
]);

function isBareKey() {
  const mods = new Set(MOD_NAMES);
  const parts = [...State.shortcutParts];
  const hasModifier = parts.some(p => mods.has(p));
  const hasMouse = parts.some(p => p.startsWith('Mouse'));
  if (State.shortcutParts.size === 0 || hasModifier || hasMouse) return false;
  return !parts.every(p => SAFE_BARE_KEYS.has(p));
}

function updateSCWarning() {
  const w = $('scWarning');
  if (!w) return;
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
  if (save && State.shortcutParts.size > 0) {
    const v = fmtParts().replace(/ \+ /g, '+');
    try {
      const res = await window.electronAPI.validateShortcut(State.shortcutTarget, v);
      if (res && res.ok === false) { showSCConflict(res.message || 'That combination is unavailable.'); return; }
    } catch { }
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
      if (typeof window._qm_updatePresetShortcut === 'function') window._qm_updatePresetShortcut(v);
    }
    if (State.shortcutTarget !== 'preset') autoSaveSettings();
  }
  State.isRecordingShortcut = false; State.shortcutTarget = null; State.shortcutParts = new Set();
  try { window.electronAPI.endShortcutCapture(); } catch {}
}

window._qm_openSCModal = openSCModal;

$('setShortcut').addEventListener('click', () => openSCModal('main', 'Global Shortcut', $('setShortcut').value));
$('setDictation').addEventListener('click', () => openSCModal('dict', 'Dictation Shortcut', $('setDictation').value));
$('setStripToggle').addEventListener('click', () => openSCModal('strip', 'Strip Toggle', $('setStripToggle').value));

try { $('qmSetShortcut').addEventListener('click', () => openSCModal('main', 'Global Shortcut', $('qmSetShortcut').value)); } catch {}
try { $('qmSetDictation').addEventListener('click', () => openSCModal('dict', 'Dictation Shortcut', $('qmSetDictation').value)); } catch {}
try { $('qmSetStripToggle').addEventListener('click', () => openSCModal('strip', 'Strip Toggle', $('qmSetStripToggle').value)); } catch {}
$('scCancel').addEventListener('click', () => closeSCModal(false));
$('scSave').addEventListener('click', () => closeSCModal(true));
$('scClear').addEventListener('click', () => { State.shortcutParts = new Set(); $('scDisplay').textContent = 'Press any key or mouse button…'; if ($('scWarning')) $('scWarning').style.display = 'none'; });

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
} catch { }

window.addEventListener('keydown', e => {
  if (!State.isRecordingShortcut) return;
  e.preventDefault();
  _fnAlone = false;
  if (!e.repeat) _held.add(e.code);
  if (e.code === 'Escape') { closeSCModal(false); return; }
  if (e.code === 'Enter') { closeSCModal(true); return; }
  if (e.code === 'Backspace' && !e.ctrlKey && !e.altKey && !e.metaKey) {
    State.shortcutParts = new Set(); $('scDisplay').textContent = 'Press any key or mouse button…'; return;
  }
  const isModCode = ['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'].includes(e.code);
  if (!e.repeat) _soloCandidate = isModCode && _held.size === 1 ? e.code : null;

  if (isModCode) {
    let modName;
    if (e.code.startsWith('Control')) modName = 'Ctrl';
    else if (e.code.startsWith('Shift')) modName = 'Shift';
    else if (e.code.startsWith('Alt')) modName = 'Alt';
    else if (e.code.startsWith('Meta')) modName = _isMac ? 'Command' : 'Meta';
    if (modName) State.shortcutParts.add(modName);
  } else {
    const keyName = SC_CODE_MAP[e.code] || e.code;
    const mods = new Set(MOD_NAMES);
    State.shortcutParts.forEach(p => { if (!mods.has(p)) State.shortcutParts.delete(p); });
    State.shortcutParts.add(keyName);
  }
  $('scDisplay').textContent = fmtPartsDisplay() || 'Press any key or mouse button…';
  updateSCWarning();
});

window.electronAPI.onShortcutMouseCapture(({ button }) => {
  if (!State.isRecordingShortcut) return;
  if (button <= 3) return;
  _soloCandidate = null;
  const mods = new Set(MOD_NAMES);
  State.shortcutParts.forEach(p => { if (!mods.has(p)) State.shortcutParts.delete(p); });
  State.shortcutParts.add('Mouse' + button);
  $('scDisplay').textContent = fmtPartsDisplay() || 'Press any key or mouse button…';
});
