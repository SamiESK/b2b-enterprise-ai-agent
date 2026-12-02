import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const MD = readFileSync(path.join(D, 'ipc/magicDot.js'), 'utf8');
const SH = readFileSync(path.join(D, 'lib/shortcuts.js'), 'utf8');


describe('a hotkey the OS refused is not a saved hotkey', () => {
  it('tells the user, not just the log', () => {
    const fn = MD.slice(MD.indexOf('function _registerQuickDotShortcuts()'), MD.indexOf('function _prettyAccel(sc)'));
    expect(fn, 'collects the refusals').toMatch(/const _refused = \[\];/);
    expect(fn, 'pushes on the false branch').toMatch(/_refused\.push\(\{ sc, name: prompt\.name \}\)/);
    expect(fn, 'and surfaces them').toMatch(/notify\(\{/);
    expect(fn, 'naming the combos, or the user cannot act on it').toMatch(/\$\{_what\}/);
  });

  it('says it once, not once per re-register', () => {
    const fn = MD.slice(MD.indexOf('function _registerQuickDotShortcuts()'), MD.indexOf('function _prettyAccel(sc)'));
    expect(fn).toMatch(/key: 'quickdot-hotkey-refused'/);
  });

  it('survives boot, when there is no window to notify yet', () => {
    const fn = MD.slice(MD.indexOf('function _registerQuickDotShortcuts()'), MD.indexOf('function _prettyAccel(sc)'));
    expect(fn).toMatch(/require\('\.\/pill'\)\.notify\(\{[\s\S]*?\}\);\s*\} catch \{ \}/);
  });

  it('labels the key the user actually has on their keyboard', () => {
    const fn = MD.slice(MD.indexOf('function _prettyAccel(sc)'), MD.indexOf('function _prettyAccel(sc)') + 500);
    expect(fn).toMatch(/'Cmd' : 'Win'/);
    expect(fn).toMatch(/'Option' : 'Alt'/);
  });

  it('is only needed because QuickDot has no uiohook fallback', () => {
    expect(SH, 'the main path has a fallback').toMatch(/return 'accel';\s*\}\s*_hotkeys\.push\(\{ id, parsed, callback, press, release \}\);\s*return 'uiohook';/);
    const fn = MD.slice(MD.indexOf('function _registerQuickDotShortcuts()'), MD.indexOf('function _prettyAccel(sc)'));
    expect(fn, 'QuickDot deliberately does not').not.toMatch(/uIOhook|uiohook/);
  });
});
