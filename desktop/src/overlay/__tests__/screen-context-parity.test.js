// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import path from 'path';

// ── ONE CONTRACT, EVERY CAPTURE PATH (ADR 0032) ──────────────────────────────
//
// Screen context is read by four paths that grew apart: the Windows bare
// capture (screenCapture.captureScreenContextForHwnd), the Windows pinned-tab
// ladder (commandContext.readExplicitAppsWin), and macOS's pinned and bare
// reads (macCapture.extractTextMac / captureFrontmostContextMac). Each fix
// landed in one of them, and the others kept the bug: a pinned Zillow tab on
// Windows went out as title + URL while the same window unpinned got a picture
// (2026-10-28); a Google Sheet's menus passed as its content on both platforms.
//
// The rules every path keeps, run here on the real modules with only the native
// pieces faked:
//   1. what is on screen and could not be read goes out as a picture, with an
//      honest note;
//   2. one of Google's editors read from its page text is the page around the
//      content: said so, and pictured;
//   3. a tab in the background is never pictured (its window shows another
//      page) and never passed off as read;
//   4. an editor's address is never fetched (a private one is a sign-in page).

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const R = (rel) => require_.resolve(path.join(D, rel));
const stub = (rel, exp) => { const id = R(rel); require_.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
const fresh = (rel) => { const id = R(rel); delete require_.cache[id]; return require_(id); };

// A decodable picture of a real window: 400×300, not blank.
const BITMAP = Buffer.alloc(400 * 300 * 4).map((_, i) => ((i >> 2) % 7 < 3 ? 20 : 230));
const E = {
  app: { getPath: () => '/tmp', isPackaged: false, on() {} },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 10, height: 10 }, size: {} }) },
  desktopCapturer: { getSources: async () => [] },
  nativeImage: {
    createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 400, height: 300 }), toBitmap: () => BITMAP, resize() { return this; }, toJPEG: () => Buffer.from('jpeg'), toPNG: () => Buffer.from('png') }),
  },
};
const EID = require_.resolve('electron', { paths: [D] });
require_.cache[EID] = { id: EID, filename: EID, loaded: true, exports: E };

// osascript for the macOS paths: the tab is found by its title, and its script
// answers with `macPage` (address + what the page read gave); the window's
// active tab is `macPage.active`, the tab asked about unless a test says not.
let macPage = { url: '', body: '', active: '' };
require_('child_process').exec = (cmd, opts, cb) => {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  const file = (cmd.match(/"([^"]+)"$/) || [])[1];
  let script = '';
  try { script = readFileSync(file, 'utf8'); } catch { /* none */ }
  const out = script.includes('<<<QMBODY>>>') ? `${macPage.url}<<<QMBODY>>>${macPage.body}`
    : /(active|current) tab of front window/.test(script) ? macPage.active
      : '';
  setTimeout(() => cb(null, out, ''), 0);
  return { kill() {} };
};

const SHEET_MENUS = 'File Edit View Insert Format Data Tools Extensions Help 100% $ % .0 .00 123 Default 10 '
  + 'Submit2Clips@$100K Account Information Weekly Tasks Future Projects Notes Share Explore Sheet1 Sheet2 Sheet3 Q';
const SHEET_URL = 'https://docs.google.com/spreadsheets/d/1AbC/edit#gid=0';
const realPlatform = process.platform;
const setPlatform = (p) => Object.defineProperty(process, 'platform', { value: p, configurable: true });
let fetched;
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetched = [];
  stub('lib/urlFetch.js', { fetchUrlAsText: async (u) => { fetched.push(u); return null; } });
  stub('lib/pdfExtract.js', { tryExtractFromBrowser: async () => null });
  stub('lib/automationPermission.js', { isBrowserScriptable: () => true, check: () => 'granted', TARGETS: {}, APP_NAME_KEYS: {} });
  const state = require_(R('lib/appState.js'));
  Object.assign(state, { recentApps: [], currentFocusedExe: null, _tabCache: {}, lastFocusedApp: null, lastScreenCapture: null, screenContextEnabled: true });
});
afterEach(() => { vi.restoreAllMocks(); setPlatform(realPlatform); });

// ── Windows, bare capture: the window in front ───────────────────────────────
function winBare({ title, uiaText }) {
  const calls = { print: [] };
  stub('lib/winFocus.js', { getForegroundWindow: () => 777 });
  stub('lib/winCapture.js', {
    getActiveTabTitle: () => title,
    extractAccessibleText: async () => ({ text: uiaText, failedSpecs: [] }),
    _printWindowFull: async (h) => { calls.print.push(h); return Buffer.from('window').toString('base64'); },
    captureScreenshot: async () => ({ buffer: Buffer.from('display'), mimeType: 'image/png' }),
  });
  setPlatform('win32');
  return { sc: fresh('lib/screenCapture.js'), calls };
}

// ── Windows, pinned tabs: the ladder ─────────────────────────────────────────
function winPinned({ showing, uiaText = null }) {
  const calls = { shots: [] };
  stub('lib/screenCapture.js', {
    screenContextDisplay: () => '', resolveScreenContextForWorkspace: async (s) => s,
    captureScreenContextFromActiveWindow: async () => null, captureScreenContextForHwnd: async () => null,
    captureAppWindowsByHwnds: async (specs) => { calls.shots.push(specs); return { imageBuffer: Buffer.from('window'), mimeType: 'image/jpeg' }; },
    extractAccessibleText: async (specs) => (uiaText ? { text: uiaText, failedSpecs: [] } : { text: null, failedSpecs: specs.slice() }),
  });
  stub('lib/winCapture.js', { getActiveTabTitles: () => new Map([['100', showing]]) });
  setPlatform('win32');
  return { ctx: fresh('lib/commandContext.js'), calls };
}
const SHEET_TAB = { hwnd: '100', isBrowserTab: true, tabTitle: 'Clips Engine - Google Sheets', displayName: 'Clips Engine', url: SHEET_URL };

// ── macOS: the same tab read by its title ────────────────────────────────────
function mac(page) {
  macPage = page;
  setPlatform('darwin');
  return fresh('lib/macCapture.js');
}

describe('1 · on screen and unreadable → a picture, on every path', () => {
  it('Windows bare: a browser window whose read is empty', async () => {
    const { sc, calls } = winBare({ title: 'Some page', uiaText: null });
    const r = await sc.captureScreenContextFromActiveWindow();
    expect(calls.print).toEqual([777]);
    expect(r.imageBuffer).toBeTruthy();
  });

  it('Windows pinned: a tab its window is showing', async () => {
    const { ctx, calls } = winPinned({ showing: 'Zillow listing' });
    const r = await ctx.readExplicitAppsWin([{ hwnd: '100', isBrowserTab: true, tabTitle: 'Zillow listing', displayName: 'Zillow', url: 'https://www.zillow.com/b/x/' }], { screenshots: true });
    expect(calls.shots).toHaveLength(1);
    expect(r.mixedVisualCapture).toBeTruthy();
    expect(r.text).toMatch(/ON SCREEN — their text could not be read/);
  });

  // Safari: Chrome's empty read first offers to turn on its JavaScript setting
  // and retries a thin Accessibility harvest (seconds of real waiting).
  it('macOS pinned and bare: a tab that read nothing', async () => {
    const m = mac({ url: 'https://example.com/app', body: '', active: 'Example app' });
    const spec = { appName: 'Safari', tabTitle: 'Example app', displayName: 'Example' };
    expect((await m.extractTextMac([spec])).failedSpecs).toEqual([spec]);
    expect((await m.captureFrontmostContextMac(12000, { appName: 'Safari', focusedTitle: 'Example app' })).hasBody).toBe(false);
  });

  it('macOS pinned: the same tab in the BACKGROUND gets the honest note, never a picture', async () => {
    const m = mac({ url: 'https://example.com/app', body: '', active: 'Some other tab' });
    const r = await m.extractTextMac([{ appName: 'Safari', tabTitle: 'Example app', displayName: 'Example' }]);
    expect(r.failedSpecs).toEqual([]);
    expect(r.text).toMatch(/NOT known to be empty/);
  });

  it('…and a page that read properly needs no picture (Windows bare)', async () => {
    const { sc, calls } = winBare({ title: 'An article', uiaText: 'Paragraph. '.repeat(40) });
    const r = await sc.captureScreenContextFromActiveWindow();
    expect(calls.print).toEqual([]);
    expect(r.imageBuffer).toBeUndefined();
  });
});

describe('2 · a Google editor\'s page text is the page around the content: said, and pictured', () => {
  it('Windows bare: a Sheet whose menus read as text', async () => {
    const { sc, calls } = winBare({ title: 'Clips Engine - Google Sheets', uiaText: SHEET_MENUS });
    const r = await sc.captureScreenContextFromActiveWindow();
    expect(r.text).toMatch(/no cell was read/);
    expect(calls.print).toEqual([777]);
    expect(r.imageBuffer).toBeTruthy();
  });

  it('Windows pinned: the showing Sheet is pictured although its menus read', async () => {
    const { ctx, calls } = winPinned({ showing: 'Clips Engine - Google Sheets', uiaText: SHEET_MENUS });
    const r = await ctx.readExplicitAppsWin([SHEET_TAB], { screenshots: true });
    expect(calls.shots.flat().map((s) => [s.hwnd, s.tabTitle])).toEqual([['100', '']]);
    expect(r.text).toMatch(/a Google editor: its content is drawn on a canvas/);
  });

  it('macOS pinned and bare: a Sheet whose cells did not come back', async () => {
    const m = mac({ url: SHEET_URL, body: SHEET_MENUS });
    const spec = { appName: 'Google Chrome', tabTitle: 'Clips Engine - Google Sheets', displayName: 'Clips Engine' };
    const pinned = await m.extractTextMac([spec]);
    expect(pinned.text).toMatch(/no cell was read/);
    expect(pinned.failedSpecs).toEqual([spec]);
    const bare = await m.captureFrontmostContextMac(12000, { appName: 'Google Chrome', focusedTitle: 'Clips Engine - Google Sheets' });
    expect(bare.hasBody).toBe(false);
    expect(bare.text).toMatch(/no cell was read/);
  });

  it('macOS: Slides too, with its own note', async () => {
    const m = mac({ url: 'https://docs.google.com/presentation/d/1AbC/edit', body: 'File Edit View Insert Slide Arrange Tools Help Slideshow Share '.repeat(4) });
    const r = await m.extractTextMac([{ appName: 'Google Chrome', tabTitle: 'Pitch - Google Slides', displayName: 'Pitch' }]);
    expect(r.text).toMatch(/Google Slides draws the slides on a canvas/);
    expect(r.failedSpecs).toHaveLength(1);
  });
});

describe('3 / 4 · a background tab is never pictured, and an editor\'s address is never fetched', () => {
  it('Windows pinned: a background Sheet → no picture, no fetch, the honest title + URL note', async () => {
    const { ctx, calls } = winPinned({ showing: 'Some other tab' });
    const r = await ctx.readExplicitAppsWin([SHEET_TAB], { screenshots: true });
    expect(calls.shots).toHaveLength(0);
    expect(fetched).toEqual([]);
    expect(r.text).toMatch(/ONLY the tab title and URL are available/);
  });

  it('macOS: an editor that read short is not fetched either', async () => {
    const m = mac({ url: SHEET_URL, body: '' });
    await m.extractTextMac([{ appName: 'Google Chrome', tabTitle: 'Clips Engine - Google Sheets', displayName: 'Clips Engine' }]);
    expect(fetched).toEqual([]);
  });
});

describe('Windows: a browser window that read nothing is read once more', () => {
  function loadWinCapture({ title, answers }) {
    const calls = [];
    stub('lib/winEnum.js', { getVisibleWindows: () => [], getWindowTitle: () => title });
    stub('lib/uiaHelper.js', { run: async (cmd, args) => { calls.push([cmd, ...args.slice(1)]); return answers[Math.min(calls.length - 1, answers.length - 1)]; } });
    setPlatform('win32');
    return { wc: fresh('lib/winCapture.js'), calls };
  }
  const SKIP = '<<<QM_WINDOW_SKIP>>>';
  const PAGE = '<<<QM_WINDOW_START>>>\nZillow\n<<<QM_WINDOW_BODY>>>\n2841 W Alamo Dr · 5 beds · $7,654+\n<<<QM_WINDOW_END>>>';

  it('the second read finds the page Chrome had not built yet', async () => {
    const { wc, calls } = loadWinCapture({ title: '2841 W Alamo Dr Flagstaff AZ | Zillow - Google Chrome', answers: [SKIP, PAGE] });
    const r = await wc.extractAccessibleText([{ hwnd: '100', tabTitle: '', displayName: '' }]);
    expect(calls).toHaveLength(2);
    expect(r.text).toMatch(/\$7,654\+/);
    expect(r.failedSpecs).toEqual([]);
  });

  it('not for an app window, and never for a spec that names a tab', async () => {
    const app = loadWinCapture({ title: 'Untitled - Notepad', answers: [SKIP] });
    await app.wc.extractAccessibleText([{ hwnd: '200', tabTitle: '', displayName: '' }]);
    expect(app.calls).toHaveLength(1);
    const tab = loadWinCapture({ title: 'Zillow - Google Chrome', answers: [SKIP] });
    await tab.wc.extractAccessibleText([{ hwnd: '100', tabTitle: 'Background tab', displayName: '' }]);
    expect(tab.calls).toHaveLength(1);
  });
});
