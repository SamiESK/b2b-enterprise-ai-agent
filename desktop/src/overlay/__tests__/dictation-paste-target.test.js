/**
 * Which app a dictation is pasted into, on macOS, through the REAL capture
 * (lib/focusTracker.js captureLastFocusedApp) and the REAL paste
 * (lib/clipboard.js pasteTextAndRestoreClipboard), with only child_process,
 * Electron and the native reader faked (2026-10-24: "I clicked on the email
 * body and dictated a reply. When I pressed enter, the text pasted into
 * another app instead of Gmail").
 *
 * The capture was an osascript with a 600 ms limit, and nothing else. When it
 * ran over or failed, state.lastFocusedApp still held the app of an EARLIER
 * dictation, and the paste brought that app to the front. Now it is read
 * natively first, and a capture that cannot answer leaves the app unknown —
 * the paste then goes into the app in front — never an earlier hotkey's.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

let state, capture, paste, native, answer;
const activated = [];
let plat;

beforeAll(() => {
  // Stubbed BEFORE the modules load: both take exec/execFile at require time.
  const cp = require('child_process');
  cp.exec = (cmd, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (/get name of first application process whose frontmost is true/.test(cmd)) answer(cb, opts);
    else setTimeout(() => cb(null, '', ''), 0);
    return { kill() {} };
  };
  cp.execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (file === 'osascript') activated.push(args[1]);
    setTimeout(() => cb && cb(null, '', ''), 0);
    return { kill() {} };
  };
  const fakeElectron = {
    clipboard: { readText: () => '', writeText: () => {}, write: () => {} },
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    app: { getPath: () => '/tmp', isPackaged: false }, net: {}, BrowserWindow: function () {},
    Notification: Object.assign(function () { return { show() {}, on() {} }; }, { isSupported: () => false }),
  };
  const load = Module._load;
  Module._load = function (req) { return req === 'electron' ? fakeElectron : load.apply(this, arguments); };
  require.cache[require.resolve(path.join(D, 'lib/macSelection.js'))] = {
    id: 'macSelection', loaded: true,
    exports: { frontmostAppName: () => native, textBeforeCaret: () => null, readSelection: () => null },
  };
  plat = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  state = require(path.join(D, 'lib/appState.js'));
  capture = require(path.join(D, 'lib/focusTracker.js')).captureLastFocusedApp;
  paste = require(path.join(D, 'lib/clipboard.js')).pasteTextAndRestoreClipboard;
  vi.useFakeTimers();
});
afterAll(() => { vi.useRealTimers(); Object.defineProperty(process, 'platform', plat); });

const slow = (cb) => setTimeout(() => cb(Object.assign(new Error('Command failed'), { killed: true }), '', ''), 700);

/** Messages had an earlier dictation; the user clicks into Gmail (Chrome) and dictates. */
async function dictateIntoGmail({ nativeAnswer, systemEvents }) {
  state.lastFocusedApp = { platform: 'darwin', app: 'Messages', at: Date.now() - 5 * 60 * 1000 };
  activated.length = 0;
  native = nativeAnswer;
  answer = systemEvents;
  const log = console.log; console.log = () => {};
  try {
    capture();                                   // the hotkey
    await vi.advanceTimersByTimeAsync(900);      // the user speaks; the transcript lands
    paste('Thanks for sending this over.', '', undefined);
    await vi.advanceTimersByTimeAsync(10);
  } finally { console.log = log; }
  const act = activated[0] || '';
  if (/set frontmost of \(first application process whose frontmost is true\)/.test(act)) return 'the app in front';
  return (act.match(/tell application "([^"]+)" to activate/) || [])[1] || '?';
}

describe('the app a dictation is pasted into (macOS)', () => {
  it('read natively at the hotkey: the app the user is in', async () => {
    expect(await dictateIntoGmail({ nativeAnswer: 'Google Chrome', systemEvents: slow })).toBe('Google Chrome');
  });

  it('no native answer, System Events answers in time: that app', async () => {
    expect(await dictateIntoGmail({ nativeAnswer: null, systemEvents: (cb) => setTimeout(() => cb(null, 'Google Chrome\n', ''), 120) })).toBe('Google Chrome');
  });

  it('System Events too slow, or failing: the app in front — never an earlier dictation’s app', async () => {
    expect(await dictateIntoGmail({ nativeAnswer: null, systemEvents: slow })).toBe('the app in front');
    expect(await dictateIntoGmail({ nativeAnswer: null, systemEvents: (cb) => setTimeout(() => cb(new Error('System Events got an error'), '', ''), 50) })).toBe('the app in front');
  });

  it('QuickMind itself in front (the user clicked into the strip): the app they came from', async () => {
    expect(await dictateIntoGmail({ nativeAnswer: 'QuickMind', systemEvents: slow })).toBe('Messages');
  });
});

describe('wired', () => {
  it('both hotkeys capture the app before they need its name; the dictation one before its start goes out', () => {
    const src = readFileSync(path.join(D, 'lib/shortcuts.js'), 'utf8');
    const dict = src.slice(src.indexOf('_voiceStarts.dictation = ({ downAt, takeId } = {}) => {'), src.indexOf("addVoiceHotkey('dictation'"));
    expect(dict.length).toBeGreaterThan(200);
    expect(dict.indexOf('captureLastFocusedApp();')).toBeGreaterThan(-1);
    expect(dict.indexOf('captureLastFocusedApp();')).toBeLessThan(dict.indexOf('triggerFloatingPill('));
    expect(dict).not.toMatch(/if \(process\.platform === 'darwin'\) captureLastFocusedApp\(\);/);
    expect(src).toMatch(/if \(process\.platform === 'darwin'\) \{ try \{ require\('\.\/focusTracker'\)\.captureLastFocusedApp\(\); \} catch \{\} \}\s*const _fgApp/);
  });
});
