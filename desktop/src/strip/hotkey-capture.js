/* ══ HOTKEY CAPTURE ══ */
import { soloTokenForCode, isLeftModifierCode, soloKeysSentence } from '../shared/solo-keys.js';

const _SC_CODE_MAP = (() => {
  const m = {
    Space:'Space', Enter:'Enter', Escape:'Escape', Tab:'Tab',
    Backspace:'Backspace', Delete:'Delete', Insert:'Insert',
    Home:'Home', End:'End', PageUp:'PageUp', PageDown:'PageDown',
    ArrowUp:'ArrowUp', ArrowDown:'ArrowDown', ArrowLeft:'ArrowLeft', ArrowRight:'ArrowRight',
    CapsLock:'CapsLock', PrintScreen:'PrintScreen', ScrollLock:'ScrollLock', NumLock:'NumLock',
    Backquote:'`', Minus:'-', Equal:'=',
    BracketLeft:'[', BracketRight:']', Backslash:'\\',
    Semicolon:';', Quote:"'", Comma:',', Period:'.', Slash:'/',
    NumpadMultiply:'NumpadMultiply', NumpadAdd:'NumpadAdd',
    NumpadSubtract:'NumpadSubtract', NumpadDecimal:'NumpadDecimal',
    NumpadDivide:'NumpadDivide', NumpadEnter:'NumpadEnter',
  };
  for(const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') m['Key'+c] = c;
  for(const c of '0123456789') m['Digit'+c] = c;
  for(let i=0;i<=9;i++) m['Numpad'+i]='Numpad'+i;
  for(let i=1;i<=24;i++) m['F'+i]='F'+i;
  return m;
})();
const _MOUSE_LABELS = {1:'LClick',2:'RClick',3:'Middle',4:'Mouse 4',5:'Mouse 5',6:'Mouse 6',7:'Mouse 7'};
const _MOD_CODES = new Set(['ControlLeft','ControlRight','ShiftLeft','ShiftRight','AltLeft','AltRight','MetaLeft','MetaRight']);

// `solo`: this hotkey may be one right-side modifier on its own (lib/soloKey.js),
// recorded when it is pressed and let go with nothing else held.
function setupHotkeyCapture(inp, { solo = false } = {}) {
  let _captureMouse = false;
  const _isMac = window.stripAPI?.platform === 'darwin';
  const _held = new Set();
  let _soloCandidate = null;

  inp.addEventListener('focus', () => { _captureMouse = true; _held.clear(); _soloCandidate = null; });
  inp.addEventListener('blur',  () => { _captureMouse = false; });

  inp.addEventListener('keyup', e => {
    const wasAlone = _soloCandidate && e.code === _soloCandidate;
    _held.delete(e.code);
    if (!solo || !wasAlone || _held.size) return;
    _soloCandidate = null;
    const token = soloTokenForCode(e.code, _isMac);
    if (token) { inp.value = token; inp.blur(); return; }
    if (isLeftModifierCode(e.code)) { inp.title = soloKeysSentence(_isMac); inp.placeholder = 'Use the right-side key'; }
  });

  inp.addEventListener('keydown', e => {
    e.preventDefault();
    if (!e.repeat) {
      _held.add(e.code);
      _soloCandidate = _MOD_CODES.has(e.code) && _held.size === 1 ? e.code : null;
    }
    if (e.code === 'Escape') { inp.value = ''; inp.blur(); return; }
    // Backspace/Delete alone CLEARS the shortcut (Escape only cancels).
    if ((e.code === 'Backspace' || e.code === 'Delete') && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      inp.value = ''; inp.dataset.cleared = '1'; inp.blur(); return;
    }
    if (_MOD_CODES.has(e.code)) return;
    const parts = [];
    if (e.ctrlKey)  parts.push('Ctrl');
    if (e.altKey)   parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey)  parts.push('Command');
    const key = _SC_CODE_MAP[e.code] || e.key || e.code;
    parts.push(key);
    inp.value = parts.join('+');
    inp.blur();
  });

  window.stripAPI.onShortcutMouseCapture(({ button }) => {
    if (!_captureMouse) return;
    if (button <= 3) return;
    inp.value = 'Mouse' + button;
    inp.blur();
  });

  // The Fn (🌐) key, a Mac's: no page sees it, so main watches it while a
  // shortcut is recorded (lib/fnKey.js). Pressed and let go alone it is
  // recorded as "Fn"; with another key it is the keyboard's own (Fn+Delete).
  let _fnAlone = false;
  inp.addEventListener('keydown', () => { _fnAlone = false; }, true);
  try {
    window.stripAPI.onShortcutFnCapture?.(({ down } = {}) => {
      if (!_captureMouse || !solo) return;
      if (down) { _fnAlone = _held.size === 0; return; }
      if (!_fnAlone) return;
      _fnAlone = false;
      inp.value = 'Fn';
      inp.blur();
    });
  } catch { /* an older preload */ }
}

// Strip hotkey capture
//
// SAVING IT. The recorder writes `inp.value` from script, and a script write
// never fires `change`, so the settings panel's change listener (the only
// thing that saves) never ran: a recorded shortcut showed in the box and was
// gone on the next open. The blur below dispatches `change` itself when the
// value really changed. Clicking away or Escape restores the previous one
// instead of saving an empty box; Backspace/Delete clears it on purpose.
(function() {
  const inp = document.getElementById('setStripHotkey');
  if (!inp) return;
  let _before = '';

  inp.addEventListener('focus', () => {
    _before = inp.value;
    delete inp.dataset.cleared;
    inp.value = '';
    inp.placeholder = 'Press keys…';
    inp.style.borderColor = 'var(--ac, #7b6ef6)';
    try { window.stripAPI.requestFocus(); } catch {}
    try { window.stripAPI.beginShortcutCapture(); } catch {}
  });

  inp.addEventListener('blur', () => {
    const cleared = inp.dataset.cleared === '1';
    delete inp.dataset.cleared;
    if (!inp.value && !cleared) inp.value = _before;   // nothing pressed: keep the old one
    inp.placeholder = inp.value ? '' : 'Click to record…';
    inp.style.borderColor = '';
    try { window.stripAPI.releaseFocus(); } catch {}
    try { window.stripAPI.endShortcutCapture(); } catch {}
    if (inp.value !== _before) inp.dispatchEvent(new Event('change'));
  });

  setupHotkeyCapture(inp, { solo: true });
})();

// Mode hotkey capture
(function() {
  const inp = document.getElementById('setModeHotkey');
  if (!inp) return;
  inp.addEventListener('focus', () => {
    inp.value = ''; inp.placeholder = 'Press keys…';
    inp.style.borderColor = 'var(--ac, #7b6ef6)';
    try { window.stripAPI.requestFocus(); } catch {}
    try { window.stripAPI.beginShortcutCapture(); } catch {}
  });
  inp.addEventListener('blur', () => {
    inp.placeholder = inp.value ? '' : 'Click to record…';
    inp.style.borderColor = '';
    try { window.stripAPI.releaseFocus(); } catch {}
    try { window.stripAPI.endShortcutCapture(); } catch {}
  });
  setupHotkeyCapture(inp);
})();
