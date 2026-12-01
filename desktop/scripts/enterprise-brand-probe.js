#!/usr/bin/env node
'use strict';

/**
 * enterprise-brand-probe.js — a company's own app (ADR 0037), on the real
 * pages: nothing a person can see says QuickMind or QuickDot, the logo is the
 * company's everywhere QuickMind's was, and billing is gone.
 *
 *   node scripts/enterprise-brand-probe.js [outDir]
 *
 * Each page is the real HTML, CSS and scripts, served from desktop/. Only the
 * Electron side is a stand-in: brand-preload.js runs as main registers it
 * (before the page, sharing its DOM) with a test company, "Acme", and
 * window.electronAPI answers what the pages ask. Screenshots go to outDir
 * (default: a temp folder). Prints one line per check; exits 1 if any failed.
 */

/* global window, document, getComputedStyle, goToStep */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-brand-'));
const PRELOAD = fs.readFileSync(path.join(ROOT, 'brand-preload.js'), 'utf8');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };

function serve() {
  const srv = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
    fs.createReadStream(p).pipe(res);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

async function makeLogo(browser) {
  const p = await browser.newPage({ viewport: { width: 256, height: 256 } });
  await p.setContent('<body style="margin:0;background:transparent"><svg width="256" height="256" viewBox="0 0 28 28"><rect width="28" height="28" rx="7" fill="#F97316"/><path d="M8.5 20.5 L14 7.5 L19.5 20.5 M10.8 15.6 H17.2" stroke="#fff" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></body>');
  const png = await p.screenshot({ omitBackground: true });
  await p.close();
  return `data:image/png;base64,${png.toString('base64')}`;
}

const COMPANY_ID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';

function initScript({ brand, api }) {
  // Runs before every page script: the stand-in for Electron's preload world.
  return `
(() => {
  const brand = ${JSON.stringify(brand)};
  const fakeElectron = {
    ipcRenderer: { sendSync: () => brand, on: () => {}, invoke: async () => null, send: () => {} },
    contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
  };
  const require = (m) => (m === 'electron' ? fakeElectron : null);
  (function (require) { ${PRELOAD} })(require);
  const answers = ${JSON.stringify(api)};
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'darwin';
    if (Object.prototype.hasOwnProperty.call(answers, n)) return async () => answers[n];
    if (n.startsWith('on')) return () => {};
    return async () => undefined;
  } });
  window.electronAPI = api; window.floatAPI = api; window.stripAPI = api;
})();`;
}

async function visibleBrandLeaks(page) {
  return page.evaluate(() => {
    const leaks = [];
    const RE = /quick\s?(mind|dot)/i;
    const shown = (el) => {
      for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
        const s = getComputedStyle(e);
        if (s.display === 'none' || s.visibility === 'hidden' || e.hidden) return false;
      }
      return true;
    };
    const walker = document.createTreeWalker(document.body, 4);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (RE.test(t.nodeValue) && t.parentElement && shown(t.parentElement) && !t.parentElement.closest('script,style')) leaks.push(`text: ${t.nodeValue.trim().slice(0, 80)}`);
    }
    for (const el of document.body.querySelectorAll('*')) {
      if (!shown(el)) continue;
      for (const a of ['title', 'placeholder', 'aria-label', 'alt']) {
        const v = el.getAttribute(a);
        if (v && RE.test(v)) leaks.push(`${a}: ${v.slice(0, 80)}`);
      }
      if (el.tagName === 'IMG' && /1-icon\.png|quickmind-wordmark\.svg|dock-icon\.png/.test(el.getAttribute('src') || '')) leaks.push(`logo: ${el.getAttribute('src')}`);
    }
    if (RE.test(document.title)) leaks.push(`title: ${document.title}`);
    return leaks;
  });
}

async function main() {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  const logo = await makeLogo(browser);
  // `off`: what lib/brand.js sends a company's pages (lib/companyFeatures.js).
  const brand = { enterprise: true, companyId: COMPANY_ID, name: 'Acme', dotName: 'MagicDot', logoDataUrl: logo, needsActivation: false, off: ['meetings', 'quickDot'] };
  let failed = 0;
  const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const shot = async (page, name) => { const f = path.join(OUT, name); await page.screenshot({ path: f }); return f; };

  // ── Setup (onboarding.html) ─────────────────────────────────────────────
  {
    const page = await browser.newPage({ viewport: { width: 1320, height: 920 }, deviceScaleFactor: 1 });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.addInitScript(initScript({ brand, api: {
      getAuthUser: null, getOnboardingStatus: { onboarded: false }, getSettings: { shortcut: 'Alt+Z', dictationShortcut: 'Alt+Space' },
      entSignInStart: { success: true }, entInvite: { ok: true, invited: [{ email: 'sam@acme.com', sent: true }], skipped: [] },
      checkPermissions: { mic: 'granted', screen: 'granted', accessibility: true },
    } }));
    await page.goto(`${base}/onboarding.html`);
    await page.waitForFunction(() => typeof goToStep === 'function' && document.querySelector('.auth'), null, { timeout: 8000 });
    await page.waitForTimeout(400);
    const t1 = await page.evaluate(() => document.body.innerText);
    check('setup opens on "Sign in to Acme"', /Sign in to Acme/.test(t1));
    check('no sign-up, password, Google or Apple', !/Sign up|Password|Google|Apple/.test(t1));
    const l1 = await visibleBrandLeaks(page);
    check('setup sign-in: nothing says QuickMind', !l1.length, l1.slice(0, 4).join(' | '));
    await shot(page, '1-sign-in.png');

    await page.fill('#entEmail', 'jordan@acme.com');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(400);
    const t2 = await page.evaluate(() => document.body.innerText);
    check('the code screen names the address', /Check your email/.test(t2) && /jordan@acme\.com/.test(t2));
    check('six code boxes', (await page.$$('.ob-otp__cell')).length === 6);
    const l2 = await visibleBrandLeaks(page);
    check('code screen: nothing says QuickMind', !l2.length, l2.slice(0, 4).join(' | '));
    await shot(page, '2-code.png');

    await page.evaluate(() => { try { goToStep('final'); } catch { /* not in this flow */ } });
    await page.waitForTimeout(300);
    const l4 = await visibleBrandLeaks(page);
    const t4 = await page.evaluate(() => document.body.innerText);
    check('the last screen opens the company\'s app', /Open Acme/.test(t4), t4.slice(0, 120).replace(/\s+/g, ' '));
    check('last screen: nothing says QuickMind', !l4.length, l4.slice(0, 4).join(' | '));
    await shot(page, '4-final.png');
    check('setup ran without page errors', !errs.length, errs.slice(0, 2).join(' | '));
    await page.close();
  }

  // ── Invite your team (an admin's last setup step) ───────────────────────
  {
    const page = await browser.newPage({ viewport: { width: 1320, height: 920 } });
    await page.addInitScript(initScript({ brand, api: {
      getAuthUser: { email: 'jordan@acme.com', name: 'Jordan Lee' }, getOnboardingStatus: { onboarded: false },
      getSettings: { shortcut: 'Alt+Z', dictationShortcut: 'Alt+Space' }, entMe: { ok: true, role: 'admin' },
      entInvite: { ok: true, invited: [{ email: 'sam@acme.com', sent: true }, { email: 'priya@acme.com', sent: true }], skipped: [] },
      checkPermissions: { mic: 'granted', screen: 'granted', accessibility: true }, getPermissionsPending: false,
    } }));
    await page.goto(`${base}/onboarding.html`);
    await page.waitForFunction(() => typeof goToStep === 'function', null, { timeout: 8000 });
    await page.waitForTimeout(600);
    await page.evaluate(() => goToStep('ent-team'));
    await page.waitForTimeout(300);
    const t = await page.evaluate(() => document.body.innerText);
    check('an admin is asked to invite the team', /Invite your team/.test(t), t.slice(0, 100).replace(/\s+/g, ' '));
    await page.fill('.ent-team__emails', 'sam@acme.com, priya@acme.com');
    await page.click('text=Send invitations');
    await page.waitForTimeout(300);
    check('invitations sent, said so', /2 invitations sent/.test(await page.evaluate(() => document.body.innerText)));
    const l = await visibleBrandLeaks(page);
    check('invite step: nothing says QuickMind', !l.length, l.slice(0, 4).join(' | '));
    await shot(page, '3-invite-team.png');
    await page.close();
  }

  // ── The main window (overlay.html) ──────────────────────────────────────
  {
    const page = await browser.newPage({ viewport: { width: 1330, height: 822 } });
    const people = {
      ok: true,
      members: [
        { userId: 'u1', email: 'jordan@acme.com', name: 'Jordan Lee', role: 'admin', joinedAt: '2026-10-30T12:00:00Z' },
        { userId: 'u2', email: 'priya@acme.com', name: 'Priya Shah', role: 'member', joinedAt: '2026-10-31T09:00:00Z' },
      ],
      invites: [{ id: 'i1', email: 'sam@acme.com', role: 'member', createdAt: '2026-10-31T10:00:00Z', sentAt: '2026-10-31T10:00:00Z' }],
    };
    // The organization's data sources (ADR 0040): one each person connects,
    // one shared, one still being set up.
    const tool = (name, description, on) => ({ name, description, on, readOnly: true });
    const sources = {
      ok: true, admin: true,
      servers: [
        { id: '11111111-1111-4111-8111-111111111111', name: 'Compass', description: 'Facilities: names, cities, status and contacts', signIn: 'each', status: 'connected', ready: true, connectedForMe: true,
          serverUrl: 'https://compass.example.com/api/mcp', lastError: null, connectedBy: null,
          tools: [tool('describe', 'What Compass holds and how to ask for it. Call this first.', true), tool('find', 'Find records by name, city or status.', true), tool('get', 'One record by its id.', true), tool('count', 'How many records match.', true)] },
        { id: '22222222-2222-4222-8222-222222222222', name: 'Service desk', description: 'Open tickets and who has them', signIn: 'shared', status: 'connected', ready: true, connectedForMe: true,
          serverUrl: 'https://desk.example.com/mcp', lastError: null, connectedBy: 'jordan@acme.com',
          tools: [tool('search_tickets', 'Search tickets by text, status or owner.', true), { name: 'close_ticket', description: 'Close a ticket.', on: false, readOnly: false }] },
        { id: '33333333-3333-4333-8333-333333333333', name: 'HR', description: '', signIn: 'each', status: 'pending', ready: false, connectedForMe: false,
          serverUrl: 'https://hr.example.com/mcp', lastError: null, connectedBy: null, tools: [] },
      ],
    };
    await page.addInitScript(initScript({ brand, api: {
      entMe: { ok: true, role: 'admin', email: 'jordan@acme.com', seats: { total: 25, members: 2, invited: 1 }, emailDomains: ['acme.com'], domainJoin: true },
      entPeople: people,
      entMcpList: sources,
      // The organization's own Microsoft app (ADR 0043 addendum 2026-11-08), not set up yet.
      entMicrosoft: { ok: true, admin: true, ready: false, app: null, connected: 0, redirectUri: 'http://localhost:43110/oauth-callback',
        permissions: ['openid', 'profile', 'email', 'offline_access', 'User.Read', 'Mail.Read', 'Mail.Send', 'Calendars.ReadWrite', 'Files.ReadWrite', 'Files.Read.All', 'People.Read'],
        guide: 'Microsoft 365 for Acme’s AI app: setup for IT' },
      // What the admins decided (ADR 0037 addendum 2026-11-06): MagicDot locked off.
      entPolicies: { ok: true, admin: true, policies: {
        screenContext: { choice: 'off', on: false, locked: false, since: null },
        magicDot: { choice: 'off-locked', on: false, locked: true, since: '2026-11-06T10:00:00.000Z' },
        runningApps: { choice: 'on', on: true, locked: false, since: null },
        updatedAt: '2026-11-06T10:00:00.000Z', now: '2026-11-06T12:00:00.000Z', updatedBy: { name: 'Jordan Lee', email: 'jordan@acme.com' } } },
      entSetPolicies: { ok: true, policies: {
        screenContext: { choice: 'off-locked', on: false, locked: true, since: '2026-11-06T12:00:00.000Z' },
        magicDot: { choice: 'off-locked', on: false, locked: true, since: '2026-11-06T10:00:00.000Z' },
        runningApps: { choice: 'on', on: true, locked: false, since: null },
        updatedAt: '2026-11-06T12:00:00.000Z', now: '2026-11-06T12:00:00.000Z', updatedBy: { name: 'Jordan Lee', email: 'jordan@acme.com' } } },
      companyPolicyGet: { active: true, screenContext: { on: false, locked: false }, magicDot: { on: false, locked: true }, runningApps: { on: true, locked: false } },
      listIntegrations: [],
      listMcpServers: [],
      getAuthUser: { email: 'jordan@acme.com', name: 'Jordan Lee' },
    } }));
    await page.goto(`${base}/overlay.html`);
    await page.waitForTimeout(1500);
    const lockup = await page.evaluate(() => {
      const l = document.querySelector('.sidebar-brand [data-qm-brand="lockup"]');
      return l ? { name: (l.querySelector('.qm-brand-lockup__name') || {}).textContent, mark: !!l.querySelector('img.qm-brand-lockup__mark') } : null;
    });
    check('the sidebar shows the company\'s logo and name', !!(lockup && lockup.name === 'Acme' && lockup.mark), JSON.stringify(lockup));
    const l1 = await visibleBrandLeaks(page);
    check('main window: nothing says QuickMind', !l1.length, l1.slice(0, 6).join(' | '));
    // A company's app has no meetings and no MagicDot (2026-11-08, lib/companyFeatures.js).
    const nav = await page.evaluate(() => document.querySelector('.nav').innerText);
    check('no Meetings and no MagicDot in the sidebar', !/meetings|magic\s?dot|quick\s?dot/i.test(nav), nav.replace(/\s+/g, ' ').slice(0, 200));
    const home = await page.evaluate(() => {
      const vis = (e) => !!(e && getComputedStyle(e).display !== 'none');
      const cards = [...document.querySelectorAll('.home-stat-card')].filter(vis).map((c) => c.querySelector('.home-stat-label').textContent);
      return { cards, cols: getComputedStyle(document.querySelector('.home-stats')).gridTemplateColumns };
    });
    check('Home: three numbers, none of them meetings', home.cards.length === 3 && !home.cards.some((c) => /meeting/i.test(c)), JSON.stringify(home));
    await page.evaluate(() => window._qm_switchView && window._qm_switchView('meetingsView'));
    await page.waitForTimeout(200);
    check('asked for the Meetings page, it lands on Home', await page.evaluate(() => document.getElementById('homeView').classList.contains('active') && !document.getElementById('meetingsView').classList.contains('active')));
    await shot(page, '5-main-window.png');

    // The sidebar's Admin group, as an admin (ADR 0037 addendum 2026-11-06).
    const adminNav = await page.evaluate(() => ['navAdminLabel', 'navAdminActivity', 'navAdminKeys', 'navAdminSources', 'navAdminPeople', 'navAdminPolicies']
      .map((id) => { const e = document.getElementById(id); return !!(e && !e.hidden); }));
    check('an admin sees the Admin group: Activity, AI models & keys, Data sources, People & invites, Policies', adminNav.every(Boolean), JSON.stringify(adminNav));
    check('Settings has no Organization tab any more', await page.evaluate(() => !document.querySelector('[data-settings-tab="organization"]')));
    await page.evaluate(() => { const b = document.querySelector('[data-view="settingsView"]'); if (b) b.click(); });
    await page.waitForTimeout(300);
    const hiddenBilling = await page.evaluate(() => {
      const vis = (sel) => { const e = document.querySelector(sel); return !!(e && getComputedStyle(e).display !== 'none'); };
      return { connect: vis('[data-settings-tab="connect"]'), sub: vis('[data-acc-tab="subscription"]'), bill: vis('[data-acc-tab="billing"]'), update: vis('#qmUpdateBtn') };
    });
    // Connect is the company's too (2026-11-05: "I can't find the connections").
    check('Connect tab shown; no Subscription or Billing, no updates', hiddenBilling.connect && !hiddenBilling.sub && !hiddenBilling.bill && !hiddenBilling.update, JSON.stringify(hiddenBilling));
    // Settings › Assistant: the switches the admins can set; no MagicDot row (2026-11-08).
    await page.evaluate(() => document.querySelector('[data-settings-tab="ministrip"]').click());
    await page.waitForTimeout(500);
    const sw = await page.evaluate(() => {
      const vis = (id) => { const e = document.getElementById(id); return !!(e && !e.hidden && getComputedStyle(e).display !== 'none'); };
      const t = (id) => document.getElementById(id);
      return { screenRow: vis('qmRowScreenContext'), appsRow: vis('qmRowRunningApps'), dotRow: vis('qmToggleMagicDot') && !!t('qmToggleMagicDot').offsetParent,
        screenOn: t('qmToggleScreenContext').classList.contains('is-on'), appsOn: t('qmToggleRunningApps').classList.contains('is-on') };
    });
    check('Settings › Assistant: screen context and open apps rows, no MagicDot row', sw.screenRow && sw.appsRow && !sw.dotRow && !sw.screenOn && sw.appsOn, JSON.stringify(sw));
    await page.evaluate(() => document.getElementById('qmRowScreenContext').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await shot(page, '6a-settings-switches.png');

    // Admin › People & invites.
    await page.evaluate(() => document.getElementById('navAdminPeople').click());
    await page.waitForTimeout(600);
    const org = await page.evaluate(() => document.getElementById('adminPeopleView').innerText);
    check('People & invites lists people and invitations', /Priya Shah/.test(org) && /sam@acme\.com/.test(org) && /2 of 25 seats used/.test(org), org.slice(0, 160).replace(/\s+/g, ' '));
    check('domain joining shown as on', await page.evaluate(() => document.getElementById('qmOrgDomainToggle').classList.contains('is-on')));
    const l2 = await visibleBrandLeaks(page);
    check('People & invites: nothing says QuickMind', !l2.length, l2.slice(0, 6).join(' | '));
    await shot(page, '6-admin-people.png');

    // Admin › Policies: four choices per switch; a pick is saved and shown.
    await page.evaluate(() => document.getElementById('navAdminPolicies').click());
    await page.waitForTimeout(500);
    const pol = await page.evaluate(() => {
      const v = document.getElementById('adminPoliciesView');
      const on = [...v.querySelectorAll('.qm-pol__choice.is-on')].map((b) => `${b.dataset.key}=${b.dataset.choice}`);
      return { text: v.innerText, on };
    });
    check('Policies: two switches, four choices each, no MagicDot',
      /Screen context/.test(pol.text) && !/MagicDot/.test(pol.text) && /Open apps and tabs/.test(pol.text)
        && /On for everyone/.test(pol.text) && /Off, can turn on/.test(pol.text)
        && JSON.stringify(pol.on) === JSON.stringify(['screenContext=off', 'runningApps=on']),
      JSON.stringify(pol.on));
    check('Policies: says who changed it last', /Last changed by Jordan Lee/.test(pol.text));
    await shot(page, '6b-admin-policies.png');
    await page.evaluate(() => document.querySelector('.qm-pol__choice[data-key="screenContext"][data-choice="off-locked"]').click());
    await page.waitForTimeout(400);
    const after = await page.evaluate(() => ({
      on: [...document.querySelectorAll('#adminPoliciesView .qm-pol__choice.is-on')].map((b) => `${b.dataset.key}=${b.dataset.choice}`),
      msg: document.getElementById('qmAdminPoliciesMsg').textContent,
    }));
    check('Policies: a pick is saved and shown', after.on[0] === 'screenContext=off-locked' && /Saved/.test(after.msg), JSON.stringify(after));
    const lp = await visibleBrandLeaks(page);
    check('Policies: nothing says QuickMind', !lp.length, lp.slice(0, 6).join(' | '));

    // Admin › Data sources (ADR 0040).
    await page.evaluate(() => document.getElementById('navAdminSources').click());
    await page.waitForTimeout(600);
    const src = await page.evaluate(() => (document.getElementById('qmOrgSources') || {}).innerText || '');
    // (innerText: the sign-in label is drawn in capitals)
    check('Data sources lists each source, how it signs in and its tools', /Compass/.test(src) && /Each person signs in/i.test(src) && /4 of 4 tools on/.test(src)
      && /Shared sign-in/i.test(src) && /signed in as jordan@acme\.com/.test(src) && /Finish signing in/.test(src), src.slice(0, 200).replace(/\s+/g, ' '));
    // Microsoft 365 first, on the organization's own app: not set up, what IT registers, and the form.
    const ms = await page.evaluate(() => {
      const card = document.querySelector('#qmOrgSources .qm-src--microsoft');
      return card ? { first: card === document.getElementById('qmOrgSources').firstElementChild, text: card.innerText, buttons: [...card.querySelectorAll('.qm-app-row button')].map((b) => b.textContent) } : null;
    });
    check('Microsoft 365: first, not set up, what IT registers, Copy steps for IT and Set up',
      !!(ms && ms.first && /Not set up/.test(ms.text) && /localhost:43110\/oauth-callback/.test(ms.text) && /Files\.Read\.All/.test(ms.text)
        && JSON.stringify(ms.buttons) === JSON.stringify(['Copy steps for IT', 'Set up'])), ms && ms.text.slice(0, 160).replace(/\s+/g, ' '));
    await page.evaluate(() => { [...document.querySelectorAll('#qmOrgSources .qm-src--microsoft button')].find((b) => b.textContent === 'Set up').click(); });
    await page.waitForTimeout(200);
    const form = await page.evaluate(() => ['qmMsClientId', 'qmMsTenantId', 'qmMsSecret'].map((id) => { const e = document.getElementById(id); return e ? e.type : null; }));
    check('Microsoft 365: the three values, the secret as a password field', JSON.stringify(form) === JSON.stringify(['text', 'text', 'password']), JSON.stringify(form));
    await page.evaluate(() => document.querySelector('#qmOrgSources .qm-src--microsoft').scrollIntoView({ block: 'start' }));
    await page.waitForTimeout(200);
    await shot(page, '7a-microsoft-setup.png');
    await page.evaluate(() => { [...document.querySelectorAll('#qmMsForm button')].find((b) => b.textContent === 'Cancel').click(); });
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      const row = document.querySelector('#qmOrgSources [data-source-id="22222222-2222-4222-8222-222222222222"]');
      [...row.querySelectorAll('button')].find((b) => b.textContent === 'Tools').click();
      document.querySelector('#qmOrgSources').previousElementSibling.previousElementSibling.scrollIntoView();
    });
    await page.waitForTimeout(300);
    const l3 = await visibleBrandLeaks(page);
    check('Data sources: nothing says QuickMind', !l3.length, l3.slice(0, 6).join(' | '));
    await shot(page, '7-data-sources.png');
    await page.evaluate(() => { [...document.querySelectorAll('#qmOrgSources button')].find((b) => b.textContent === '+ Add a data source').click(); });
    await page.waitForTimeout(200);
    await page.evaluate(() => document.getElementById('qmSrcForm').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await shot(page, '8-add-data-source.png');

    // Settings → Connect: Google and the rest, then "From Acme".
    await page.evaluate(() => { const b = document.querySelector('[data-view="settingsView"]'); if (b) b.click(); });
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('[data-settings-tab="connect"]').click());
    await page.waitForTimeout(800);
    const con = await page.evaluate(() => {
      const panel = document.getElementById('qmPanelConnect');
      const vis = (sel) => { const e = document.querySelector(sel); return !!(e && getComputedStyle(e).display !== 'none'); };
      return { text: panel ? panel.innerText : '', aiApps: vis('#aiAppsSection'), ownMcp: !!document.getElementById('mcpConnectSection') };
    });
    check('Connect lists the organization\'s sources, from Acme', /From Acme/.test(con.text) && /Compass/.test(con.text) && /Not ready yet/.test(con.text), con.text.slice(0, 200).replace(/\s+/g, ' '));
    check('Connect: Google is there to connect', /Google/.test(con.text));
    check('Connect: no personal MCP servers and no AI-apps connector', !con.ownMcp && !con.aiApps, JSON.stringify({ ownMcp: con.ownMcp, aiApps: con.aiApps }));
    await page.evaluate(() => document.getElementById('orgSourcesConnect').scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    const l4 = await visibleBrandLeaks(page);
    check('Connect: nothing says QuickMind', !l4.length, l4.slice(0, 6).join(' | '));
    await shot(page, '9-connect.png');
    await page.close();
  }

  // ── The strip (mini-strip.html) ─────────────────────────────────────────
  {
    const page = await browser.newPage({ viewport: { width: 760, height: 520 } });
    await page.addInitScript(initScript({ brand, api: {} }));
    await page.goto(`${base}/mini-strip.html`);
    await page.waitForTimeout(800);
    const l = await visibleBrandLeaks(page);
    check('strip: nothing says QuickMind', !l.length, l.slice(0, 6).join(' | '));
    const thinking = await page.evaluate(() => { const i = document.querySelector('.thinking-logo'); return i ? i.getAttribute('src').slice(0, 22) : null; });
    check('the strip\'s thinking logo is the company\'s', thinking === 'data:image/png;base64,', String(thinking));
    await page.close();
  }

  // ── QuickMind's own app is untouched ────────────────────────────────────
  {
    const page = await browser.newPage({ viewport: { width: 1320, height: 920 } });
    await page.addInitScript(initScript({ brand: { enterprise: false, name: 'QuickMind' }, api: { getAuthUser: null } }));
    await page.goto(`${base}/onboarding.html`);
    await page.waitForFunction(() => typeof goToStep === 'function' && document.querySelector('.auth'), null, { timeout: 8000 });
    await page.waitForTimeout(300);
    const t = await page.evaluate(() => document.body.innerText);
    const wordmark = await page.evaluate(() => !!document.querySelector('img[src*="quickmind-wordmark.svg"]'));
    check('QuickMind\'s own setup still opens on Create your account, with Google and Apple', /Create your account/.test(t) && /Google/.test(t) && /Apple/.test(t), t.slice(0, 80).replace(/\s+/g, ' '));
    check('QuickMind\'s own setup keeps its wordmark', wordmark);
    await page.close();
  }

  await browser.close();
  srv.close();
  console.log(`\nscreenshots: ${OUT}`);
  console.log(failed ? `${failed} check(s) FAILED` : 'all checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
