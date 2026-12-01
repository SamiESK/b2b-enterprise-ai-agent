import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// "When I first open the context menu I only see two Chrome tabs. It needs to
// show all Safari and Chrome tabs."
//
// The picker window (context-picker.js) loaded browsers one after another and
// merged each one's tabs with `browserTabs.filter(x => x.hwnd !== b.hwnd)` —
// "drop this browser's old rows". On macOS no browser has a window handle, so
// every hwnd is null, the filter matched EVERY row, and each browser's tabs
// wiped the one before. Safari loaded, then Chrome replaced it.
//
// These run the real picker in jsdom against a fake main process.
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const PICKER = read('context-picker.js');

const SAFARI = { id: 'mac:browser:Safari', appName: 'Safari', name: 'Safari', hwnd: null };
const CHROME = { id: 'mac:browser:Google Chrome', appName: 'Google Chrome', name: 'Google Chrome', hwnd: null };
const TABS = {
  Safari: [
    { title: 'Apple', url: 'https://www.apple.com/' },
    { title: 'Hacker News', url: 'https://news.ycombinator.com/' },
    { title: 'Inbox | Fastmail', url: 'https://app.fastmail.com/' },
  ],
  'Google Chrome': [
    { title: 'App Marketplace', url: 'https://marketplace.zoom.us/' },
    { title: 'QuickMind — AI dictation', url: 'https://tryquickmind.com/' },
  ],
};

const flush = () => new Promise((r) => setTimeout(r, 0));

function mount(api) {
  document.body.innerHTML = '<div id="ctxRoot"></div>';
  let init;
  window.ctxAPI = {
    getDisplays: async () => [],
    getAllRunningApps: async () => [],
    getRecentApps: async () => [],
    getOpenApps: async () => [SAFARI, CHROME],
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
const labels = () => [...document.querySelectorAll('.ctx-list .ctx-item__label')].map((e) => e.textContent);

describe('the context picker lists every browser’s tabs', () => {
  beforeEach(() => { document.body.innerHTML = ''; });

  it('keeps Safari’s tabs when Chrome’s arrive after them', async () => {
    let releaseChrome;
    const chromeGate = new Promise((r) => { releaseChrome = r; });
    mount({
      getBrowserTabs: async (app) => { if (app === 'Google Chrome') await chromeGate; return TABS[app]; },
      browserTabsAccess: async () => 'ok',
    });
    await flush(); await flush();
    showBrowserTabs();
    // Safari is on screen before Chrome answers — nothing waits for the slowest.
    expect(labels()).toHaveLength(3);
    releaseChrome();
    await flush(); await flush();
    const got = labels();
    expect(got).toHaveLength(5);
    expect(got.some((l) => l.startsWith('Hacker News'))).toBe(true);
    expect(got.some((l) => l.startsWith('App Marketplace'))).toBe(true);
  });

  it('asks every browser at once, not one after another', async () => {
    const asked = [];
    mount({
      getBrowserTabs: (app) => { asked.push(app); return new Promise(() => {}); },
      browserTabsAccess: async () => 'ok',
    });
    await flush(); await flush();
    expect(asked.sort()).toEqual(['Google Chrome', 'Safari']);
  });

  it('shows a row that fixes a browser QuickMind may not read, beside the others’ tabs', async () => {
    let safariAllowed = false;
    const allow = vi.fn(async () => { safariAllowed = true; return 'ok'; });
    mount({
      getBrowserTabs: async (app) => (app === 'Safari' && !safariAllowed ? [] : TABS[app]),
      browserTabsAccess: async (app) => (app === 'Safari' && !safariAllowed ? 'denied' : 'ok'),
      allowBrowserTabs: allow,
    });
    await flush(); await flush(); await flush();
    showBrowserTabs();
    expect(labels()).toContain('Allow QuickMind to see Safari tabs');
    expect(labels().filter((l) => !l.startsWith('Allow'))).toHaveLength(2);
    const btn = document.querySelector('.ctx-item--access .ctx-item__allow');
    expect(btn.textContent).toBe('Open Settings');

    btn.click();
    await flush(); await flush(); await flush();
    expect(allow).toHaveBeenCalledWith('Safari');
    expect(labels()).toHaveLength(5);
    expect(document.querySelector('.ctx-item--access')).toBeNull();
  });

  it('a browser with no tabs and nothing to fix is listed as an app under All', async () => {
    mount({
      getBrowserTabs: async (app) => (app === 'Safari' ? [] : TABS[app]),
      browserTabsAccess: async () => 'ok',
    });
    await flush(); await flush(); await flush();
    expect(labels()).toContain('Safari');
    showBrowserTabs();
    expect(labels()).toHaveLength(2);
  });
});

describe('macOS tab lookup', () => {
  const MC = read('lib', 'macCapture.js');
  const fn = MC.slice(MC.indexOf('function getBrowserTabsMac('), MC.indexOf('// ── App icon extraction'));

  it('reads a window’s tabs in bulk, not one Apple event per tab', () => {
    const script = MC.slice(MC.indexOf('function _tabsScript('), MC.indexOf('function parseBrowserTabsOutput('));
    expect(script).toMatch(/of every tab of w/);
    expect(script).not.toMatch(/repeat with t in tabs of w/);
  });

  it('waits long enough for a person to answer macOS’s prompt, and shares one lookup per browser', () => {
    expect(fn).toMatch(/_runScript\(_writeScript\(_tabsScript\(appName\)\), 30000\)/);
    expect(fn).toMatch(/_tabsInFlight\.get\(appName\)/);
  });

  it('parses titles containing the old separator, and tells a refusal from an empty browser', async () => {
    const { parseBrowserTabsOutput } = await import('../../../lib/macCapture.js');
    const S = '\u001f';
    expect(parseBrowserTabsOutput(`1${S}1${S}https://a.com/${S}Inbox | Gmail\n`).tabs[0])
      .toMatchObject({ title: 'Inbox | Gmail', url: 'https://a.com/' });
    expect(parseBrowserTabsOutput(`QMERR${S}-1743${S}Not authorised`)).toEqual({ tabs: [], error: 'denied' });
    expect(parseBrowserTabsOutput('')).toEqual({ tabs: [], error: null });
  });
});
