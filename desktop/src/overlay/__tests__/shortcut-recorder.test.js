import { describe, it, expect } from 'vitest';

// Reimplementation of SC_CODE_MAP and fmtParts for unit testing
const SC_CODE_MAP = (() => {
  const m = {
    Space: 'Space', Enter: 'Enter', Escape: 'Escape', Tab: 'Tab',
    Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
    CapsLock: 'CapsLock',
    Backquote: '`', Minus: '-', Equal: '=',
    BracketLeft: '[', BracketRight: ']', Backslash: '\\',
    Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
  };
  for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') m['Key' + c] = c;
  for (const c of '0123456789') m['Digit' + c] = c;
  for (let i = 1; i <= 24; i++) m['F' + i] = 'F' + i;
  return m;
})();

function fmtParts(parts) {
  return parts.join('+');
}

// 'Command' is Mac-only in Electron's accelerator syntax; on Windows/Linux it
// registers with NO modifier at all rather than failing loudly (Electron
// treats it there as a harmless no-op token). 'Meta' is Electron's real
// cross-platform token for this key (Cmd on macOS, the Windows key
// elsewhere) — see shortcut-recorder.js's own Meta capture for the fix this
// mirrors.
function buildShortcutString(ctrlKey, altKey, shiftKey, metaKey, code, key, isMac) {
  const MOD_CODES = new Set(['ControlLeft','ControlRight','ShiftLeft','ShiftRight','AltLeft','AltRight','MetaLeft','MetaRight']);
  if (MOD_CODES.has(code)) return null; // modifier-only, not a complete shortcut
  const parts = [];
  if (ctrlKey)  parts.push('Ctrl');
  if (altKey)   parts.push('Alt');
  if (shiftKey) parts.push('Shift');
  if (metaKey)  parts.push(isMac ? 'Command' : 'Meta');
  const keyLabel = SC_CODE_MAP[code] || key || code;
  parts.push(keyLabel);
  return fmtParts(parts);
}

describe('SC_CODE_MAP', () => {
  it('maps letter key codes to uppercase letters', () => {
    expect(SC_CODE_MAP['KeyA']).toBe('A');
    expect(SC_CODE_MAP['KeyZ']).toBe('Z');
  });

  it('maps digit key codes to digit characters', () => {
    expect(SC_CODE_MAP['Digit0']).toBe('0');
    expect(SC_CODE_MAP['Digit9']).toBe('9');
  });

  it('maps special keys', () => {
    expect(SC_CODE_MAP['Space']).toBe('Space');
    expect(SC_CODE_MAP['Enter']).toBe('Enter');
    expect(SC_CODE_MAP['Escape']).toBe('Escape');
    expect(SC_CODE_MAP['Backquote']).toBe('`');
  });

  it('maps function keys', () => {
    expect(SC_CODE_MAP['F1']).toBe('F1');
    expect(SC_CODE_MAP['F12']).toBe('F12');
    expect(SC_CODE_MAP['F24']).toBe('F24');
  });

  it('maps navigation keys', () => {
    expect(SC_CODE_MAP['ArrowUp']).toBe('ArrowUp');
    expect(SC_CODE_MAP['Home']).toBe('Home');
    expect(SC_CODE_MAP['PageDown']).toBe('PageDown');
  });
});

describe('fmtParts', () => {
  it('joins parts with plus sign', () => {
    expect(fmtParts(['Ctrl', 'Shift', 'A'])).toBe('Ctrl+Shift+A');
  });

  it('handles single key', () => {
    expect(fmtParts(['F5'])).toBe('F5');
  });

  it('handles empty array', () => {
    expect(fmtParts([])).toBe('');
  });
});

describe('buildShortcutString', () => {
  it('builds Ctrl+Shift+A', () => {
    expect(buildShortcutString(true, false, true, false, 'KeyA', 'A')).toBe('Ctrl+Shift+A');
  });

  it('builds Ctrl+`', () => {
    expect(buildShortcutString(true, false, false, false, 'Backquote', '`')).toBe('Ctrl+`');
  });

  it('returns null for modifier-only key', () => {
    expect(buildShortcutString(true, false, false, false, 'ControlLeft', 'Control')).toBeNull();
  });

  it('builds Alt+F4', () => {
    expect(buildShortcutString(false, true, false, false, 'F4', 'F4')).toBe('Alt+F4');
  });

  it('the Meta/Windows key stores "Command" on macOS but "Meta" everywhere else', () => {
    expect(buildShortcutString(false, false, false, true, 'KeyS', 'S', true)).toBe('Command+S');
    expect(buildShortcutString(false, false, false, true, 'KeyS', 'S', false)).toBe('Meta+S');
  });
});
