// @vitest-environment node
/**
 * QuickMind Assistant and the user, both at the Mac (ADR 0025).
 *
 * 2026-10-12, in Google Docs:
 *   - the user scrolled while Buddy worked, and the run stopped ("You moved
 *     the mouse"). Using the computer is not a stop; Esc and Stop are. A run
 *     now waits until the user is still, then carries on (runner.js; the
 *     runs themselves are in assistant-runner-2.test.js).
 *   - Buddy's own scrolling barely moved the page: a "line" is a few pixels.
 *   - the strip folding away mid-run took the run's card, and its summary,
 *     with it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const { createUserActivity, QUIET_MS } = require(path.join(D, 'lib', 'assistant', 'userActivity.js'));
const scripts = require(path.join(D, 'lib', 'assistant', 'scripts.js'));

describe('is the user using the Mac?', () => {
  function clock() { let t = 1000; return { now: () => t, go: (ms) => { t += ms; } }; }

  it('busy from their input until they have been still for a moment', () => {
    const c = clock();
    const ua = createUserActivity({ now: c.now });
    expect(ua.quietFor()).toBe(Infinity);
    ua.input();
    expect(ua.busySince(0)).toBe(true);
    c.go(QUIET_MS - 1);
    expect(ua.busySince(0)).toBe(true);
    c.go(2);
    expect(ua.busySince(0)).toBe(false);
    expect(ua.quietFor()).toBe(QUIET_MS + 1);
  });

  it('input before the run began (the click that said yes) is no reason to pause', () => {
    const c = clock();
    const ua = createUserActivity({ now: c.now });
    ua.input();
    const since = c.now();
    c.go(10);
    expect(ua.busySince(since)).toBe(false);
    ua.input();
    expect(ua.busySince(since)).toBe(true);
  });

  it('Buddy\'s own clicks and keys are not the user\'s, nor what the listener reports just after them', async () => {
    const c = clock();
    const ua = createUserActivity({ now: c.now, ownTailMs: 400 });
    await ua.own(async () => { ua.input(); c.go(50); ua.input(); });
    c.go(300);
    ua.input();                       // the listener's late report of Buddy's click
    expect(ua.quietFor()).toBe(Infinity);
    c.go(200);
    ua.input();                       // the user, after the tail
    expect(ua.busySince(0)).toBe(true);
  });

  it('a keystroke that fails still ends the "own" window', async () => {
    const c = clock();
    const ua = createUserActivity({ now: c.now, ownTailMs: 400 });
    await expect(ua.own(async () => { throw new Error('no accessibility'); })).rejects.toThrow('no accessibility');
    c.go(401);
    ua.input();
    expect(ua.busySince(0)).toBe(true);
  });
});

describe('the wiring', () => {
  const IPC = read('ipc/assistant.js');

  it('the key listener feeds it: moves, scrolls, clicks and keys', () => {
    expect(IPC).toMatch(/for \(const ev of \['mousemove', 'wheel', 'mousedown', 'keydown'\]\) uIOhook\.on\(ev, \(\) => _activity\.input\(\)\);/);
    expect(IPC).toMatch(/_listenForUser\(\);\s*_controller = createController\(\{/);
    expect(IPC).toMatch(/userActivity: _activity,/);
  });

  it('every hand that makes input runs as QuickMind\'s own', () => {
    for (const name of ['click', 'key', 'scroll', 'moveCursor', 'typeText', 'selectedText']) {
      expect(IPC, name).toMatch(new RegExp(`OWN_INPUT = \\[[^\\]]*'${name}'`));
    }
    expect(IPC).toMatch(/hands\[name\] = \(\.\.\.args\) => _activity\.own\(\(\) => fn\(\.\.\.args\)\);/);
  });

  it('the controller hands it to the run', () => {
    expect(read('lib/assistant/controller.js')).toMatch(/runner\.runAction\(name, payload, \{[^}]*userActivity \}\)/);
  });
});

describe('Buddy\'s scroll moves the page', () => {
  it('in pixels, 30 a line, in wheel-sized steps (60 shot past what the model was looking for)', () => {
    const j = scripts.INPUT_JXA;
    expect(j).toMatch(/var SCROLL_LINE_PX = 30;/);
    expect(j).toMatch(/var px = -Math\.round\(num\(argv, 3\) \* SCROLL_LINE_PX\)/);
    // units 0 = pixels (1 was lines, which a browser reads as a few pixels)
    expect(j).toMatch(/CGEventCreateScrollWheelEvent2\(\$\(\), 0, 1, step, 0, 0\)/);
    expect(j).toMatch(/step = Math\.max\(-120, Math\.min\(120, px\)\)/);
    expect(j).not.toMatch(/CGEventCreateScrollWheelEvent2\(\$\(\), 1,/);
  });
});

describe('the run\'s card survives the strip folding away', () => {
  const CR = read('src/strip/conv-renderer.js');
  const HANDLERS = read('src/strip/ipc-handlers.js');
  const STRIP = read('src/strip/assistant.js');

  it('a card knows its request, and goes back under it after the thread is rebuilt', () => {
    const mount = CR.slice(CR.indexOf('export function mountAssistantRun'), CR.indexOf('export function reattachAssistantRun'));
    expect(mount).toMatch(/el\.dataset\.forUser = _sameUser\(u \? u\.textContent : ''\);/);
    const back = CR.slice(CR.indexOf('export function reattachAssistantRun'), CR.indexOf('export function reattachAssistantRun') + 700);
    expect(back).toMatch(/_sameUser\(u\.textContent\) === el\.dataset\.forUser/);
  });

  it('every rebuild puts it back: a full render, and the restore when the strip opens again', () => {
    const render = CR.slice(CR.indexOf('export function renderConvThread()'), CR.indexOf('export function beginStreamingBubble'));
    expect(render).toMatch(/window\._qm_reattachAssistantRun && window\._qm_reattachAssistantRun\(\)/);
    const animateIn = HANDLERS.slice(HANDLERS.indexOf('window.stripAPI.onAnimateIn('), HANDLERS.indexOf('window.stripAPI.onAnimateIn(') + 2400);
    expect(animateIn).toMatch(/window\._qm_reattachAssistantRun && window\._qm_reattachAssistantRun\(\)/);
    expect(STRIP).toMatch(/window\._qm_reattachAssistantRun = \(\) => \{\s*const el = assistant\.card;\s*if \(el && !el\.isConnected\) reattachAssistantRun\(el\);/);
    expect(STRIP).toMatch(/reattach: \(el\) => reattachAssistantRun\(el\),/);
  });

  it('the pill keeps the outcome up long enough to read', () => {
    expect(read('floating-btn.js')).toMatch(/_assistDoneTimer = setTimeout\(\(\) => \{ _endAssist\(\); if \(cur === S\.BUSY\) returnToIdle\(\); \}, 6000\);/);
  });
});
