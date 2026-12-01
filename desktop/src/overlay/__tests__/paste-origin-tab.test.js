/**
 * A command's answer goes back to the TAB it was asked from (lib/pasteOrigin.js),
 * through the REAL paste (ipc/strip.js "replace-selection"), with Electron,
 * osascript and the Windows helpers faked by a small browser that knows its
 * tabs and which one is showing.
 *
 * 2026-10-29: "while I was in Gmail ... I told it to write a response ... I
 * decided to switch the screen, go to Claude, and [it pasted] that response
 * here." The paste goes back to where the command was issued, so the user can
 * walk away while it is written; but that origin was the browser (macOS) or its
 * window (Windows), never the tab, and bringing the browser back showed the
 * Claude tab. Now the tab is put back first, and a tab that cannot be put back
 * gets no paste at all.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const GMAIL = { url: 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQ', title: 'Re: Billing dispute - sami@gmail.com - Gmail' };
const CLAUDE = { url: 'https://claude.ai/chat/7c1', title: 'Claude' };
const REPLY = 'Hi Terry,\n\nI am formally rejecting your determination.\n\nSincerely,\nSami';

// ── The browser: its tabs, the one showing, and where a paste lands ──────────
const browser = { tabs: [], current: 0, pastedInto: null, denied: false, scripts: [] };
const showing = () => browser.tabs[browser.current] || null;
function osascript(script) {
  browser.scripts.push(script);
  if (/set t to (current|active) tab of w/.test(script)) {          // the hotkey's tab read
    if (browser.denied) return `QMERR\u001f-1743\u001fNot authorized to send Apple events to Safari.`;
    const t = showing();
    return ['7', '', String(browser.current + 1), t.url, t.title].join('\u001f');
  }
  if (!/keystroke "v" using command down/.test(script)) return '';
  if (/set current tab of w to tab hitT of w/.test(script)) {          // the tab put back, then the paste
    const url = (/if u is "([^"]*)" then/.exec(script) || [])[1];
    const i = browser.tabs.findIndex((t) => t.url === url);
    if (i < 0) return 'GONE';
    browser.current = i;
  }
  browser.pastedInto = showing() ? showing().title : null;           // Cmd+V: whatever tab is showing
  return /set current tab/.test(script) ? 'PASTED' : '';
}

// ── Windows: the same browser in one window ──────────────────────────────────
const win = { activated: [], refocused: 0 };

let handlers = {}, state, pasteOrigin, notices = [], sent = [], clip = { text: '' };
let plat;

beforeAll(() => {
  const cp = require('child_process');
  cp.execFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const out = file === 'osascript' ? osascript(args.filter((a) => a !== '-e').join('\n')) : '';
    setTimeout(() => cb && cb(null, out, ''), 0);
    return { kill() {} };
  };
  cp.exec = (cmd, opts, cb) => { if (typeof opts === 'function') cb = opts; setTimeout(() => cb && cb(null, '', ''), 0); return { kill() {} }; };
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; }, removeHandler() {}, removeAllListeners() {} };
  const fakeElectron = {
    ipcMain,
    clipboard: { readText: () => clip.text, writeText: (t) => { clip.text = t; }, write: (o) => { clip.text = o.text; }, readHTML: () => '' },
    app: { getPath: () => '/tmp', isPackaged: false, on() {}, getVersion: () => '0' },
    shell: { openExternal() {} }, nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
    BrowserWindow: Object.assign(function () {}, { getAllWindows: () => [], getFocusedWindow: () => null }),
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getAllDisplays: () => [] },
    Notification: Object.assign(function (o) { return { show() { notices.push(o); }, on() {} }; }, { isSupported: () => true }),
  };
  const load = Module._load;
  Module._load = function (req) { return req === 'electron' ? fakeElectron : load.apply(this, arguments); };
  const stub = (rel, exports) => { const p = require.resolve(path.join(D, rel)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
  stub('lib/screenCapture.js', { screenContextDisplay() {}, captureDisplays() {} });
  stub('lib/windowManager.js', { applyRoundedRegion() {}, applyStripClipRegion() {}, activateMainWindow() {}, expandStrip() {}, collapseStrip() {} });
  stub('lib/winFocus.js', {
    focusWindow: () => { win.refocused++; return true; },
    isFocusedControlEditableUIA: async () => true,
    sendCtrlV: () => { browser.pastedInto = showing() ? showing().title : null; return true; },
  });
  stub('lib/winCapture.js', {
    getActiveTabTitle: () => (showing() ? showing().title : null),
    activateTab: async (hwnd, title) => { win.activated.push(title); const i = browser.tabs.findIndex((t) => t.title === title); if (i >= 0) browser.current = i; },
  });
  stub('lib/analytics.js', { track() {} });
  plat = Object.getOwnPropertyDescriptor(process, 'platform');
  state = require(path.join(D, 'lib/appState.js'));
  pasteOrigin = require(path.join(D, 'lib/pasteOrigin.js'));
  const log = console.log; console.log = () => {};
  try {
    require(path.join(D, 'ipc/strip.js')).register({ store: { get: (k, d) => d, set() {} }, conversationMatcher: {}, streamAICommand() {}, checkHealth() {}, saveToChatHistory() {} });
  } finally { console.log = log; }
  state.miniStripWindow = { isDestroyed: () => false, isFocused: () => false, setAlwaysOnTop() {}, setVisibleOnAllWorkspaces() {}, webContents: { send() {} } };
  state.sendToWindow = (_w, ch, p) => { sent.push([ch, p]); };
});
afterAll(() => { Object.defineProperty(process, 'platform', plat); });

beforeEach(() => {
  browser.tabs = [GMAIL, CLAUDE]; browser.current = 0; browser.pastedInto = null; browser.denied = false; browser.scripts = [];
  win.activated = []; win.refocused = 0;
  notices = []; sent = []; clip.text = '';
});

const settle = (ms = 600) => new Promise((r) => setTimeout(r, ms));
const quiet = async (fn) => { const l = console.log, w = console.warn; console.log = console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };

describe('macOS: the tab the command came from gets the answer', () => {
  beforeAll(() => { Object.defineProperty(process, 'platform', { value: 'darwin' }); });

  /** The hotkey in Gmail (the origin, as lib/shortcuts.js takes it), then the user moves. */
  async function askInGmailThen(move) {
    state.lastFocusedApp = { platform: 'darwin', app: 'Safari', at: Date.now() };
    state.recentApps = [{ id: 'mac:browser:Safari', name: 'Safari', appName: 'Safari', displayName: GMAIL.title, tabTitle: GMAIL.title }];
    state.cmdOriginTarget = { hwnd: null, focusedControl: null, app: 'Safari', ts: Date.now() };
    pasteOrigin.recordOriginTab(state.cmdOriginTarget, { state, platform: 'darwin' });
    await settle(50);                                      // the tab read is back long before the answer
    move();
    await quiet(async () => { handlers['replace-selection']({}, { text: REPLY }); await settle(); });
  }
  const toClaudeTab = () => { browser.current = 1; state.recentApps[0].tabTitle = CLAUDE.title; state.recentApps[0].displayName = CLAUDE.title; };

  it('moved to the Claude tab while it was written: Gmail comes back and gets the paste, Claude does not', async () => {
    await askInGmailThen(toClaudeTab);
    expect(browser.pastedInto).toBe(GMAIL.title);
    expect(sent).toContainEqual(['strip-paste-result', { pasted: true }]);
  });

  it('moved to another app (the browser still on Gmail): pasted into Gmail, as before', async () => {
    await askInGmailThen(() => {});
    expect(browser.pastedInto).toBe(GMAIL.title);
  });

  it('the Gmail tab was closed: nothing is pasted anywhere; the answer is on the clipboard and a notice says why', async () => {
    await askInGmailThen(() => { browser.tabs = [CLAUDE]; browser.current = 0; toClaudeTabTitleOnly(); });
    expect(browser.pastedInto).toBe(null);
    expect(clip.text).toContain('I am formally rejecting your determination.');
    expect(sent).toContainEqual(['strip-paste-result', { pasted: false, copied: true }]);
    expect(notices).toHaveLength(1);
    expect(notices[0].title).toBe(`Couldn't type into ${GMAIL.title}`);
    expect(notices[0].body).toContain(pasteOrigin.GONE_REASON);
  });

  it('no tab of its own (Automation refused): the tracker\'s view keeps the paste out of the Claude tab', async () => {
    browser.denied = true;
    await askInGmailThen(toClaudeTab);
    expect(browser.pastedInto).toBe(null);
    expect(browser.scripts.some((s) => /keystroke "v"/.test(s))).toBe(false);
    expect(notices[0].body).toContain(pasteOrigin.MOVED_REASON);
  });

  it('not a browser: the app is brought back and pasted into, unchanged', async () => {
    state.lastFocusedApp = { platform: 'darwin', app: 'Notes', at: Date.now() };
    state.recentApps = [{ id: 'mac:/System/Applications/Notes.app/', name: 'Notes', appName: 'Notes', displayName: 'Groceries' }];
    state.cmdOriginTarget = { hwnd: null, focusedControl: null, app: 'Notes', ts: Date.now() };
    pasteOrigin.recordOriginTab(state.cmdOriginTarget, { state, platform: 'darwin' });
    await quiet(async () => { handlers['replace-selection']({}, { text: REPLY }); await settle(); });
    const pasted = browser.scripts.filter((s) => /keystroke "v"/.test(s));
    expect(pasted).toHaveLength(1);
    expect(pasted[0]).toMatch(/tell application "Notes" to activate/);
  });

  function toClaudeTabTitleOnly() { state.recentApps[0].tabTitle = CLAUDE.title; state.recentApps[0].displayName = CLAUDE.title; }
});

describe('Windows: the window comes back on the tab the command came from', () => {
  beforeAll(() => { Object.defineProperty(process, 'platform', { value: 'win32' }); });

  async function askInGmailThen(move) {
    state.recentApps = [{ id: '100|' + GMAIL.title, name: 'Chrome', hwnd: '100', displayName: GMAIL.title, tabTitle: GMAIL.title, exePath: 'C:\\Chrome\\chrome.exe' }];
    state.cmdOriginTarget = { hwnd: '100', focusedControl: '5', app: GMAIL.title, ts: Date.now(), editable: true };
    pasteOrigin.recordOriginTab(state.cmdOriginTarget, { state, platform: 'win32' });
    move();
    await quiet(async () => { handlers['replace-selection']({}, { text: REPLY }); await settle(900); });
  }

  it('moved to the Claude tab: switched back to Gmail before Ctrl+V', async () => {
    await askInGmailThen(() => { browser.current = 1; });
    expect(win.activated).toEqual([GMAIL.title]);
    expect(browser.pastedInto).toBe(GMAIL.title);
  });

  it('still on Gmail: no tab switch, pasted as before', async () => {
    await askInGmailThen(() => {});
    expect(win.activated).toEqual([]);
    expect(browser.pastedInto).toBe(GMAIL.title);
  });

  it('the Gmail tab was closed: no Ctrl+V into the tab that is left', async () => {
    await askInGmailThen(() => { browser.tabs = [CLAUDE]; browser.current = 0; });
    expect(browser.pastedInto).toBe(null);
    expect(notices[0].title).toBe(`Couldn't type into ${GMAIL.title}`);
  });
});

describe('lib/pasteOrigin.js, its parts', () => {
  it('a tab is the same tab while its unread count moves, and not another one', () => {
    expect(pasteOrigin.sameTab('Inbox (3) - sami@gmail.com - Gmail', 'Inbox (4) - sami@gmail.com - Gmail')).toBe(true);
    expect(pasteOrigin.sameTab('Microsoft​ Edge  Inbox', 'microsoft edge inbox')).toBe(true);
    expect(pasteOrigin.sameTab(GMAIL.title, CLAUDE.title)).toBe(false);
    expect(pasteOrigin.sameTab('', '')).toBe(false);
  });

  it('the site of an address', () => {
    expect(pasteOrigin.siteOf(GMAIL.url)).toBe('https://mail.google.com/');
    expect(pasteOrigin.siteOf('about:blank')).toBe('');
  });

  it('the tab read: its fields, a refusal, and nothing made up', () => {
    expect(pasteOrigin.parseMacTabSnapshot(['7', '12345678901', '2', GMAIL.url, GMAIL.title].join('\u001f')))
      .toEqual({ windowId: '7', tabId: '12345678901', index: 2, url: GMAIL.url, title: GMAIL.title });
    expect(pasteOrigin.parseMacTabSnapshot('QMERR\u001f-1743\u001fNot authorized')).toEqual({ error: 'denied' });
    expect(pasteOrigin.parseMacTabSnapshot('')).toEqual({ error: 'unreadable' });
  });

  it('the scripts: values coerced outside the browser\'s tell, quotes escaped, no position rung without a position', () => {
    for (const app of ['Safari', 'Google Chrome']) {
      const s = pasteOrigin.macTabSnapshotScript(app);
      const inTell = s.slice(s.indexOf(`tell application "${app}"`), s.indexOf('end tell'));
      expect(inTell, app).not.toMatch(/\bas text\b|\btext\b.*\bof\b/);
    }
    const r = pasteOrigin.macRestoreAndPasteScript('Safari', { windowId: '7', tabId: '', index: 0, url: GMAIL.url, title: 'Re: "Billing"' });
    expect(r).toContain('is "Re: \\"Billing\\"" then exit repeat');
    expect(r).not.toMatch(/item 0 of tUrls/);
    // The keystroke only after the tab is found and selected.
    expect(r.indexOf('return "GONE"')).toBeLessThan(r.indexOf('keystroke "v"'));
    expect(r.indexOf('set current tab of w to tab hitT of w')).toBeLessThan(r.indexOf('keystroke "v"'));
    expect(['PASTED', 'GONE', 'MOVED', 'QMERR\u001f-1\u001fx'].map(pasteOrigin.restoreResult)).toEqual(['pasted', 'gone', 'moved', 'error']);
  });

  it('Arc and Opera: no AppleScript read (their tabs script differently); the title guard still holds', async () => {
    const st = { lastFocusedApp: { app: 'Arc' }, recentApps: [{ appName: 'Arc', tabTitle: GMAIL.title }] };
    const origin = { app: 'Arc', ts: Date.now() };
    const before = browser.scripts.length;
    pasteOrigin.recordOriginTab(origin, { state: st, platform: 'darwin' });
    expect(browser.scripts.length).toBe(before);
    expect(origin).toMatchObject({ browser: 'Arc', tabTitle: GMAIL.title });
    expect(origin.tabRead).toBeUndefined();
    expect(await pasteOrigin.macPastePlan(origin, { pasteApp: 'Arc', recentApps: [{ appName: 'Arc', tabTitle: CLAUDE.title }] }))
      .toMatchObject({ kind: 'hold', label: GMAIL.title });
    expect(await pasteOrigin.macPastePlan(origin, { pasteApp: 'Arc', recentApps: [{ appName: 'Arc', tabTitle: GMAIL.title }] }))
      .toEqual({ kind: 'app' });
  });
});

describe('the wiring', () => {
  it('every place an origin is taken records its tab', () => {
    const shortcuts = readFileSync(path.join(D, 'lib/shortcuts.js'), 'utf8');
    const pill = readFileSync(path.join(D, 'ipc/pill.js'), 'utf8');
    for (const [name, src] of [['shortcuts', shortcuts], ['pill', pill]]) {
      const at = src.indexOf('state.cmdOriginTarget = {');
      const after = src.slice(at, at + 900);
      expect(after, name).toMatch(/require\('(\.\.\/lib|\.)\/pasteOrigin'\)\.recordOriginTab\(state\.cmdOriginTarget, \{ state \}\)/);
    }
  });
});
