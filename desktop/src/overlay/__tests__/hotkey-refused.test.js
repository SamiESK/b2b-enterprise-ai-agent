import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const MD = readFileSync(path.join(D, 'ipc/magicDot.js'), 'utf8');
const SH = readFileSync(path.join(D, 'lib/shortcuts.js'), 'utf8');

/**
 * "MY HOTKEYS KEEP GOING BACK TO DEFAULT AFTER A REINSTALL."
 *
 * They never went anywhere. From the field log, on EVERY launch for weeks:
 *
 *   [quickdot] Registered shortcut: Alt+1 → "Polish"
 *   [quickdot] FAILED to register Meta+4 → "arabic translator" — already taken…
 *   [quickdot] FAILED to register Meta+6 → "polish" — already taken…
 *
 * The prompts and their bindings were stored and restored perfectly — the
 * custom names come back every time. Windows simply reserves Win+1..Win+9 for
 * launching taskbar apps and will not hand them over. So the three that could
 * register did, the two that could not never fired, and the whole thing read
 * as "the defaults came back".
 *
 * The failure existed only as a console warning, which sent us looking for a
 * settings-sync bug that was not there.
 */

describe('a hotkey the OS refused is not a saved hotkey', () => {
  it('tells the user, not just the log', () => {
    const fn = MD.slice(MD.indexOf('function _registerQuickDotShortcuts()'), MD.indexOf('function _prettyAccel(sc)'));
    expect(fn, 'collects the refusals').toMatch(/const _refused = \[\];/);
    expect(fn, 'pushes on the false branch').toMatch(/_refused\.push\(\{ sc, name: prompt\.name \}\)/);
    expect(fn, 'and surfaces them').toMatch(/notify\(\{/);
    expect(fn, 'naming the combos, or the user cannot act on it').toMatch(/\$\{_what\}/);
  });

  it('says it once, not once per re-register', () => {
    // This function runs on boot, on every save, on every delete and on each
    // window focus — the log shows it firing five times in one second.
    const fn = MD.slice(MD.indexOf('function _registerQuickDotShortcuts()'), MD.indexOf('function _prettyAccel(sc)'));
    expect(fn).toMatch(/key: 'quickdot-hotkey-refused'/);
  });

  it('survives boot, when there is no window to notify yet', () => {
    const fn = MD.slice(MD.indexOf('function _registerQuickDotShortcuts()'), MD.indexOf('function _prettyAccel(sc)'));
    expect(fn).toMatch(/\} catch \{ \/\* no strip window yet at boot/);
  });

  it('labels the key the user actually has on their keyboard', () => {
    // "Meta+4" is an Electron accelerator, not a key anyone can find.
    const fn = MD.slice(MD.indexOf('function _prettyAccel(sc)'), MD.indexOf('function _prettyAccel(sc)') + 500);
    expect(fn).toMatch(/'Cmd' : 'Win'/);
    expect(fn).toMatch(/'Option' : 'Alt'/);
  });

  it('is only needed because QuickDot has no uiohook fallback', () => {
    // The MAIN hotkeys fall back to the uiohook listener when globalShortcut
    // refuses, which is why dictation still worked while these did not. A
    // fallback would be wrong here anyway: Windows ACTS on Win+4 itself, so
    // firing the action too would switch apps under the user.
    expect(SH, 'the main path has a fallback').toMatch(/fallback: use uiohook if globalShortcut rejects the combo/);
    const fn = MD.slice(MD.indexOf('function _registerQuickDotShortcuts()'), MD.indexOf('function _prettyAccel(sc)'));
    expect(fn, 'QuickDot deliberately does not').not.toMatch(/uIOhook|uiohook/);
  });
});
