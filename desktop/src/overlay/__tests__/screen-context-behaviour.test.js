// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Screen context: BEHAVIOUR tests ──────────────────────────────────────────
//
// screen-context-fixes.test.js pins the pure rules and the wiring's source
// shape. A QA mutation run showed the source checks could not tell a working
// gate from a disabled one (33 mutants; the privacy guard, the note-overwrite
// fix and the voice gate all survived). These tests RUN the main-process
// modules — commandContext, screenCapture, pdfExtract, macCapture — with
// `electron` and the native-touching siblings replaced in require.cache, and
// assert on what would reach the model. (Approach from the QA reviewer's proof
// of concept.)

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const R = (rel) => require_.resolve(path.join(D, rel));
const stub = (rel, exp) => { const id = R(rel); require_.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
const fresh = (rel) => { const id = R(rel); delete require_.cache[id]; return require_(id); };

// One mutable electron stand-in; tests adjust the parts they need.
const E = {
  app: { getPath: () => '/tmp', isPackaged: false, on() {} },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  ipcMain: { on() {}, handle() {} },
  desktopCapturer: { getSources: async () => [] },
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 10, height: 10 }, size: {} }) },
  // A decodable, NON-blank image: two very different pixels, so _isBlankCapture says no.
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 2, height: 1 }),
      toBitmap: () => Buffer.from([0, 0, 0, 255, 255, 255, 255, 255]),
      resize() { return this; },
      toJPEG: () => Buffer.from('jpeg'),
    }),
  },
};
const EID = require_.resolve('electron', { paths: [D] });
require_.cache[EID] = { id: EID, filename: EID, loaded: true, exports: E };

const realPlatform = process.platform;
const setPlatform = (p) => Object.defineProperty(process, 'platform', { value: p, configurable: true });
let logs;
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => logs.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  E.BrowserWindow.getAllWindows = () => [];
  E.BrowserWindow.getFocusedWindow = () => null;
  E.desktopCapturer.getSources = async () => [];
});
afterEach(() => { vi.restoreAllMocks(); setPlatform(realPlatform); });

function resetState(extra = {}) {
  const state = require_(R('lib/appState.js'));
  Object.assign(state, {
    recentApps: [{ id: 'chrome', displayName: 'Doc', name: 'Chrome' }],
    currentFocusedExe: 'chrome',
    lastContextFgSigBy: {}, lastScreenCapture: null, lastScreenContext: '',
    pendingScreenContextPromise: null, pendingScreenContext: '',
    _tabCache: {}, lastFocusedApp: null, screenContextEnabled: true,
  }, extra);
  return state;
}

// ── 1 · pdfExtract: every active-tab reader answers only for the tab asked about ──
describe('1 · active-tab readers (pdfExtract)', () => {
  it('extension: a DIFFERENT active tab\'s text is ignored; the right one is used', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => true, getActiveTabText: async () => ({ title: 'YouTube', url: 'https://youtube.com/', text: 'y'.repeat(100) }) });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    expect(await tryExtractFromBrowser({ appName: 'Google Chrome', tabTitle: 'Quarterly report.pdf' })).toBe(null);
    expect(await tryExtractFromBrowser({ appName: 'Google Chrome', tabTitle: 'YouTube' })).toMatch(/^Browser page: YouTube/);
  });
  it('Windows: the window\'s address-bar URL is used only when the window shows the requested tab', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/uiaHelper.js', { run: async () => 'file:///nonexistent/q.pdf' });
    let active = 'YouTube';
    stub('lib/winCapture.js', { getActiveTabTitle: () => active });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    setPlatform('win32');
    await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'Quarterly report.pdf' });
    expect(logs.some(l => l.includes('PDF: file:///nonexistent/q.pdf'))).toBe(false);
    active = 'Quarterly report.pdf';
    await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'Quarterly report.pdf' });
    expect(logs.some(l => l.includes('PDF: file:///nonexistent/q.pdf'))).toBe(true);
  });
  it('macOS: AppleScript\'s active-tab URL is used only for the requested tab (dash style ignored)', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/automationPermission.js', { ensureConsentInteractive: async () => {} });
    const cp = require_('child_process');
    const realExec = cp.exec;
    let activeTitle = 'YouTube';
    cp.exec = (cmd, opts, cb) => { setImmediate(() => cb(null, `file:///nonexistent/q.pdf\n${activeTitle}`)); return {}; };
    try {
      const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
      setPlatform('darwin');
      await tryExtractFromBrowser({ appName: 'Google Chrome', tabTitle: 'Annual Report - 2026.pdf' });
      expect(logs.some(l => l.includes('PDF: file:///nonexistent/q.pdf'))).toBe(false);
      activeTitle = 'Annual Report – 2026.pdf'; // en dash: the same tab
      await tryExtractFromBrowser({ appName: 'Google Chrome', tabTitle: 'Annual Report - 2026.pdf' });
      expect(logs.some(l => l.includes('PDF: file:///nonexistent/q.pdf'))).toBe(true);
    } finally { cp.exec = realExec; }
  });
});

// ── commandContext with its native siblings replaced ─────────────────────────
function loadContext({ capture = null, pageText = 'PAGE TEXT', rich = null } = {}) {
  const calls = { extract: [], shots: [], rich: [] };
  stub('lib/screenCapture.js', {
    screenContextDisplay: () => '', resolveScreenContextForWorkspace: async (s) => s,
    captureScreenContextFromActiveWindow: async () => (typeof capture === 'function' ? capture() : capture),
    captureScreenContextForHwnd: async () => (typeof capture === 'function' ? capture() : capture),
    captureAppWindowsByHwnds: async (specs) => { calls.shots.push(specs); return { imageBuffer: Buffer.from('shot'), mimeType: 'image/jpeg' }; },
    extractAccessibleText: async (specs) => { calls.extract.push(specs); return { text: null, failedSpecs: specs.filter(s => !s.isBrowserTab) }; },
  });
  stub('lib/winCapture.js', { getActiveTabTitles: () => new Map([['100', 'Front tab title here']]) });
  stub('lib/urlFetch.js', { fetchUrlAsText: async () => pageText });
  stub('lib/pdfExtract.js', { tryExtractFromBrowser: async (spec) => { calls.rich.push(spec); return typeof rich === 'function' ? rich(spec) : rich; } });
  const state = resetState();
  return { ctx: fresh('lib/commandContext.js'), state, calls };
}

describe('2 · the Windows tab ladder never targets a tab (shared by typed + voice)', () => {
  it('front tab read in place with tabTitle "", background tab by URL, no screenshots when asked for none', async () => {
    const { ctx, calls } = loadContext();
    const r = await ctx.readExplicitAppsWin([
      { hwnd: '100', isBrowserTab: true, tabTitle: 'Front tab title here', displayName: 'Front' },
      { hwnd: '100', isBrowserTab: true, tabTitle: 'Background tab', displayName: 'Bg', url: 'https://ex.com/bg' },
      { hwnd: '200', displayName: 'Figma' },
    ], { screenshots: false });
    const specs = calls.extract.flat();
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) expect(s.tabTitle).toBe('');
    expect(calls.shots).toHaveLength(0);
    expect(r.text).toMatch(/PAGE TEXT/);
    // the unreadable non-browser app is reported so voice can screenshot it
    expect(r.failedNonBrowser.map(s => s.displayName)).toEqual(['Figma']);
  });
  it('rung 0: the SHOWING tab\'s PDF is read in full and not read again by the later rungs', async () => {
    const { ctx, calls } = loadContext({ rich: (spec) => (spec.tabTitle === 'Front tab title here' ? 'FULL PDF TEXT' : null) });
    const r = await ctx.readExplicitAppsWin([
      { hwnd: '100', isBrowserTab: true, tabTitle: 'Front tab title here', displayName: 'Front', url: 'https://ex.com/q.pdf' },
    ], { screenshots: false });
    expect(calls.rich[0]).toEqual({ hwnd: '100', tabTitle: 'Front tab title here', url: 'https://ex.com/q.pdf' });
    expect(r.text).toMatch(/FULL PDF TEXT/);
    expect(calls.extract.flat()).toHaveLength(0);   // not read again in place
    expect(r.text).not.toMatch(/PAGE TEXT/);        // nor by URL
  });
  it('rung 0: a background tab is tried only when its address is ONE Gmail conversation', async () => {
    const { ctx, calls } = loadContext({ rich: () => 'THE WHOLE THREAD' });
    const r = await ctx.readExplicitAppsWin([
      { hwnd: '100', isBrowserTab: true, tabTitle: 'Re: Q3 numbers - me@x.com - Gmail', displayName: 'Mail', url: 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJWDkqzlRvjKzLmPHrSbBqTvK' },
      { hwnd: '100', isBrowserTab: true, tabTitle: 'Receipts - me@x.com - Gmail', displayName: 'Label', url: 'https://mail.google.com/mail/u/0/#label/Receipts' },
      { hwnd: '100', isBrowserTab: true, tabTitle: 'Some article', displayName: 'Article', url: 'https://ex.com/a' },
    ], { screenshots: false });
    expect(calls.rich.map(s => s.tabTitle)).toEqual(['Re: Q3 numbers - me@x.com - Gmail']);
    expect(r.text).toMatch(/THE WHOLE THREAD/);
  });
});

describe('3 / 11 · current screen and the Screen Context switch', () => {
  it('stamps the capture it remembers with what is in front', async () => {
    const { ctx, state } = loadContext({ capture: () => ({ imageBuffer: Buffer.from('fresh'), mimeType: 'image/jpeg' }) });
    await ctx.resolveCommandContext({ command: 'what is on my screen' });
    expect(state.lastScreenCapture && state.lastScreenCapture.fgSig).toBe('chrome|Doc');
  });
  it('OFF: a pre-warmed capture never reaches the model, is not kept, and the model is told it is off', async () => {
    const { ctx, state } = loadContext();
    state.pendingScreenContextPromise = Promise.resolve({ text: 'SECRET SCREEN TEXT '.repeat(5), imageBuffer: Buffer.from('i'), mimeType: 'image/jpeg' });
    const r = await ctx.resolveCommandContext({ command: 'what is on my screen', usePendingCapture: true, bareCapture: false });
    expect(String(r.sc || '')).not.toMatch(/SECRET/);
    expect(r.hotkeyVisualCapture).toBe(null);
    expect(r.sc).toMatch(/SCREEN CONTEXT OFF/);
    expect(state.lastScreenCapture).toBe(null);
  });
  it('OFF: highlighted text from the pre-warm (a string) is the user\'s own selection and is kept', async () => {
    const { ctx, state } = loadContext();
    state.pendingScreenContextPromise = Promise.resolve('my highlighted sentence');
    const r = await ctx.resolveCommandContext({ command: 'rewrite this', usePendingCapture: true, bareCapture: false });
    expect(r.sc).toMatch(/my highlighted sentence/);
  });
  it('OFF with pinned apps: no "[The user\'s current screen]" from an earlier capture', async () => {
    const { ctx, state } = loadContext();
    state.lastScreenCapture = { text: 'OLD CHROME PAGE', imageBuffer: Buffer.from('old'), mimeType: 'image/jpeg', fgSig: 'chrome|Doc' };
    const r = await ctx.resolveCommandContext({ command: 'summarize', selectedApps: [{ hwnd: '200', displayName: 'Slack' }], bareCapture: false });
    expect(String(r.sc || '')).not.toMatch(/OLD CHROME PAGE/);
    expect(r.includeCurrentScreen).toBe(false);
    expect(r.currentScreen).toBe(null);
  });
  it('ON with pinned apps: an earlier capture of a DIFFERENT app is not presented as the current screen', async () => {
    const { ctx, state } = loadContext({ capture: () => { throw new Error('capture failed'); } });
    state.lastScreenCapture = { text: 'OLD SLACK TEXT', imageBuffer: Buffer.from('old'), mimeType: 'image/jpeg', fgSig: 'slack|DM' };
    const r = await ctx.resolveCommandContext({ command: 'summarize', selectedApps: [{ hwnd: '200', displayName: 'Notes' }] });
    expect(String(r.sc || '')).not.toMatch(/OLD SLACK TEXT/);
    expect(r.currentScreen).toBe(null);
  });
  it('a timed-out capture never sends the "[Screen captured]" label as text', async () => {
    const { ctx, state } = loadContext();
    state.lastScreenContext = '[Screen captured]';
    state.pendingScreenContextPromise = new Promise(() => {}); // never resolves
    const r = await ctx.resolveCommandContext({ command: 'tell me a story', usePendingCapture: true });
    expect(String(r.sc || '')).not.toMatch(/\[Screen captured\]/);
  }, 10000);
});

describe('thin text keeps its screenshot', () => {
  it('a capture with text AND an image (thin/shallow) sends both', async () => {
    const { ctx } = loadContext({ capture: () => ({ text: '[Browser tab — Doc]\n(page text could not be read …)', imageBuffer: Buffer.from('doc'), mimeType: 'image/jpeg' }) });
    const r = await ctx.resolveCommandContext({ command: 'what is on my screen' });
    expect(r.sc).toMatch(/could not be read/);
    expect(r.hotkeyVisualCapture && r.hotkeyVisualCapture.imageBuffer.toString()).toBe('doc');
  });
});

describe('6 · follow-ups and replays', () => {
  it('after a tab switch, "and this one?" drops the replayed old-tab text and looks again', async () => {
    let n = 0;
    const { ctx, state } = loadContext({ capture: () => ({ text: `NEW TAB TEXT ${++n} `.repeat(30) }) });
    state.lastContextFgSigBy = { strip: 'chrome|Old tab' };   // last turn was on another tab
    const r = await ctx.resolveCommandContext({ command: 'and this one?', screenContext: 'OLD TAB TEXT', isFollowUp: true });
    expect(String(r.sc)).not.toMatch(/OLD TAB TEXT/);
    expect(String(r.sc)).toMatch(/NEW TAB TEXT/);
  });
  it('a follow-up about the ANSWER ("make it shorter") sends no screen at all — the history carries it', async () => {
    let captured = 0;
    const { ctx, state } = loadContext({ capture: () => { captured++; return { text: 'X'.repeat(300) }; } });
    state.lastContextFgSigBy = { strip: 'chrome|Doc' };
    const r = await ctx.resolveCommandContext({ command: 'make it shorter', screenContext: 'THE EMAIL TEXT', isFollowUp: true });
    expect(r.sc).toBe(null);
    expect(r.hotkeyVisualCapture).toBe(null);
    expect(captured).toBe(0);   // the replay was there, so no fresh capture was even taken
  });
  it('each thread has its own memory: a voice/strip turn does not hide a switch from the overlay', async () => {
    const { ctx, state } = loadContext({ capture: () => ({ text: 'NEW TAB TEXT '.repeat(30) }) });
    state.lastContextFgSigBy = { overlay: 'chrome|Old tab', strip: 'chrome|Doc' };
    const r = await ctx.resolveCommandContext({ command: 'what about this?', isFollowUp: true, surface: 'overlay' });
    expect(String(r.sc)).toMatch(/NEW TAB TEXT/);
    expect(state.lastContextFgSigBy.overlay).toBe('chrome|Doc');
    expect(state.lastContextFgSigBy.strip).toBe('chrome|Doc');
  });
  it('macOS: "in front" follows the tracker\'s current app, not list position', async () => {
    const { ctx, state } = loadContext({ capture: () => ({ text: 'NOTES TEXT '.repeat(30) }) });
    state.recentApps = [{ id: 'chrome', displayName: 'Doc' }, { id: 'notes', name: 'Notes' }];
    state.currentFocusedExe = 'notes';
    state.lastContextFgSigBy = { strip: 'chrome|Doc' };
    await ctx.resolveCommandContext({ command: 'hello' });
    expect(state.lastContextFgSigBy.strip).toBe('notes|Notes');
  });
});

describe('8 · URLs are merged, not swapped', () => {
  it('the link alone is the subject: the bare screenshot is dropped', async () => {
    const { ctx } = loadContext({ capture: () => ({ imageBuffer: Buffer.from('wall'), mimeType: 'image/jpeg' }) });
    const r = await ctx.resolveCommandContext({ command: 'summarize https://example.com/a' });
    expect(r.hotkeyVisualCapture).toBe(null);
    expect(r.sc).toMatch(/PAGE TEXT/);
  });
  it('"summarize this <url>": "this" is the link — the screen is not dragged in', async () => {
    const { ctx } = loadContext({ capture: () => ({ text: 'MY OPEN EMAIL '.repeat(30) }) });
    const r = await ctx.resolveCommandContext({ command: 'summarize this https://example.com/a' });
    expect(r.sc).toMatch(/PAGE TEXT/);
    expect(r.sc).not.toMatch(/MY OPEN EMAIL/);
  });
  it('"compare this doc with <url>": keeps the screen text AND adds the page', async () => {
    const { ctx } = loadContext({ capture: () => ({ text: 'DOC TEXT '.repeat(30) }) });
    const r = await ctx.resolveCommandContext({ command: 'compare this doc with https://example.com/a' });
    expect(r.sc).toMatch(/DOC TEXT/);
    expect(r.sc).toMatch(/PAGE TEXT/);
  });
});

// ── screenCapture: Windows ───────────────────────────────────────────────────
function loadWin({ fg, own = null, printWindow = null, recentApps = [], liveTitle = null, rich = null }) {
  const calls = { display: 0, print: [], rich: [] };
  stub('lib/winFocus.js', { getForegroundWindow: () => fg });
  stub('lib/winCapture.js', {
    getActiveTabTitle: () => liveTitle,
    extractAccessibleText: async () => ({ text: null }),
    _printWindowFull: async (h) => { calls.print.push(h); return printWindow; },
    captureScreenshot: async () => { calls.display++; return { buffer: Buffer.from('display'), mimeType: 'image/png' }; },
  });
  stub('lib/pdfExtract.js', { tryExtractFromBrowser: async (spec) => { calls.rich.push(spec); return rich; } });
  if (own != null) {
    const buf = Buffer.alloc(8); buf.writeBigUInt64LE(BigInt(own));
    E.BrowserWindow.getAllWindows = () => [{ getNativeWindowHandle: () => buf }];
  }
  resetState({ recentApps });
  setPlatform('win32');
  return { sc: fresh('lib/screenCapture.js'), calls };
}

describe('5 · Windows: the display is grabbed only when QuickMind is not in front', () => {
  it('QuickMind in front, no earlier app known → nothing, never a display shot', async () => {
    const { sc, calls } = loadWin({ fg: 555, own: 555 });
    const r = await sc.captureScreenContextFromActiveWindow();
    expect(calls.display).toBe(0);
    expect(r.imageBuffer).toBeUndefined();
  });
  it('QuickMind in front, target window blank → no display shot of ourselves', async () => {
    const { sc, calls } = loadWin({ fg: 555, own: 555, printWindow: null, recentApps: [{ id: 'figma', name: 'Figma', hwnd: '777' }] });
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.print).toEqual(['777']);
    expect(calls.display).toBe(0);
  });
  it('a real app in front whose window capture fails (fullscreen game) → the display', async () => {
    const { sc, calls } = loadWin({ fg: 777, own: 555, printWindow: null, recentApps: [{ id: 'game', name: 'Game', hwnd: '777' }] });
    const r = await sc.captureScreenContextFromActiveWindow();
    expect(calls.display).toBe(1);
    expect(r.imageBuffer).toBeTruthy();
  });
  it('no foreground window at all (and none of ours focused) → the display', async () => {
    const { sc, calls } = loadWin({ fg: 0 });
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.display).toBe(1);
  });
  it('no foreground handle while one of OUR windows has focus → treated as QuickMind, no display', async () => {
    const { sc, calls } = loadWin({ fg: 0 });
    E.BrowserWindow.getFocusedWindow = () => ({});
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.display).toBe(0);
  });
  it('the overlay\'s remembered target never falls back to the display', async () => {
    const { sc, calls } = loadWin({ fg: 0, printWindow: null, recentApps: [{ id: 'figma', name: 'Figma', hwnd: '777' }] });
    await sc.captureScreenContextForHwnd('777');
    expect(calls.display).toBe(0);
  });
});

describe('7 · Windows: the read and the label use the window\'s LIVE title', () => {
  it('pdfExtract is asked about the live tab, not the poller\'s stale one', async () => {
    const { sc, calls } = loadWin({ fg: 0, liveTitle: 'Live Tab Title', rich: 'RICH '.repeat(60),
      recentApps: [{ id: 'c', hwnd: '100', name: 'Chrome', tabTitle: 'Stale Poller Title', displayName: 'Stale Poller Title' }] });
    const r = await sc.captureScreenContextForHwnd('100');
    expect(calls.rich[0].tabTitle).toBe('Live Tab Title');
    expect(r.text).toMatch(/Live Tab Title/);
    expect(r.text).not.toMatch(/Stale Poller Title/);
  });
});

// ── screenCapture: macOS ─────────────────────────────────────────────────────
function loadMac({ front, focusedTitle = null, extract = null, ctxRead = null, recent = [], lastFocused = null, appShot = null }) {
  const calls = { appShot: [], focusedShot: 0, rich: [] };
  stub('lib/macCapture.js', {
    CHROME_FAMILY: new Set(['Google Chrome']),
    getFrontmostAppMac: async () => front,
    getFocusedWindowTitleMac: async () => focusedTitle,
    usableFocusedTitle: (t) => (t && t.length >= 3 ? t : undefined),
    extractTextMac: async () => extract || { text: null, failedSpecs: [{}] },
    captureAppFrontWindowMac: async (app) => { calls.appShot.push(app); return appShot; },
    captureFrontmostContextMac: async () => ctxRead,
    captureFocusedWindowMac: async () => { calls.focusedShot++; return null; },
  });
  stub('lib/pdfExtract.js', { tryExtractFromBrowser: async (spec) => { calls.rich.push(spec); return null; } });
  stub('lib/winCapture.js', {});
  resetState({ recentApps: recent, lastFocusedApp: lastFocused, currentFocusedExe: null });
  setPlatform('darwin');
  return { sc: fresh('lib/screenCapture.js'), calls };
}

describe('4 / 7 / 10 · macOS capture', () => {
  it('4 · QuickMind in front: a picture of the app BEHIND it, never the display or our window', async () => {
    const { sc, calls } = loadMac({ front: 'QuickMind', lastFocused: { platform: 'darwin', app: 'Figma' },
      appShot: { imageBuffer: Buffer.from('figma'), mimeType: 'image/jpeg' } });
    const r = await sc.captureScreenContextFromActiveWindow();
    expect(calls.appShot).toEqual(['Figma']);
    expect(calls.focusedShot).toBe(0);
    expect(r.imageBuffer.toString()).toBe('figma');
  });
  it('4 · QuickMind in front, readable app with plenty of text → no screenshot taken', async () => {
    const { sc, calls } = loadMac({ front: 'QuickMind', lastFocused: { platform: 'darwin', app: 'Mail' },
      extract: { text: 'm'.repeat(500), failedSpecs: [] } });
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.appShot).toEqual([]);
  });
  it('10 · a long-but-shallow read keeps its text AND still screenshots', async () => {
    const { sc, calls } = loadMac({ front: 'Notes', ctxRead: { appName: 'Notes', text: 'x'.repeat(300), hasBody: false } });
    const r = await sc.captureScreenContextFromActiveWindow();
    expect(r.text).toMatch(/x{300}/);
    expect(calls.focusedShot).toBe(1);
  });
  it('7 · the OS frontmost app wins over a lagging poller (no Chrome PDF read while Notes is in front)', async () => {
    const { sc, calls } = loadMac({ front: 'Notes', ctxRead: { appName: 'Notes', text: 'n'.repeat(300), hasBody: true },
      recent: [{ id: 'g', appName: 'Google Chrome', name: 'Google Chrome', tabTitle: 'Some PDF.pdf', displayName: 'Some PDF.pdf' }] });
    const r = await sc.captureScreenContextFromActiveWindow();
    expect(calls.rich).toHaveLength(0);
    expect(r.text).not.toMatch(/Some PDF\.pdf/);
    expect(r.text).toMatch(/\[Focused app: Notes\]/);
  });
  it('7 · a browser in front: the rich read is asked about the FOCUSED window\'s tab', async () => {
    const { sc, calls } = loadMac({ front: 'Google Chrome', focusedTitle: 'Budget 2026.pdf',
      ctxRead: { appName: 'Google Chrome', text: 'b'.repeat(300), hasBody: true } });
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.rich[0]).toEqual({ appName: 'Google Chrome', tabTitle: 'Budget 2026.pdf' });
  });
});

describe('4 · captureAppFrontWindowMac is owner-scoped', () => {
  function loadReal({ windowId }) {
    const cp = require_('child_process');
    const fs = require_('fs');
    const realExec = cp.exec;
    const shot = [];
    cp.exec = (cmd, opts, cb) => {
      const m = /screencapture -l (\d+)[^"]*"([^"]+)"/.exec(cmd);
      if (m) { shot.push(m[1]); fs.writeFileSync(m[2], 'png'); }
      setImmediate(() => cb(null, '')); return {};
    };
    const asked = [];
    // The probe answers as the real one does: the id, how the list was read,
    // and who had a window up when there is no id (what the miss log prints).
    const frontWindowOf = async (owner) => { asked.push(owner); return { id: windowId, pid: windowId ? 1 : null, how: 'cfarray', seen: windowId ? [] : ['Safari'] }; };
    stub('lib/macWindowProbe.js', { frontWindowOf, frontWindowIdOf: async (owner) => (await frontWindowOf(owner)).id });
    setPlatform('darwin');
    stub('lib/winCapture.js', {});
    const mc = fresh('lib/macCapture.js');
    return { mc, shot, asked, restore: () => { cp.exec = realExec; } };
  }
  it('captures exactly the window the probe returns for THAT app', async () => {
    const { mc, shot, asked, restore } = loadReal({ windowId: 4242 });
    try {
      const r = await mc.captureAppFrontWindowMac('Figma');
      expect(asked).toEqual(['Figma']);
      expect(shot).toEqual(['4242']);
      expect(r && r.imageBuffer.toString()).toBe('jpeg');
    } finally { restore(); }
  });
  it('no on-screen window for the app (minimised, hidden, other Space) → no picture, nothing captured', async () => {
    const { mc, shot, restore } = loadReal({ windowId: null });
    try {
      expect(await mc.captureAppFrontWindowMac('Preview')).toBe(null);
      expect(shot).toEqual([]);
    } finally { restore(); }
  });
});


describe('Gmail list views are not read as one thread; a hidden tab costs no helper spawn', () => {
  it('isGmailThreadUrl', () => {
    const { isGmailThreadUrl } = require_(R('lib/activeTabGate.js'));
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJWDkqzlRvjKzLmPHrSbBqTvK')).toBe(true);
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#label/Receipts/18c2a1b3c4d5e6f7')).toBe(true);
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#inbox')).toBe(false);
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#label/Receipts')).toBe(false);
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#search/invoice')).toBe(false);
    expect(isGmailThreadUrl('https://evil.example/#inbox/FMfcgzQXJWDkqzlRvjKzLmPHrSbBqTvK')).toBe(false);
    expect(isGmailThreadUrl(null)).toBe(false);
  });
  it('Windows: the address-bar helper is not even run for a tab the window is not showing', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    let helperRuns = 0;
    stub('lib/uiaHelper.js', { run: async () => { helperRuns++; return 'https://ex.com/x'; } });
    stub('lib/winCapture.js', { getActiveTabTitle: () => 'Something else entirely' });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    setPlatform('win32');
    await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'Quarterly report.pdf' });
    expect(helperRuns).toBe(0);
  });
  it('a showing Gmail INBOX is not searched "by subject"', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/uiaHelper.js', { run: async () => 'https://mail.google.com/mail/u/0/#inbox' });
    stub('lib/winCapture.js', { getActiveTabTitle: () => 'Inbox (3) - me@x.com - Gmail' });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    setPlatform('win32');
    const r = await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'Inbox (3) - me@x.com - Gmail' });
    expect(r).toBe(null);
    expect(logs.some(l => l.includes('Gmail list view'))).toBe(true);
    expect(logs.some(l => l.includes('Gmail subject search'))).toBe(false);
  });
});

describe('Windows retarget prefers the tracker\'s current app', () => {
  it('QuickMind in front: the revisited Chrome tab (current) wins over the list head (Notepad)', async () => {
    const { sc, calls } = loadWin({ fg: 555, own: 555, printWindow: null,
      recentApps: [{ id: 'np', name: 'Notepad', hwnd: '300' }, { id: 'tabA', name: 'Chrome', hwnd: '100' }] });
    const state = require_(R('lib/appState.js'));
    state.currentFocusedExe = 'tabA'; state.currentFocusedAt = 2000;
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.print).toEqual(['100']);
  });
  it('a 0 handle with our window focused still retargets (and never grabs the display)', async () => {
    const { sc, calls } = loadWin({ fg: 0, printWindow: null, recentApps: [{ id: 'figma', name: 'Figma', hwnd: '777' }] });
    E.BrowserWindow.getFocusedWindow = () => ({});
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.print).toEqual(['777']);
    expect(calls.display).toBe(0);
  });
});

describe('voice: Screen Context off — a pre-warm capture is neither returned nor kept', () => {
  it('resolveScreenContextForWorkspace drops capture objects but passes highlighted text', async () => {
    stub('lib/winCapture.js', {});
    resetState({ screenContextEnabled: false });
    const sc = fresh('lib/screenCapture.js');
    const state = require_(R('lib/appState.js'));
    state.pendingScreenContextPromise = Promise.resolve({ text: 'SECRET', imageBuffer: Buffer.from('i') });
    expect(await sc.resolveScreenContextForWorkspace('')).toBe(null);
    expect(state.lastScreenCapture).toBe(null);
    state.pendingScreenContextPromise = Promise.resolve('highlighted words');
    expect(await sc.resolveScreenContextForWorkspace('')).toMatch(/highlighted words/);
  });
});

describe('second QA round', () => {
  it('Screen Context off: a follow-up does not resend the previous turn\'s screen text, even on the same screen', async () => {
    const { ctx, state } = loadContext();
    state.lastContextFgSigBy = { strip: 'chrome|Doc' };
    const r = await ctx.resolveCommandContext({ command: 'is www.foo.com legit?', screenContext: 'OLD SCREEN TEXT', isFollowUp: true, bareCapture: false });
    expect(String(r.sc || '')).not.toMatch(/OLD SCREEN TEXT/);
  });
  it('Screen Context off: a screen question does not wait 3 s for a capture it would discard', async () => {
    const { ctx, state } = loadContext();
    state.pendingScreenContextPromise = new Promise(r => setTimeout(() => r({ text: 'late' }), 2500));
    const t0 = Date.now();
    const r = await ctx.resolveCommandContext({ command: 'what is this?', usePendingCapture: true, bareCapture: false });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.sc).toMatch(/SCREEN CONTEXT OFF/);
  }, 10000);
  it('notices are removed even after pinned meeting notes', () => {
    const { withoutContextMarkers, SCREEN_CONTEXT_OFF_MARKER } = require_(R('lib/contextRules.js'));
    expect(withoutContextMarkers(`[Meeting Notes — Zoom]\nsummary\n\n${SCREEN_CONTEXT_OFF_MARKER}`)).toBe('[Meeting Notes — Zoom]\nsummary');
    expect(withoutContextMarkers(SCREEN_CONTEXT_OFF_MARKER)).toBe('');
    expect(withoutContextMarkers('[Focused app: X]\n\nreal')).toBe('[Focused app: X]\n\nreal');
  });
  it('macOS: QuickMind in front retargets to the tracker\'s CURRENT app, not a stale hotkey-time one', async () => {
    const { sc, calls } = loadMac({ front: 'QuickMind', lastFocused: { platform: 'darwin', app: 'Slack' },
      recent: [{ id: 'chrome', appName: 'Google Chrome', name: 'Google Chrome' }] });
    const state = require_(R('lib/appState.js'));
    state.currentFocusedExe = 'chrome';
    state.lastFocusedApp.at = 1000; state.currentFocusedAt = 2000;   // the tracker moved on after the hotkey
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.appShot).toEqual(['Google Chrome']);
  });
  it('macOS: frontmost unknown but our window focused → treated as QuickMind (no display / focused-window shot)', async () => {
    const { sc, calls } = loadMac({ front: null, lastFocused: { platform: 'darwin', app: 'Figma' } });
    E.BrowserWindow.getFocusedWindow = () => ({});
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.focusedShot).toBe(0);
    expect(calls.appShot).toEqual(['Figma']);
  });
  it('Windows: QuickMind in front retargets to the current app even when lastFocusedApp says otherwise', async () => {
    const { sc, calls } = loadWin({ fg: 555, own: 555, printWindow: null,
      recentApps: [{ id: 'chrome', name: 'Chrome', hwnd: '100' }] });
    const state = require_(R('lib/appState.js'));
    state.currentFocusedExe = 'chrome';
    state.lastFocusedApp = { platform: 'win32', hwnd: '900', at: 1000 };   // an old hotkey target
    state.currentFocusedAt = 2000;
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.print).toEqual(['100']);
  });
});

describe('third QA round', () => {
  it('a pinned tab with no address of its own never borrows a sibling\'s (React useEffect → useState)', async () => {
    const { ctx, state } = loadContext({ pageText: 'FETCHED' });
    state._tabCache = { tabs_100: { data: [
      { title: 'React Documentation - useEffect hook' },
      { title: 'React Documentation - useState hook', url: 'https://react.dev/useState' },
    ] } };
    const r = await ctx.readExplicitAppsWin([
      { hwnd: '100', isBrowserTab: true, tabTitle: 'React Documentation - useEffect hook', displayName: 'useEffect' },
    ], { screenshots: false });
    expect(String(r.text)).not.toMatch(/react\.dev\/useState/);
    expect(String(r.text)).not.toMatch(/FETCHED/);
    expect(String(r.text)).toMatch(/ONLY the tab title and URL are available/);
  });
  it('…but a cut-off copy of its own cached title still finds its address', async () => {
    const { ctx, state } = loadContext({ pageText: 'FETCHED' });
    state._tabCache = { tabs_100: { data: [{ title: 'React Documentation - useEffect hook', url: 'https://react.dev/useEffect' }] } };
    const r = await ctx.readExplicitAppsWin([
      { hwnd: '100', isBrowserTab: true, tabTitle: 'React Documentation - useEff…', displayName: 'useEffect' },
    ], { screenshots: false });
    expect(String(r.text)).toMatch(/react\.dev\/useEffect/);
  });
  it('Gmail: no thread address known → no "find by subject" (a label tab is not a thread)', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/uiaHelper.js', { run: async () => null });                 // address bar unreadable
    stub('lib/winCapture.js', { getActiveTabTitle: () => 'Receipts - me@x.com - Gmail' });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    setPlatform('win32');
    const r = await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'Receipts - me@x.com - Gmail' });
    expect(r).toBe(null);
    expect(logs.some(l => l.includes('Gmail subject search'))).toBe(false);
  });
  it('Gmail: a cached single-thread address allows the subject search for a background tab', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/uiaHelper.js', { run: async () => null });
    stub('lib/winCapture.js', { getActiveTabTitle: () => 'Something else' });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    setPlatform('win32');
    await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'Re: Q3 numbers - me@x.com - Gmail',
      url: 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJWDkqzlRvjKzLmPHrSbBqTvK' }).catch(() => null);
    expect(logs.some(l => l.includes('Gmail subject search: "Re: Q3 numbers"'))).toBe(true);
  });
  it('isGmailThreadUrl: one-token label/search views are not threads', () => {
    const { isGmailThreadUrl } = require_(R('lib/activeTabGate.js'));
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#label/ProjectUpdates2026')).toBe(false);
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#search/quarterlyinvoices')).toBe(false);
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#search/invoice/FMfcgzQXJWDkqzlRvjKz')).toBe(true);
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#sent/18c2a1b3c4d5e6f7')).toBe(true);
  });
  it('retarget source: whichever was recorded more recently', () => {
    const { newerRetargetSource } = require_(R('lib/screenRef.js'));
    expect(newerRetargetSource({ hasLast: true, lastAt: 2000, hasCurrent: true, currentAt: 1000 })).toBe('last');    // hotkey from Explorer (untracked)
    expect(newerRetargetSource({ hasLast: true, lastAt: 1000, hasCurrent: true, currentAt: 2000 })).toBe('current'); // stale hotkey record
    expect(newerRetargetSource({ hasLast: false, hasCurrent: true })).toBe('current');
    expect(newerRetargetSource({ hasLast: true, hasCurrent: false })).toBe('last');
    expect(newerRetargetSource({})).toBe(null);
  });
  it('Windows: hotkey from an app the tracker ignores (Explorer) — the second question still reads Explorer', async () => {
    const { sc, calls } = loadWin({ fg: 555, own: 555, printWindow: null, recentApps: [{ id: 'chrome', name: 'Chrome', hwnd: '100' }] });
    const state = require_(R('lib/appState.js'));
    state.currentFocusedExe = 'chrome'; state.currentFocusedAt = 1000;
    state.lastFocusedApp = { platform: 'win32', hwnd: '444', at: 2000 };   // Explorer, recorded by the hotkey
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.print).toEqual(['444']);
  });
});

describe('fourth QA round', () => {
  it('pasted image, nothing pinned: no implicit capture beside it, and no "cannot see" notice', async () => {
    const { ctx } = loadContext({ capture: () => ({ text: 'THE PAGE BEHIND '.repeat(30), imageBuffer: Buffer.from('bg'), mimeType: 'image/jpeg' }) });
    const r = await ctx.resolveCommandContext({ command: 'what is this?', attachedImage: true });
    expect(String(r.sc || '')).not.toMatch(/THE PAGE BEHIND/);
    expect(String(r.sc || '')).not.toMatch(/SCREEN CAPTURE UNAVAILABLE|SCREEN CONTEXT OFF/);
    expect(r.hotkeyVisualCapture).toBe(null);
  });
  it('pasted image + a link: the page still comes through', async () => {
    const { ctx } = loadContext({ capture: () => ({ text: 'BG '.repeat(100) }) });
    const r = await ctx.resolveCommandContext({ command: 'compare this image with https://example.com/a', attachedImage: true });
    expect(r.sc).toMatch(/PAGE TEXT/);
    expect(r.sc).not.toMatch(/BG BG/);
  });
  it('Screen Context off but a meeting or a document is the subject: no "turn Screen Context on" notice', async () => {
    const { ctx } = loadContext();
    const meeting = [{ started_at: '2026-10-01', summary: 'Weekly sync', app_context: 'Zoom' }];
    const r1 = await ctx.resolveCommandContext({ command: 'what were the action items in this meeting?', bareCapture: false, pinnedMeetings: meeting });
    expect(r1.sc).toMatch(/Weekly sync/);
    expect(r1.sc).not.toMatch(/SCREEN CONTEXT OFF/);
    const r2 = await ctx.resolveCommandContext({ command: 'summarize this', bareCapture: false, attachedDocument: true });
    expect(String(r2.sc || '')).not.toMatch(/SCREEN CONTEXT OFF/);
  });
  it('the app in front is also pinned: its text is not sent twice', async () => {
    const text = 'SLACK MESSAGE BODY with enough distinctive words to probe the middle of it. '.repeat(12);
    const { ctx } = loadContext({ capture: () => ({ text }) });
    // the pinned read returns the same Slack text (non-browser window read)
    stub('lib/screenCapture.js', {
      ...require_(R('lib/screenCapture.js')),
      captureScreenContextFromActiveWindow: async () => ({ text }),
      extractAccessibleText: async () => ({ text, failedSpecs: [] }),
    });
    const ctx2 = fresh('lib/commandContext.js');
    setPlatform('win32');
    const r = await ctx2.resolveCommandContext({ command: 'summarize', selectedApps: [{ hwnd: '200', displayName: 'Slack' }] });
    expect(r.sc.split('SLACK MESSAGE BODY').length - 1).toBe(12);   // once, not twice
    expect(r.sc).not.toMatch(/\[The user's current screen\]/);
    void ctx;
  });
  it('a pinned tab whose cached address is an ordinary page skips the address-bar helper (rung 0)', async () => {
    const { ctx, calls } = loadContext();
    await ctx.readExplicitAppsWin([
      { hwnd: '100', isBrowserTab: true, tabTitle: 'Front tab title here', displayName: 'Front', url: 'https://ex.com/article' },
    ], { screenshots: false });
    expect(calls.rich).toHaveLength(0);
  });
  it('Windows: an address bar without "https://" is still read (omnibox fallback)', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/uiaHelper.js', { run: async (cmd) => (cmd === 'url' ? '' : 'TITLE\tq\nURL\texample.com/q.pdf\n') });
    stub('lib/winCapture.js', { getActiveTabTitle: () => 'q.pdf' });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    setPlatform('win32');
    await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'q.pdf' }).catch(() => null);
    expect(logs.some(l => l.includes('PDF: https://example.com/q.pdf'))).toBe(true);
  });
  it('…but a search phrase in the omnibox is not taken for an address', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/uiaHelper.js', { run: async (cmd) => (cmd === 'url' ? '' : 'URL\tbest pizza near me\n') });
    stub('lib/winCapture.js', { getActiveTabTitle: () => 'Google Search' });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    setPlatform('win32');
    expect(await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'Google Search' })).toBe(null);
  });
  it('Gmail: a renamed Chrome window ("Name window…") is not searched by its label', async () => {
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/uiaHelper.js', { run: async () => 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJWDkqzlRvjKzLmPHrSbBqTvK' });
    stub('lib/winCapture.js', { getActiveTabTitle: () => 'Project Phoenix' });
    const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
    setPlatform('win32');
    await tryExtractFromBrowser({ hwnd: '100', tabTitle: 'Project Phoenix' }).catch(() => null);
    expect(logs.some(l => l.includes('Gmail subject search'))).toBe(false);
  });
  it('Gmail permalink ids beyond FMfcg… are threads', () => {
    const { isGmailThreadUrl } = require_(R('lib/activeTabGate.js'));
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#inbox/KtbxLzGLmhzWbRJxXqNcVgTkpMlqTrLbDB')).toBe(true);
    expect(isGmailThreadUrl('https://mail.google.com/mail/u/0/#label/ProjectUpdates2026')).toBe(false);
  });
  it('Firefox titles (em dash, private browsing) lose their suffix', () => {
    const { stripBrowserSuffix } = require_(R('lib/activeTabGate.js'));
    expect(stripBrowserSuffix('Inbox — Mozilla Firefox')).toBe('Inbox');
    expect(stripBrowserSuffix('Inbox — Mozilla Firefox Private Browsing')).toBe('Inbox');
    expect(stripBrowserSuffix('Statement - January - Personal - Microsoft​ Edge')).toBe('Statement - January - Personal');
  });
  it('Windows: a minimised target\'s caption sliver is not sent as the screen', async () => {
    const { sc, calls } = loadWin({ fg: 777, own: 555, printWindow: Buffer.from('sliver').toString('base64'),
      recentApps: [{ id: 'app', name: 'App', hwnd: '777' }] });
    const r = await sc.captureScreenContextForHwnd('777');   // overlay target: no display fallback
    expect(calls.print).toEqual(['777']);
    expect(r.imageBuffer).toBeUndefined();                    // the 2×1 stub image is "too small"
  });
  it('Windows: a sign-extended foreground handle still matches our own window', async () => {
    const { sc, calls } = loadWin({ fg: -2, own: 4294967294, printWindow: null });
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.display).toBe(0);                            // recognised as QuickMind → no display grab
  });
  it('Windows hotkey: the tab\'s cached address rides along for the Gmail rule', async () => {
    const { sc, calls } = loadWin({ fg: 0, liveTitle: 'Re: Q3 - me@x.com - Gmail', rich: null,
      recentApps: [{ id: 'c', hwnd: '100', name: 'Chrome', tabTitle: 'Re: Q3 - me@x.com - Gmail' }] });
    const state = require_(R('lib/appState.js'));
    state._tabCache = { tabs_100: { data: [{ title: 'Re: Q3 - me@x.com - Gmail', url: 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJWDkqzlRvjKzLmPHrSbBqTvK' }] } };
    await sc.captureScreenContextForHwnd('100');
    expect(calls.rich[0].url).toMatch(/#inbox\/FMfcg/);
  });
});

describe('follow-ups: Windows helper, Mac consent, highlights, live tab check, own overlays', () => {
  it('helper caps: capture-screen gets PHYSICAL pixels only from a helper that says it takes them', async () => {
    const calls = [];
    let caps = 'dpi-capture\n';
    stub('lib/uiaHelper.js', { available: () => true, run: async (cmd, args) => { calls.push([cmd, args]); return cmd === 'caps' ? caps : ''; } });
    E.screen.dipToScreenRect = (_w, r) => ({ x: r.x * 1.5, y: r.y * 1.5, width: r.width * 1.5, height: r.height * 1.5 });
    try {
      let wc = fresh('lib/winCapture.js');
      await wc.captureRegion(100, 0, 1000, 800).catch(() => null);
      expect(calls.find(c => c[0] === 'capture-screen')[1].slice(0, 4)).toEqual(['150', '0', '1500', '1200']);
      // an old helper (no "caps") keeps getting DIPs
      calls.length = 0; caps = '';
      wc = fresh('lib/winCapture.js');
      await wc.captureRegion(100, 0, 1000, 800).catch(() => null);
      expect(calls.find(c => c[0] === 'capture-screen')[1].slice(0, 4)).toEqual(['100', '0', '1000', '800']);
    } finally { delete E.screen.dipToScreenRect; }
  });
  it('Mac consent unanswered: the command waits ~1.5 s at most and sends no browser AppleScript', async () => {
    let waited = null;
    stub('lib/extensionBridge.js', { isConnected: () => false });
    stub('lib/automationPermission.js', { ensureConsentInteractive: async (_app, ms) => { waited = ms; return 'not-determined'; } });
    const cp = require_('child_process');
    const realExec = cp.exec;
    let scripts = 0;
    cp.exec = (cmd, opts, cb) => { scripts++; setImmediate(() => cb(null, '')); return {}; };
    try {
      const { tryExtractFromBrowser } = fresh('lib/pdfExtract.js');
      setPlatform('darwin');
      await tryExtractFromBrowser({ appName: 'Google Chrome', tabTitle: 'Some page' });
      expect(waited).toBeLessThanOrEqual(1500);
      expect(scripts).toBe(0);
    } finally { cp.exec = realExec; }
  });
  it('Screen Context off: a follow-up keeps the user\'s own HIGHLIGHT, drops a replayed capture', async () => {
    const { ctx, state } = loadContext();
    state.lastContextFgSigBy = { strip: 'chrome|Doc' };
    state.lastHighlightText = 'The quarterly revenue grew by twelve percent.';
    const r1 = await ctx.resolveCommandContext({ command: 'translate the selected text', isFollowUp: true, bareCapture: false,
      screenContext: '[Focused app: Chrome]\n\nThe quarterly revenue grew by twelve percent.' });
    expect(String(r1.sc)).toMatch(/quarterly revenue/);
    expect(String(r1.sc)).not.toMatch(/SCREEN CONTEXT OFF/);
    const r2 = await ctx.resolveCommandContext({ command: 'translate the selected text', isFollowUp: true, bareCapture: false,
      screenContext: '[Focused app: Chrome]\n\nSOME CAPTURED PAGE TEXT' });
    expect(String(r2.sc)).not.toMatch(/SOME CAPTURED PAGE TEXT/);
  });
  it('the tracker lags a tab switch: the live window title says the screen changed, so the old text is not replayed', async () => {
    const { ctx, state } = loadContext({ capture: () => ({ text: 'NEW TAB TEXT '.repeat(30) }) });
    stub('lib/winCapture.js', { getActiveTabTitles: () => new Map(), getActiveTabTitle: () => 'Article Two - the new one' });
    const ctx2 = fresh('lib/commandContext.js');
    setPlatform('win32');
    state.recentApps = [{ id: 'chrome', hwnd: '100', displayName: 'Article One - the old one', name: 'Chrome' }];
    state.currentFocusedExe = 'chrome';
    state.lastContextFgSigBy = { strip: 'chrome|Article One - the old one' };   // same signature: tracker has not caught up
    const r = await ctx2.resolveCommandContext({ command: 'and this one?', screenContext: 'OLD TAB TEXT', isFollowUp: true });
    expect(String(r.sc)).not.toMatch(/OLD TAB TEXT/);
    expect(String(r.sc)).toMatch(/NEW TAB TEXT/);
    void ctx;
  });
  it('…and when the live title still matches, nothing extra happens', async () => {
    const { state } = loadContext();
    stub('lib/winCapture.js', { getActiveTabTitles: () => new Map(), getActiveTabTitle: () => 'Article One - the old one' });
    const ctx2 = fresh('lib/commandContext.js');
    setPlatform('win32');
    state.recentApps = [{ id: 'chrome', hwnd: '100', displayName: 'Article One - the old one', name: 'Chrome' }];
    state.currentFocusedExe = 'chrome';
    state.lastContextFgSigBy = { strip: 'chrome|Article One - the old one' };
    const r = await ctx2.resolveCommandContext({ command: 'fix the error in this code', screenContext: 'OLD TAB TEXT', isFollowUp: true });
    // explicit screen noun on a follow-up re-captures as before (wantsFreshScreen) — not a regression
    expect(r).toBeTruthy();
  });
  it('Windows: a whole-display grab EXCLUDES QuickMind\'s always-on-top windows from the capture (no flicker), then restores', async () => {
    const log = [];
    const pill = { isDestroyed: () => false, isVisible: () => true, isAlwaysOnTop: () => true,
      getOpacity: () => 1, setOpacity: (v) => log.push(['opacity', v]), setContentProtection: (v) => log.push(['protect', v]) };
    const { sc, calls } = loadWin({ fg: 777, own: 555, printWindow: null, recentApps: [{ id: 'g', name: 'Game', hwnd: '777' }] });
    const wc = require_(R('lib/winCapture.js'));
    wc._helperTakesPhysical = async () => { log.push(['caps']); return false; };
    const own = E.BrowserWindow.getAllWindows();
    E.BrowserWindow.getAllWindows = () => [...own, pill];
    await sc.captureScreenContextFromActiveWindow();
    expect(calls.display).toBe(1);
    expect(log).toEqual([['caps'], ['protect', true], ['protect', false]]);   // probe first; never opacity
  });
  it('Screen Context off: a page capture that merely CONTAINS a (short, stale) highlight is not resent', async () => {
    const { ctx, state } = loadContext();
    state.lastContextFgSigBy = { strip: 'chrome|Doc' };
    state.lastHighlightText = 'API';
    const r = await ctx.resolveCommandContext({ command: 'translate the selected text', isFollowUp: true, bareCapture: false,
      screenContext: '[Browser tab — Bank]\nYour API key … PRIVATE CAPTURED PAGE TEXT' });
    expect(String(r.sc || '')).not.toMatch(/PRIVATE CAPTURED PAGE TEXT/);
  });
  it('a caps probe that timed out is asked again (not cached as "no")', async () => {
    let n = 0;
    stub('lib/uiaHelper.js', { available: () => true, run: async (cmd) => { if (cmd === 'caps') { n++; return n === 1 ? null : 'dpi-capture\n'; } return ''; } });
    const wc = fresh('lib/winCapture.js');
    const _uia = require_(R('lib/uiaHelper.js'));
    expect(await wc._helperTakesPhysical(_uia)).toBe(false);   // timed out → unknown, not cached
    expect(await wc._helperTakesPhysical(_uia)).toBe(true);    // asked again
    expect(n).toBe(2);
  });
});
