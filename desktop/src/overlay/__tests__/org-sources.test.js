// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// An organization's data sources in a company's own app (ADR 0040). An
// enterprise tester, 2026-11-05: "how do we add MCPs from an admin panel …
// the Custom MCPs are centralized so all users of that organization can call
// it through the agent", and "I can't find the connections … is this an add
// on we need to activate?"
//
// This runs the real module on the real Organization panel and a stand-in
// Connect tab, with the main process stood in for, and pins: an admin adds one
// (who signs in is theirs to choose, each person by default), turns its tools
// on and off, signs in again and removes it; everyone else sees whether it
// works for them and connects their own account when it asks; what a server
// or an admin wrote is text, never markup; and the words name the company,
// never QuickMind.

const confirmSpy = vi.fn(async () => true);
vi.mock('../dialog.js', () => ({ qmConfirm: (...a) => confirmSpy(...a) }));
const toasts = [];
vi.mock('../utils.js', async (orig) => {
  const real = await orig();
  return { ...real, showOk: (t, s) => toasts.push(['ok', t, s]), showErr: (t, s) => toasts.push(['err', t, s]) };
});

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const html = read('overlay.html');
// The Admin pages (the sidebar's Admin group; Settings › Organization until
// 2026-11-06): one block in overlay.html between two markers.
const start = html.indexOf('<!-- ADMIN VIEWS START');
const PANEL = html.slice(start, html.indexOf('<!-- ADMIN VIEWS END -->'));
const CONNECT = '<div class="qm-settings__panel is-active" id="qmPanelConnect"><div id="qmConnectList"></div></div>';
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';
const ID4 = '44444444-4444-4444-8444-444444444444';
const tools = (on) => ['describe', 'find', 'get', 'count'].map((name) => ({ name, description: `${name} the data`, on: on.includes(name), readOnly: true }));
const COMPASS = { id: ID1, name: 'Compass', description: 'MODHS facilities', signIn: 'each', status: 'connected', ready: false, connectedForMe: false,
  tools: tools(['describe', 'find', 'get', 'count']), serverUrl: 'https://compass.ewpdc.com/api/mcp', lastError: null, connectedBy: null };
const TICKETS = { id: ID2, name: 'Tickets', description: '', signIn: 'shared', status: 'connected', ready: true, connectedForMe: true,
  tools: tools(['find']), serverUrl: 'https://tickets.example.com/mcp', lastError: null, connectedBy: 'jordan@modhs.org' };
const HR = { id: ID3, name: 'HR', description: 'people', signIn: 'each', status: 'pending', ready: false, connectedForMe: false, tools: [], serverUrl: 'https://hr.example.com/mcp', lastError: null, connectedBy: null };
const BROKEN = { id: ID4, name: 'Finance', description: '', signIn: 'shared', status: 'error', ready: false, connectedForMe: false, tools: [],
  serverUrl: 'https://fin.example.com/mcp', lastError: 'Sign in again: the server no longer accepts this sign-in', connectedBy: null };

let M, calls, answers, events;
const box = () => document.getElementById('qmOrgSources');
const conn = () => document.getElementById('orgSourcesConnect');
const row = (root, id) => root.querySelector(`[data-source-id="${id}"]`);
// A row's own actions: an admin row's action buttons, else every button but a
// tool's switch.
const buttons = (el) => [...el.querySelectorAll(el.querySelector('.qm-src__actions') ? '.qm-src__actions button' : 'button:not([role="switch"])')].map((b) => b.textContent);
const press = async (el, label) => {
  const b = [...el.querySelectorAll('button')].find((x) => x.textContent === label);
  if (!b) throw new Error(`no "${label}" button in: ${buttons(el).join(', ')}`);
  b.click();
  await flush();
};

beforeAll(async () => {
  events = {};
  window.electronAPI = {
    onEntMcpUpdated: (cb) => { events.updated = cb; },
    onEntMcpError: (cb) => { events.error = cb; },
  };
  M = await import('../org-sources.js');
});

beforeEach(() => {
  document.body.innerHTML = PANEL + CONNECT;
  M._resetOrgSourcesForTests();
  confirmSpy.mockClear();
  toasts.length = 0;
  calls = [];
  answers = { list: { ok: true, admin: true, servers: [] }, add: { ok: true, id: ID1 }, signIn: { ok: true, id: ID1 }, update: { ok: true }, refresh: { ok: true, toolCount: 4 }, remove: { ok: true }, disconnect: { ok: true } };
  window.qmBrand = { get: () => ({ enterprise: true, name: 'MODHS' }) };
  Object.assign(window.electronAPI, {
    entMcpList: async () => { calls.push(['list']); return answers.list; },
    entMcpAdd: async (input) => { calls.push(['add', input]); return answers.add; },
    entMcpSignIn: async (id) => { calls.push(['signIn', id]); return answers.signIn; },
    entMcpUpdate: async (id, patch) => { calls.push(['update', id, patch]); return answers.update; },
    entMcpRefresh: async (id) => { calls.push(['refresh', id]); return answers.refresh; },
    entMcpRemove: async (id) => { calls.push(['remove', id]); return answers.remove; },
    entMcpDisconnect: async (id) => { calls.push(['disconnect', id]); return answers.disconnect; },
  });
});

describe('where it lives', () => {
  it('its own Admin page, Data sources, loaded when the page opens', () => {
    const view = PANEL.slice(PANEL.indexOf('id="adminSourcesView"'), PANEL.indexOf('id="adminPeopleView"'));
    expect(view).toContain('id="qmOrgSources"');
    expect(read('src/overlay/organization.js')).toContain("if (viewId === 'adminSourcesView') return loadOrgSourcesAdmin();");
    expect(read('overlay.html')).toMatch(/<button class="nav-btn" data-view="adminSourcesView" id="navAdminSources" hidden>/);
  });

  it('Settings › Connect in a company\'s app lists them instead of a person\'s own servers and the AI-apps connector', () => {
    const s = read('src/overlay/settings.js');
    const fn = s.slice(s.indexOf('async function loadConnectTab'), s.indexOf('function startConnectPolling'));
    const company = fn.indexOf('if (_isCompanyApp()) { loadOrgSourcesMember(); return; }');
    expect(company).toBeGreaterThan(0);
    expect(fn.indexOf('loadMcpServersTab();')).toBeGreaterThan(company);
    expect(fn.indexOf('loadAiApps();')).toBeGreaterThan(company);
  });

  it('nothing happens in QuickMind\'s own app', async () => {
    window.qmBrand = { get: () => ({ enterprise: false }) };
    await M.loadOrgSourcesAdmin();
    await M.loadOrgSourcesMember();
    expect(calls).toEqual([]);
    expect(box().children).toHaveLength(0);
    expect(conn()).toBe(null);
  });
});

describe('an admin adds one', () => {
  it('with none yet, says so and offers to add one; the form waits for the button', async () => {
    await M.loadOrgSourcesAdmin();
    expect(box().textContent).toContain('None yet.');
    expect(document.getElementById('qmSrcForm').hidden).toBe(true);
    await press(box(), '+ Add a data source');
    expect(document.getElementById('qmSrcForm').hidden).toBe(false);
    expect(document.getElementById('qmOrgSourceAdd').hidden).toBe(true);
  });

  it('everyone uses the admin\'s sign-in unless the admin chooses each person', async () => {
    await M.loadOrgSourcesAdmin();
    // The default is listed first and chosen.
    const choices = [...box().querySelectorAll('input[name="qmSrcSignIn"]')];
    expect(choices.map((c) => [c.value, c.checked])).toEqual([['shared', true], ['each', false]]);
    document.getElementById('qmSrcName').value = ' Compass ';
    document.getElementById('qmSrcUrl').value = 'https://compass.ewpdc.com/api/mcp';
    document.getElementById('qmSrcDesc').value = 'MODHS facilities';
    await press(box(), 'Add and sign in');
    expect(calls.find((c) => c[0] === 'add')).toEqual(['add', { name: 'Compass', serverUrl: 'https://compass.ewpdc.com/api/mcp', description: 'MODHS facilities', signIn: 'shared' }]);
    expect(document.getElementById('qmOrgSourcesMsg').textContent).toBe('Finish signing in in your browser. It shows up here when you do.');
  });

  it('"Each person signs in with their own account" sends each', async () => {
    await M.loadOrgSourcesAdmin();
    document.getElementById('qmSrcName').value = 'Tickets';
    document.getElementById('qmSrcUrl').value = 'https://tickets.example.com/mcp';
    box().querySelector('input[name="qmSrcSignIn"][value="each"]').click();
    await press(box(), 'Add and sign in');
    expect(calls.find((c) => c[0] === 'add')[1].signIn).toBe('each');
  });

  it('a missing name or address asks for it and sends nothing; a refusal shows the server\'s sentence', async () => {
    await M.loadOrgSourcesAdmin();
    await press(box(), 'Add and sign in');
    expect(calls.filter((c) => c[0] === 'add')).toHaveLength(0);
    expect(document.getElementById('qmOrgSourcesMsg').classList.contains('is-bad')).toBe(true);
    answers.add = { ok: false, error: 'Use the server’s public https address.' };
    document.getElementById('qmSrcName').value = 'x';
    document.getElementById('qmSrcUrl').value = 'https://127.0.0.1/mcp';
    await press(box(), 'Add and sign in');
    expect(document.getElementById('qmOrgSourcesMsg').textContent).toBe('Use the server’s public https address.');
  });

  it('a sign-in that could not start shows the source it left, with the reason, and keeps what was typed', async () => {
    // A tester's Compass, 2026-11-05: the form said "Check the address" and the
    // list kept saying "None yet" while the server held the source, marked.
    await M.loadOrgSourcesAdmin();
    const reason = 'Could not start signing in to compass.ewpdc.com: it answered 403 (forbidden). A firewall in front of it, such as Cloudflare, may be blocking this app’s server: its team can allow it.';
    answers.add = { ok: false, error: reason };
    answers.list = { ok: true, admin: true, servers: [{ ...COMPASS, signIn: 'shared', status: 'error', tools: [], lastError: reason }] };
    document.getElementById('qmSrcName').value = 'Compass';
    document.getElementById('qmSrcUrl').value = 'https://compass.ewpdc.com/api/mcp';
    await press(box(), 'Add and sign in');
    expect(document.getElementById('qmOrgSourcesMsg').textContent).toBe(reason);
    const r = row(box(), ID1);
    expect(r && r.textContent).toContain('Needs attention');
    expect(r.textContent).toContain(reason);
    expect(box().textContent).not.toContain('None yet');
    expect(document.getElementById('qmSrcUrl').value).toBe('https://compass.ewpdc.com/api/mcp');
  });
});

describe('an admin\'s list', () => {
  beforeEach(() => { answers.list = { ok: true, admin: true, servers: [COMPASS, TICKETS, HR, BROKEN] }; });

  it('says how each is set up and whether it works', async () => {
    await M.loadOrgSourcesAdmin();
    const c = row(box(), ID1);
    expect(c.textContent).toContain('Each person signs in');
    expect(c.textContent).toContain('compass.ewpdc.com · 4 of 4 tools on');
    expect(c.textContent).toContain('MODHS facilities');
    expect(c.textContent).toContain('Connected');
    expect(buttons(c)).toEqual(['Tools', 'Remove']);   // people connect it themselves, in Connect
    const t = row(box(), ID2);
    expect(t.textContent).toContain('Shared sign-in');
    expect(t.textContent).toContain('1 of 4 tools on · signed in as jordan@modhs.org');
    expect(buttons(t)).toEqual(['Tools', 'Sign in again', 'Remove']);
    expect(buttons(row(box(), ID3))).toEqual(['Finish signing in', 'Remove']);
    const f = row(box(), ID4);
    expect(f.textContent).toContain('Needs attention');
    expect(f.textContent).toContain('Sign in again: the server no longer accepts this sign-in');
    expect(buttons(f)).toEqual(['Sign in again', 'Remove']);
  });

  it('its tools, each switched on or off for the assistant', async () => {
    await M.loadOrgSourcesAdmin();
    const t = row(box(), ID2);
    const list = t.querySelector('.qm-src__tools');
    expect(list.hidden).toBe(true);
    await press(t, 'Tools');
    expect(list.hidden).toBe(false);
    const sw = [...list.querySelectorAll('[role="switch"]')];
    expect(sw.map((s) => s.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false', 'false']);
    expect(sw.map((s) => s.classList.contains('is-on'))).toEqual([false, true, false, false]);   // what it looks like
    expect(list.textContent).toContain('read-only');
    sw[3].click(); await flush();   // count on
    expect(calls.at(-1)).toEqual(['update', ID2, { enabledTools: ['find', 'count'] }]);
    expect(sw[3].getAttribute('aria-checked')).toBe('true');
    expect(sw[3].classList.contains('is-on')).toBe(true);
    expect(t.querySelector('.qm-app-row__desc').textContent).toContain('2 of 4 tools on');
    answers.update = { ok: false, error: 'Only an admin can change this.' };
    sw[1].click(); await flush();   // find off, refused
    expect(sw[1].getAttribute('aria-checked')).toBe('true');
    expect(sw[1].classList.contains('is-on')).toBe(true);
    expect(document.getElementById('qmOrgSourcesMsg').textContent).toBe('Only an admin can change this.');
  });

  it('checks for new tools, signs in again, removes after asking', async () => {
    await M.loadOrgSourcesAdmin();
    await press(row(box(), ID2), 'Check for new tools');
    expect(calls).toContainEqual(['refresh', ID2]);
    expect(document.getElementById('qmOrgSourcesMsg').textContent).toBe('Tickets has 4 tools.');
    await press(row(box(), ID4), 'Sign in again');
    expect(calls).toContainEqual(['signIn', ID4]);
    await press(row(box(), ID3), 'Remove');
    expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Remove HR?', danger: true }));
    expect(calls).toContainEqual(['remove', ID3]);
  });

  it('nothing is removed when the admin says no', async () => {
    confirmSpy.mockResolvedValueOnce(false);
    await M.loadOrgSourcesAdmin();
    await press(row(box(), ID3), 'Remove');
    expect(calls.filter((c) => c[0] === 'remove')).toHaveLength(0);
  });

  it('a list that cannot be read says so, never "none yet"', async () => {
    answers.list = { ok: false, error: 'Your organization’s license is paused.' };
    await M.loadOrgSourcesAdmin();
    expect(box().textContent).toBe('Your organization’s license is paused.');
  });
});

describe('everyone in the company, in Settings › Connect', () => {
  it('connects their own account to one that asks each person; a shared one is ready or not', async () => {
    answers.list = { ok: true, admin: false, servers: [
      COMPASS,
      { ...COMPASS, id: ID2, name: 'Tickets', connectedForMe: true, ready: true },
      { ...TICKETS, id: ID3, name: 'Wiki' },
      { ...TICKETS, id: ID4, name: 'Finance', ready: false },
    ] };
    await M.loadOrgSourcesMember();
    expect(conn().querySelector('.qm-src__section-head').textContent).toBe('From MODHS');
    const c = row(conn(), ID1);
    expect(buttons(c)).toEqual(['Connect']);
    expect(c.textContent).toContain('Your account');
    await press(c, 'Connect');
    expect(calls).toContainEqual(['signIn', ID1]);
    const t = row(conn(), ID2);
    expect(t.textContent).toContain('Connected');
    await press(t, 'Disconnect');
    expect(calls).toContainEqual(['disconnect', ID2]);
    expect(row(conn(), ID3).textContent).toContain('Ready');
    expect(buttons(row(conn(), ID3))).toEqual([]);
    const f = row(conn(), ID4);
    expect(f.textContent).toContain('Not ready yet');
    expect(f.textContent).toContain('Your admin needs to sign in to it again.');
  });

  it('one still being set up is not ready, whoever signs in', async () => {
    answers.list = { ok: true, admin: false, servers: [HR, BROKEN] };
    await M.loadOrgSourcesMember();
    for (const id of [ID3, ID4]) {
      expect(row(conn(), id).textContent).toContain('Not ready yet');
      expect(row(conn(), id).textContent).toContain('Your admin is still setting this up.');
      expect(buttons(row(conn(), id))).toEqual([]);
    }
  });

  it('none yet: a member is told so, an admin where to add them', async () => {
    answers.list = { ok: true, admin: false, servers: [] };
    await M.loadOrgSourcesMember();
    expect(conn().textContent).toContain('Your organization has not added any data sources yet.');
    M._resetOrgSourcesForTests();
    answers.list = { ok: true, admin: true, servers: [] };
    await M.loadOrgSourcesMember();
    expect(conn().textContent).toContain('Add them in Admin › Data sources.');
  });

  it('a connect the server refuses shows its sentence', async () => {
    answers.list = { ok: true, admin: false, servers: [COMPASS] };
    answers.signIn = { ok: false, error: 'Only an admin signs in to this one; it works for everyone once they do.' };
    await M.loadOrgSourcesMember();
    await press(row(conn(), ID1), 'Connect');
    expect(toasts).toContainEqual(['err', 'Couldn’t connect', 'Only an admin signs in to this one; it works for everyone once they do.']);
  });
});

describe('after the browser', () => {
  it('a finished sign-in loads both lists again; a failed one says why', async () => {
    answers.list = { ok: true, admin: true, servers: [HR] };
    await M.loadOrgSourcesAdmin();
    await M.loadOrgSourcesMember();
    expect(row(box(), ID3).textContent).toContain('Sign-in not finished');
    answers.list = { ok: true, admin: true, servers: [{ ...HR, status: 'connected', connectedForMe: true, tools: tools(['find']) }] };
    events.updated({ serverId: ID3 });
    await flush();
    expect(row(box(), ID3).textContent).toContain('Connected');
    expect(row(conn(), ID3).textContent).toContain('Connected');
    expect(toasts).toContainEqual(['ok', 'Connected', undefined]);
    events.error({ serverId: ID3, error: 'access_denied' });
    await flush();
    expect(toasts).toContainEqual(['err', 'Couldn’t connect', 'access_denied']);
  });
});

describe('what a server or an admin wrote', () => {
  it('is text, never markup, in both places; nothing says QuickMind', async () => {
    const evil = { ...COMPASS, name: '<img src=x onerror="window.__pwned=1">', description: '<b>bold</b>',
      tools: [{ name: 'find<script>', description: '<a href="javascript:alert(1)">x</a>', on: true, readOnly: false }] };
    answers.list = { ok: true, admin: true, servers: [evil] };
    await M.loadOrgSourcesAdmin();
    await M.loadOrgSourcesMember();
    for (const root of [box(), conn()]) {
      expect(root.querySelector('img, b, script, a')).toBe(null);
      expect(root.textContent).toContain('<img src=x onerror="window.__pwned=1">');
    }
    expect(window.__pwned).toBeUndefined();
    for (const root of [box(), conn()]) expect(root.textContent).not.toMatch(/quick\s?mind/i);
  });
});
