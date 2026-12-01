import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * THE HOTKEY SOUNDS ARRIVED LATE. Two causes, neither of them the sound.
 *
 * 1. The start message waited on process launches. On macOS a hotkey launched
 *    up to three osascripts (the focused app, the focused field, the media
 *    pause), on the main thread, before telling the strip to start; the strip
 *    plays the sound the moment that message lands.
 *
 * 2. The speakers were asleep. Chromium's Web Audio stops the real output
 *    after 30 silent seconds while the context still reports 'running', and
 *    the next sound waits for the device to wake. Between dictations the app
 *    is silent far longer than that. uiSound now keeps the output awake a beat
 *    before a hotkey (its modifier going down) and through a recording.
 */

const require_ = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');

// A stand-in AudioContext that records what the keep-awake does.
class FakeCtx {
  constructor() {
    this.state = 'running';
    this.currentTime = 0;
    this.sampleRate = 48000;
    this.destination = { id: 'speakers' };
    this.sources = [];
  }
  createConstantSource() {
    const node = {
      offset: { value: 1 },
      connectedTo: null, started: false, stopped: false, disconnected: false,
      connect(dest) { this.connectedTo = dest; return dest; },
      start() { this.started = true; },
      stop() { this.stopped = true; },
      disconnect() { this.disconnected = true; },
    };
    this.sources.push(node);
    return node;
  }
  resume() { this.state = 'running'; return Promise.resolve(); }
}

describe('the output is kept awake exactly when a sound is about to be wanted', () => {
  let S;
  let ctx;
  const SOUND_PATH = require_.resolve(path.join(DESKTOP, 'lib', 'uiSound.js'));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-09T12:00:00Z'));
    globalThis.AudioContext = function AudioContext() { ctx = new FakeCtx(); return ctx; };
    delete require_.cache[SOUND_PATH];
    S = require_(SOUND_PATH);
  });
  afterEach(() => {
    delete globalThis.AudioContext;
    delete require_.cache[SOUND_PATH];
    vi.useRealTimers();
  });

  it('warm(): a -120 dB offset into the speakers, then quiet again', () => {
    expect(S.isAwake()).toBe(false);
    expect(S.warm(3000)).toBe(true);
    expect(ctx.sources).toHaveLength(1);
    const [node] = ctx.sources;
    expect(node.connectedTo).toBe(ctx.destination);
    expect(node.started).toBe(true);
    // Not zero (which is all Chromium's silence check looks at), and nowhere
    // near anything a speaker can reproduce.
    expect(node.offset.value).toBeGreaterThan(0);
    expect(node.offset.value).toBeLessThanOrEqual(1e-5);
    expect(S.isAwake()).toBe(true);
    vi.advanceTimersByTime(2900);
    expect(node.stopped).toBe(false);
    vi.advanceTimersByTime(200);
    expect(node.stopped).toBe(true);
    expect(node.disconnected).toBe(true);
    expect(S.isAwake()).toBe(false);
  });

  it('warming again extends the same keep-awake rather than stacking a second', () => {
    S.warm(3000);
    vi.advanceTimersByTime(2000);
    S.warm(3000);
    expect(ctx.sources).toHaveLength(1);
    vi.advanceTimersByTime(2000);        // 4s in: past the first, inside the second
    expect(ctx.sources[0].stopped).toBe(false);
    vi.advanceTimersByTime(1200);
    expect(ctx.sources[0].stopped).toBe(true);
  });

  it('hold(): awake for a whole recording, however long; asleep once it ends', () => {
    S.hold(true);
    vi.advanceTimersByTime(5 * 60 * 1000);   // a five-minute dictation
    expect(ctx.sources[0].stopped).toBe(false);
    S.hold(false);
    expect(ctx.sources[0].stopped).toBe(true);
    expect(S.isAwake()).toBe(false);
  });

  it('a hold nobody released lets go by itself', () => {
    S.hold(true);
    vi.advanceTimersByTime(16 * 60 * 1000);
    expect(ctx.sources[0].stopped).toBe(true);
  });

  it('releasing a hold keeps a warm that is still running', () => {
    S.warm(3000);
    S.hold(true);
    S.hold(false);
    expect(ctx.sources[0].stopped).toBe(false);
    vi.advanceTimersByTime(3100);
    expect(ctx.sources[0].stopped).toBe(true);
  });

  it('no Web Audio: nothing to keep awake, and nothing thrown', () => {
    delete globalThis.AudioContext;
    delete require_.cache[SOUND_PATH];
    const bare = require_(SOUND_PATH);
    expect(bare.warm()).toBe(false);
    expect(bare.hold(true)).toBe(false);
    expect(bare.hold(false)).toBe(false);
    expect(bare.isAwake()).toBe(false);
  });
});

describe('which key presses wake the sound (lib/soundWarm.js)', () => {
  const W = require_(path.join(DESKTOP, 'lib', 'soundWarm.js'));

  it('the modifiers of the command and dictation hotkeys, and only those', () => {
    // macOS defaults: Option+Z and Option+Space.
    expect(W.warmModsFor([{ alt: true }, { alt: true }])).toEqual({ ctrl: false, alt: true, shift: false, meta: false });
    // Windows: Ctrl+Win to dictate.
    expect(W.warmModsFor([{ ctrl: true, meta: true }, null])).toEqual({ ctrl: true, alt: false, shift: false, meta: true });
    // A hotkey with no modifier (a mouse button, a bare F-key) gives no warning.
    expect(W.warmModsFor([{}])).toEqual({ ctrl: false, alt: false, shift: false, meta: false });
  });

  it('at most once a second: modifiers are pressed all day', () => {
    const mods = { ctrl: false, alt: true, shift: false, meta: false };
    expect(W.shouldWarmSound('alt', mods, 10_000, 0)).toBe(true);
    expect(W.shouldWarmSound('alt', mods, 10_400, 10_000)).toBe(false);
    expect(W.shouldWarmSound('alt', mods, 11_000, 10_000)).toBe(true);
    expect(W.shouldWarmSound('shift', mods, 20_000, 0)).toBe(false);   // not a hotkey modifier
    expect(W.shouldWarmSound(null, mods, 20_000, 0)).toBe(false);      // not a modifier at all
  });
});

describe('the wiring', () => {
  const SC = read('lib', 'shortcuts.js');
  const FB = read('floating-btn.js');
  const PRE = read('preload-strip.js');

  it('the start message goes out before anything that launches a process', () => {
    const fn = SC.slice(SC.indexOf('function triggerFloatingPill(config) {'), SC.indexOf('// ── Registration'));
    const send = fn.indexOf("webContents.send('pill-start-recording'");
    expect(send).toBeGreaterThan(-1);
    expect(send).toBeLessThan(fn.indexOf('setDictationRecording(true, config.mode)'));
    expect(send).toBeLessThan(fn.indexOf('pill.captureFieldContext()'));
    expect(send).toBeLessThan(fn.indexOf('.pauseMedia(config.t0)'));
    // …and they wait for the pill's mic to open, not just for the start to
    // go out: its getUserMedia waits on this thread (lib/micFirst.js).
    expect(fn.indexOf('_micFirst.press();')).toBeLessThan(send);
    expect(fn).toMatch(/_micFirst\.after\(\(\) => \{\s+try \{\s+const pill = require\('\.\.\/ipc\/pill'\);/);
    // …and it carries the key time for the timing log.
    expect(fn).toContain("{ ...config, t0: config.t0 || Date.now() }");
  });

  it('dictation on macOS: the focused-app osascript waits until the start is out', () => {
    // The app is captured before the start now (2026-10-24), so the app name
    // the start carries is this dictation's: natively on macOS, a millisecond
    // (lib/macSelection.js). The osascript is only the fallback, and it still
    // waits: captureLastFocusedApp launches it on setImmediate.
    const cb = SC.slice(SC.indexOf('_voiceStarts.dictation = ({ downAt, takeId } = {}) => {'), SC.indexOf("addVoiceHotkey('dictation'"));
    expect(cb.indexOf('captureLastFocusedApp();')).toBeGreaterThan(-1);
    expect(cb.indexOf('captureLastFocusedApp();')).toBeLessThan(cb.indexOf('triggerFloatingPill('));
    const FT = read('lib/focusTracker.js');
    const cap = FT.slice(FT.indexOf('function captureLastFocusedApp() {'), FT.indexOf('} else if (process.platform === "linux") {'));
    expect(cap.indexOf("require('./macSelection').frontmostAppName()")).toBeLessThan(cap.indexOf('setImmediate(() => exec('));
  });

  it('command: the screen capture starts after the start message, on both paths', () => {
    const cb = SC.slice(SC.indexOf('_voiceStarts.command = ({ downAt, takeId } = {}) => {'), SC.indexOf('// ─ 2) Dictation shortcut'));
    const triggers = [...cb.matchAll(/triggerFloatingPill\(\{/g)].map((m) => m.index);
    const captures = [...cb.matchAll(/captureScreenContextFromActiveWindow\(\)/g)].map((m) => m.index);
    expect(triggers).toHaveLength(2);
    expect(captures).toHaveLength(2);
    expect(captures[0]).toBeGreaterThan(triggers[0]);
    expect(captures[1]).toBeGreaterThan(triggers[1]);
  });

  it('command with the strip open pauses media once (a second press of play/pause resumed it)', () => {
    const cb = SC.slice(SC.indexOf('_voiceStarts.command = ({ downAt, takeId } = {}) => {'), SC.indexOf('// ─ 2) Dictation shortcut'));
    const expanded = cb.slice(cb.indexOf("if (state.pillViewMode === 'expanded') {"), cb.indexOf('return true;', cb.indexOf("if (state.pillViewMode === 'expanded') {")));
    expect(expanded).toContain('triggerFloatingPill({');
    expect(expanded).not.toMatch(/pauseMedia\(\)/);
  });

  it('a hotkey modifier going down wakes the output', () => {
    expect(SC).toContain("if (!state.shortcutCaptureActive && MODIFIER_CODES.has(e.keycode)) _maybeWarmSound(e.keycode);");
    expect(SC).toContain("win.webContents.send('sound-warm');");
    expect(SC).toContain('_warmMods = warmModsFor([mainParsed, dictParsed]');
    expect(PRE).toContain('onSoundWarm: (cb) => ipcRenderer.on("sound-warm", () => cb()),');
    expect(FB).toMatch(/window\.floatAPI\.onSoundWarm\(\(\) => \{\s+try \{ window\.QMSound && window\.QMSound\.warm\(\); \}/);
  });

  it('awake for the whole recording, released where every recording ends', () => {
    const start = FB.slice(FB.indexOf('async function startRec()'), FB.indexOf('setState(S.LISTENING);', FB.indexOf('async function startRec()')));
    expect(start.indexOf('playStartSound();')).toBeLessThan(start.indexOf('window.QMSound.hold(true)'));
    const idle = FB.slice(FB.indexOf('function returnToIdle() {'), FB.indexOf('function returnToIdle() {') + 600);
    expect(idle).toContain('window.QMSound.hold(false)');
  });

  it('every start and stop logs how late its sound was, warm or cold', () => {
    expect(FB).toMatch(/\[sound\] \$\{_soundMode\(\)\} \$\{dir\}: \$\{Date\.now\(\) - t0\}ms after the key/);
    expect(FB).toContain("_logSoundDelay('start', window._hotkeyAt);");
    expect(FB).toContain("_logSoundDelay('stop', d && d.t0);");
    expect(PRE).toContain('onPttStop: (cb) => ipcRenderer.on("ptt-stop", (_, d) => cb(d || {})),');
    expect(SC).toContain("_toPill('hands-free-stop', { t0: Date.now(), takeId });");
    expect(SC).toContain("_toPill('ptt-stop', { t0: Date.now(), takeId });");
  });

  it('Windows notices a voice key coming up within 20ms, not 50', () => {
    expect(SC).toMatch(/if \(!held\) w\.fire\(\);\s*\}, 20\);/);
  });
});
