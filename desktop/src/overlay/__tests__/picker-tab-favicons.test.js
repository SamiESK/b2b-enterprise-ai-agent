import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

// "Use the browser icons for tabs just like how it is in the chips, where it
// shows the tab icons / favicon."
//
// Main gives favicons 250ms so they cannot hold the tab list back, and its
// comment said the renderer would draw the rest from the tab's URL. The
// in-strip popover did; the picker WINDOW (context-picker.js) never did. So
// with nothing cached, every tab row wore its browser's logo while the chip for
// the same tab showed the site's icon.
//
// The renderer tests run the real picker in jsdom against a fake main process,
// like picker-all-browsers.test.js.
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const PICKER = read('context-picker.js');
const require_ = createRequire(import.meta.url);

const CHROME_ICON = 'data:image/png;base64,Q0hST01F';
const HN_ICON = 'data:image/png;base64,SE4=';
const APPLE_ICON = 'data:image/png;base64,QVBQTEU=';
const CHROME = { id: 'mac:browser:Google Chrome', appName: 'Google Chrome', name: 'Google Chrome', hwnd: null, iconDataUrl: CHROME_ICON };
const tabs = () => [
  { title: 'Hacker News', url: 'https://news.ycombinator.com/' },
  { title: 'Ask HN: favicons', url: 'https://news.ycombinator.com/item?id=1' },
  { title: 'Apple', url: 'https://www.apple.com/', favicon: APPLE_ICON },
  { title: 'Extensions', url: 'chrome://extensions/' },
];

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

let init;
function mount(api) {
  document.body.innerHTML = '<div id="ctxRoot"></div>';
  window.ctxAPI = {
    getDisplays: async () => [],
    getAllRunningApps: async () => [],
    getRecentApps: async () => [],
    getOpenApps: async () => [CHROME],
    getBrowserTabs: async () => tabs(),
    browserTabsAccess: async () => 'ok',
    meetingGetList: async () => ({ meetings: [] }),
    onInit: (cb) => { init = cb; },
    onAllAppsChanged: () => {},
    onClosing: () => {},
    reportSelection: () => {},
    setHeight: () => {},
    dismiss: () => {},
    pointerInside: () => {},
    ...api,
  };
  new Function(PICKER)();
  init({ selectedApps: [] });
}

const showBrowserTabs = () => document.querySelectorAll('.ctx-tab')[1].click();
const row = (label) => [...document.querySelectorAll('.ctx-list .ctx-item')]
  .find((el) => el.querySelector('.ctx-item__label')?.textContent.startsWith(label));
const iconOf = (label) => row(label)?.querySelector('.ctx-item__icon img')?.getAttribute('src');

describe('the picker fills in each tab’s own favicon', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('shows the browser’s icon until the tab’s lands, then swaps it in place', async () => {
    let land;
    mount({ getFavicon: () => new Promise((r) => { land = r; }) });
    await flush();
    showBrowserTabs();
    const before = row('Hacker News');
    expect(iconOf('Hacker News'), 'a placeholder, not a blank').toBe(CHROME_ICON);

    land(HN_ICON);
    await flush();
    expect(iconOf('Hacker News')).toBe(HN_ICON);
    expect(iconOf('Ask HN'), 'every tab on that site').toBe(HN_ICON);
    // IN PLACE: the same row, not a rebuilt list (which would lose the scroll).
    expect(row('Hacker News')).toBe(before);
  });

  it('asks once per site, and only for web pages without an icon', async () => {
    const asked = [];
    mount({ getFavicon: async (url) => { asked.push(url); return HN_ICON; } });
    await flush();
    showBrowserTabs();
    await flush();
    // Two HN tabs and several renders during the load: one ask. Apple came with
    // its icon; chrome:// is not a site.
    expect(asked.map((u) => new URL(u).hostname)).toEqual(['news.ycombinator.com']);
    expect(iconOf('Apple')).toBe(APPLE_ICON);
    expect(iconOf('Extensions'), 'no site icon to find — keeps the browser’s').toBe(CHROME_ICON);
  });

  it('sends a selected tab back to the strip again once its icon lands, for the chip', async () => {
    let land;
    const reports = [];
    mount({
      getFavicon: () => new Promise((r) => { land = r; }),
      reportSelection: (p) => reports.push(p),
    });
    await flush();
    showBrowserTabs();
    row('Hacker News').click();   // picked before its icon arrived
    expect(reports.at(-1).apps[0].iconDataUrl).toBeFalsy();

    land(HN_ICON);
    await flush();
    expect(reports.at(-1).apps[0]).toMatchObject({ tabTitle: 'Hacker News', iconDataUrl: HN_ICON });
  });

  it('asks again on the next open for a site that had none, and keeps one that landed', async () => {
    const asked = [];
    let answer = null;
    mount({ getFavicon: async (url) => { asked.push(url); return answer; } });
    await flush();
    expect(asked).toHaveLength(1);

    init({ selectedApps: [] });   // the window is reused: this is the next open
    await flush();
    expect(asked, 'none last time — one more try').toHaveLength(2);

    answer = HN_ICON;
    init({ selectedApps: [] });
    await flush();
    const n = asked.length;
    init({ selectedApps: [] });
    await flush();
    expect(asked, 'landed — painted from memory, not asked for').toHaveLength(n);
    showBrowserTabs();
    expect(iconOf('Hacker News')).toBe(HN_ICON);
  });
});

describe('main answers the ask', () => {
  it('exposes it to the picker window', () => {
    expect(read('preload-context-picker.js'))
      .toMatch(/getFavicon: +\(pageUrl\) => ipcRenderer\.invoke\('app-context:get-favicon', pageUrl\)/);
  });

  it('serves web pages only, from the chip’s own cached download', () => {
    const src = read('ipc', 'strip.js');
    const h = src.slice(src.indexOf("ipcMain.handle('app-context:get-favicon'"));
    expect(h.length, 'the handler exists').toBeGreaterThan(0);
    const body = h.slice(0, h.indexOf('});'));
    expect(body).toMatch(/u\.protocol !== 'http:' && u\.protocol !== 'https:'\) return null;/);
    expect(body).toMatch(/require\('\.\.\/lib\/focusTracker'\)\.fetchFavicon\(u\.href\)/);
  });
});

// fetchFavicon itself, run against a stand-in for Electron's net.fetch.
describe('fetchFavicon', () => {
  const FT = path.join(D, 'lib', 'focusTracker.js');
  const STATE = path.join(D, 'lib', 'appState.js');
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(200, 1)]);
  let origLoad, fetched, hang, ft;

  beforeEach(() => {
    fetched = []; hang = () => false;
    const net = {
      fetch: (url) => {
        fetched.push(url);
        if (hang(url)) return new Promise(() => {});   // a host that never answers
        return Promise.resolve({ ok: true, arrayBuffer: async () => PNG });
      },
    };
    origLoad = Module._load;
    Module._load = function (request, ...rest) {
      if (request === 'electron') return { net, screen: {}, app: {}, BrowserWindow: {} };
      return origLoad.call(this, request, ...rest);
    };
    delete require_.cache[require_.resolve(FT)];
    delete require_.cache[require_.resolve(STATE)];
    ft = require_(FT);
  });

  afterEach(() => {
    vi.useRealTimers();
    Module._load = origLoad;
    delete require_.cache[require_.resolve(FT)];
    delete require_.cache[require_.resolve(STATE)];
  });

  it('is exported: ipc/strip.js asks for it, and was handed undefined', () => {
    // THE ROOT OF IT. `require('../lib/focusTracker').fetchFavicon` was
    // undefined from the first commit, so the tab lookup's favicon call threw
    // inside a catch-all on every tab. Windows hid it with the browser's own
    // favicon database; macOS has none, so every tab wore the browser's logo.
    expect(typeof ft.fetchFavicon).toBe('function');
    const src = read('ipc', 'strip.js');
    expect(src).toMatch(/const \{ fetchFavicon \} = require\('\.\.\/lib\/focusTracker'\);/);
  });

  it('downloads a site once however many tabs ask at the same time', async () => {
    const [a, b] = await Promise.all([
      ft.fetchFavicon('https://github.com/a'),
      ft.fetchFavicon('https://github.com/b'),
    ]);
    expect(a).toMatch(/^data:image\/png;base64,/);
    expect(b).toBe(a);
    expect(fetched, 'four sources, once').toHaveLength(4);
  });

  it('does not let one host that never answers hold the icon back', async () => {
    vi.useFakeTimers();
    hang = (url) => url.includes('/apple-touch-icon.png');
    const p = ft.fetchFavicon('https://slow.example/');
    await vi.advanceTimersByTimeAsync(5000);
    await expect(p).resolves.toMatch(/^data:image\/png;base64,/);
  });
});
