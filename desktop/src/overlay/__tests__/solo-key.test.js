// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import path from 'path';
import * as SHARED from '../../shared/solo-keys.js';

// "i want the hotkeys to also support single keys not needing two keys."
// One key on its own is a RIGHT-side modifier: Right Option / Alt, Right
// Command / Win, Right Control, Right Shift. The left ones are in every
// everyday shortcut, so one of them alone would fire all day (the old "hold at
// least two keys" rule existed for exactly that). It fires only when used
// ALONE: held 150 ms to talk in push-to-talk, tapped to start and stop
// hands-free and to toggle the strip; another key or a click while it is held
// is a shortcut, and nothing fires.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const SK = require_(path.join(D, 'lib', 'soloKey.js'));

const RIGHT_ALT = 3640;   // uiohook's AltRight
const KEY_C = 46;

function machine(mode) {
  const fired = [];
  const sm = SK.createSoloKey({ keycode: RIGHT_ALT, mode: () => mode.current, onFire: () => fired.push(Date.now()) });
  return { sm, fired };
}

describe('the solo key fires only when used alone', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
  afterEach(() => vi.useRealTimers());

  it('push-to-talk: held alone for 150 ms starts; a quicker tap does nothing', () => {
    const mode = { current: 'hold' };
    const { sm, fired } = machine(mode);
    sm.keydown(RIGHT_ALT);
    vi.advanceTimersByTime(149);
    expect(fired).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(fired).toHaveLength(1);
    sm.keyup(RIGHT_ALT);                       // the hotkey's own release detection stops it
    expect(fired).toHaveLength(1);

    sm.keydown(RIGHT_ALT); vi.advanceTimersByTime(80); sm.keyup(RIGHT_ALT); vi.advanceTimersByTime(500);
    expect(fired).toHaveLength(1);
  });

  it('push-to-talk: another key (Right Option + C) or a modifier already held is a shortcut', () => {
    const mode = { current: 'hold' };
    const { sm, fired } = machine(mode);
    sm.keydown(RIGHT_ALT); vi.advanceTimersByTime(60); sm.keydown(KEY_C); vi.advanceTimersByTime(500); sm.keyup(RIGHT_ALT);
    sm.keydown(RIGHT_ALT, { othersHeld: true }); vi.advanceTimersByTime(500); sm.keyup(RIGHT_ALT);
    expect(fired).toHaveLength(0);
  });

  it('the key\'s own auto-repeat does not restart the hold', () => {
    const mode = { current: 'hold' };
    const { sm, fired } = machine(mode);
    sm.keydown(RIGHT_ALT); vi.advanceTimersByTime(100);
    expect(sm.keydown(RIGHT_ALT)).toBe(false);  // a repeat, not a fresh press
    vi.advanceTimersByTime(50);
    expect(fired).toHaveLength(1);
  });

  it('hands-free and the strip: a tap alone fires on the release; a long hold, a key or a click in between does not', () => {
    const mode = { current: 'tap' };
    const { sm, fired } = machine(mode);
    sm.keydown(RIGHT_ALT); vi.advanceTimersByTime(120);
    expect(fired).toHaveLength(0);              // not on the press
    sm.keyup(RIGHT_ALT);
    expect(fired).toHaveLength(1);

    sm.keydown(RIGHT_ALT); vi.advanceTimersByTime(SK.TAP_MAX_MS + 1); sm.keyup(RIGHT_ALT);
    sm.keydown(RIGHT_ALT); sm.keydown(KEY_C); sm.keyup(RIGHT_ALT);
    sm.keydown(RIGHT_ALT); sm.mousedown(); sm.keyup(RIGHT_ALT);
    expect(fired).toHaveLength(1);
  });

  it('QuickMind\'s own key press (Windows\' menu mask) is not the user\'s', () => {
    const mode = { current: 'tap' };
    const { sm, fired } = machine(mode);
    sm.keydown(RIGHT_ALT); sm.ignoreForeignFor(80); sm.keydown(999); sm.keydown(0); sm.keyup(RIGHT_ALT);
    expect(fired).toHaveLength(1);
  });

  it('QuickMind\'s own copy (ignoreKeysFor): only those keys, only while it lasts', () => {
    const mode = { current: 'tap' };
    const { sm, fired } = machine(mode);
    const OWN = [KEY_C, 3675];   // C and the left ⌘ of "keystroke c using command down"
    sm.keydown(RIGHT_ALT); sm.ignoreKeysFor(OWN, 500); sm.keydown(KEY_C); sm.keydown(3675); sm.keyup(RIGHT_ALT);
    expect(fired, 'its own copy is not a shortcut').toHaveLength(1);
    sm.keydown(RIGHT_ALT); sm.ignoreKeysFor(OWN, 500); sm.keydown(44 /* Z */); sm.keyup(RIGHT_ALT);
    expect(fired, 'any other key still is').toHaveLength(1);
    sm.keydown(RIGHT_ALT); sm.ignoreKeysFor(OWN, 50); vi.advanceTimersByTime(60); sm.keydown(KEY_C); sm.keyup(RIGHT_ALT);
    expect(fired, 'and after the window, C is the user\'s again').toHaveLength(1);
  });
});

describe('the names', () => {
  it('each platform\'s own words, and every spelling read back', () => {
    for (const n of ['RightOption', 'RightAlt', 'rightalt', 'Right Option']) expect(SK.soloKeyByName(n).side).toBe('AltRight');
    for (const n of ['RightCommand', 'RightWin', 'RightCmd']) expect(SK.soloKeyByName(n).side).toBe('MetaRight');
    expect(SK.soloKeyByName('RightCtrl').side).toBe('ControlRight');
    expect(SK.soloKeyByName('RightShift').side).toBe('ShiftRight');
    expect(SK.soloKeyByName('Alt')).toBeNull();
    expect(SK.soloKeyByName('Shift')).toBeNull();
    const ralt = SK.soloKeyByCode('AltRight');
    expect(SK.soloKeyToken(ralt, 'darwin')).toBe('RightOption');
    expect(SK.soloKeyToken(ralt, 'win32')).toBe('RightAlt');
    expect(SK.soloKeyLabel(ralt, 'darwin')).toBe('Right Option');
    expect(SK.soloKeyLabel(SK.soloKeyByCode('MetaRight'), 'win32')).toBe('Right Win');
  });

  it('the pages\' table (src/shared/solo-keys.js) is the main process\'s table', () => {
    const strip = (k) => ({ side: k.side, mac: k.mac, win: k.win, macLabel: k.macLabel, winLabel: k.winLabel });
    expect(SHARED.SOLO_KEYS.map(strip)).toEqual(SK.SOLO_KEYS.map(strip));
    expect(SHARED.soloTokenForCode('AltRight', true)).toBe('RightOption');
    expect(SHARED.soloTokenForCode('AltLeft', true)).toBeNull();
    expect(SHARED.isLeftModifierCode('MetaLeft')).toBe(true);
    expect(SHARED.soloLabelForToken('RightCtrl', true)).toBe('Right Control');
  });
});

describe('lib/shortcuts.js', () => {
  const S = read('lib/shortcuts.js');

  it('parses a right-side modifier name to its own key code, marked solo', () => {
    // parseHotkeyStr run as written, with the tables it reads.
    const grab = (start, end) => S.slice(S.indexOf(start), S.indexOf(end, S.indexOf(start)));
    const code = grab('const MOD_NAMES', '/**\n * Parse a hotkey') + grab('function parseHotkeyStr', '/**\n * Resolve');
    const NAMES = { z: 44, rightoption: RIGHT_ALT, rightalt: RIGHT_ALT };
    const { parseHotkeyStr } = new Function('KEY_NAME_TO_CODE', 'SOLO_CODES', `${code}; return { parseHotkeyStr };`)(NAMES, new Set([RIGHT_ALT]));
    expect(parseHotkeyStr('RightOption')).toEqual({ mods: new Set(), keycode: RIGHT_ALT, mouseButton: null, solo: true });
    expect(parseHotkeyStr('RightAlt').solo).toBe(true);
    expect(parseHotkeyStr('Alt+Z').solo).toBeUndefined();
    expect(parseHotkeyStr('Alt').keycode).toBeNull();      // a left modifier alone stays a (refused) chord
  });

  it('every spelling maps to the side\'s uiohook code; labels read "Right Option" / "Right Alt"', () => {
    expect(S).toMatch(/for \(const k of SOLO_KEYS\) for \(const a of k\.aliases\) m\[a\] = SOLO_CODE_BY_SIDE\[k\.side\];/);
    expect(S).toMatch(/for \(const k of SOLO_KEYS\) CODE_TO_LABEL\[SOLO_CODE_BY_SIDE\[k\.side\]\] = soloKeyLabel\(k, process\.platform\);/);
  });

  it('a solo key is watched from uiohook, never handed to globalShortcut: a voice key reports down and up, the strip a tap', () => {
    expect(S).toMatch(/if \(parsed\.solo\) \{[\s\S]{0,300}if \(voice\) registerSoloPressHotkey\(id, parsed\.keycode, press, release, spoiled\);\s*else registerSoloHotkey\(id, parsed\.keycode, \(\) => 'tap', callback\);\s*return 'solo';\s*\}/);
    expect(S).toMatch(/addVoiceHotkey\('command', 'main', rawShortcut, mainParsed\);/);
    expect(S).toMatch(/addVoiceHotkey\('dictation', 'dictation', rawDict, dictParsed\);/);
    expect(S).toMatch(/addHotkey\('strip', rawStrip, stripParsed, \(\) => togglePill\(store\)\);/);   // a tap
    expect(S).toMatch(/clearChordHotkeys\(\);\s*clearSoloHotkeys\(\);/);
    // The second tap of a double-tap is reported at once, not HOLD_MS later.
    expect(S).toMatch(/mode: \(\) => 'press',\s*quickTapMs: GESTURE_TAP_MS,\s*againWithinMs: DOUBLE_GAP_MS,/);
  });

  it("'press': down once alone for HOLD_MS (or at a quicker release), up at the release; a shortcut is never reported", () => {
    let t = 1000; const timers = []; const ev = [];
    const sm = SK.createSoloKey({ keycode: RIGHT_ALT, mode: () => 'press', quickTapMs: 300, againWithinMs: 350,
      onPress: (p) => ev.push(['down', p.downAt]), onRelease: (p) => ev.push(['up', p.upAt]),
      setTimer: (fn, ms) => { const x = { fn, at: t + ms, done: false }; timers.push(x); return x; },
      clearTimer: (x) => { if (x) x.done = true; }, now: () => t });
    const run = () => { for (const x of timers) if (!x.done && x.at <= t) { x.done = true; x.fn(); } };
    // a hold: down reported HOLD_MS after the key, with the key's own time
    sm.keydown(RIGHT_ALT); t += SK.HOLD_MS; run();
    expect(ev).toEqual([['down', 1000]]);
    t += 900; sm.keyup(RIGHT_ALT);
    expect(ev.at(-1)).toEqual(['up', 2050]);
    // a quick tap: down and up together at the release…
    t = 5000; sm.keydown(RIGHT_ALT); t += 90; sm.keyup(RIGHT_ALT);
    expect(ev.slice(-2)).toEqual([['down', 5000], ['up', 5090]]);
    // …and the second tap of a double-tap is reported the moment it lands
    t += 120; sm.keydown(RIGHT_ALT);
    expect(ev.at(-1)).toEqual(['down', 5210]);
    t += 80; sm.keyup(RIGHT_ALT);
    // Right ⌥ and C: a shortcut, never reported
    const n = ev.length;
    t = 9000; sm.keydown(RIGHT_ALT); t += 40; sm.keydown(KEY_C); t += 60; sm.keyup(RIGHT_ALT); run();
    expect(ev).toHaveLength(n);
  });

  it('the dispatch feeds every key, release and click to the watchers, and stops while a shortcut is being recorded', () => {
    expect(S).toMatch(/const fresh = s\.sm\.keydown\(e\.keycode, \{ othersHeld: e\.keycode === s\.sm\.keycode && _othersHeldFor\(e\.keycode, e\) \}\);\s*if \(fresh\) _maskMenuRelease\(s\);/);
    expect(S).toMatch(/if \(state\.shortcutCaptureActive\) \{ s\.sm\.reset\(\); continue; \}/);
    expect(S).toMatch(/if \(!state\.shortcutCaptureActive\) for \(const s of _soloHotkeys\) s\.sm\.keyup\(e\.keycode\);/);
    expect(S).toMatch(/for \(const s of _soloHotkeys\) s\.sm\.mousedown\(\);/);
  });

  it('Windows: Right Alt and Right Win press an unassigned key, so letting go opens no menu bar or Start menu', () => {
    const fn = S.slice(S.indexOf('function _maskMenuRelease('), S.indexOf('function _maskMenuRelease(') + 500);
    expect(fn).toMatch(/process\.platform !== 'win32'/);
    expect(fn).toMatch(/UiohookKey\.AltRight && s\.sm\.keycode !== UiohookKey\.MetaRight/);
    expect(fn).toMatch(/s\.sm\.ignoreForeignFor\(80\);\s*require\('\.\/winFocus'\)\.sendKey\(0xE8\);/);
  });

  it('push-to-talk release is the side\'s own key (the left one held does not count)', () => {
    expect(S).toMatch(/\[UiohookKey\.AltRight\]: 0xA5,/);
    expect(S).toMatch(/\[UiohookKey\.CtrlRight\]: 0xA3,/);
    expect(S).toMatch(/\[UiohookKey\.ShiftRight\]: 0xA1,/);
    expect(S).toMatch(/\[UiohookKey\.MetaRight\]: 0x5C,/);
  });

  it('validation: a left modifier alone says which keys work; a solo key is alone, and not a QuickDot shortcut', () => {
    const fn = S.slice(S.indexOf('function validateHotkey('), S.indexOf('// System-reserved combos'));
    expect(fn).toMatch(/if \(_preParsed\.mods\.size < 2\) \{\s*return \{ ok: false, message: `One key on its own works when it is a right-side one: \$\{_soloKeysSentence\(\)\}\. The left ones are part of everyday shortcuts\.` \};/);
    expect(fn).toMatch(/if \(_preParsed && _preParsed\.solo\) \{[\s\S]*works on its own: press it without other keys\.[\s\S]*if \(!SOLO_CAPABLE_TARGETS\.has\(targetId\)\)/);
    expect(S).toMatch(/const SOLO_CAPABLE_TARGETS = new Set\(\['main', 'dict', 'strip'\]\);/);
    expect(S).toMatch(/if \(parsed && parsed\.mouseButton === null && !_isChordOnly && !parsed\.solo\) \{/);   // no OS probe
  });

  it('the setup window gets no accelerator for a solo key (it catches the key itself)', () => {
    const M = read('main.js');
    expect(M).toMatch(/return p && p\.solo \? '' : shortcuts\.toElectronAccelerator\(s\);/);
  });
});

describe('the recorders', () => {
  it('main window: a right-side modifier pressed and let go alone is recorded; a left one is explained', () => {
    const R = read('src/overlay/shortcut-recorder.js');
    expect(R).toMatch(/const token = soloTokenForCode\(e\.code, _isMac\);\s*if \(token\) \{\s*State\.shortcutParts = new Set\(\[token\]\);/);
    expect(R).toMatch(/else if \(isLeftModifierCode\(e\.code\)\) \{\s*showSCConflict\(soloKeysSentence\(_isMac\)\);/);
    expect(R).toMatch(/if \(!e\.repeat\) _soloCandidate = isModCode && _held\.size === 1 \? e\.code : null;/);
    expect(R).toMatch(/\.\.\.SOLO_KEYS\.flatMap\(\(k\) => \[k\.mac, k\.win\]\),/);   // not a "bare key"
  });

  it('strip settings: only the strip toggle records a solo key', () => {
    const H = read('src/strip/hotkey-capture.js');
    expect(H).toMatch(/setupHotkeyCapture\(inp, \{ solo: true \}\);/);
    expect((H.match(/setupHotkeyCapture\(inp, \{ solo: true \}\)/g) || []).length).toBe(1);
    expect(H).toMatch(/const token = soloTokenForCode\(e\.code, _isMac\);\s*if \(token\) \{ inp\.value = token; inp\.blur\(\); return; \}/);
  });

  it('setup: recorded on release, shown by name, matched in the demo', () => {
    const O = read('onboarding.js');
    const H = read('onboarding.html');
    expect(H.indexOf('<script src="lib/soloKey.js"></script>')).toBeGreaterThan(-1);
    expect(H.indexOf('lib/soloKey.js')).toBeLessThan(H.indexOf('<script src="onboarding.js"></script>'));
    expect(O).toMatch(/if \(solo\) return \[window\.QMSoloKey\.soloKeyLabel\(solo, IS_MAC \? 'darwin' : 'win32'\)\];/);
    // one recorder for Hotkeys and the practice screens' Change key (recordHotkey)
    expect(O).toMatch(/if \(k\) \{ offer\(S\.soloKeyToken\(k, IS_MAC \? 'darwin' : 'win32'\)\); return; \}/);
    // the practice screens see it go down (alone) and come up, like main does
    expect(O).toMatch(/if \(k && e\.code === k\.side && !otherModsHeld\(e\)\) \{ _soloDown = \{ which, code: e\.code \}; voicePress\(which\); \}/);
    expect(O).toMatch(/if \(e\.code !== _soloDown\.code\) \{ practice\.abandon\(_soloDown\.which\); _soloDown = null; \}/);
  });
});
