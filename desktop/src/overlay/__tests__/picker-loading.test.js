/**
 * The context picker says what it is still loading (context-picker.js).
 *
 * 2026-10-27: "if it is taking a while, we need some sort of loading
 * animation, to say how long until it is ready." The list fills in stages —
 * the open apps, then each browser's tabs — and a display row is always
 * there, so the skeleton (only for an EMPTY list) never showed: a slow first
 * load looked like a list of one. Now a row at the end of the list names the
 * stage still out, with a ring that fills and a count; and an app whose icon
 * comes after its row (the list no longer waits for icons) gets it in place.
 *
 * The real picker script runs here against a stand-in for its preload API
 * whose answers are released one stage at a time.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SRC = readFileSync(path.join(D, 'context-picker.js'), 'utf8');

const deferred = () => { let release; const p = new Promise((r) => { release = r; }); p.release = release; return p; };
const ICON = 'data:image/png;base64,iVBORw0KGgo=';

const APPS = [
  { id: 'mac:app:/Applications/Notes.app/', iconPath: '/Applications/Notes.app', name: 'Notes', appName: 'Notes', displayName: 'Notes', iconDataUrl: ICON },
  { id: 'mac:app:/Applications/Slack.app/', iconPath: '/Applications/Slack.app', name: 'Slack', appName: 'Slack', displayName: 'Slack', iconDataUrl: null },
  { id: 'mac:browser:Google Chrome', iconPath: '/Applications/Google Chrome.app', name: 'Google Chrome', appName: 'Google Chrome', displayName: 'Google Chrome', iconDataUrl: ICON },
  { id: 'mac:browser:Safari', iconPath: '/Applications/Safari.app', name: 'Safari', appName: 'Safari', displayName: 'Safari', iconDataUrl: ICON },
];

let ctl;
function boot({ selectedApps = [], instant = false } = {}) {
  document.body.innerHTML = '<div id="ctxRoot" class="ctx-popover"></div>';
  ctl = { open: deferred(), tabs: { 'Google Chrome': deferred(), Safari: deferred() }, init: null, icon: null, reports: [], seenLoading: false };
  if (instant) {
    ctl.open.release(APPS);
    ctl.tabs['Google Chrome'].release([{ title: 'Inbox (3) — Gmail mail', url: 'https://mail.google.com/' }]);
    ctl.tabs.Safari.release([]);
  }
  window.ctxAPI = {
    getDisplays: async () => [{ id: 1, label: 'Display 1 (Main)', bounds: {} }],
    getAllRunningApps: async () => [],
    getRecentApps: async () => [],
    getOpenApps: () => ctl.open,
    getBrowserTabs: (appName) => ctl.tabs[appName] || Promise.resolve([]),
    browserTabsAccess: async () => 'ok',
    getFavicon: async () => null,
    onAllAppsChanged: () => {},
    onAppIcon: (cb) => { ctl.icon = cb; },
    onInit: (cb) => { ctl.init = cb; },
    onClosing: () => {},
    reportSelection: (sel) => { ctl.reports.push(sel); },
    setHeight: () => {},
    dismiss: () => {},
    pointerInside: () => {},
  };
  new Function(SRC)();
  new MutationObserver(() => { if (document.querySelector('.ctx-loading')) ctl.seenLoading = true; })
    .observe(document.body, { childList: true, subtree: true });
  ctl.init({ selectedApps, selectedMeetings: [] });
}

const row = () => document.querySelector('.ctx-loading');
const label = () => row()?.querySelector('.ctx-loading__label')?.textContent;
const count = () => row()?.querySelector('.ctx-loading__count')?.textContent || '';
const arcLen = () => Number((row()?.querySelector('.ctx-loading__arc')?.getAttribute('stroke-dasharray') || '0').split(' ')[0]);
const C = 2 * Math.PI * 6.5;
const rowFor = (name) => [...document.querySelectorAll('.ctx-item')].find((el) => el.querySelector('.ctx-item__label')?.textContent === name);

beforeEach(() => {
  vi.useFakeTimers();
  if (!window.requestAnimationFrame) window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
});
afterEach(() => { vi.useRealTimers(); });

describe('a slow load says what it is waiting for, and how far along it is', () => {
  it('stage by stage: the apps, then each browser, then gone', async () => {
    boot();
    await vi.advanceTimersByTimeAsync(100);
    expect(row()).toBe(null);                         // not yet: a fast load never flashes it
    await vi.advanceTimersByTimeAsync(300);
    expect(label()).toBe('Finding open apps…');
    expect(count()).toBe('');                         // one stage known so far: no count
    expect(row().getAttribute('role')).toBe('status');

    ctl.open.release(APPS);
    await vi.advanceTimersByTimeAsync(20);
    expect(label()).toBe('Reading Chrome and Safari tabs…');
    expect(count()).toBe('2 of 3');
    expect(arcLen()).toBeCloseTo(C / 3, 1);
    expect(rowFor('Slack')).toBeTruthy();             // the apps are listed while the tabs load

    ctl.tabs['Google Chrome'].release([{ title: 'Inbox (3) — Gmail mail', url: 'https://mail.google.com/' }]);
    await vi.advanceTimersByTimeAsync(20);
    expect(label()).toBe('Reading Safari tabs…');
    expect(count()).toBe('3 of 3');
    expect(arcLen()).toBeCloseTo((2 * C) / 3, 1);

    ctl.tabs.Safari.release([{ title: 'Weather for tomorrow', url: 'https://weather.example/' }]);
    await vi.advanceTimersByTimeAsync(20);
    expect(row()).toBe(null);
    expect(rowFor('Inbox (3) — Gmail mail')).toBeTruthy();
    expect(rowFor('Weather for tomorrow')).toBeTruthy();
  });

  it('a load that answers at once never shows it', async () => {
    boot({ instant: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctl.seenLoading).toBe(false);
    expect(rowFor('Inbox (3) — Gmail mail')).toBeTruthy();
  });
});

describe('an app icon that comes after its row', () => {
  it('is swapped into the row in place — the list is not rebuilt — and can be taken back', async () => {
    boot();
    ctl.open.release(APPS);
    await vi.advanceTimersByTimeAsync(20);
    const slack = rowFor('Slack');
    expect(slack.querySelector('.ctx-item__icon--letter')).toBeTruthy();

    ctl.icon({ iconPath: '/Applications/Slack.app', iconDataUrl: ICON });
    expect(rowFor('Slack')).toBe(slack);              // same element: scroll and hover survive
    expect(slack.querySelector('.ctx-item__icon img')?.getAttribute('src')).toBe(ICON);

    ctl.icon({ iconPath: '/Applications/Slack.app', iconDataUrl: null });
    expect(slack.querySelector('.ctx-item__icon--letter')?.textContent).toBe('S');
  });

  it('a selected app\'s icon goes back to the strip, so its chip gets it too', async () => {
    const picked = { ...APPS[1] };
    boot({ selectedApps: [picked] });
    ctl.open.release(APPS);
    await vi.advanceTimersByTimeAsync(20);
    ctl.reports.length = 0;
    ctl.icon({ iconPath: '/Applications/Slack.app', iconDataUrl: ICON });
    expect(ctl.reports).toHaveLength(1);
    expect(ctl.reports[0].apps.find((a) => a.id === picked.id).iconDataUrl).toBe(ICON);
  });
});
