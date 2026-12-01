// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Admin › Activity, in a company's own app (ADR 0037, addendum 2026-11-06,
// phase 3): "activity monitoring like Claude Console", details of requests
// and never what anyone asked. This runs the real module on the real Admin
// page, with the main process stood in for, and pins: what each tab asks
// for and shows; the range and the admin's time zone go with every read; the
// log's filters and its pages; a person's requests in one click; Live while
// it shows today, and only then; Export saves what the tab shows; what the
// server sent is escaped; and nothing on the page says QuickMind.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const html = read('overlay.html');
const PANEL = html.slice(html.indexOf('<!-- ADMIN VIEWS START'), html.indexOf('<!-- ADMIN VIEWS END -->'));
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

const NOW = new Date('2026-11-24T15:30:00Z').getTime();
const PRIYA = '11111111-2222-4333-8444-555555555555';
const SARAH = '22222222-3333-4444-8555-666666666666';

function overview(o = {}) {
  return {
    ok: true, range: 'month', tz: 'UTC', from: '2026-11-01T00:00:00.000Z', to: '2026-11-24T15:30:00.000Z',
    people: { active: 23, seats: 30, members: 26 },
    requests: { count: 4442, previous: 3966 },
    tokens: { input: 14_900_000, output: 3_300_000 },
    spend: { companyUsd: 412.3, budgetUsd: 1000, budgetPct: 41, monthUsd: 412.3 },
    errors: { count: 27 },
    latency: { medianMs: 1900, p95Ms: 6400 },
    perDay: Array.from({ length: 24 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, '0')}`, requests: [48, 231, 254][i % 3], errors: i % 4 === 0 ? 1 : 0 })),
    perHour: [],
    byFeature: [{ feature: 'command', label: 'Commands', requests: 1811 }, { feature: 'quickdot', label: 'Note transforms', requests: 473 }],
    byModel: [{ model: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', requests: 2100, companyUsd: 251.1 }, { model: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5', requests: 300, companyUsd: 132.4 }],
    topPeople: [{ userId: PRIYA, name: 'Priya Nair', email: 'priya@northwind.example', requests: 598, companyUsd: 54.1 }],
    attention: [
      { kind: 'source', tone: 'bad', page: 'sources', title: 'The Compass data source failed 3 times today', detail: 'HTTP 403 Forbidden. Check it under Data sources.', at: '2026-11-24T10:41:00Z' },
      { kind: 'update', tone: 'warn', page: 'people', title: "2 people's apps can't update", detail: 'Their update keeps failing to install.' },
      { kind: 'budget', tone: 'info', page: 'keys', title: 'Budget: 41% used', detail: 'On pace for about 52% by the end of the month.' },
    ],
    ...o,
  };
}

function people() {
  return {
    ok: true, range: 'month', tz: 'UTC', latestVersion: '1.0.15',
    people: [
      { userId: PRIYA, name: 'Priya Nair', email: 'priya@northwind.example', role: 'member', joinedAt: '2026-10-12T09:00:00Z', lastSeenAt: '2026-11-24T15:28:00Z',
        requests: 598, companyUsd: 54.1, errors: 2, medianMs: 1700, byFeature: { command: 262, quickdot: 71 }, app: { version: '1.0.15', platform: 'windows', update: 'none', updateVersion: null, status: 'up_to_date' } },
      { userId: SARAH, name: 'Sarah Kim', email: 'sarah@northwind.example', role: 'admin', joinedAt: '2026-10-14T09:00:00Z', lastSeenAt: '2026-11-24T14:30:00Z',
        requests: 451, companyUsd: 38.4, errors: 3, medianMs: 2100, byFeature: { command: 201 }, app: { version: '1.0.13', platform: 'windows', update: 'failed', updateVersion: '1.0.15', status: 'cant_update' } },
    ],
    invites: [{ email: 'tom@northwind.example', role: 'member', sentAt: '2026-11-20T09:00:00Z' }],
  };
}

const req = (id, o = {}) => ({
  id, at: '2026-11-24T10:42:18Z', userId: PRIYA, name: 'Priya Nair', email: 'priya@northwind.example', feature: 'command', featureLabel: 'Commands',
  model: 'anthropic/claude-sonnet-5.5', modelLabel: 'Claude Sonnet 5.5', provider: 'anthropic', paidBy: 'company', inputTokens: 3210, outputTokens: 412,
  companyUsd: 0.016, durationMs: 2100, firstMs: 800, status: 'ok', errorCode: null, errorText: null, appVersion: '1.0.15', platform: 'windows', sources: [], ...o,
});
const uuid = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;

let M, calls, answers;
const host = () => document.getElementById('qmAdminActivity');
const $$ = (sel) => [...host().querySelectorAll(sel)];
const click = async (sel) => { const el = host().querySelector(sel); if (!el) throw new Error(`no ${sel}`); el.click(); await flush(); };
const change = async (sel, value) => { const el = host().querySelector(sel); el.value = String(value); el.dispatchEvent(new Event('change', { bubbles: true })); await flush(); };
const type = async (sel, value) => { const el = host().querySelector(sel); el.focus(); el.value = String(value); el.dispatchEvent(new Event('input', { bubbles: true })); await flush(); };
const text = () => host().textContent.replace(/\s+/g, ' ');
// One fact in the detail panel, by its label.
const fact = (k) => { const dt = $$('.qm-act-facts dt').find((x) => x.textContent === k); return dt ? dt.nextElementSibling.textContent : null; };

beforeAll(async () => { M = await import('../admin-activity.js'); });

beforeEach(() => {
  document.body.innerHTML = PANEL;
  document.getElementById('adminActivityView').classList.add('active');
  M._resetAdminActivityForTests();
  calls = [];
  answers = {
    overview: overview(), people: people(),
    requests: { ok: true, requests: [req(uuid(1)), req(uuid(2), { status: 'error', errorCode: 'byok_invalid_key', errorText: null, model: null, modelLabel: null, inputTokens: 0, outputTokens: 0 })], next: null },
    changes: { ok: true, changes: [{ id: 'c1', at: '2026-11-24T15:20:00Z', action: 'policy.set', summary: 'Screen context: Off for everyone (was on)', by: { name: 'Dana Ruiz', email: 'dana@northwind.example' } }], next: null },
    export: { ok: true, name: 'activity-requests-month-2026-11-24.csv' },
  };
  window.electronAPI = {
    entActivity: async (input) => { calls.push(['overview', input]); return answers.overview; },
    entActivityPeople: async (input) => { calls.push(['people', input]); return answers.people; },
    entActivityRequests: async (input) => { calls.push(['requests', input]); return typeof answers.requests === 'function' ? answers.requests(input) : answers.requests; },
    entActivityChanges: async (input) => { calls.push(['changes', input]); return answers.changes; },
    entActivityExport: async (input) => { calls.push(['export', input]); return answers.export; },
  };
  window._qm_switchView = vi.fn();
});

afterEach(() => { vi.useRealTimers(); M._resetAdminActivityForTests(); });

describe('where the page lives, and what it calls', () => {
  it('Admin › Activity, first in the Admin group; organization.js opens it', () => {
    const nav = html.slice(html.indexOf('id="navAdminLabel"'), html.indexOf('id="navAdminPolicies"'));
    expect(nav.indexOf('id="navAdminActivity"')).toBeGreaterThan(0);
    expect(nav.indexOf('id="navAdminActivity"')).toBeLessThan(nav.indexOf('id="navAdminKeys"'));
    expect(html).toMatch(/<button class="nav-btn" data-view="adminActivityView" id="navAdminActivity" hidden>/);
    expect(PANEL).toContain('<div class="qm-admin__body qm-admin__body--wide qm-act" id="qmAdminActivity"></div>');
    expect(PANEL).toContain('Details of requests, never what anyone asked, dictated or recorded.');
    const org = read('src/overlay/organization.js');
    expect(org).toContain("if (viewId === 'adminActivityView') return loadAdminActivity();");
    expect(org).toMatch(/const ADMIN_NAV = \['navAdminLabel', 'navAdminActivity',/);
    expect(read('src/overlay/views.js')).toContain("adminActivityView: 'Activity'");
  });

  it('five calls through the main process, each to its own route', () => {
    const pre = read('preload.js');
    for (const ch of ['"enterprise:activity", input', '"enterprise:activity-people", input', '"enterprise:activity-requests", input', '"enterprise:activity-changes", input', '"enterprise:activity-export", input']) expect(pre).toContain(ch);
    const client = readFileSync(path.join(D, '..', 'server', 'apiClient.js'), 'utf8');
    for (const route of ['/api/enterprise/activity${', '/api/enterprise/activity/people${', '/api/enterprise/activity/requests${', '/api/enterprise/activity/changes${', '/api/enterprise/activity/export${']) expect(client).toContain(route);
  });

  it('its features are the server\'s, word for word', () => {
    const server = readFileSync(path.join(D, '..', 'server', 'companyActivity.js'), 'utf8');
    const m = server.match(/const FEATURES = Object\.freeze\((\{[^}]+\})\)/);
    const theirs = Function(`return (${m[1]})`)();
    expect(Object.keys(M.FEATURES)).toEqual(Object.keys(theirs));
    for (const [k, v] of Object.entries(theirs)) expect(M.FEATURES[k]).toBe(v);
  });
});

describe('Overview', () => {
  it('this month, in the admin\'s own time zone: six totals, the chart, the cards and what needs attention', async () => {
    await M.loadAdminActivity();
    await flush();
    expect(calls[0]).toEqual(['overview', { range: 'month', tz: Intl.DateTimeFormat().resolvedOptions().timeZone }]);
    const tiles = $$('.qm-act-tile').map((t) => t.textContent.replace(/\s+/g, ' ').trim());
    expect(tiles).toEqual([
      'Active people23of 30 seats',
      'Requests4,442+12% on last month so far',
      'Tokens18.2M14.9M in · 3.3M out',
      'Spend on your keys$412.3041% of the $1,000 budget',
      'Errors0.6%27 of 4,442 requests',
      'Median response1.9 s1 in 20 over 6.4 s',
    ]);
    expect($$('.qm-act-bar')).toHaveLength(24);
    expect($$('.qm-act-bar.is-partial')).toHaveLength(1);
    expect(host().querySelector('.qm-act-chart__y').textContent).toBe('3002001000');
    expect(text()).toContain('Spend by model');
    expect(text()).toContain('Claude Sonnet 5.5$251.10');
    expect(text()).toContain('The Compass data source failed 3 times today');
    expect(text()).toMatch(/HTTP 403 Forbidden\. Check it under Data sources\. Last at Nov 24, \d{1,2}:41 [AP]M\./);
    expect(M.clock(new Date(NOW - 60_000).toISOString(), NOW)).toMatch(/^\d{1,2}:\d{2} [AP]M$/);   // today: the time alone, no seconds
  });

  it('a bar says its day and numbers when pointed at or focused; Show as table lists them', async () => {
    await M.loadAdminActivity();
    await flush();
    const bar = $$('.qm-act-bar')[1];
    expect(bar.getAttribute('aria-label')).toBe('Nov 2: 231 requests, 0 errors');
    bar.dispatchEvent(new Event('focusin', { bubbles: true }));
    const tip = host().querySelector('#qmActTip');
    expect(tip.hidden).toBe(false);
    expect(tip.textContent).toBe('Nov 2231 requests0 errors');
    await click('[data-act="chart-table"]');
    expect($$('.qm-act-daytable tbody tr')).toHaveLength(24);
    expect($$('.qm-act-daytable tbody tr')[23].textContent).toContain('(so far)');
  });

  it('Today is drawn by the hour', async () => {
    answers.overview = overview({ range: 'today', perDay: [{ day: '2026-11-24', requests: 300, errors: 2 }], perHour: Array.from({ length: 16 }, (_, h) => ({ hour: h, requests: h * 3, errors: 0 })) });
    await M.loadAdminActivity();
    await click('[data-act="range"][data-range="today"]');
    expect(calls.map((c) => c[1] && c[1].range)).toEqual(['month', 'today']);
    expect(text()).toContain('Requests per hour');
    expect($$('.qm-act-bar')).toHaveLength(16);
    expect($$('.qm-act-chart__x span').filter((s) => s.textContent).map((s) => s.textContent)).toEqual(['12 AM', '3 AM', '6 AM', '9 AM', '12 PM', '3 PM']);
  });

  it('with nothing spent on the organization\'s keys it counts requests by model, and nothing needs attention', async () => {
    answers.overview = overview({ spend: { companyUsd: 0 }, byModel: [{ model: 'm', label: 'Claude Haiku 5.5', requests: 900, companyUsd: 0 }], attention: [] });
    await M.loadAdminActivity();
    await flush();
    expect(text()).toContain('Requests by model');
    expect(text()).toContain('These ran on the AI included with your license.');
    expect(text()).toContain('Nothing needs attention');
  });

  it('Needs attention leads where it can be fixed', async () => {
    await M.loadAdminActivity();
    await flush();
    await click('[data-act="go"][data-page="sources"]');
    expect(window._qm_switchView).toHaveBeenCalledWith('adminSourcesView');
    await click('[data-act="go"][data-page="keys"]');
    expect(window._qm_switchView).toHaveBeenCalledWith('adminKeysView');
    await click('[data-act="go"][data-page="cant-update"]');
    expect(M._stateForTests().tab).toBe('people');
    expect(host().querySelector('#qmActApp').value).toBe('cant_update');
    expect($$('.qm-act-table--people tbody tr').map((r) => r.querySelector('b').textContent)).toEqual(['Sarah Kim']);
  });

  it('a read that fails says so, with Try again', async () => {
    answers.overview = { ok: false, error: 'Only an admin can do that.' };
    await M.loadAdminActivity();
    await flush();
    expect(text()).toContain('Only an admin can do that.');
    answers.overview = overview();
    await click('[data-act="reload"]');
    expect($$('.qm-act-tile')).toHaveLength(6);
  });

  it('an answer for a range the admin already left is never shown', async () => {
    let release;
    window.electronAPI.entActivity = async (input) => {
      calls.push(['overview', input]);
      if (input.range === 'month') { await new Promise((r) => { release = r; }); return overview({ requests: { count: 1, previous: 0 } }); }
      return overview({ range: '7d', requests: { count: 777, previous: 700 } });
    };
    const first = M.loadAdminActivity();
    await flush();
    await click('[data-act="range"][data-range="7d"]');
    release();
    await first;
    await flush();
    expect($$('.qm-act-tile')[1].textContent).toContain('777');
  });
});

describe('By person', () => {
  it('everyone with their numbers and their app, invitations last; a row opens its details', async () => {
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="people"]');
    expect(calls.at(-1)[0]).toBe('people');
    const rows = $$('.qm-act-table--people tbody tr');
    expect(rows.map((r) => r.querySelector('b').textContent)).toEqual(['Priya Nair', 'Sarah Kim', 'tom@northwind.example']);
    expect(rows[1].textContent).toContain('1.0.13 · Windows');
    expect(rows[1].textContent).toContain('Warning: can’t update');
    expect(rows[2].textContent).toContain('Invite sent');
    expect(host().querySelector('.qm-act-count').textContent).toBe('3 of 3 people');
    await click(`[data-act="pick-person"][data-id="${SARAH}"]`);
    const aside = host().querySelector('.qm-act-aside').textContent.replace(/\s+/g, ' ');
    expect(aside).toContain('Sarah Kim');
    expect(aside).toContain('Admin · joined Oct 14');
    expect(aside).toContain('1.0.15 keeps failing to install. Send them the installer link: one install by hand fixes it.');
  });

  it('search, role and app status narrow the list on the page', async () => {
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="people"]');
    await type('#qmActPeopleQ', 'pri');
    expect($$('.qm-act-table--people tbody tr')).toHaveLength(1);
    expect(document.activeElement.id).toBe('qmActPeopleQ');   // the caret stays in the search
    await type('#qmActPeopleQ', '');
    await change('#qmActRole', 'admin');
    expect($$('.qm-act-table--people tbody tr b').map((b) => b.textContent)).toEqual(['Sarah Kim']);
    await change('#qmActRole', 'all');
    await change('#qmActApp', 'up_to_date');
    expect($$('.qm-act-table--people tbody tr b').map((b) => b.textContent)).toEqual(['Priya Nair']);
    expect(host().querySelector('.qm-act-count').textContent).toBe('1 of 3 people');
  });

  it('See a person\'s requests opens the log filtered to them; the chip takes the filter off', async () => {
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="people"]');
    await click('[data-act="person-requests"]');
    expect(M._stateForTests().tab).toBe('log');
    const asked = calls.filter((c) => c[0] === 'requests').at(-1)[1];
    expect(asked).toMatchObject({ range: 'month', userId: PRIYA, status: 'all' });
    expect(host().querySelector('.qm-act-chip').textContent).toContain('Priya Nair');
    await click('[data-act="clear-person"]');
    expect(calls.filter((c) => c[0] === 'requests').at(-1)[1].userId).toBeUndefined();
  });
});

describe('Request log', () => {
  it('newest first; a row opens what happened, the key it ran on and the privacy line; never what was asked', async () => {
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="log"]');
    const rows = $$('.qm-act-table--log tbody tr');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('3,210 → 412');
    // How it ended, and why, under it.
    expect(rows[1].querySelector('td:last-child .qm-act-status').textContent).toBe('Error');
    expect(rows[1].querySelector('td:last-child .qm-act-why').textContent).toBe('key rejected');
    expect(rows[0].querySelector('td:last-child').textContent).toBe('OK');
    expect(rows[1].textContent).toContain('No model call');
    expect(fact('Paid by')).toBe('Your Anthropic key');
    expect(fact('Spend')).toBe('$0.016 at list price');
    expect(fact('Took')).toBe('2.1 s (first words 0.8 s)');
    expect(fact('App')).toBe('1.0.15 · Windows');
    expect(host().querySelector('.qm-act-private').textContent).toBe('What Priya asked and what came back are not kept in the log, and no admin can open them.');
    await click(`[data-act="pick-request"][data-id="${uuid(2)}"]`);
    expect(fact('Model')).toBe('No model call');
    expect(fact('Paid by')).toBe('–');
    expect(host().querySelector('.qm-act-note--bad').textContent).toBe('What happenedThe provider rejected the key this request ran on. Replace it in AI models & keys. byok_invalid_key');
  });

  it('the filters go to the server; the search once typing pauses; pages load with Show more', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    answers.requests = (input) => (input.before
      ? { ok: true, requests: [req(uuid(9))], next: null }
      : { ok: true, requests: [req(uuid(1)), req(uuid(2))], next: `2026-11-24T10:00:00.000000Z|${uuid(2)}` });
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="log"]');
    await change('#qmActStatus', 'problems');
    await change('#qmActFeature', 'quickdot');
    await change('#qmActModel', 'anthropic/claude-opus-5.5');
    const last = () => calls.filter((c) => c[0] === 'requests').at(-1)[1];
    expect(last()).toMatchObject({ status: 'problems', feature: 'quickdot', model: 'anthropic/claude-opus-5.5' });
    const before = calls.length;
    await type('#qmActLogQ', 'pri');
    await type('#qmActLogQ', 'priya');
    expect(calls.length).toBe(before);
    vi.advanceTimersByTime(400);
    await flush();
    expect(calls.length).toBe(before + 1);
    expect(last().q).toBe('priya');
    await click('[data-act="more-log"]');
    expect(last().before).toBe(`2026-11-24T10:00:00.000000Z|${uuid(2)}`);
    expect($$('.qm-act-table--log tbody tr')).toHaveLength(3);
    expect(host().querySelector('[data-act="more-log"]')).toBe(null);
  });

  it('Live while it shows today: new requests come in on top every 15 seconds, and it stops when the page is left', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let n = 2;
    answers.requests = () => ({ ok: true, requests: Array.from({ length: n }, (_, i) => req(uuid(n - i))), next: null });
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="log"]');
    expect(host().querySelector('.qm-act-live')).toBe(null);   // this month is not live
    await click('[data-act="range"][data-range="today"]');
    expect(host().querySelector('.qm-act-live').textContent).toBe('Live · today');
    const reads = () => calls.filter((c) => c[0] === 'requests').length;
    const was = reads();
    n = 3;
    vi.advanceTimersByTime(15000);
    await flush();
    expect(reads()).toBe(was + 1);
    expect($$('.qm-act-time').map((b) => b.dataset.id)).toEqual([uuid(3), uuid(2), uuid(1)]);
    document.getElementById('adminActivityView').classList.remove('active');
    vi.advanceTimersByTime(60000);
    await flush();
    expect(reads()).toBe(was + 1);
  });
});

describe('Admin changes', () => {
  it('who changed what, and when; no Export there', async () => {
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="changes"]');
    expect(calls.at(-1)).toEqual(['changes', { range: 'month', tz: Intl.DateTimeFormat().resolvedOptions().timeZone }]);
    expect($$('.qm-act-table--changes tbody tr')[0].textContent).toBe('15 min agoDana RuizScreen context: Off for everyone (was on)'.replace('15 min ago', M.lastActive('2026-11-24T15:20:00Z')));
    expect(host().querySelector('[data-act="export"]')).toBe(null);
  });

  it('follow the range, like every tab: a new range asks again', async () => {
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="changes"]');
    await click('[data-act="range"][data-range="7d"]');
    expect(calls.at(-1)).toEqual(['changes', { range: '7d', tz: Intl.DateTimeFormat().resolvedOptions().timeZone }]);
    expect(text()).toContain('What admins changed in this range, newest first.');
  });
});

describe('Export CSV', () => {
  it('saves what the tab shows: the log with its filters, or the people', async () => {
    await M.loadAdminActivity();
    await click('[data-act="tab"][data-tab="log"]');
    await change('#qmActStatus', 'error');
    await click('[data-act="export"]');
    expect(calls.at(-1)).toEqual(['export', expect.objectContaining({ kind: 'requests', range: 'month', status: 'error' })]);
    expect(host().querySelector('.qm-act-export__msg').textContent).toBe('Saved activity-requests-month-2026-11-24.csv.');
    await click('[data-act="tab"][data-tab="people"]');
    answers.export = { ok: false, canceled: true };
    await click('[data-act="export"]');
    expect(calls.at(-1)).toEqual(['export', expect.objectContaining({ kind: 'people', range: 'month' })]);
    expect(host().querySelector('.qm-act-export__msg').textContent).toBe('');
    answers.export = { ok: false, error: 'Too many exports. Try again in an hour.' };
    await click('[data-act="export"]');
    expect(host().querySelector('.qm-act-export__msg').textContent).toBe('Too many exports. Try again in an hour.');
  });
});

describe('the tabs are a tablist', () => {
  it('the arrow keys move between them, and the focus goes along', async () => {
    await M.loadAdminActivity();
    await flush();
    const t = host().querySelector('#qmActTab-overview');
    t.focus();
    t.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await flush();
    expect(M._stateForTests().tab).toBe('people');
    expect(document.activeElement.id).toBe('qmActTab-people');
    expect(host().querySelector('#qmActTab-people').getAttribute('aria-selected')).toBe('true');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await flush();
    expect(document.activeElement.id).toBe('qmActTab-changes');
  });
});

describe('the view, pure', () => {
  const s = (o = {}) => ({ range: 'month', tab: 'overview', now: NOW, overview: { data: overview() }, people: { data: people() }, log: { rows: [req(uuid(1))], status: 'all' }, changes: { rows: [] }, ...o });

  it('escapes whatever came from the server', () => {
    const bad = '<img src=x onerror=alert(1)>';
    const o = overview({ topPeople: [{ userId: PRIYA, name: bad, email: 'x@y', requests: 1, companyUsd: 0 }], attention: [{ kind: 'source', tone: 'bad', page: 'sources', title: bad, detail: bad }] });
    const p = people(); p.people[0].name = bad;
    for (const tab of ['overview', 'people', 'log', 'changes']) {
      const out = M.activityView(s({ tab, overview: { data: o }, people: { data: p }, log: { rows: [req(uuid(1), { name: bad, errorText: bad, status: 'error' })], status: 'all' }, changes: { rows: [{ id: 'c', at: '2026-11-24T10:00:00Z', summary: bad, by: { name: bad } }] } }));
      expect(out).not.toContain('<img');
    }
  });

  it('names no QuickMind in any state: not in its words, its labels or its tips', () => {
    for (const tab of ['overview', 'people', 'log', 'changes']) {
      for (const part of [{}, { overview: { error: 'x' }, people: { error: 'x' }, log: { error: 'x' }, changes: { error: 'x' } }]) {
        const div = document.createElement('div');
        div.innerHTML = M.activityView(s({ tab, ...part }));
        const shown = [div.textContent, ...[...div.querySelectorAll('[title],[aria-label],[placeholder]')].flatMap((el) => [el.title, el.getAttribute('aria-label'), el.getAttribute('placeholder')])].join(' ');
        expect(shown).not.toMatch(/quick\s?mind|quick\s?dot/i);
      }
    }
  });

  it('its small rules', () => {
    expect(M.compact(18_200_000)).toBe('18.2M');
    expect(M.compact(14_900)).toBe('14.9K');
    expect(M.compact(412)).toBe('412');
    expect(M.compact(250_000_000)).toBe('250M');
    expect(M.money(412.3)).toBe('$412.30');
    expect(M.money(0.0016, { exact: true })).toBe('$0.0016');
    expect(M.money(0.016, { exact: true })).toBe('$0.016');
    expect(M.money(0.1, { exact: true })).toBe('$0.10');
    expect(M.money(0.098, { exact: true })).toBe('$0.098');
    expect(M.money(1.2345, { exact: true })).toBe('$1.23');
    expect(M.money(0)).toBe('$0.00');
    expect(M.secs(1900)).toBe('1.9 s');
    expect(M.secs(12345)).toBe('12 s');
    expect(M.secs(40)).toBe('0.04 s');
    expect(M.secs(null)).toBe('–');
    expect(M.changeLine('month', 4442, 3966)).toBe('+12% on last month so far');
    expect(M.changeLine('7d', 90, 100)).toBe('−10% on the 7 days before');
    expect(M.changeLine('today', 5, 0)).toBe('None in yesterday by this time');
    expect(M.changeLine('today', 0, 0)).toBe('None yet');
    expect(M.changeLine('90d', 100, 100)).toBe('Same as the 90 days before');
    expect(M.errorRate(27, 4442)).toBe('0.6%');
    expect(M.errorRate(0, 10)).toBe('0%');
    expect(M.errorRate(30, 100)).toBe('30%');
    expect(M.initials('Priya Nair')).toBe('PN');
    expect(M.initials('tom@northwind.example')).toBe('T');
    expect(M.hourLabel(0)).toBe('12 AM');
    expect(M.hourLabel(15)).toBe('3 PM');
    expect(M.niceScale(271)).toEqual({ step: 100, top: 300 });
    expect(M.niceScale(7)).toEqual({ step: 3, top: 9 });
    expect(M.niceScale(0)).toEqual({ step: 1, top: 3 });
    expect(M.niceScale(80)).toEqual({ step: 30, top: 90 });
    expect(M.lastActive(new Date(NOW - 30_000).toISOString(), NOW)).toBe('Just now');
    expect(M.lastActive(new Date(NOW - 18 * 60_000).toISOString(), NOW)).toBe('18 min ago');
    expect(M.lastActive(new Date(NOW - 3 * 86400_000).toISOString(), NOW)).toBe('3 days ago');
    expect(M.resultInfo({ status: 'warn', errorCode: 'data_source', sources: [{ name: 'Compass', tool: 'find', ok: false, error: 'HTTP 403 Forbidden.' }] }))
      .toEqual({ word: 'Warning: data source failed', tone: 'warn', what: 'The Compass data source failed (find): HTTP 403 Forbidden.' });
    expect(M.resultInfo({ status: 'warn', errorCode: 'data_source', sources: [] }).what).toBe('A data source failed while it was asked.');
    expect(M.resultInfo({ status: 'error', errorCode: 'http_502' }).word).toBe('Error: server error');
    expect(M.resultInfo({ status: 'stopped' })).toMatchObject({ word: 'Stopped', what: 'It was closed before it finished.' });
    expect(M.appInfo({ version: '1.0.14', platform: 'mac', status: 'update_ready', updateVersion: '1.0.15' }).note).toBe('1.0.15 is downloaded. It installs at their next restart, or after 10 minutes away.');
    expect(M.appInfo({}).device).toBe('Not reported yet');
    expect(M.modelOptions({ byModel: [{ model: 'a', label: 'A' }] }, [{ model: 'b', modelLabel: 'B' }], 'c').map((o) => o.id)).toEqual(['', 'a', 'b', 'c']);
  });
});
