// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from 'fs';
import os from 'os';
import path from 'path';

// ADR 0037: a company's own app shows the company's one name and logo, in
// every window and in the main process's own words, never QuickMind's;
// QuickDot is MagicDot; billing is gone. QuickMind's own app is untouched.
// The real pages are checked end to end by scripts/enterprise-brand-probe.js.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const ID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';

describe('edition.detect: which app this is', () => {
  const E = require_(path.join(D, 'lib', 'edition.js'));
  let dir;
  beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'qm-ed-')); });

  it('QuickMind\'s own app has no company', () => {
    expect(E.detect({ env: {}, resourcesPath: dir, userDataDir: dir })).toEqual({ enterprise: false, company: null, source: null, bundled: false, needsActivation: false });
  });

  it('a per-company build carries its company and logo in Resources', () => {
    writeFileSync(path.join(dir, 'company.json'), JSON.stringify({ companyId: ID.toUpperCase(), name: '  Acme  ' }));
    writeFileSync(path.join(dir, 'company-logo.png'), 'png');
    const ed = E.detect({ env: {}, resourcesPath: dir });
    expect(ed).toMatchObject({ enterprise: true, bundled: true, needsActivation: false, company: { id: ID, name: 'Acme', logoFile: path.join(dir, 'company-logo.png') } });
  });

  it('a generic enterprise build waits for a key, then keeps the company it named', () => {
    expect(E.detect({ env: { QM_EDITION: 'enterprise' }, resourcesPath: dir, userDataDir: dir })).toMatchObject({ enterprise: true, company: null, needsActivation: true });
    E.saveActivated(dir, { id: ID, name: 'Acme' });
    expect(E.detect({ env: { QM_EDITION: 'enterprise' }, resourcesPath: null, userDataDir: dir })).toMatchObject({ enterprise: true, bundled: false, company: { id: ID, name: 'Acme' } });
  });

  it('a file that is not a company is ignored', () => {
    writeFileSync(path.join(dir, 'company.json'), JSON.stringify({ companyId: 'acme', name: 'Acme' }));
    expect(E.detect({ env: {}, resourcesPath: dir }).enterprise).toBe(false);
    writeFileSync(path.join(dir, 'company.json'), '{ not json');
    expect(E.detect({ env: {}, resourcesPath: dir }).enterprise).toBe(false);
    expect(E.parseCompany({ companyId: ID, name: 'A<script>' })).toEqual({ id: ID, name: 'Ascript' });
  });
});

describe('brand.text: the main process\'s own words', () => {
  const B = require_(path.join(D, 'lib', 'brand.js'));
  afterEach(() => B._reset());

  it('QuickMind\'s own app says QuickMind', () => {
    B._reset();
    expect(B.text('Open QuickMind')).toBe('Open QuickMind');
    expect(B.isEnterprise()).toBe(false);
    expect(B.logoFile()).toBe(null);
  });

  it('a company\'s app says the company and MagicDot', () => {
    B._reset({ edition: { enterprise: true, company: { id: ID, name: 'Acme', logoFile: null } } });
    expect(B.text('Open QuickMind')).toBe('Open Acme');
    expect(B.text('QuickMind Reminder')).toBe('Acme Reminder');
    expect(B.text('QuickDot')).toBe('MagicDot');
    expect(B.text('QUICKMIND')).toBe('ACME');
    expect(B.get()).toMatchObject({ enterprise: true, companyId: ID, name: 'Acme', dotName: 'MagicDot' });
  });

  it('the tray and dock menus go through it', () => {
    B._reset({ edition: { enterprise: true, company: { id: ID, name: 'Acme', logoFile: null } } });
    const { buildTrayTemplate } = require_(path.join(D, 'lib', 'trayMenu.js'));
    const labels = JSON.stringify(buildTrayTemplate({ signedIn: true, platform: 'darwin' }, {}));
    expect(labels).not.toMatch(/QuickMind/);
    expect(labels).toMatch(/Open Acme/);
  });
});

describe('ownApp: a company\'s app knows its own windows', () => {
  const O = require_(path.join(D, 'lib', 'ownApp.js'));
  it('by the company\'s name as well as QuickMind\'s and Electron\'s', () => {
    expect(O.exactRe('Acme').test('Acme')).toBe(true);
    expect(O.exactRe('Acme').test('QuickMind')).toBe(true);
    expect(O.anyRe('Acme').test('Acme Helper (Renderer)')).toBe(true);
    expect(O.anyRe('Acme').test('AcmeChat')).toBe(false);
    expect(O.anyRe('Acme').test('Slack')).toBe(false);
  });
  it('a name too short to be safe only matches exactly', () => {
    expect(O.anyRe('AB').test('ABC Notes')).toBe(false);
    expect(O.exactRe('AB').test('AB')).toBe(true);
  });
  it('no self-recognition check names QuickMind alone any more', () => {
    for (const f of ['lib/macPasteTarget.js', 'lib/micUsage.js', 'lib/assistant/desktopHands.js']) {
      expect(read(f)).not.toMatch(/=\s*\/\^?\(?quickmind\|electron/);
      expect(read(f)).toMatch(/ownApp'\)\.(exactRe|anyRe)\(\)/);
    }
  });
});

describe('brand-preload.js: every window of a company\'s app', () => {
  const SRC = read('brand-preload.js');
  const LOGO = 'data:image/png;base64,iVBORw0KGgo=';

  function boot(brand) {
    document.documentElement.innerHTML = '<head><title>QuickMind</title></head><body></body>';
    const sent = [];
    const fakeElectron = {
      ipcRenderer: { sendSync: () => brand, on: () => {} },
      contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
    };
    // eslint-disable-next-line no-new-func
    new Function('require', SRC)((m) => (m === 'electron' ? fakeElectron : null));
    return sent;
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  // First: a page runs the preload once, and an observer started by a
  // company's brand would stay on this shared test document.
  it('does nothing at all in QuickMind\'s own app', async () => {
    boot({ enterprise: false, name: 'QuickMind' });
    document.body.innerHTML = '<span id="t">Ask QuickMind</span><img id="i" src="assets/icons/1-icon.png">';
    await flush();
    expect(document.getElementById('t').textContent).toBe('Ask QuickMind');
    expect(document.getElementById('i').getAttribute('src')).toBe('assets/icons/1-icon.png');
    expect(document.querySelector('style[data-qm-brand]')).toBe(null);
    expect(window.qmBrand.get()).toMatchObject({ enterprise: false });
  });

  it('rewrites text and labels, swaps logos, and leaves people\'s own words alone', async () => {
    boot({ enterprise: true, name: 'Acme', logoDataUrl: LOGO });
    document.body.innerHTML = `
      <div class="sidebar-brand"><img class="sidebar-wordmark" src="assets/icons/quickmind-wordmark.svg" alt="QuickMind"><img class="sidebar-logo-icon" src="assets/icons/1-icon.png" alt="QuickMind"></div>
      <span id="t">Ask QuickMind anything</span><button id="b" title="Open QuickDot">QuickDot</button>
      <textarea id="ta">I used QuickMind before</textarea><div contenteditable="true" id="ce">QuickMind note</div>`;
    await flush();
    expect(document.getElementById('t').textContent).toBe('Ask Acme anything');
    expect(document.getElementById('b').textContent).toBe('MagicDot');
    expect(document.getElementById('b').getAttribute('title')).toBe('Open MagicDot');
    expect(document.getElementById('ta').value).toBe('I used QuickMind before');
    expect(document.getElementById('ce').textContent).toBe('QuickMind note');
    const lockup = document.querySelector('[data-qm-brand="lockup"]');
    expect(lockup.className).toContain('sidebar-wordmark');
    expect(lockup.querySelector('.qm-brand-lockup__name').textContent).toBe('Acme');
    expect(lockup.querySelector('img').getAttribute('src')).toBe(LOGO);
    expect(document.querySelector('.sidebar-logo-icon').getAttribute('src')).toBe(LOGO);
    expect(document.querySelector('.sidebar-logo-icon').getAttribute('alt')).toBe('Acme');
    expect(document.documentElement.classList.contains('qm-enterprise')).toBe(true);
  });

  it('catches what pages add and change later', async () => {
    boot({ enterprise: true, name: 'Acme', logoDataUrl: LOGO });
    await flush();
    const p = document.createElement('p');
    p.textContent = 'QuickMind is ready';
    document.body.appendChild(p);
    const img = document.createElement('img');
    document.body.appendChild(img);
    await flush();
    img.setAttribute('src', 'assets/icons/1-icon.png');
    await flush();
    expect(p.textContent).toBe('Acme is ready');
    expect(img.getAttribute('src')).toBe(LOGO);
  });

  it('hides billing, plans, credits, the connector, updates and links to QuickMind\'s website', async () => {
    boot({ enterprise: true, name: 'Acme', logoDataUrl: LOGO });
    await flush();
    const css = document.querySelector('style[data-qm-brand="style"]').textContent;
    for (const sel of ['[data-acc-tab="subscription"]', '[data-acc-tab="billing"]', '#qmAccBilling', '[data-acct="connect"]', '#aiAppsSection', '[data-plan-cta]', '#qmUpdateBtn', '[data-url*="tryquickmind.com"]', '.qm-docs__web', '.qm-security__row:has(#qmChangePassword)', '.qm-security__row:has(#qmEnable2FA)']) {
      expect(css).toContain(sel);
    }
  });

  it('keeps Settings › Connect: only its "use it in other AI apps" section goes (2026-11-05)', async () => {
    // "I can't find the connections … no connections available": the whole tab
    // was hidden with the connector, and Google and the organization's data
    // sources with it.
    boot({ enterprise: true, name: 'Acme', logoDataUrl: LOGO });
    await flush();
    const css = document.querySelector('style[data-qm-brand="style"]').textContent;
    expect(css).not.toContain('[data-settings-tab="connect"]');
    expect(css).not.toContain('#qmPanelConnect');
    expect(css).toContain('#aiAppsSection');
  });

  it('shows the update controls only when the app updates from the company\'s own feed', async () => {
    boot({ enterprise: true, name: 'Acme', logoDataUrl: LOGO, updates: true });
    await flush();
    const css = document.querySelector('style[data-qm-brand="style"]').textContent;
    expect(css).not.toContain('#qmUpdateBtn');
    expect(css).not.toContain('#topbarUpdateWrap');
    for (const sel of ['[data-acc-tab="billing"]', '[data-plan-cta]', '[data-url*="tryquickmind.com"]']) expect(css).toContain(sel);
  });

});

describe('wiring', () => {
  it('main registers the brand preload for the session only in a company\'s app, and its updates come from its own feed only', () => {
    const m = read('main.js');
    expect(m).toMatch(/if \(brand\.isEnterprise\(\)\) \{\s*try \{\s*const \{ session \} = require\("electron"\);\s*const file = path\.join\(__dirname, "brand-preload\.js"\);/);
    expect(m).toMatch(/const updates = require\('\.\/lib\/companyFeed'\)\.updatesFor\(brand\.edition\(\)\);\s*brand\.setUpdates\(updates\.enabled && brand\.isEnterprise\(\)\);[^\n]*\n\s*require\('\.\/ipc\/updater'\)\.register\(\{ disabled: updates\.enabled \? null : updates\.why, company: updates\.company, setClientInfo: [^}]+\}\);/);
    expect(m).toMatch(/_app\.setName\(_ed\.company \? _ed\.company\.name :/);
  });

  it('a company\'s setup has no sign-up, password or About you; Invite your team is an admin\'s', () => {
    const ob = read('onboarding.js');
    const flow = ob.slice(ob.indexOf('enterprise: ['), ob.indexOf('],', ob.indexOf('enterprise: [')));
    expect(flow).not.toMatch(/'signup'|'signin'|'about-|'code'/);
    expect(flow).toMatch(/'ent-email', 'ent-code', 'permissions'/);
    expect(ob).toMatch(/\(s !== 'ent-team' \|\| session\.role === 'admin'\)/);
    expect(ob).toMatch(/if \(BRAND\.enterprise\) \{ mode = 'enterprise'; goToStep\('permissions'\); return; \}/);
  });

  it('every request from a company\'s app names the company', () => {
    const api = readFileSync(path.join(D, '..', 'server', 'apiClient.js'), 'utf8');
    expect((api.match(/if \(_companyId\) headers\['x-company-id'\] = _companyId;/g) || []).length).toBe(2);
  });
});
