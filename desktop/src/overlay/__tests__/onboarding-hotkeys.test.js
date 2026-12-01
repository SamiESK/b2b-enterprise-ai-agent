import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const AUTH = readFileSync(path.join(D, 'ipc/auth.js'), 'utf8');
const MAIN = readFileSync(path.join(D, 'main.js'), 'utf8');
const SETTINGS = readFileSync(path.join(D, 'ipc/settings.js'), 'utf8');
const SHORTCUTS = readFileSync(path.join(D, 'lib/shortcuts.js'), 'utf8');

// READ, DO NOT REQUIRE. ipc/settings.js requires 'electron' on line 3, which
// resolves to a binary that does not exist on a CI runner — requiring it here
// failed the whole suite with "Electron failed to install correctly" while
// passing locally, where the binary is present. Every other test in this
// directory reads these files as text for the same reason.
// The two hotkey defaults live in lib/shortcuts.js now (DEFAULT_MAIN_SHORTCUT /
// DEFAULT_DICTATION_SHORTCUT) and ipc/settings.js imports them, so parse them
// from there. They used to be string literals in FIVE files that drifted apart.
// The defaults are per platform now (MAC_* / WIN_*, picked by process.platform).
// This runner is not macOS, so the values in force here are the WIN_ ones.
const constOf = (name) => {
  const m = SHORTCUTS.match(new RegExp(`^const ${name} = '([^']*)';`, 'm'));
  return m ? m[1] : undefined;
};
const USER_SETTINGS_DEFAULTS = {
  shortcut: constOf('WIN_DEFAULT_MAIN_SHORTCUT'),
  dictationShortcut: constOf('WIN_DEFAULT_DICTATION_SHORTCUT'),
  stripSettings: {},   // stripHotkey has no default binding — '' is the untouched state
};

/**
 * ONBOARDING WIPED THE USER'S HOTKEYS, EVERYWHERE, EVERY TIME.
 *
 * The Hotkeys screen is PREFILLED with the built-in defaults, so a user who
 * leaves it alone — most of them, and all of them on a re-onboard — submits
 * "CommandOrControl+Space" / "Ctrl+Alt+Space" / "" verbatim. complete-onboarding
 * wrote whatever it was handed, and did three things in order:
 *
 *   1. overwrote the values just restored from the cloud;
 *   2. stamped a fresh _settingsModifiedAt, so applyUserSettings then decided
 *      LOCAL WAS NEWER and refused to restore them on every later launch;
 *   3. pushed the defaults up as the new cloud copy.
 *
 * One click through a screen the user never touched destroyed the setting on
 * every machine they owned — which is why it kept coming back.
 */
// The pure parts of the defaults, run as written.
const grab = (start, end) => SHORTCUTS.slice(SHORTCUTS.indexOf(start), SHORTCUTS.indexOf(end, SHORTCUTS.indexOf(start)));
const { defaultHotkeys, hotkeyAlternatives } = new Function(
  grab('const MAC_DEFAULT_MAIN_SHORTCUT', '/**\n * A keyboard without')
  + grab('function hotkeyAlternatives', 'const _defaults')
  + '; return { defaultHotkeys, hotkeyAlternatives };')();

describe('the shipped defaults: one key each, per platform (ADR 0036 addendum, 2026-11-02)', () => {
  it('macOS: Right Command for Command, Fn (🌐) for Dictation', () => {
    expect(constOf('MAC_DEFAULT_MAIN_SHORTCUT')).toBe('RightCommand');
    expect(constOf('MAC_DEFAULT_DICTATION_SHORTCUT')).toBe('Fn');
    expect(defaultHotkeys('darwin')).toEqual({ main: 'RightCommand', dictation: 'Fn' });
  });

  it('Windows: Right Ctrl for Command, Right Alt for Dictation (Fn is the keyboard\'s own there)', () => {
    expect(constOf('WIN_DEFAULT_MAIN_SHORTCUT')).toBe('RightCtrl');
    expect(constOf('WIN_DEFAULT_DICTATION_SHORTCUT')).toBe('RightAlt');
    expect(defaultHotkeys('win32')).toEqual({ main: 'RightCtrl', dictation: 'RightAlt' });
  });

  it('a Windows layout with AltGr: Right Alt types @ and € there, so Right Ctrl dictates and Command is Ctrl+Win', () => {
    expect(defaultHotkeys('win32', { altGr: true })).toEqual({ main: 'Ctrl+Win', dictation: 'RightCtrl' });
    expect(defaultHotkeys('darwin', { altGr: true })).toEqual({ main: 'RightCommand', dictation: 'Fn' });   // a Mac has no AltGr
    // read from the keyboard layouts, on Windows only, before the store's defaults
    expect(SHORTCUTS).toMatch(/const _defaults = defaultHotkeys\(process\.platform, \{ altGr: process\.platform === 'win32' && require\('\.\/keyboardLayout'\)\.usesAltGr\(\) \}\);/);
    expect(SHORTCUTS).toMatch(/const DEFAULT_MAIN_SHORTCUT = _defaults\.main;\s*const DEFAULT_DICTATION_SHORTCUT = _defaults\.dictation;/);
  });

  it('a keyboard without the key gets a sensible second choice', () => {
    expect(hotkeyAlternatives('darwin')).toEqual({ main: ['RightControl', 'Alt+Z'], dictation: ['RightOption', 'Alt+Space'] });
    expect(hotkeyAlternatives('win32')).toEqual({ main: ['Ctrl+Win', 'Ctrl+1'], dictation: ['Ctrl+Win', 'Ctrl+1'] });
  });

  it('the renderer fallbacks agree', () => {
    const ONB = readFileSync(path.join(D, 'onboarding.js'), 'utf8');
    expect(ONB).toMatch(/IS_MAC\n\s*\? \{ command: 'RightCommand', dictation: 'Fn', strip: '' \}\n\s*: \{ command: 'RightCtrl', dictation: 'RightAlt', strip: '' \};/);
    const FB = readFileSync(path.join(D, 'floating-btn.js'), 'utf8');
    expect(FB).toMatch(/cmdShortcut \|\| \(_IS_MAC_PLATFORM \? 'RightCommand' : 'RightCtrl'\)/);
    expect(FB).toMatch(/dictShortcut \|\| \(_IS_MAC_PLATFORM \? 'Fn' : 'RightAlt'\)/);
    expect(FB).not.toMatch(/\bisMac \? 'Alt\+(Z|Space)'/);   // isMac is local to renderShortcutKeys
    // Settings and the tray take this computer's own (main knows the layout)
    expect(readFileSync(path.join(D, 'src/overlay/settings.js'), 'utf8')).toMatch(/\|\| _defaultShortcut \|\|/);
    expect(readFileSync(path.join(D, 'lib/trayController.js'), 'utf8')).toMatch(/usableHotkey\(_store\.get\('shortcut'\), 'main'\)/);
  });
});

describe('Windows: no default swallows a character', () => {
  it('never Shift+1 (it swallowed every "!"), never a plain letter or digit', () => {
    expect(SHORTCUTS).not.toMatch(/_DICTATION_SHORTCUT = 'Shift\+1'/);
    for (const name of ['WIN_DEFAULT_MAIN_SHORTCUT', 'WIN_DEFAULT_DICTATION_SHORTCUT', 'WIN_ALTGR_DEFAULT_MAIN_SHORTCUT', 'WIN_ALTGR_DEFAULT_DICTATION_SHORTCUT']) {
      expect(constOf(name), name).toMatch(/^(Right(Ctrl|Alt)|Ctrl\+Win)$/);
    }
  });

  it('"Win" and "Super" are the Windows key — Ctrl+Win parses as a two-modifier chord', () => {
    const code = grab('const MOD_NAMES', '/**\n * Parse a hotkey') + grab('function parseHotkeyStr', '/**\n * Resolve')
      + grab('function _normalizeModRequirement', '/**\n * Check if current');
    const { parseHotkeyStr, _normalizeModRequirement } = new Function('KEY_NAME_TO_CODE', 'process', 'SOLO_CODES', 'FN_CODE',
      code + '; return { parseHotkeyStr, _normalizeModRequirement };')({ z: 44 }, { platform: 'win32' }, new Set(), 0x1F063);
    for (const s of ['Ctrl+Win', 'Ctrl+Super', 'Ctrl+Meta']) {
      const p = parseHotkeyStr(s);
      expect(p.keycode, s).toBeNull();                       // → registerChordHotkey
      expect(p.mods.size, s).toBe(2);                        // passes the two-modifier floor
      expect(_normalizeModRequirement(p.mods), s).toEqual({ ctrl: true, alt: false, shift: false, meta: true });
    }
  });

  it('the badges and onboarding show it as Win', () => {
    const FB = readFileSync(path.join(D, 'floating-btn.js'), 'utf8');
    expect(FB).toMatch(/if \(p === 'Meta' \|\| p === 'Super' \|\| p === 'Win'\) return isMac \? '⌘' : 'Win';/);
  });
});

describe('onboarding only writes hotkeys the user chose', () => {
  it('actually found the defaults it is comparing against', () => {
    // Parsed from source, so a shape change in lib/shortcuts.js must fail loudly
    // here rather than turn every assertion below into a comparison with undefined.
    expect(USER_SETTINGS_DEFAULTS.shortcut, 'shortcut default not parsed').toBeTruthy();
    expect(USER_SETTINGS_DEFAULTS.dictationShortcut, 'dictationShortcut default not parsed').toBeTruthy();
  });

  it('ipc/settings.js takes the defaults from lib/shortcuts.js rather than restating them', () => {
    expect(SETTINGS).toMatch(/require\('\.\.\/lib\/shortcuts'\)/);
    expect(SETTINGS).toMatch(/^\s*shortcut:\s*DEFAULT_MAIN_SHORTCUT,/m);
    expect(SETTINGS).toMatch(/^\s*dictationShortcut:\s*DEFAULT_DICTATION_SHORTCUT,/m);
    // main.js seeds the electron-store from the same two constants.
    expect(MAIN).toMatch(/shortcut: _shortcutDefaults\.DEFAULT_MAIN_SHORTCUT,/);
    expect(MAIN).toMatch(/dictationShortcut: _shortcutDefaults\.DEFAULT_DICTATION_SHORTCUT,/);
  });

  // The predicate as shipped, applied to real defaults.
  const chosen = (incoming, dflt) =>
    incoming !== undefined && incoming !== null && String(incoming) !== String(dflt ?? '');

  it('treats the prefilled defaults as "not chosen"', () => {
    // Whatever the shipped defaults are, submitting them verbatim is the
    // "user never touched this screen" case — the one that wiped the setting.
    expect(chosen(USER_SETTINGS_DEFAULTS.shortcut, USER_SETTINGS_DEFAULTS.shortcut)).toBe(false);
    expect(chosen(USER_SETTINGS_DEFAULTS.dictationShortcut, USER_SETTINGS_DEFAULTS.dictationShortcut)).toBe(false);
    expect(chosen('', (USER_SETTINGS_DEFAULTS.stripSettings || {}).stripHotkey || '')).toBe(false);
  });

  it('treats a real binding as chosen', () => {
    expect(chosen('Alt+Q', USER_SETTINGS_DEFAULTS.shortcut)).toBe(true);
    expect(chosen('Ctrl+Alt+D', USER_SETTINGS_DEFAULTS.dictationShortcut)).toBe(true);
    expect(chosen('Ctrl+Shift+S', '')).toBe(true);
  });

  it('compares against the real defaults rather than a second copy of them', () => {
    // A hardcoded literal here would drift the moment a default changes.
    expect(AUTH).toMatch(/settingsModule && settingsModule\.USER_SETTINGS_DEFAULTS/);
    expect(MAIN).toMatch(/settingsModule: ipcSettings/);
  });

  it('claims to be newer than the cloud ONLY when something changed', () => {
    // The unconditional bump is what made the sync reject the user's own saved
    // settings forever after.
    const block = AUTH.slice(AUTH.indexOf('const _chosen ='), AUTH.indexOf('// Push the onboarding-chosen settings'));
    expect(block).toMatch(/if \(_hotkeysChanged\) store\.set\("_settingsModifiedAt", Date\.now\(\)\)/);
    expect(block).not.toMatch(/if \(data\.shortcut \|\| data\.dictationShortcut/);
  });

  it('does not write a store key for an untouched field', () => {
    const block = AUTH.slice(AUTH.indexOf('const _chosen ='), AUTH.indexOf('// Push the onboarding-chosen settings'));
    for (const set of ['store.set("shortcut"', 'store.set("dictationShortcut"', 'store.set("stripSettings"']) {
      const at = block.indexOf(set);
      expect(at, set).toBeGreaterThan(-1);
      // …each one guarded by _chosen rather than by mere presence.
      expect(block.slice(0, at)).toMatch(/if \(_chosen\([^)]*\)\) \{$/m);
    }
  });
});
