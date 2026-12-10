import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';


const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const html = read('overlay.html');
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('the screen-context menu', () => {
  let M;
  beforeEach(async () => { document.body.innerHTML = '<button id="chip">Screen Context</button>'; M = await import('../../shared/screen-context-menu.js'); M.closeScreenContextMenu(); });

  it('says what screen context does, in the company\'s name', () => {
    expect(M.menuText({ on: false, locked: false, company: 'Acme' })).toEqual({
      title: 'Screen context is off', body: "Acme won't look at your screen when you ask it something.", action: 'Turn on', lock: null,
    });
    expect(M.menuText({ on: true, locked: false, company: 'Acme' })).toMatchObject({ title: 'Screen context is on', action: 'Turn off' });
    expect(M.menuText({ on: false, locked: true, company: 'Acme' })).toMatchObject({ action: null, lock: 'Set by your admin' });
  });

  it('never names the product when the company\'s name is not known yet', () => {
    for (const on of [true, false]) {
      const t = M.menuText({ on, locked: false, company: '' });
      expect(`${t.title} ${t.body}`).not.toMatch(/quick\s?mind/i);
    }
  });

  it('the chip says when it is off, and who set it', () => {
    expect(M.chipLabel({ on: true, locked: false })).toBe('Screen Context');
    expect(M.chipLabel({ on: false, locked: false })).toBe('Screen Context · Off');
    expect(M.chipLabel({ on: false, locked: true })).toBe('Screen Context · Off · Set by your admin');
    expect(M.chipLabel({ on: true, locked: true })).toBe('Screen Context · Set by your admin');
  });

  it('Turn on asks for the opposite of what it is, once, and closes', () => {
    const onSet = vi.fn();
    M.openScreenContextMenu({ anchor: document.getElementById('chip'), on: false, locked: false, company: 'Acme', onSet });
    const btn = document.querySelector('.qm-scm__btn');
    expect(btn.textContent).toBe('Turn on');
    btn.click();
    expect(onSet).toHaveBeenCalledWith(true);
    expect(onSet).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.qm-scm')).toBeNull();
  });

  it('locked: nothing to press', () => {
    M.openScreenContextMenu({ anchor: document.getElementById('chip'), on: true, locked: true, company: 'Acme', onSet: vi.fn() });
    const m = document.querySelector('.qm-scm');
    expect(m.querySelectorAll('button')).toHaveLength(0);
    expect(m.textContent).toContain('Set by your admin');
  });

  it('one menu at a time; Escape closes it', async () => {
    const chip = document.getElementById('chip');
    M.openScreenContextMenu({ anchor: chip, on: false, locked: false, company: 'Acme' });
    M.openScreenContextMenu({ anchor: chip, on: true, locked: false, company: 'Acme' });
    expect(document.querySelectorAll('.qm-scm')).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 5));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('.qm-scm')).toBeNull();
  });

  it('the strip and the main window both use it, and only in a company\'s app', () => {
    const strip = read('src/strip/app-context.js');
    const main = read('src/overlay/context-picker.js');
    for (const s of [strip, main]) {
      expect(s).toContain("from '../shared/screen-context-menu.js'");
      expect(s).toMatch(/if \(_policy\.active\) \{\s*openScreenContextMenu\(/);
    }
  });
});

describe('the Settings switches', () => {
  let S, calls, snap;
  const PANEL = html.slice(html.indexOf('<div class="qm-row__label">Quick Dot</div>') - 200, html.indexOf('id="qmToggleRunningApps"') + 200);
  beforeEach(async () => {
    vi.resetModules();
    document.body.innerHTML = `<div>${PANEL.slice(PANEL.indexOf('<div class="qm-row"'))}</div>`;
    calls = [];
    snap = { active: true, screenContext: { on: false, locked: false }, magicDot: { on: false, locked: true }, runningApps: { on: true, locked: false } };
    window.electronAPI = {
      companyPolicyGet: async () => snap,
      companyPolicySetMine: async (k, on) => { calls.push([k, on]); return { ok: true, on }; },
      onCompanyPolicyChanged: () => {},
      onScreenContextChanged: () => {},
    };
    S = await import('../company-settings.js');
  });

  it('a company\'s app shows the two extra rows; a locked switch is disabled and says who set it', async () => {
    await S.loadCompanySettings();
    await flush();
    expect(document.getElementById('qmRowScreenContext').hidden).toBe(false);
    expect(document.getElementById('qmRowRunningApps').hidden).toBe(false);
    expect(document.getElementById('qmToggleMagicDot').disabled).toBe(true);
    expect(document.getElementById('qmLockMagicDot').hidden).toBe(false);
    expect(document.getElementById('qmToggleScreenContext').disabled).toBe(false);
    expect(document.getElementById('qmToggleRunningApps').classList.contains('is-on')).toBe(true);
  });

  it('flipping one asks main for that switch only', async () => {
    await S.loadCompanySettings();
    await flush();
    document.getElementById('qmToggleScreenContext').click();
    await flush();
    expect(calls).toEqual([['screenContext', true]]);
  });

  it('QuickMind\'s own app: the rows stay hidden and Quick Dot is never disabled by it', async () => {
    S.paintCompanyPolicy({ active: false, screenContext: { on: true, locked: false }, magicDot: { on: true, locked: false }, runningApps: { on: true, locked: false } });
    expect(document.getElementById('qmRowScreenContext').hidden).toBe(true);
    expect(document.getElementById('qmRowRunningApps').hidden).toBe(true);
    expect(document.getElementById('qmToggleMagicDot').disabled).toBe(false);
    expect(document.getElementById('qmLockMagicDot').hidden).toBe(true);
  });
});

describe('the admins\' Policies page', () => {
  let P, sent, answer;
  const POLICY = (sc) => ({
    screenContext: { choice: sc, on: sc.startsWith('on'), locked: sc.endsWith('locked'), since: null },
    magicDot: { choice: 'off', on: false, locked: false, since: null },
    runningApps: { choice: 'on', on: true, locked: false, since: null },
    updatedAt: '2026-11-06T10:00:00.000Z', updatedBy: { name: 'Jordan Lee', email: 'jordan@acme.com' },
  });
  beforeEach(async () => {
    vi.resetModules();
    document.body.innerHTML = '<div id="qmAdminPolicies"></div><p id="qmAdminPoliciesMsg"></p>';
    sent = [];
    answer = { ok: true, policies: POLICY('off-locked') };
    window.electronAPI = {
      entPolicies: async () => ({ ok: true, admin: true, policies: POLICY('off') }),
      entSetPolicies: async (patch) => { sent.push(patch); return answer; },
    };
    P = await import('../admin-policies.js');
  });

  const on = () => [...document.querySelectorAll('.qm-pol__choice.is-on')].map((b) => `${b.dataset.key}=${b.dataset.choice}`);

  it('two switches, four choices each, the defaults marked; no MagicDot', async () => {
    await P.loadAdminPolicies();
    expect(document.querySelectorAll('.qm-pol')).toHaveLength(2);
    expect(document.querySelectorAll('.qm-pol__choice')).toHaveLength(8);
    expect(on()).toEqual(['screenContext=off', 'runningApps=on']);
    const defaults = [...document.querySelectorAll('.qm-pol__hint')].filter((h) => /default/.test(h.textContent)).map((h) => h.closest('button').dataset);
    expect(defaults.map((d) => `${d.key}=${d.choice}`)).toEqual(['screenContext=off', 'runningApps=on']);
    expect(document.getElementById('qmAdminPolicies').textContent).not.toMatch(/magic\s?dot/i);
    expect(document.getElementById('qmAdminPolicies').textContent).toContain('Last changed by Jordan Lee');
  });

  it('a pick saves only that switch and shows what the server kept', async () => {
    await P.loadAdminPolicies();
    document.querySelector('.qm-pol__choice[data-key="screenContext"][data-choice="off-locked"]').click();
    await flush();
    expect(sent).toEqual([{ screenContext: 'off-locked' }]);
    expect(on()[0]).toBe('screenContext=off-locked');
    expect(document.getElementById('qmAdminPoliciesMsg').textContent).toMatch(/^Saved/);
  });

  it('a refused save puts the choice back and says why', async () => {
    answer = { ok: false, error: 'Only an admin can do that.' };
    await P.loadAdminPolicies();
    document.querySelector('.qm-pol__choice[data-key="runningApps"][data-choice="off-locked"]').click();
    await flush();
    expect(on()[1]).toBe('runningApps=on');
    const m = document.getElementById('qmAdminPoliciesMsg');
    expect(m.textContent).toBe('Only an admin can do that.');
    expect(m.classList.contains('is-bad')).toBe(true);
  });

  it('its defaults are the server\'s', () => {
    const server = readFileSync(path.join(D, '..', 'server', 'companyPolicies.js'), 'utf8');
    const m = server.match(/const DEFAULTS = Object\.freeze\((\{[^}]+\})\)/);
    expect(Function(`return (${m[1]})`)()).toEqual(P.DEFAULTS);
  });

  it('the Features card lists every company switch the server sends, read only', async () => {
    const server = readFileSync(path.join(D, '..', 'server', 'companyFeatures.js'), 'utf8');
    const block = server.slice(server.indexOf('const FEATURES = Object.freeze({'), server.indexOf('const KEYS = '));
    const keys = [...block.matchAll(/^ {2}(\w+): Object\.freeze\(/gm)].map((m) => m[1]);
    expect(keys).toContain('dataAnalysis');
    expect(P.FEATURES.map((f) => f.key).sort()).toEqual([...keys].sort());
    const unq = (t) => t.replace(/\\'/g, "'");
    const theirs = Object.fromEntries([...block.matchAll(/^ {2}(\w+): Object\.freeze\(\{ title: '((?:[^'\\]|\\.)*)', detail: '((?:[^'\\]|\\.)*)'/gm)]
      .map((m) => [m[1], { title: unq(m[2]), detail: unq(m[3]) }]));
    expect(Object.keys(theirs).sort()).toEqual([...keys].sort());
    for (const f of P.FEATURES) {
      expect(f.title, f.key).toBe(theirs[f.key].title);
      expect(f.desc, f.key).toBe(`${theirs[f.key].detail}.`);
    }
    const features = Object.fromEntries(keys.map((k) => [k, { on: k !== 'dataAnalysis', since: null }]));
    window.electronAPI.entPolicies = async () => ({ ok: true, admin: true, policies: POLICY('off'), features });
    await P.loadAdminPolicies();
    const rows = [...document.querySelectorAll('.qm-pol--features [data-feature]')];
    expect(rows.map((r) => r.dataset.feature)).toEqual(P.FEATURES.map((f) => f.key));
    expect(document.querySelector('[data-feature="dataAnalysis"] .qm-pol__label').textContent).toBe('Data analysis: off');
    expect(document.querySelector('[data-feature="voice"] .qm-pol__label').textContent).toBe('Voice: on');
    expect(rows.every((r) => r.tagName === 'DIV' && r.classList.contains('is-readonly'))).toBe(true);
  });

  it('a switch an older server does not send is left out, not shown as on', () => {
    const card = P.featuresCard({ voice: { on: true }, dailyBrief: { on: false } });
    expect([...card.querySelectorAll('[data-feature]')].map((r) => r.dataset.feature)).toEqual(['voice', 'dailyBrief']);
  });

  it('nothing on it names the product', async () => {
    await P.loadAdminPolicies();
    expect(document.body.textContent).not.toMatch(/quick\s?mind/i);
  });
});

describe('the Admin group replaces Settings › Organization', () => {
  it('five pages behind a hidden ADMIN group; no Organization tab left in Settings', () => {
    for (const v of ['adminActivityView', 'adminKeysView', 'adminSourcesView', 'adminPeopleView', 'adminPoliciesView']) {
      expect(html).toContain(`<div class="view qm-admin-view" id="${v}">`);
    }
    expect(html).toMatch(/<div class="nav-section-label" id="navAdminLabel" hidden>ADMIN<\/div>/);
    expect(html).not.toContain('data-settings-tab="organization"');
    expect(html).not.toContain('id="qmPanelOrganization"');
    expect(read('src/overlay/main.js')).toContain("import './organization.js';");
    expect(read('src/overlay/account-menu.js')).toContain("case 'org':      show('adminPeopleView'); break;");
  });
});
