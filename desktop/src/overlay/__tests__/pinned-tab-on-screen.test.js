// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// "what the price of this house" — a Zillow listing pinned in the picker on
// Windows, the tab its window was SHOWING, the price on screen. The answer:
// "I can only see the tab's title and URL, not the content of the page itself."
// (2026-10-28)
//
// The Windows tab ladder (commandContext.readExplicitAppsWin) read the tab in
// place, got nothing from UIAutomation, fetched its address (Zillow refuses a
// fetch without a browser), and ended at title + URL. A pinned BROWSER tab that
// failed was never screenshotted — while the same window, NOT pinned, gets a
// picture when its text fails (screenCapture.captureScreenContextForHwnd).
//
// Runs the real commandContext with the native-touching siblings replaced, as
// screen-context-behaviour.test.js does. extractAccessibleText answers the way
// the real one does when the helper read nothing: every spec failed.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const R = (rel) => require_.resolve(path.join(D, rel));
const stub = (rel, exp) => { const id = R(rel); require_.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
const fresh = (rel) => { const id = R(rel); delete require_.cache[id]; return require_(id); };
const EID = require_.resolve('electron', { paths: [D] });
require_.cache[EID] = { id: EID, filename: EID, loaded: true, exports: { app: { getPath: () => '/tmp', isPackaged: false, on() {} } } };

const ZILLOW = {
  hwnd: '100', isBrowserTab: true,
  tabTitle: '2841 W Alamo Dr Flagstaff AZ | Zillow Apartments for Rent in Flagstaff',
  displayName: '2841 W Alamo Dr Flagstaff AZ | Zillow Apartments for Rent in Flagstaff',
  url: 'https://www.zillow.com/b/2841-w-alamo-dr-flagstaff-az/35.19343,-111.68563_ll/',
};
const BACKGROUND = { hwnd: '100', isBrowserTab: true, tabTitle: 'Ship Upgrades - Roberts Space Industries', displayName: 'Ship Upgrades', url: 'https://robertsspaceindustries.com/upgrades' };

let calls;
function load({ showing = ZILLOW.tabTitle, uiaText = null, fetched = null, shot = true } = {}) {
  calls = { extract: [], shots: [], fetch: [] };
  stub('lib/screenCapture.js', {
    screenContextDisplay: () => '', resolveScreenContextForWorkspace: async (s) => s,
    captureScreenContextFromActiveWindow: async () => null,
    captureScreenContextForHwnd: async () => null,
    captureAppWindowsByHwnds: async (specs) => { calls.shots.push(specs); return shot ? { imageBuffer: Buffer.from('window'), mimeType: 'image/jpeg' } : null; },
    // The real winCapture.extractAccessibleText: nothing read → every spec failed.
    extractAccessibleText: async (specs) => {
      calls.extract.push(specs);
      return uiaText ? { text: uiaText, failedSpecs: [] } : { text: null, failedSpecs: specs.slice() };
    },
  });
  stub('lib/winCapture.js', { getActiveTabTitles: () => new Map([['100', showing]]) });
  stub('lib/urlFetch.js', { fetchUrlAsText: async (u) => { calls.fetch.push(u); return fetched; } });
  stub('lib/pdfExtract.js', { tryExtractFromBrowser: async () => null });
  const state = require_(R('lib/appState.js'));
  Object.assign(state, { _tabCache: {}, recentApps: [], lastScreenCapture: null });
  return fresh('lib/commandContext.js');
}

const realPlatform = process.platform;
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
});
afterEach(() => { vi.restoreAllMocks(); Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }); });

describe('a pinned tab its window is SHOWING, whose text no rung could read', () => {
  it('reaches the model as a picture of its window, not as title + URL alone', async () => {
    const ctx = load();
    const r = await ctx.readExplicitAppsWin([ZILLOW], { screenshots: true });
    expect(calls.fetch).toEqual([ZILLOW.url]);               // the address was still tried first
    expect(r.mixedVisualCapture).toBeTruthy();                // the user's symptom: there was no picture
    expect(calls.shots.flat().map((s) => s.hwnd)).toEqual(['100']);
    expect(calls.shots.flat()[0].tabTitle || '').toBe('');    // captured as it shows: no tab is targeted
    expect(r.text).not.toMatch(/ONLY the tab title and URL are available/);
    expect(r.text).toMatch(/ON SCREEN — their text could not be read, so the attached screenshot of their window is the page as the user sees it/);
    expect(r.text).toContain(ZILLOW.url);
  });

  it('is pictured even when its public address was read: that page is not the tab (a robot check)', async () => {
    const ctx = load({ fetched: 'Press & Hold to confirm you are a human (and not a bot). Reference ID 0f3a… '.repeat(2) });
    const r = await ctx.readExplicitAppsWin([ZILLOW], { screenshots: true });
    expect(r.text).toMatch(/\[Web page — /);
    expect(r.mixedVisualCapture).toBeTruthy();
    expect(r.text).toMatch(/the screenshot is what the user sees/);
  });

  it('voice (screenshots off) still gets its picture; an unreadable app window is left to voice as before', async () => {
    const ctx = load();
    const r = await ctx.readExplicitAppsWin([ZILLOW, { hwnd: '200', displayName: 'Figma' }], { screenshots: false });
    expect(r.mixedVisualCapture).toBeTruthy();
    expect(calls.shots.flat().map((s) => s.hwnd)).toEqual(['100']);   // the tab's window only
    expect(r.failedNonBrowser.map((s) => s.displayName)).toEqual(['Figma']);
  });

  it('an unreadable app window and the on-screen tab go out as ONE stitched picture', async () => {
    const ctx = load();
    const r = await ctx.readExplicitAppsWin([ZILLOW, { hwnd: '200', displayName: 'Figma' }], { screenshots: true });
    expect(calls.shots).toHaveLength(1);
    expect(calls.shots[0].map((s) => s.hwnd).sort()).toEqual(['100', '200']);
    expect(r.text).toMatch(/\[Also selected \(see attached screenshots\): Figma\]/);
  });

  it('if its window cannot be captured, it falls back to the honest title + URL note', async () => {
    const ctx = load({ shot: false });
    const r = await ctx.readExplicitAppsWin([ZILLOW], { screenshots: true });
    expect(r.mixedVisualCapture).toBeNull();
    expect(r.text).toMatch(/ONLY the tab title and URL are available/);
    expect(r.text).not.toMatch(/ON SCREEN/);
  });
});

describe('what the picture must never do', () => {
  it('a BACKGROUND tab nothing could read is never pictured: its window shows another page', async () => {
    const ctx = load();   // the window shows Zillow; the pinned tab is another one
    const r = await ctx.readExplicitAppsWin([BACKGROUND], { screenshots: true });
    expect(calls.shots).toHaveLength(0);
    expect(r.mixedVisualCapture).toBeNull();
    expect(r.text).toMatch(/ONLY the tab title and URL are available/);
  });

  it('a tab read in place needs no picture and no fetch', async () => {
    const ctx = load({ uiaText: '2841 W Alamo Dr · 5 beds · $7,654+ · Available units' });
    const r = await ctx.readExplicitAppsWin([ZILLOW], { screenshots: true });
    expect(r.text).toMatch(/\$7,654\+/);
    expect(calls.shots).toHaveLength(0);
    expect(calls.fetch).toHaveLength(0);
  });
});

describe('voice path wiring (ipc/pill.js)', () => {
  const PILL = require_('fs').readFileSync(path.join(D, 'ipc', 'pill.js'), 'utf8');
  it('keeps the ladder\'s picture and folds it into the images it sends', () => {
    expect(PILL).toMatch(/if \(_r && _r\.mixedVisualCapture\) _preExtractPicture = _r\.mixedVisualCapture;/);
    expect(PILL).toMatch(/if \(_preExtractPicture && _preExtractPicture\.imageBuffer\) \{[\s\S]{0,400}imgs\.push\(\{ data: _preExtractPicture\.imageBuffer\.toString\('base64'\), mimeType: _preExtractPicture\.mimeType \}\);/);
  });
});
