import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

describe('Trigger shortcut: a recorded shortcut is saved', () => {
  let inp, changes;
  beforeAll(async () => {
    document.body.innerHTML = '<input type="text" id="setStripHotkey" readonly>';
    window.stripAPI = {
      requestFocus() {}, releaseFocus() {}, beginShortcutCapture() {}, endShortcutCapture() {},
      onShortcutMouseCapture() {},
    };
    await import('../../strip/hotkey-capture.js');
    inp = document.getElementById('setStripHotkey');
    changes = [];
    inp.addEventListener('change', () => changes.push(inp.value));
  });

  const record = (init) => {
    inp.focus();
    inp.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    if (document.activeElement === inp) inp.blur();
  };

  it('pressing a combination fires change with it', () => {
    record({ code: 'KeyK', key: 'k', metaKey: true, shiftKey: true });
    expect(inp.value).toBe('Shift+Command+K');
    expect(changes.at(-1)).toBe('Shift+Command+K');
  });

  it('clicking away without pressing anything keeps the old shortcut and saves nothing', () => {
    const n = changes.length;
    inp.focus();
    inp.blur();
    expect(inp.value).toBe('Shift+Command+K');
    expect(changes.length).toBe(n);
  });

  it('Escape cancels; Backspace clears on purpose', () => {
    const n = changes.length;
    record({ code: 'Escape', key: 'Escape' });
    expect(inp.value).toBe('Shift+Command+K');
    expect(changes.length).toBe(n);
    record({ code: 'Backspace', key: 'Backspace' });
    expect(inp.value).toBe('');
    expect(changes.at(-1)).toBe('');
  });
});

describe('the other rows read and write what main actually uses', () => {
  it('Start at login uses launchAtLogin, the key main reads and writes', () => {
    const P = read('src/strip/settings-panel.js');
    expect(P).not.toMatch(/s\.startAtLogin|\{ startAtLogin:/);
    expect(P).toMatch(/s\.launchAtLogin === true/);
    expect(P).toMatch(/saveSettings\(\{ launchAtLogin: enabled \}\)/);
    expect(read('ipc/settings.js')).toMatch(/if \(settings\.launchAtLogin !== undefined && app\.isPackaged\)/);
  });

  it('QuickDot reports ON unless explicitly off, matching how QuickDot decides', () => {
    expect(read('ipc/settings.js')).toMatch(/magicDotEnabled: require\('\.\.\/lib\/companyPolicy'\)\.isOn\('magicDot'\),/);
    expect(read('ipc/magicDot.js')).toMatch(/if \(!_policy\.isOn\('magicDot'\)\) return;/);
    expect(read('lib/companyPolicy.js')).toMatch(/return \{ on: _get\(SETTING\[key\], true\) !== false, locked: false, choice: null, mine: false \};/);
  });

  it('Auto replace pastes a voice command\'s answer over the selected text it was run on', () => {
    expect(read('ipc/pill.js')).toMatch(/shouldPaste = !!event\.paste \|\| \(!!hlText && store\.get\('stripSettings', \{\}\)\.autoReplace === true\);/);
  });

  it('every AI Model option is a model the server knows', () => {
    const html = read('mini-strip.html');
    const sel = html.slice(html.indexOf('id="setPreferredModel"'), html.indexOf('</select>', html.indexOf('id="setPreferredModel"')));
    const values = [...sel.matchAll(/value="([^"]+)"/g)].map((m) => m[1]).filter((v) => v !== 'auto');
    const table = readFileSync(path.join(D, '..', 'server', 'modelTable.js'), 'utf8');
    const keys = table.slice(table.indexOf('const KEYS'), table.indexOf('const WEB'));
    expect(keys.length).toBeGreaterThan(0);
    for (const v of values) expect(keys, v).toMatch(new RegExp(`key: '${v.replace(/[.-]/g, '\\$&')}'`));
  });
});
