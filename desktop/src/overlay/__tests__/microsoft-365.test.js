// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildConfirmRow } from '../../shared/run-card.js';

// Microsoft 365 in a company's own app (ADR 0043), the desktop's side. Since
// 2026-11-08 it runs on the ORGANIZATION'S OWN Microsoft app, registered by
// its IT ("build B, their IT will register it"):
//   - a refused sign-in says what to do (their IT grants the permissions, adds
//     the redirect; a work account), not Microsoft's code and trace ids;
//   - Admin › Data sources holds the app: not set up (the steps for IT, what
//     to copy), the three values checked by the server before they are saved,
//     ready (who, when, how many connected, the secret's last four), needs
//     attention, replace the secret, check again, change the app, remove;
//   - connecting opens Microsoft's sign-in page and nothing else, and comes
//     back to the one address IT registered (localhost);
//   - a reply's card names the person and lets only the message be edited;
//     OneDrive's says OneDrive;
//   - Settings › Connect offers it only in a company's app, and says so while
//     the organization has not set it up.

const confirmSpy = vi.fn(async () => true);
const okSpy = vi.fn();
vi.mock('../dialog.js', () => ({ qmConfirm: (...a) => confirmSpy(...a) }));
vi.mock('../utils.js', async (orig) => ({ ...(await orig()), showOk: (...a) => okSpy(...a), showErr: () => {} }));

const require_ = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const MC = require_('../../../lib/microsoftConnect.js');

const CID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const TID = '72f988bf-86f1-41af-91ab-2d7cd011db47';

describe('a refused sign-in, in words that say what to do', () => {
  const words = (error, description) => MC.connectErrorWords('microsoft', error, description);
  const RAW = '\r\nTrace ID: 0b1c…\r\nCorrelation ID: 9f8e…\r\nTimestamp: 2026-11-08 10:00:00Z';
  const GRANT = 'your IT needs to grant the app’s permissions for everyone in Microsoft Entra (the app → API permissions → Grant admin consent)';

  it('the permissions were never granted for the organization: their IT does it, and where', () => {
    for (const d of ['AADSTS65001: The user or administrator has not consented to use the application', 'AADSTS90094: The grant requires admin permission.', 'AADSTS900941: Administrator consent is required.']) {
      expect(words('invalid_client', d + RAW)).toBe(`Microsoft 365 isn’t ready yet: ${GRANT}. Let your admin know.`);
    }
    expect(words('consent_required', '')).toMatch(/^Microsoft 365 isn’t ready yet: your IT needs to grant/);
  });

  it('"declined" covers the person who could not approve it too', () => {
    const w = words('access_denied', 'AADSTS65004: User declined to consent to access the app.' + RAW);
    expect(w).toContain(`If Microsoft said it needs approval, ${GRANT}.`);
    expect(w).toContain('Otherwise connect again and select Accept.');
  });

  it('the app’s own setup: the redirect IT must add, an app that is gone', () => {
    expect(words('invalid_request', 'AADSTS50011: The redirect URI specified in the request does not match.' + RAW))
      .toBe('Microsoft 365 isn’t ready yet: your IT needs to add http://localhost:43110/oauth-callback as a Web redirect URI on the app in Microsoft Entra. Let your admin know.');
    expect(words('unauthorized_client', 'AADSTS700016: Application not found in the directory.')).toBe('Your organization’s Microsoft 365 app wasn’t found. Ask your admin to check it in Admin › Data sources.');
  });

  it('a personal or another organization’s account, an app not assigned to them, a blocked sign-in, anything else', () => {
    expect(words('invalid_request', 'AADSTS50020: User account from identity provider live.com does not exist in tenant')).toBe('Sign in with your work account. A personal Microsoft account, or one from another organization, can’t connect here.');
    expect(words('invalid_request', 'AADSTS50105: not assigned')).toMatch(/hasn’t given you access/);
    expect(words('interaction_required', 'AADSTS53003: Access has been blocked by Conditional Access policies.')).toMatch(/sign-in rules blocked this/);
    expect(words('server_error', 'AADSTS70011: The provided value for scope is not valid.' + RAW)).toBe('Microsoft refused the sign-in (AADSTS70011). Try again, or ask your admin.');
    expect(words('temporarily_unavailable', 'Try later' + RAW)).toBe('Try later');
  });

  it('never a trace id, and no product name', () => {
    for (const [e, d] of [['access_denied', 'AADSTS65004: x' + RAW], ['x', 'AADSTS1234567: y' + RAW], ['x', 'plain' + RAW], ['x', 'AADSTS50011: r'], ['x', 'AADSTS700016: a']]) {
      const w = words(e, d);
      expect(w).not.toMatch(/Trace ID|Correlation ID|QuickMind/);
    }
  });

  it('every other provider keeps its own text, as before', () => {
    expect(MC.connectErrorWords('google', 'access_denied', 'The user denied access')).toBe('The user denied access');
    expect(MC.connectErrorWords(undefined, 'access_denied', '')).toBe('access_denied');
  });

  it('the loopback hands the provider’s refusal through those words', () => {
    const src = read('ipc/auth.js');
    const fixed = src.slice(src.indexOf("console.error('[INTEGRATIONS] provider returned error:'"));
    expect(fixed.slice(0, 600)).toContain("_signalIntegrationResult(false, provider, require('../lib/microsoftConnect').connectErrorWords(provider, error, errorDesc));");
  });
});

describe('connecting opens Microsoft’s sign-in page, on the organization’s own tenant, and comes back to localhost', () => {
  const REAL = `https://login.microsoftonline.com/${TID}/oauth2/v2.0/authorize?client_id=${CID}&state=${'a'.repeat(48)}`;

  it('the URL check: Microsoft’s own sign-in host and page, nothing else', () => {
    expect(MC.isSignInUrl(REAL)).toBe(true);
    for (const bad of [
      REAL.replace('https:', 'http:'),
      REAL.replace('login.microsoftonline.com', 'login.microsoftonline.com.evil.io'),
      REAL.replace('login.microsoftonline.com', 'user@login.microsoftonline.com'),
      REAL.replace('login.microsoftonline.com', 'login.microsoftonline.com:8443'),
      REAL.replace('/oauth2/v2.0/authorize', '/v2.0/adminconsent'),
      'javascript:alert(1)', '', null, undefined, 42,
    ]) expect(MC.isSignInUrl(bad), String(bad)).toBe(false);
    expect(MC.isConsentUrl).toBeUndefined();   // no admin-consent page any more: IT grants it in Entra
  });

  it('the app connects Microsoft 365 and signs in with Microsoft at the address IT registered, and opens only that page', () => {
    const src = read('ipc/auth.js');
    const at = src.indexOf('async function connectIntegrationAppBound(provider) {');
    const fn = src.slice(at, src.indexOf('await shell.openExternal(authUrl);', at));
    expect(fn).toContain("const ms = provider === 'microsoft';");
    expect(fn).toContain("if (ms && !server) return { error: 'Another app is using the port this needs (43110). Quit it and try again.' };");
    expect(fn).toContain('? `http://localhost:${LOOPBACK_PORT}/oauth-callback`');
    expect(fn).toContain("|| (ms && !require('../lib/microsoftConnect').isSignInUrl(authUrl))) {");
    expect(src).toMatch(/\/\/ The address the company's IT registered on its own Microsoft app\.\s*redirectUri: `http:\/\/localhost:\$\{LOOPBACK_PORT\}\/oauth-callback`,/);
    // localhost may be either loopback address: the app answers on both.
    expect(src).toContain("v6.listen(LOOPBACK_PORT, '::1');");
    expect(src).toContain('try { if (state._authLoopback._qmV6) state._authLoopback._qmV6.close(); } catch {}');
  });
});

describe('the organization’s own Microsoft app: the IPC', () => {
  let handlers, calls, enterprise, answer;
  beforeAll(() => {
    const brandPath = require_.resolve('../../../lib/brand.js');
    require_.cache[brandPath] = { id: brandPath, filename: brandPath, loaded: true, exports: { isEnterprise: () => enterprise, get: () => ({ enterprise, name: 'MODHS' }) } };
    const { register } = require_('../../../ipc/enterprise.js');
    handlers = {};
    const api = new Proxy({}, { get: (_t, name) => async (...args) => { calls.push([name, ...args]); return answer; } });
    register({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, api, auth: null });
  });
  beforeEach(() => { calls = []; enterprise = true; answer = { admin: true, ready: true }; });
  const invoke = (ch, ...a) => handlers[ch]({}, ...a);

  it('the three values go to the server once, trimmed, and nothing else rides along', async () => {
    expect(await invoke('enterprise:microsoft-save', { clientId: ` ${CID} `, tenantId: `${TID}\n`, secret: ' s3cr3t-value ', extra: 'x' })).toEqual({ ok: true, admin: true, ready: true });
    expect(calls).toEqual([['enterpriseMicrosoftSave', { clientId: CID, tenantId: TID, secret: 's3cr3t-value' }]]);
    calls = [];
    expect((await invoke('enterprise:microsoft-save')).ok).toBe(true);   // "Check again": nothing typed
    expect(calls).toEqual([['enterpriseMicrosoftSave', { clientId: '', tenantId: '', secret: '' }]]);
    calls = [];
    await invoke('enterprise:microsoft-remove');
    await invoke('enterprise:microsoft');
    expect(calls).toEqual([['enterpriseMicrosoftRemove'], ['enterpriseMicrosoft']]);
    // The secret is never logged on its way.
    const src = read('ipc/enterprise.js');
    const block = src.slice(src.indexOf("ipcMain.handle('enterprise:microsoft'"), src.indexOf("ipcMain.handle('enterprise:microsoft-remove'"));
    expect(block).not.toMatch(/console\./);
  });

  it('QuickMind’s own app asks nothing', async () => {
    enterprise = false;
    for (const ch of ['enterprise:microsoft', 'enterprise:microsoft-save', 'enterprise:microsoft-remove']) expect((await invoke(ch, {})).ok).toBe(false);
    expect(calls).toEqual([]);
    expect(handlers['enterprise:microsoft-approve']).toBeUndefined();
  });

  it('the page reaches them through the preload, and the API client calls the routes', () => {
    const pre = read('preload.js');
    expect(pre).toContain('entMicrosoft:       () => ipcRenderer.invoke("enterprise:microsoft"),');
    expect(pre).toContain('entMicrosoftSave:   (app) => ipcRenderer.invoke("enterprise:microsoft-save", app),');
    expect(pre).toContain('entMicrosoftRemove: () => ipcRenderer.invoke("enterprise:microsoft-remove"),');
    expect(pre).not.toContain('entMicrosoftApprove');
    const api = readFileSync(path.join(D, '../server/apiClient.js'), 'utf8');
    expect(api).toContain("function enterpriseMicrosoft() { return request('GET', '/api/enterprise/microsoft', undefined, { noQueue: true }); }");
    expect(api).toContain("return request('PUT', '/api/enterprise/microsoft', { clientId: b.clientId, tenantId: b.tenantId, secret: b.secret }, { noQueue: true });");
    expect(api).toContain("function enterpriseMicrosoftRemove() { return request('DELETE', '/api/enterprise/microsoft', undefined, { noQueue: true }); }");
    expect(api).toMatch(/enterpriseMicrosoft, enterpriseMicrosoftSave, enterpriseMicrosoftRemove,/);
  });
});

describe('Admin › Data sources: Microsoft 365’s card', () => {
  const html = read('overlay.html');
  const PANEL = html.slice(html.indexOf('<!-- ADMIN VIEWS START'), html.indexOf('<!-- ADMIN VIEWS END -->'));
  const GUIDE = 'Microsoft 365 for MODHS’s AI app: setup for IT\n…';
  const PERMS = ['openid', 'profile', 'email', 'offline_access', 'User.Read', 'Mail.Read', 'Mail.Send', 'Calendars.ReadWrite', 'Files.ReadWrite', 'Files.Read.All', 'People.Read'];
  const READY = { clientId: CID, tenantId: TID, secretHint: '…wxyz', status: 'ok', ready: true, setBy: { name: '<b>Jordan</b>', email: 'jordan@modhs.org' }, updatedAt: '2026-11-08T10:00:00.000Z' };
  let M, calls, ms, saveAnswer, copied;
  const box = () => document.getElementById('qmOrgSources');
  const card = () => box().querySelector('.qm-src--microsoft');
  const note = () => document.getElementById('qmOrgSourcesMsg');
  const buttons = () => [...card().querySelectorAll('.qm-app-row button')].map((b) => b.textContent);
  const press = async (label) => { [...card().querySelectorAll('button')].find((b) => b.textContent === label).click(); await flush(); };
  const type = (id, v) => { document.getElementById(id).value = v; };

  beforeAll(async () => {
    window.electronAPI = { onEntMcpUpdated: () => {}, onEntMcpError: () => {} };
    M = await import('../org-sources.js');
  });
  beforeEach(() => {
    document.body.innerHTML = PANEL;
    M._resetOrgSourcesForTests();
    calls = []; copied = []; okSpy.mockClear(); confirmSpy.mockClear();
    ms = { ok: true, admin: true, ready: false, app: null, connected: 0, redirectUri: 'http://localhost:43110/oauth-callback', permissions: PERMS, guide: GUIDE };
    saveAnswer = (input) => ({ ok: true, admin: true, ready: true, app: READY, connected: 0, redirectUri: ms.redirectUri, permissions: PERMS, guide: GUIDE, signedOut: 0, changed: input.clientId ? 'set_up' : (input.secret ? 'secret' : 'checked') });
    window.qmBrand = { get: () => ({ enterprise: true, name: 'MODHS' }) };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { copied.push(t); } } });
    Object.assign(window.electronAPI, {
      entMcpList: async () => { calls.push(['list']); return { ok: true, admin: true, servers: [] }; },
      entMicrosoft: async () => { calls.push(['ms']); return ms; },
      entMicrosoftSave: async (input) => { calls.push(['save', input]); return saveAnswer(input); },
      entMicrosoftRemove: async () => { calls.push(['remove']); ms = { ...ms, app: null, ready: false }; return { ok: true, removed: true, signedOut: 2 }; },
    });
  });

  it('not set up: first on the page, says who does what, shows what IT registers, offers the steps and the form', async () => {
    await M.loadOrgSourcesAdmin();
    expect(box().firstElementChild).toBe(card());
    expect(card().querySelector('.qm-app-row__name').textContent).toBe('Microsoft 365');
    expect(card().textContent).toContain('Not set up');
    expect(card().textContent).toContain('Your IT registers an app for it in your organization’s Microsoft Entra, then you paste its three values here.');
    expect(card().textContent).toContain('Redirect URI (platform Web)http://localhost:43110/oauth-callback');
    expect(card().textContent).toContain(PERMS.join(', '));
    expect(buttons()).toEqual(['Copy steps for IT', 'Set up']);
    expect(box().textContent).toContain('None yet.');   // the organization's own sources, below it
    await press('Copy steps for IT');
    expect(copied).toEqual([GUIDE]);
    expect(okSpy).toHaveBeenCalledWith('Copied', 'Send them to your IT.');
  });

  it('set up: the three values, checked and saved, and the card says it is ready; the add form keeps what was typed', async () => {
    await M.loadOrgSourcesAdmin();
    document.getElementById('qmSrcName').value = 'Compass';
    await press('Set up');
    expect(document.getElementById('qmMsSecret').type).toBe('password');
    type('qmMsClientId', CID); type('qmMsTenantId', TID); type('qmMsSecret', 'the-secret-value');
    await press('Check and save');
    expect(calls.filter((c) => c[0] === 'save')).toEqual([['save', { secret: 'the-secret-value', clientId: CID, tenantId: TID }]]);
    expect(card().querySelector('#qmMsForm')).toBe(null);
    expect(card().textContent).toContain('Ready');
    expect(note().textContent).toBe('Microsoft 365 is ready. Everyone can connect their own account in Settings › Connect, and sign in with Microsoft.');
    expect(document.getElementById('qmSrcName').value).toBe('Compass');
  });

  it('a refused save says Microsoft’s reason in the form, and keeps what was typed', async () => {
    saveAnswer = () => ({ ok: false, error: 'That secret has expired. Make a new one in Microsoft Entra (the app → Certificates & secrets) and paste its Value.' });
    await M.loadOrgSourcesAdmin();
    await press('Set up');
    type('qmMsClientId', CID); type('qmMsTenantId', TID); type('qmMsSecret', 'old-secret');
    await press('Check and save');
    expect(card().querySelector('[role="alert"]').textContent).toBe('That secret has expired. Make a new one in Microsoft Entra (the app → Certificates & secrets) and paste its Value.');
    expect(document.getElementById('qmMsClientId').value).toBe(CID);
    expect(document.getElementById('qmMsTenantId').value).toBe(TID);
    expect(document.getElementById('qmMsSecret').value).toBe('old-secret');
    await press('Cancel');
    expect(card().querySelector('#qmMsForm')).toBe(null);
  });

  it('ready: who and when, how many connected, the secret’s last four; and the ways to look after it', async () => {
    ms = { ...ms, ready: true, app: READY, connected: 3 };
    await M.loadOrgSourcesAdmin();
    const day = new Date('2026-11-08T10:00:00.000Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    expect(card().textContent).toContain(`Set up by <b>Jordan</b> on ${day} · 3 people connected · secret …wxyz`);
    expect(card().querySelector('b')).toBe(null);
    expect(card().textContent).toContain('Ready');
    expect(card().querySelector('.qm-ms__needs')).toBe(null);
    expect(buttons()).toEqual(['Replace secret', 'Check again', 'Change app', 'Copy steps for IT', 'Remove']);
    // Replace secret: the secret alone, and the IDs stay as saved.
    await press('Replace secret');
    expect(document.getElementById('qmMsClientId')).toBe(null);
    type('qmMsSecret', 'a-new-secret');
    await press('Check and replace');
    expect(calls.filter((c) => c[0] === 'save')).toEqual([['save', { secret: 'a-new-secret' }]]);
    expect(note().textContent).toBe('The new secret works. Nobody has to connect again.');
    // Check again: nothing typed, the saved values checked once more.
    await press('Check again');
    expect(calls.filter((c) => c[0] === 'save').pop()).toEqual(['save', {}]);
    expect(note().textContent).toBe('Microsoft accepted the app. Microsoft 365 is ready.');
  });

  it('change the app: the saved IDs to edit, and a warning that everyone connects again', async () => {
    ms = { ...ms, ready: true, app: READY, connected: 2 };
    await M.loadOrgSourcesAdmin();
    await press('Change app');
    expect(document.getElementById('qmMsClientId').value).toBe(CID);
    expect(document.getElementById('qmMsTenantId').value).toBe(TID);
    expect(document.getElementById('qmMsSecret').value).toBe('');
    expect(card().textContent).toContain('A different app or directory signs everyone out of Microsoft 365: the 2 people connected now will connect again.');
  });

  it('needs attention: what Microsoft said, and Replace secret first', async () => {
    ms = { ...ms, ready: false, app: { ...READY, status: 'secret_expired', ready: false }, connected: 4 };
    await M.loadOrgSourcesAdmin();
    expect(card().textContent).toContain('Needs attention');
    expect(card().textContent).toContain('The client secret has expired, so nobody can connect or sign in with Microsoft. Make a new one and replace it.');
    expect(card().querySelector('.qm-btn-connect').textContent).toBe('Replace secret');
  });

  it('remove: asked first, said what it ends, and the card is back to not set up', async () => {
    ms = { ...ms, ready: true, app: READY, connected: 2 };
    await M.loadOrgSourcesAdmin();
    await press('Remove');
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0][0].body).toContain('2 people are signed out of it.');
    expect(calls.filter((c) => c[0] === 'remove')).toHaveLength(1);
    expect(card().textContent).toContain('Not set up');
  });

  it('no card for a member, or when the answer did not come', async () => {
    ms = { ok: true, admin: false, ready: true };
    await M.loadOrgSourcesAdmin();
    expect(card()).toBe(null);
    M._resetOrgSourcesForTests();
    ms = { ok: false, error: 'Only an admin can do that.' };
    await M.loadOrgSourcesAdmin();
    expect(card()).toBe(null);
    expect(box().textContent).toContain('None yet.');
  });

  it('never says QuickMind; QuickMind’s own app asks nothing', async () => {
    for (const state of [{ app: null }, { app: READY, ready: true, connected: 1 }, { app: { ...READY, status: 'app_missing', ready: false } }]) {
      M._resetOrgSourcesForTests();
      document.body.innerHTML = PANEL;
      ms = { ...ms, ...state };
      await M.loadOrgSourcesAdmin();
      expect(card().textContent).not.toMatch(/QuickMind/);
    }
    M._resetOrgSourcesForTests();
    calls = [];
    window.qmBrand = { get: () => ({ enterprise: false }) };
    await M.loadOrgSourcesAdmin();
    expect(calls).toEqual([]);
  });
});

describe('the confirm row for a reply and for OneDrive', () => {
  beforeEach(() => { document.body.innerHTML = ''; });
  const REPLY = { type: 'reply_email', provider: 'microsoft', messageId: 'm1', to: 'Dana Lee <dana@acme.com>', subject: 'Re: SOW v2', body: 'Thursday works.' };

  it('a reply names the person, not "Dana Lee <dana"', () => {
    const row = buildConfirmRow(REPLY, { execute: vi.fn() });
    expect(row.querySelector('.qmac-ctitle').textContent).toBe('Reply to Dana Lee');
    expect(row.querySelector('.qmac-csub').textContent).toBe('Waiting for you · in the thread');
    expect([...row.querySelectorAll('.qmac-cact button')].map((b) => b.textContent)).toEqual(['Review', 'Send']);
  });

  it('only the message can be edited: Outlook sends a reply where the thread says', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true });
    const row = buildConfirmRow(REPLY, { execute });
    document.body.appendChild(row);
    row.querySelector('.qmac-cact button').click();   // Review
    row.querySelector('[data-do="edit"]').click();
    expect([...row.querySelectorAll('[data-f]')].map((i) => i.dataset.f)).toEqual(['body']);
    expect(row.querySelector('.qmac-cdet').textContent).toContain('Dana Lee <dana@acme.com>');
    row.querySelector('[data-f="body"]').value = 'Thursday at 3 works.';
    row.querySelector('[data-do="done"]').click();
    [...row.querySelectorAll('.qmac-cact button')].find((b) => b.textContent === 'Send').click();
    await flush();
    expect(execute).toHaveBeenCalledWith({ ...REPLY, body: 'Thursday at 3 works.' });
    expect(row.querySelector('.qmac-ctitle').textContent).toBe('Replied to Dana Lee');
  });

  it('OneDrive says OneDrive; an email to "Name <address>" names them too; a Teams meeting says so', async () => {
    const execute = vi.fn().mockResolvedValue({ ok: true });
    const save = buildConfirmRow({ type: 'save_to_onedrive', provider: 'microsoft', spec: { type: 'pdf', filename: 'Q3 plan.pdf' } }, { execute });
    expect(save.querySelector('.qmac-ctitle').textContent).toBe('Q3 plan.pdf');
    save.querySelector('.qmac-cact button').click();
    await flush();
    expect(save.querySelector('.qmac-ctitle').textContent).toBe('Saved to OneDrive');
    expect(buildConfirmRow({ type: 'send_email', to: '"Sam Ortiz" <sam@acme.com>, lee@x.io' }, { execute }).querySelector('.qmac-ctitle').textContent).toBe('Email to Sam Ortiz');
    expect(buildConfirmRow({ type: 'send_email', to: 'sam@acme.com' }, { execute }).querySelector('.qmac-ctitle').textContent).toBe('Email to Sam');
    expect(buildConfirmRow({ type: 'send_email', to: '<sam@acme.com>' }, { execute }).querySelector('.qmac-ctitle').textContent).toBe('Email to Sam');
    expect(buildConfirmRow({ type: 'create_calendar_event', provider: 'microsoft', title: 'Budget', online: true }, { execute }).querySelector('.qmac-csub').textContent).toBe('Waiting for you · Teams meeting');
  });
});

describe('the other cards and Settings › Connect', () => {
  it('the strip’s docked card knows a reply, OneDrive, and whose calendar it added to', () => {
    const s = read('src/strip/ipc-handlers.js');
    expect(s).toContain("reply_email:           { icon: '↩',  title: 'Send Reply?' },");
    expect(s).toContain("save_to_onedrive:      { icon: '📁', title: 'Save to OneDrive?' },");
    expect(s).toContain("? 'Added to your Outlook calendar'");
    expect(s).toContain("note.textContent = '✓ ' + actionDoneLabel(a);");
    expect(s).toContain("actionEditBtn.style.display = action.type === 'reply_email' ? 'none' : 'inline-flex';");
  });

  it('the main window’s cards run a type on the one provider that has it', () => {
    const s = read('src/overlay/ipc-handlers.js');
    const fn = s.slice(s.indexOf('function _actionProvider(a) {'), s.indexOf('// Confirm-first email card'));
    expect(fn).toContain("if (a.type === 'save_to_drive') return 'google';");
    expect(fn).toContain("if (a.type === 'save_to_onedrive' || a.type === 'reply_email') return 'microsoft';");
    expect(s).not.toContain("executeAction(action.provider || 'google'");
    expect(s).toContain("if (action.type === 'send_email' || action.type === 'reply_email') card = buildEmailCard(action);");
    expect(s).toContain("} else if (action.type === 'save_to_drive' || action.type === 'save_to_onedrive') {");
    expect(s).toContain(": action.provider === 'microsoft' ? 'Added to your Outlook calendar' : 'Added to your Google Calendar';");
  });

  it('Settings › Connect: Microsoft 365 in a company’s app only, with the account it connected', () => {
    const s = read('src/overlay/settings.js');
    expect(s).toMatch(/microsoft: {3}\{ name: 'Microsoft 365', {3}desc: 'Outlook, Calendar & OneDrive',[^\n]*companyOnly: true,/);
    expect(s).not.toMatch(/microsoft:[^\n]*ready: true/);
    expect(s).toContain('const _intReady = (meta) => !!(meta.ready || (meta.companyOnly && _isCompanyApp()));');
    expect(s).toContain('ready: _intReady(meta),');
    expect(s).toContain("${state === 'connected' && app.account ? ` · ${_mcpEscHtml(app.account)}` : ''}");
    expect(s).toContain("title=\"${_mcpEscHtml(app.reconnectWhy || 'Reconnect to allow everything it needs')}\"");
    // Until the organization's own app is set up there is nothing to connect: said, no button.
    expect(s).toContain("const unset = (a) => a.id === 'microsoft' && a.companyOnly && _msReady === false;");
    expect(s).toContain("available.forEach(a => { html += appRowHTML(a, unset(a) ? 'unset' : 'available'); });");
    expect(s).toContain("'Set it up first in Admin › Data sources › Microsoft 365, with your IT.' : 'Your admin hasn’t set it up for your organization yet.'");
    expect(s).toContain('const r = await window.electronAPI.entMicrosoft?.();');
  });
});
