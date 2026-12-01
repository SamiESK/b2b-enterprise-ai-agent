// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import path from 'node:path';

// "you should just remove them and update the onboarding." (2026-10-30)
//
// Every voice key is held to talk and double-tapped for hands-free
// (lib/voiceGesture.js), so the Hands-free / Push to talk switch left Settings,
// and the setup tour's two practice screens, which taught "press once to
// start, again to stop" (a lone tap now does nothing), follow the keys the way
// the real app does. The page is driven end to end, with a fake microphone, by
// scripts/onboarding-practice-probe.js; what is held here is the wiring.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const OB = read('onboarding.js');

afterEach(() => { vi.useRealTimers(); });

describe('lib/voiceGesture.js lives in the setup page too', () => {
  it('is loaded before onboarding.js, as window.QMVoiceGesture', () => {
    const H = read('onboarding.html');
    expect(H.indexOf('<script src="lib/voiceGesture.js"></script>')).toBeGreaterThan(-1);
    expect(H.indexOf('lib/voiceGesture.js')).toBeLessThan(H.indexOf('<script src="onboarding.js"></script>'));
  });

  it('runs as a classic script: a hold there is a hold', () => {
    vi.useFakeTimers();
    const window = {};
    vm.runInNewContext(read('lib/voiceGesture.js'), { window, setTimeout, clearTimeout, Date });
    const ev = [];
    const g = window.QMVoiceGesture.createVoiceGesture({
      onStart: () => { ev.push('start'); return true; },
      onHoldEnd: () => ev.push('hold-end'),
      onTapAlone: () => ev.push('tap-alone'),
      onLock: () => ev.push('lock'),
    });
    g.press(); vi.advanceTimersByTime(600); g.release();
    g.press(); vi.advanceTimersByTime(80); g.release(); vi.advanceTimersByTime(400);
    g.press(); vi.advanceTimersByTime(80); g.release(); vi.advanceTimersByTime(100); g.press();
    expect(ev).toEqual(['start', 'hold-end', 'start', 'tap-alone', 'start', 'lock']);
  });
});

describe('the practice screens hear the key go down and come up', () => {
  // matchAccel and isKeyOf run as written, with the platform and the solo-key
  // table stubbed.
  const grab = (start, end) => OB.slice(OB.indexOf(start), OB.indexOf(end, OB.indexOf(start)));
  const code = grab('function matchAccel(', '/* The modifier keys by side');
  const SOLO = { RightOption: { side: 'AltRight' } };
  const { matchAccel, isKeyOf } = new Function('IS_MAC', 'soloKeyOf', `${code}; return { matchAccel, isKeyOf };`)(true, (a) => SOLO[a] || null);
  const key = (k, c, mods = {}) => ({ key: k, code: c, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });

  it('a key combination is let go when any of its keys comes up (⌥Z: its Z may never reach the page)', () => {
    expect(isKeyOf(key('Alt', 'AltLeft'), 'Alt+Z')).toBe(true);
    expect(isKeyOf(key('Ω', 'KeyZ'), 'Alt+Z')).toBe(true);
    expect(isKeyOf(key('Shift', 'ShiftLeft'), 'Alt+Z')).toBe(false);
    expect(isKeyOf(key(' ', 'Space'), 'Alt+Space')).toBe(true);
  });

  it('Windows\' Ctrl+Win is pressed and let go on the page itself', () => {
    expect(matchAccel(key('Meta', 'MetaLeft', { ctrlKey: true, metaKey: true }), 'Ctrl+Win')).toBe(true);
    expect(isKeyOf(key('Meta', 'MetaLeft'), 'Ctrl+Win')).toBe(true);
    expect(isKeyOf(key('Control', 'ControlLeft'), 'Ctrl+Win')).toBe(true);
  });

  it('a solo key is its own side only', () => {
    expect(isKeyOf(key('Alt', 'AltRight'), 'RightOption')).toBe(true);
    expect(isKeyOf(key('Alt', 'AltLeft'), 'RightOption')).toBe(false);
  });

  it('every release reaches the practice: the key\'s own keyup, or the window losing focus', () => {
    expect(OB).toMatch(/if \(practice\.down\(which\) && isKeyOf\(e, shortcuts\[which\]\)\) practice\.release\(which\);/);
    expect(OB).toMatch(/window\.addEventListener\('blur', \(\) => \{\s*_soloDown = null;\s*practice\.release\('command'\);\s*practice\.release\('dictation'\);/);
    // a press from main, or the page's own keydown (never its auto-repeat)
    expect(OB).toMatch(/API\.onOnboardingHotkey\(\(which\) => voicePress\(which\)\)/);
    expect(OB).toMatch(/if \(e\.repeat\) return;\s*const m = KEY_MATCH\[step\(\)\];\s*if \(m && m\(e\)\) \{ e\.preventDefault\(\); voicePress\(STEP_KEY\[step\(\)\]\); \}/);
  });

  it('the classifier\'s verdicts map onto the screen', () => {
    const p = grab('const practice = (() => {', '/* A press of a voice key');
    expect(p).toMatch(/onStart: \(a\) => call\(which, 'start', a\) === true,/);
    expect(p).toMatch(/onHoldEnd: \(\) => call\(which, 'finish'\),\s*onStop: \(\) => call\(which, 'finish'\),/);
    expect(p).toMatch(/onTapAlone: \(\) => call\(which, 'tapAlone'\),\s*onAbandon: \(\) => call\(which, 'cancel'\),/);
    expect(p).toMatch(/othersTake: \(\) => call\(which, 'busy'\) === true,/);
  });
});

describe('no microphone is left on by a key let go before it opened', () => {
  const fn = OB.slice(OB.indexOf('function createListener()'), OB.indexOf('/* The pill\'s bars.'));

  it('a cancelled start throws its stream away; a stop waits for the start', () => {
    expect(fn).toMatch(/cancel\(\) \{\s*gen\+\+;/);
    expect(fn).toMatch(/if \(my !== gen\) \{ try \{ s\.getTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\); \} catch \{\} return false; \}/);
    expect(fn).toMatch(/async stop\(\) \{\s*if \(pending && !\(await pending\)\) return '';/);
  });

  it('a screen whose take ended while the mic opened does not then report "no microphone"', () => {
    expect(OB).toMatch(/const ok = await listener\.start\(\);\s*if \(say !== 'listening'\) return;/);
    expect(OB).toMatch(/const ok = await listener\.start\(\);\s*if \(phase !== 'recording'\) return;/);
  });
});

describe('the words say hold and double-tap', () => {
  it('setup', () => {
    expect(OB).toContain("'Hold your AI hotkey'");
    expect(OB).toContain("'Hold your Dictation hotkey'");
    expect(OB).toContain('`Hold ${cmdKey()} to talk · double-tap for hands-free`');
    expect(OB).toContain('`Hold ${keys()} to talk · double-tap for hands-free`');
    // a lone press does nothing now, so nothing teaches "press to start, again to stop"
    expect(OB).not.toMatch(/again to stop|again when you're done|press it again/);
  });

  it('…and show both ways side by side: hold, let go; double-tap, press once more (2026-11-02)', () => {
    const g = OB.slice(OB.indexOf('function gestureGuide('), OB.indexOf('function litGesture('));
    expect(g).toContain("card('hold', 'Hold to talk', hold, ['Hold ', el('b', {}, key), ' and talk. ', el('b', {}, 'Let go'), ' to finish.'])");
    expect(g).toContain("card('hands-free', 'Double-tap for hands-free', dbl, ['Tap ', el('b', {}, key), ' twice and talk. ', el('b', {}, 'Press it once more'), ' to finish.'])");
    // on all four practice screens; a take lights the way it is going
    for (const fn of ['function CmdPress()', 'function CmdAI()', 'function DictIntro()', 'function DictDemo()']) {
      const body = OB.slice(OB.indexOf(fn), OB.indexOf('\n}\n', OB.indexOf(fn)));
      expect(body, fn).toMatch(/gestureGuide\('(command|dictation)'/);
    }
    expect(OB).toMatch(/sayGuide = gestureGuide\('command', \{ lit: say === 'listening' \? \(voice === 'held' \? 'hold' : 'hands-free'\) : null \}\);/);
    expect(OB).toMatch(/guideEl = gestureGuide\('dictation', \{ lit: phase === 'recording' \? \(voice === 'held' \? 'hold' : 'hands-free'\) : null \}\);/);
    // a double-tap mid-take relights in place (the waveform is never rebuilt)
    expect(OB).toMatch(/lock: \(\) => \{ voice = 'hands-free';[^\n]*litGesture\(sayGuide, 'hands-free'\); \},/);
    expect(OB).toMatch(/lock: \(\) => \{ voice = 'hands-free';[^\n]*litGesture\(guideEl, 'hands-free'\); \},/);
  });

  it('Settings has no voice mode, and nothing saves one', () => {
    expect(read('overlay.html')).not.toMatch(/qmVmPtt|qmVmHandsfree|Voice input mode|vmHandsfree|vmPtt/);
    expect(read('src/overlay/settings.js')).not.toMatch(/voiceMode|setVoiceModeNew/);
    expect(read('ipc/settings.js')).not.toMatch(/voiceMode/);
    expect(read('main.js')).not.toMatch(/voiceMode: 'hands-free'/);
  });

  it('Help', () => {
    const faq = read('src/overlay/help.js');
    expect(faq).not.toMatch(/Hands-free and Push to talk/);
    expect(faq).toContain('Double-tap your shortcut.');
    expect(read('src/overlay/help-content.js')).toContain('Hold the shortcut while you speak. For longer dictation, double-tap it');
    expect(read('src/overlay/help-resources.js')).toContain("row('Dictate', 'Hold while you talk; let go to type it. Double-tap for hands-free.'");
  });
});

describe('the key can be changed while practising', () => {
  it('every practice screen offers it, and never mid-take', () => {
    expect(OB).toMatch(/keyControls\('command', \{ chip: false, onChanged: \(\) => render\(\) \}\)/);
    expect(OB).toMatch(/keyControls\('dictation', \{ chip: false, onChanged: \(\) => render\(\) \}\)/);
    expect(OB).toMatch(/keyControls\('command', \{ label: 'Your AI key', busy: taking, onChanged: \(\) => draw\(\) \}\)/);
    expect(OB).toMatch(/keyControls\('dictation', \{ label: 'Your Dictation key', busy: taking, onChanged: \(\) => draw\(\) \}\)/);
  });

  it('records like Settings: main stops the hotkeys, watches Fn, and checks the key before it is saved', () => {
    const r = OB.slice(OB.indexOf('function recordHotkey('), OB.indexOf('function lonelyKeyName('));
    expect(r).toContain('API.beginShortcutCapture()');
    expect(r).toContain('API.endShortcutCapture()');
    expect(r).toMatch(/res = API\.validateShortcut \? await API\.validateShortcut\(target, accel\) : null;/);
    expect(r).toMatch(/if \(res && res\.ok === false\) \{ if \(onHint\) onHint\(res\.message/);
    expect(r).toMatch(/rec\.fn = \(down\) => \{\s*if \(down\) \{ fnAlone = held\.size === 0; return; \}/);
    expect(OB).toMatch(/API\.onShortcutFnCapture\(\(\{ down \} = \{\}\) => \{ if \(_keyRecorder\) _keyRecorder\.fn\(!!down\); \}\);/);
    // the press that records a key is never a take
    expect(OB).toMatch(/function voicePress\(which, t = Date\.now\(\)\) \{\s*if \(_keyRecorder\) return;/);
  });

  it('"No Fn key?" takes the first alternative the other hotkey is not using', () => {
    expect(OB).toMatch(/const freeAlternatives = \(which\) => \(hotkeyAlts\[which\] \|\| \[\]\)\.filter\(\(a\) => a !== shortcuts\[which\] && a !== shortcuts\[otherOf\(which\)\]\);/);
    expect(OB).toMatch(/if \(name && freeAlternatives\(which\)\.length\) row\.appendChild\(ghostLink\(`No \$\{name\} key\?`, swap/);
  });
});

describe('Fn is practised through main', () => {
  it('main forwards Fn down and up to the setup window while setup lasts, and lets go of it after', () => {
    const MAIN = read('main.js');
    const f = MAIN.slice(MAIN.indexOf('state.registerOnboardingHotkeys = () => {'), MAIN.indexOf('const hasAuthUser'));
    expect(f).toMatch(/for \(const which of _onboardingFnSlots\) send\(which, down \? 'onboarding:hotkey' : 'onboarding:hotkey-up'\);/);
    expect(f).toMatch(/fnKey\.want\('onboarding', _onboardingFnSlots\.length > 0\);/);
    expect(f).toMatch(/if \(!state\.isOnboarding\(\) \|\| state\.shortcutCaptureActive\) return;/);
    expect(f).toMatch(/state\.endOnboardingHotkeys = \(\) => \{[\s\S]*?want\('onboarding', false\)/);
    expect(read('ipc/auth.js')).toMatch(/shortcuts\.registerShortcut\(store, deps\.clipboardAndCapture\);\s*\/\/ After the real hotkeys[^\n]*\n\s*try \{ state\.endOnboardingHotkeys && state\.endOnboardingHotkeys\(\); \} catch \{/);
    expect(read('preload.js')).toMatch(/onOnboardingHotkeyRelease: \(cb\) => ipcRenderer\.on\("onboarding:hotkey-up", \(_, which\) => cb\(which\)\),/);
    expect(OB).toMatch(/API\.onOnboardingHotkeyRelease\(\(which\) => \{ if \(!_keyRecorder\) practice\.release\(which\); \}\);/);
  });
});

describe('setup takes one key or a combination (2026-11-05)', () => {
  // "allow the ability to either add single hotkeys, or double combos like
  // alt+1 or cmd+1". The recorder always took both (the real page is driven
  // by scripts/onboarding-practice-probe.js: ⌥ 1, ⌘ 2 and ⌥ 3 saved before and
  // after); nothing on screen said so until a key was refused. accelFromEvent
  // runs as written here, and every prompt names a combination.
  const grab = (start, end) => OB.slice(OB.indexOf(start), OB.indexOf(end, OB.indexOf(start)));
  const code = grab('function accelFromEvent(', '/* live shortcut settings');
  const make = (isMac) => new Function('IS_MAC', `${code}; return accelFromEvent;`)(isMac);
  const ev = (c, k, mods = {}) => ({ code: c, key: k, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });

  it('a modifier and a key is a hotkey: ⌥ 1 and ⌘ 1 on a Mac, Alt+1 and Ctrl+1 on Windows', () => {
    const mac = make(true);
    const win = make(false);
    expect(mac(ev('Digit1', '¡', { altKey: true }))).toBe('Alt+1');
    expect(mac(ev('Digit1', '1', { metaKey: true }))).toBe('Command+1');
    expect(win(ev('Digit1', '1', { altKey: true }))).toBe('Alt+1');
    expect(win(ev('Digit1', '1', { ctrlKey: true }))).toBe('Control+1');
  });

  it('a key with no modifier, or a modifier alone, is no combination (one key alone is the solo-key path)', () => {
    const mac = make(true);
    expect(mac(ev('Digit1', '1'))).toBe(null);
    expect(mac(ev('AltLeft', 'Alt', { altKey: true }))).toBe(null);
  });

  it('every prompt says a combination works, with this platform\'s own example', () => {
    expect(OB).toMatch(/const comboExample = \(\) => formatAccel\('Alt\+1'\)\.join\(' '\);/);
    expect(OB).toMatch(/say\(`Press a combination like \$\{comboExample\(\)\}, or hold one key on its own and let go\. Esc cancels\.`/);
    expect(OB).toMatch(/hint\.textContent = `A combination like \$\{comboExample\(\)\}, or one key on its own\. Esc cancels\.`/);
    expect(OB).toMatch(/Or press it with another key, like \$\{comboExample\(\)\}\./);
  });
});
