import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// ── THE MIC OPENS BEFORE MAIN DOES ANYTHING HEAVY ───────────────────────────
//
// "it won't catch the first 1-3 words", with the mic open only while recording
// (Wispr Flow's way, which the user wants). A renderer's getUserMedia waits on
// Electron's main thread, both to be granted and to start. Measured in a real
// Electron 43 (scripts/mic-open-probe.js): main free, the mic opened in 4–6 ms;
// main blocked 300 ms right after the start went out, 304–306 ms; 800 ms,
// 804–807 ms, with or without QuickMind's permission handler, and the same
// when blocked only after the grant. And main was blocked right then on every
// press: a dictation read the text before the caret through a synchronous
// Accessibility call (macOS lets an app take seconds to answer one; Chrome
// builds a page's whole tree the first time it is asked), and paused the
// music; a command also started the screen and selection reads and the strip.
//
// lib/micFirst.js holds that work until the pill says its mic is open. With
// main blocked 600 ms after each press, the probe opened the mic 604–605 ms
// after the press in the old order and 4–5 ms after it through the gate.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const squash = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
const req = createRequire(import.meta.url);
const { createMicFirst, MAX_WAIT_MS } = req(path.join(DESKTOP, 'lib', 'micFirst.js'));

function clock() {
  const C = { t: 0, timers: [], logs: [] };
  C.mf = createMicFirst({
    setTimer: (fn, ms) => { const h = { fn, at: C.t + ms }; C.timers.push(h); return h; },
    clearTimer: (h) => { C.timers = C.timers.filter((x) => x !== h); },
    now: () => C.t,
    log: (l) => C.logs.push(l),
  });
  C.advance = (ms) => {
    C.t += ms;
    const due = C.timers.filter((h) => h.at <= C.t).sort((a, b) => a.at - b.at);
    C.timers = C.timers.filter((h) => h.at > C.t);
    for (const h of due) h.fn();
  };
  return C;
}

describe('the gate (lib/micFirst.js)', () => {
  it('holds the work after a press until the pill says its mic is open, then runs it in order', () => {
    const C = clock();
    const ran = [];
    C.mf.press();
    C.mf.after(() => ran.push('field read'));
    C.mf.after(() => ran.push('music'));
    C.advance(50);
    expect(ran).toEqual([]);
    C.mf.opened(true);
    expect(ran).toEqual(['field read', 'music']);
    expect(C.mf.waiting).toBe(false);
  });

  it('a take that did not happen drops its work: no field read for a recording that is not there', () => {
    for (const end of [(mf) => mf.opened(false), (mf) => mf.cancel('the pill refused the start')]) {
      const C = clock();
      const ran = [];
      C.mf.press();
      C.mf.after(() => ran.push('field read'));
      end(C.mf);
      C.advance(MAX_WAIT_MS + 1);
      expect(ran).toEqual([]);
    }
  });

  it('a result held for a dropped take resolves empty, so nothing waits on it forever', async () => {
    const C = clock();
    C.mf.press();
    const screen = C.mf.later(() => 'the screen');
    C.mf.cancel();
    await expect(screen).resolves.toBeUndefined();
    const C2 = clock();
    C2.mf.press();
    const screen2 = C2.mf.later(() => Promise.resolve('the screen'));
    C2.mf.opened();
    await expect(screen2).resolves.toBe('the screen');
  });

  it('if the pill never says, the work runs anyway once the wait is up', () => {
    const C = clock();
    const ran = [];
    C.mf.press();
    C.mf.after(() => ran.push('field read'));
    C.advance(MAX_WAIT_MS - 1);
    expect(ran).toEqual([]);
    C.advance(1);
    expect(ran).toEqual(['field read']);
    expect(MAX_WAIT_MS).toBeGreaterThanOrEqual(1500);   // a Bluetooth headset can take a second to open
  });

  it('with no press waiting, work runs on the next tick', () => {
    const C = clock();
    const ran = [];
    C.mf.after(() => ran.push('now'));
    expect(ran).toEqual([]);
    C.advance(0);
    expect(ran).toEqual(['now']);
  });

  it('a second press runs the first take\'s work, and a late word for it is harmless', () => {
    const C = clock();
    const ran = [];
    C.mf.press();
    C.mf.after(() => ran.push('first'));
    C.mf.press();
    expect(ran).toEqual(['first']);
    C.mf.after(() => ran.push('second'));
    C.mf.opened(true);
    C.mf.opened(true);
    expect(ran).toEqual(['first', 'second']);
  });

  it('the last take\'s idle, landing just after a new press, does not drop the new take\'s work', () => {
    const C = clock();
    const ran = [];
    C.mf.press();
    C.mf.after(() => ran.push('new take'));
    C.advance(2);
    C.mf.cancel('idle', { minAgeMs: 50 });   // the previous take's idle, a moment late
    C.mf.opened(true);
    expect(ran).toEqual(['new take']);
    const C2 = clock();
    const ran2 = [];
    C2.mf.press();
    C2.mf.after(() => ran2.push('field read'));
    C2.advance(180);                          // Escape, a human beat after the press
    C2.mf.cancel('idle', { minAgeMs: 50 });
    C2.mf.opened(true);
    expect(ran2).toEqual([]);
  });

  it('one job that throws does not stop the rest', () => {
    const C = clock();
    const ran = [];
    C.mf.press();
    C.mf.after(() => { throw new Error('no Accessibility'); });
    C.mf.after(() => ran.push('music'));
    C.mf.opened(true);
    expect(ran).toEqual(['music']);
    expect(C.logs.join('\n')).toMatch(/a job threw: no Accessibility/);
  });
});

describe('main holds its press work for the mic', () => {
  const SC = read('lib/shortcuts.js');
  const S = squash(SC);
  const PILL = squash(read('ipc/pill.js'));

  it('a hotkey: the press is marked before the start goes out, the field read after the mic', () => {
    const fn = S.slice(S.indexOf('functiontriggerFloatingPill(config){'), S.indexOf('constMAC_DEFAULT_MAIN_SHORTCUT'));
    expect(fn.indexOf('_micFirst.press();')).toBeGreaterThan(-1);
    expect(fn.indexOf('_micFirst.press();')).toBeLessThan(fn.indexOf("webContents.send('pill-start-recording'"));
    const held = fn.slice(fn.indexOf('_micFirst.after(()=>{'));
    expect(held).toMatch(/^_micFirst\.after\(\(\)=>\{try\{constpill=require\('\.\.\/ipc\/pill'\);pill\.captureFieldContext\(\);/);
    expect(fn).not.toContain('setImmediate(');
  });

  // "If there is no audio to pause, it's perfect." Held behind the mic and the
  // field read, the pause let Spotify play into the first words for half a
  // second to a second: the mic open, the Accessibility read, then osascript.
  it('the music stops at the press, beside the mic, never after it', () => {
    const fn = S.slice(S.indexOf('functiontriggerFloatingPill(config){'), S.indexOf('constMAC_DEFAULT_MAIN_SHORTCUT'));
    const pause = fn.indexOf("require('../ipc/pill').pauseMedia(config.t0);");
    expect(pause).toBeGreaterThan(fn.indexOf("webContents.send('pill-start-recording'"));
    expect(pause).toBeLessThan(fn.indexOf('_micFirst.after('));
    expect(fn.slice(fn.indexOf('_micFirst.after('))).not.toContain('pauseMedia');
    for (const ch of ['pill-trigger-dictation', 'pill-trigger-command', 'floating-btn-trigger']) {
      const at = PILL.indexOf(`ipcMain.on("${ch}"`);
      const body = PILL.slice(at, PILL.indexOf('ipcMain.on(', at + 10));
      expect(body.indexOf('pauseMedia();'), ch).toBeGreaterThan(body.indexOf('micFirst.press();'));
      expect(body, ch).not.toMatch(/micFirst\.after\(\(\)=>\{[^}]*pauseMedia/);
    }
    // A command started from the pill: not after its selection read either.
    const btn = PILL.slice(PILL.indexOf('ipcMain.on("floating-btn-trigger"'));
    expect(btn.indexOf('pauseMedia();')).toBeLessThan(btn.indexOf('awaitgetSelectedText()'));
  });

  it('a command: the strip, the screen, the selection and the editability probe all wait for the mic', () => {
    const cb = S.slice(S.indexOf('_voiceStarts.command=({downAt,takeId}={})=>{'), S.indexOf('_voiceStarts.dictation=({downAt,takeId}={})=>{'));
    expect(cb.length).toBeGreaterThan(500);
    expect(cb).not.toContain('process.nextTick(');
    expect(cb).toContain("_micFirst.after(()=>{try{expandStrip(store,{screenContext:'',mode:'command',hidden:true});}");
    // both paths: the strip already open, and not
    expect(cb.match(/_micFirst\.later\(\(\)=>captureScreenContextFromActiveWindow\(\)\)/g)).toHaveLength(2);
    expect(cb).not.toMatch(/:captureScreenContextFromActiveWindow\(\)\)\.catch/);
    // _whileOwnCopy: the read's own ⌘C / Ctrl+C is not the user's key to a held
    // solo hotkey (command-hold-selection.test.js). It still waits for the mic.
    expect(cb).toContain('_micFirst.later(()=>_whileOwnCopy(()=>getSelectedText())).then(selectedText=>{');
    expect(cb).toContain("_micFirst.after(()=>{try{require('./winFocus').isFocusedControlEditableUIA()");
  });

  it('the pill\'s word runs it; a refused start or a take that ended first drops it', () => {
    expect(PILL).toContain('ipcMain.on("pill-mic-live",(_e,ok)=>{micFirst.opened(ok!==false);});');
    const refused = PILL.slice(PILL.indexOf('ipcMain.on("floating-pill-start-refused"'), PILL.indexOf('setDictationRecording(false);', PILL.indexOf('ipcMain.on("floating-pill-start-refused"')));
    expect(refused).toContain("micFirst.cancel('thepillrefusedthestart');");
    const idle = PILL.slice(PILL.indexOf('ipcMain.on("floating-pill-idle"'), PILL.indexOf('resumeMedia();', PILL.indexOf('ipcMain.on("floating-pill-idle"')));
    expect(idle).toContain("micFirst.cancel('thetakeendedbeforeitsmicopened',{minAgeMs:50});");
  });

  it('a click on the pill: the start first, the field read after the mic', () => {
    for (const ch of ['pill-trigger-dictation', 'pill-trigger-command', 'floating-btn-trigger']) {
      const at = PILL.indexOf(`ipcMain.on("${ch}"`);
      const body = PILL.slice(at, PILL.indexOf('ipcMain.on(', at + 10));
      expect(body, ch).toContain('micFirst.press();');
      expect(body, ch).toContain('micFirst.after(()=>{_captureFieldContext();});');
      // never the read itself before the start is out
      expect(body.indexOf('_captureFieldContext();'), ch).toBeGreaterThan(body.indexOf('micFirst.after('));
    }
    const cmd = PILL.slice(PILL.indexOf('ipcMain.on("pill-trigger-command"'), PILL.indexOf('ipcMain.on("floating-btn-trigger"'));
    expect(cmd).toContain('micFirst.later(()=>captureScreenContextFromActiveWindow())');
  });
});

describe('the pill asks for the mic first and says when it is open', () => {
  const FB = squash(read('floating-btn.js'));
  const start = FB.slice(FB.indexOf('asyncfunctionstartRec(){'), FB.indexOf('rec.start(100);'));

  it('getUserMedia goes out before the page asks main for anything else', () => {
    const ask = start.indexOf('constmicPromise=_mic?_mic.acquire()');
    expect(ask).toBeGreaterThan(-1);
    for (const later of ['window.QMSound.prime()', "_logSoundDelay('start'", 'window.QMSound.hold(true)', 'setState(S.LISTENING);']) {
      expect(start.indexOf(later), later).toBeGreaterThan(ask);
    }
  });

  it('it tells main the moment the mic is open, or that it will not be', () => {
    const opened = start.indexOf('const_m=awaitmicPromise;');
    // open, and still this take's: yes. A take that ended while the mic opened
    // says nothing (main dropped its work at the idle; a word now would land
    // on the next take's). No mic at all: no.
    expect(start.slice(opened)).toMatch(/^const_m=awaitmicPromise;_takeId=_m\.take;if\(!_mine\(\)\)\{[^}]*return;\}try\{window\.floatAPI\.micLive\(true\);\}/);
    expect(FB).toContain('elsetry{window.floatAPI.micLive(false);}');
    expect(read('preload-strip.js')).toContain('micLive: (ok) => ipcRenderer.send("pill-mic-live", !!ok),');
  });

  it('the Deepgram socket is asked for only once the mic is open (deepgram:start runs on main)', () => {
    expect(start.indexOf('window.floatAPI.startStream(mt)')).toBeGreaterThan(start.indexOf('const_m=awaitmicPromise;'));
  });
});
