// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'events';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import path from 'path';

// "the fn is not an option to select in the hotkeys … if wispr flow is open,
// and i hit the fn key which is assigned for dictation for wispr flow, it will
// override the emoji menu and use dictation for wispr flow."
//
// No page and no uiohook sees the Fn (🌐) key, so lib/fnKey.js runs a thread
// (lib/fnKeyWorker.js) with an event tap on modifier changes while QuickMind
// wants the key, and keeps the key from macOS meanwhile (the emoji picker).
// The tap itself needs a Mac; what is held here is everything around it.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const { createFnKey, STOP_WAIT_MS } = require_(path.join(D, 'lib', 'fnKey.js'));

// A thread as lib/fnKey.js sees one: messages out, 'stop' in, an exit.
function fakeThreads() {
  const made = [];
  const spawn = (file, data) => {
    const w = new EventEmitter();
    Object.assign(w, { file, data, posted: [], terminated: false });
    w.postMessage = (m) => w.posted.push(m);
    w.terminate = () => { w.terminated = true; w.emit('exit', 1); };
    made.push(w);
    return w;
  };
  return { made, spawn };
}

function harness({ available = true, tap = 'hid' } = {}) {
  const threads = fakeThreads();
  const timers = [];
  const fk = createFnKey({
    isAvailable: () => available,
    spawn: threads.spawn,
    workerPath: '/x/fnKeyWorker.js',
    tapLevel: () => tap,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.cleared = true; },
    log: { log() {}, warn() {} },
  });
  const fire = () => { for (const t of timers.splice(0)) if (!t.cleared) t.fn(); };
  return { fk, threads, timers, fire };
}

describe('lib/fnKey.js: the watch runs only while QuickMind wants the key', () => {
  let h;
  beforeEach(() => { h = harness(); });

  it('one thread for any number of reasons, keeping Fn from the system while it runs', () => {
    h.fk.want('hotkey', true);
    h.fk.want('capture', true);
    expect(h.threads.made).toHaveLength(1);
    const [w] = h.threads.made;
    expect(w.file).toBe('/x/fnKeyWorker.js');
    expect(w.data.tap).toBe('hid');
    expect(Atomics.load(w.data.flag, 0)).toBe(1);
    expect(h.fk.status()).toMatchObject({ wants: ['hotkey', 'capture'], keeping: true });
  });

  it('nobody wants it: the thread is asked to take its tap down, and Fn is the system’s again at once', () => {
    h.fk.want('hotkey', true);
    h.fk.want('capture', true);
    const [w] = h.threads.made;
    h.fk.want('capture', false);
    expect(w.posted).toEqual([]);               // the hotkey still wants it
    h.fk.want('hotkey', false);
    expect(w.posted).toEqual(['stop']);
    expect(Atomics.load(w.data.flag, 0)).toBe(0);
    expect(h.fk.status().state).toBe('off');
    w.emit('exit', 0);                          // it ended by itself…
    h.fire();
    expect(w.terminated).toBe(false);           // …so it is never terminated
  });

  it('a thread that does not end within a second of "stop" is terminated', () => {
    expect(STOP_WAIT_MS).toBe(1000);
    h.fk.want('hotkey', true);
    const [w] = h.threads.made;
    h.fk.want('hotkey', false);
    expect(h.timers[0].ms).toBe(STOP_WAIT_MS);
    h.fire();
    expect(w.terminated).toBe(true);
  });

  it('Fn going down and up reaches every listener; a thread on its way out says nothing more', () => {
    const got = [];
    const off = h.fk.onChange((e) => got.push(e.down));
    h.fk.want('hotkey', true);
    const [w] = h.threads.made;
    w.emit('message', { type: 'fn', down: true, t: 1 });
    w.emit('message', { type: 'fn', down: false, t: 2 });
    expect(got).toEqual([true, false]);
    // stopped and started again before the old one ended: only the new one counts
    h.fk.want('hotkey', false);
    h.fk.want('hotkey', true);
    const w2 = h.threads.made[1];
    w.emit('message', { type: 'fn', down: true, t: 3 });
    w2.emit('message', { type: 'fn', down: true, t: 4 });
    expect(got).toEqual([true, false, true]);
    w.emit('exit', 0);                          // the old one's end does not end the new one
    expect(h.fk.status().state).toBe('starting');
    off();
    w2.emit('message', { type: 'fn', down: false, t: 5 });
    expect(got).toEqual([true, false, true]);
  });

  it('a refused tap (no Accessibility yet) is tried again the next time the key is wanted', () => {
    h.fk.want('hotkey', true);
    const [w] = h.threads.made;
    w.emit('message', { type: 'error', message: 'the event tap was refused (is Accessibility on for QuickMind?)' });
    w.emit('exit', 0);
    expect(h.fk.status()).toMatchObject({ state: 'failed', error: expect.stringMatching(/Accessibility/) });
    h.fk.want('hotkey', true);                  // hotkeys registered again
    expect(h.threads.made).toHaveLength(2);
    h.threads.made[1].emit('message', { type: 'ready', tap: 'hid' });
    expect(h.fk.status().state).toBe('on');
  });

  it('a thread that cannot be made is a failure, not a crash', () => {
    const fk = createFnKey({ isAvailable: () => true, spawn: () => { throw new Error('no workers'); }, log: { log() {}, warn() {} } });
    expect(() => fk.want('hotkey', true)).not.toThrow();
    expect(fk.status()).toMatchObject({ state: 'failed', error: 'no workers' });
  });

  it('off a Mac (or with QM_FN=0) nothing starts', () => {
    const off = harness({ available: false });
    off.fk.want('hotkey', true);
    expect(off.threads.made).toHaveLength(0);
    expect(off.fk.available()).toBe(false);
  });

  it('QM_FN_TAP=session puts the tap at the session level', () => {
    const s = harness({ tap: 'session' });
    s.fk.want('hotkey', true);
    expect(s.threads.made[0].data.tap).toBe('session');
  });

  it('says it kept the 🌐 key the first three times a launch, then quietly', () => {
    const lines = [];
    const t = fakeThreads();
    const fk = createFnKey({ isAvailable: () => true, spawn: t.spawn, traceOn: () => false, log: { log: (l) => lines.push(l), warn() {} } });
    fk.want('hotkey', true);
    expect(t.made[0].data.trace).toBe(false);
    for (let i = 0; i < 5; i++) t.made[0].emit('message', { type: 'globe-kept' });
    expect(lines.filter((l) => l.includes('kept the 🌐 key'))).toHaveLength(3);
  });

  it('the trace says what a 🌐 press sends, line by line', () => {
    const lines = [];
    const t = fakeThreads();
    const fk = createFnKey({ isAvailable: () => true, spawn: t.spawn, traceOn: () => true, log: { log: (l) => lines.push(l), warn() {} } });
    fk.want('hotkey', true);
    expect(t.made[0].data.trace).toBe(true);
    t.made[0].emit('message', { type: 'trace', dt: 3, et: 14, kc: -1, flags: '800100', kept: true, bytes: 'ab01' });
    t.made[0].emit('message', { type: 'trace', dt: 0, et: 12, kc: 63, flags: '800100', kept: true, bytes: '' });
    expect(lines).toContain('[fn-key] trace +3ms systemDefined flags=0x800100 KEPT bytes=ab01');
    expect(lines).toContain('[fn-key] trace +0ms flagsChanged kc=63 flags=0x800100 KEPT');
  });
});

describe('lib/fnKeyWorker.js (runs on a Mac only; its shape is held here)', () => {
  const W = read('lib/fnKeyWorker.js');

  it('watches the keyboard (key down, key up, modifier changes) and reports Fn from its modifier change', () => {
    expect(W).toMatch(/const KEY_TYPES = \[kCGEventKeyDown, kCGEventKeyUp, kCGEventFlagsChanged\];/);
    expect(W).toMatch(/CGEventTapCreate\(w, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, callback, null\)/);
    expect(W).toMatch(/const kCGEventFlagsChanged = 12;/);
    expect(W).toMatch(/const kVK_Function = 63;/);
    expect(W).toMatch(/const kCGEventFlagMaskSecondaryFn = 0x800000;/);
    expect(W).toMatch(/if \(type === kCGEventFlagsChanged && kc === kVK_Function\) \{/);
  });

  it('keeps only the 🌐 key\'s own press (179, sent as a lone tap comes up), and only while it is wanted', () => {
    // Measured on the user's Mac: keeping the modifier change did not stop the
    // emoji picker; keeping 179 did. The modifier change, and every other key
    // (Fn+Delete, 🌐E), go through.
    expect(W).toMatch(/const GLOBE_KEYCODE = 179;/);
    expect(W).toMatch(/report\(down\);\s*return event;\s*\/\/ every app still sees Fn/);
    expect(W).toMatch(/const globe = \(type === kCGEventKeyDown \|\| type === kCGEventKeyUp\) && kc === GLOBE_KEYCODE;\s*const kept = globe && keeps\(\);/);
    expect(W).toMatch(/if \(kept\) \{[\s\S]{0,140}return null;\s*\}\s*return event;/);
    expect(W).toMatch(/catch \{\s*return event;/);
    expect(W).toMatch(/const keeps = \(\) => !!\(flag && Atomics\.load\(flag, 0\) === 1\);/);
  });

  it('the trace (QM_FN_TRACE=1) leaves out the mouse, scrolling and trackpad gestures, and never a typed key\'s bytes', () => {
    expect(W).toMatch(/const SKIP_TYPES = new Set\(\[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 18, 19, 20, 22, 23, 24, 25, 26, 27, 29, 30, 31, 32, 33, 34\]\);/);
    expect(W).toMatch(/bytes: ordinaryKey \? '' : eventBytes\(event\),/);
    expect(read('lib/fnKey.js')).toMatch(/traceOn = \(\) => process\.env\.QM_FN_TRACE === '1',/);
  });

  it('HID level first, the session when a HID tap is refused; QM_FN_TAP=session for the session only', () => {
    expect(W).toMatch(/workerData\.tap === 'session' \? \[kCGSessionEventTap\] : \[kCGHIDEventTap, kCGSessionEventTap\]/);
  });

  it('turns itself back on when macOS turns it off, and reads where Fn is now', () => {
    expect(W).toMatch(/if \(type === kCGEventTapDisabledByTimeout \|\| type === kCGEventTapDisabledByUserInput\) \{\s*if \(tap\) CGEventTapEnable\(tap, true\);[\s\S]{0,260}report\(isFn\(CGEventSourceFlagsState\(kCGEventSourceStateHIDSystemState\)\)\);/);
  });

  it('on "stop" the tap goes off and its port is invalidated before the thread ends', () => {
    const stop = W.slice(W.indexOf('function stop()'), W.indexOf('function turn()'));
    expect(stop.indexOf('CGEventTapEnable(tap, false)')).toBeGreaterThan(-1);
    expect(stop.indexOf('CFMachPortInvalidate(tap)')).toBeGreaterThan(stop.indexOf('CGEventTapEnable(tap, false)'));
    expect(stop).toMatch(/parentPort\.close\(\);/);
    expect(W).toMatch(/if \(stopping\) \{ stop\(\); return; \}/);
  });
});

describe('Fn in lib/shortcuts.js', () => {
  const S = read('lib/shortcuts.js');
  const FN_CODE = 0x1F063;

  it('"Fn" (or "Globe") parses alone to its own code, solo; with other keys it is refused', () => {
    const grab = (start, end) => S.slice(S.indexOf(start), S.indexOf(end, S.indexOf(start)));
    const code = grab('const MOD_NAMES', '/**\n * Parse a hotkey') + grab('function parseHotkeyStr', '/**\n * Resolve');
    const { parseHotkeyStr } = new Function('KEY_NAME_TO_CODE', 'SOLO_CODES', 'FN_CODE', `${code}; return { parseHotkeyStr };`)({ z: 44 }, new Set(), FN_CODE);
    expect(parseHotkeyStr('Fn')).toEqual({ mods: new Set(), keycode: FN_CODE, mouseButton: null, solo: true, fn: true });
    expect(parseHotkeyStr('Globe').fn).toBe(true);
    expect(parseHotkeyStr('Ctrl+Fn')).toBeNull();
    expect(parseHotkeyStr('Alt+Z').fn).toBeUndefined();
  });

  it('labelled "Fn", no warm-up sound modifier, a Mac only, and the watch follows the hotkeys', () => {
    expect(S).toMatch(/if \(parsed\.fn\) return 'Fn';/);
    expect(S).toMatch(/\.filter\(\(p\) => p && p\.mods && !p\.fn\)/);
    expect(S).toMatch(/if \(_preParsed\.fn && !require\('\.\/fnKey'\)\.available\(\)\) \{\s*return \{ ok: false, message: 'The Fn key works as a shortcut on a Mac\.' \};/);
    expect(S).toMatch(/require\('\.\/fnKey'\)\.want\('hotkey', \[mainParsed, dictParsed, stripParsed\]\.some\(\(p\) => !!\(p && p\.fn\)\)\);/);
  });

  it('Fn feeds the solo key watcher(s) for it, and not while a shortcut is being recorded', () => {
    const fn = S.slice(S.indexOf("require('./fnKey').onChange("), S.indexOf("uIOhook.on('keydown'"));
    expect(fn).toMatch(/if \(state\.shortcutCaptureActive\) return;/);
    expect(fn).toMatch(/if \(s\.sm\.keycode !== FN_CODE\) continue;/);
    expect(fn).toMatch(/if \(down\) s\.sm\.keydown\(FN_CODE, \{ othersHeld: _mods\.ctrl \|\| _mods\.alt \|\| _mods\.shift \|\| _mods\.meta \}\);\s*else s\.sm\.keyup\(FN_CODE\);/);
  });
});

describe('recording Fn', () => {
  it('main forwards Fn to the recording window, and keeps it from the system while it records', () => {
    const P = read('ipc/settings.js');
    const begin = P.slice(P.indexOf('ipcMain.on("shortcut-capture-begin"'), P.indexOf('ipcMain.on("shortcut-capture-end"'));
    expect(begin).toMatch(/_captureWebContents\.send\('shortcut-fn-capture', \{ down \}\);/);
    expect(begin).toMatch(/fnKey\.want\('capture', true\);/);
    // let go only after the hotkeys are registered again, so a just-recorded
    // Fn keeps its watch instead of stopping and starting it
    const end = P.slice(P.indexOf('ipcMain.on("shortcut-capture-end"'));
    expect(end.indexOf("want('capture', false)")).toBeGreaterThan(end.indexOf('shortcuts.registerShortcut(store, clipboardAndCapture)'));
    expect(end).toMatch(/if \(_captureFnOff\) \{ _captureFnOff\(\); _captureFnOff = null; \}/);
  });

  it('both preloads hand the key to the page', () => {
    for (const f of ['preload.js', 'preload-strip.js']) {
      expect(read(f)).toMatch(/onShortcutFnCapture: \(cb\) => ipcRenderer\.on\("shortcut-fn-capture", \(_, data\) => cb\(data \|\| \{\}\)\),/);
    }
  });

  it('main window: Fn pressed and let go alone is recorded as "Fn"; with another key it is not', () => {
    const R = read('src/overlay/shortcut-recorder.js');
    expect(R).toMatch(/if \(down\) \{ _fnAlone = _held\.size === 0; return; \}/);
    expect(R).toMatch(/State\.shortcutParts = new Set\(\['Fn'\]\);/);
    expect(R).toMatch(/_fnAlone = false; {3}\/\/ Fn with another key is not Fn alone/);
    expect(R).toMatch(/\/\/ The Fn \(🌐\) key on a Mac \(lib\/fnKey\.js\): types nothing either\.\s*'Fn',/);
  });

  it('strip settings: the strip toggle (the one that takes a key on its own) records "Fn" the same way', () => {
    const H = read('src/strip/hotkey-capture.js');
    expect(H).toMatch(/if \(!_captureMouse \|\| !solo\) return;\s*if \(down\) \{ _fnAlone = _held\.size === 0; return; \}\s*if \(!_fnAlone\) return;\s*_fnAlone = false;\s*inp\.value = 'Fn';\s*inp\.blur\(\);/);
    expect(H).toMatch(/inp\.addEventListener\('keydown', \(\) => \{ _fnAlone = false; \}, true\);/);
  });
});
