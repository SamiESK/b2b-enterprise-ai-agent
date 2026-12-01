import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A company's own Microsoft app (ADR 0043, addendum 2026-11-08). The owner:
// "when someone signs in with it, i dont want "QuickMind" be seen", then
// "build B, their IT will register it." So there is no shared app: each
// company's IT registers one in its own Microsoft Entra, an admin pastes its
// three values, and every Microsoft flow for that company runs on it, on its
// own tenant. These are the rules on their own; the storage runs on a real
// Postgres in company-microsoft-app-db.test.js.

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const M = require('../companyMicrosoftApp');

const CID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const TID = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const SECRET = 'Abc8Q~' + 'x'.repeat(34);

let savedKey;
beforeAll(() => { savedKey = process.env.INTEGRATION_ENCRYPTION_KEY; process.env.INTEGRATION_ENCRYPTION_KEY = 'ab'.repeat(32); });
afterAll(() => { if (savedKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY; else process.env.INTEGRATION_ENCRYPTION_KEY = savedKey; });

/** Microsoft's token endpoint, answering `status` / `json`, recording each request. */
function fakeMicrosoft(status, json, seen = []) {
  return async (url, opts = {}) => {
    seen.push({ url: String(url), form: Object.fromEntries(new URLSearchParams(String(opts.body))) });
    return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
  };
}

describe('checking the three values with Microsoft', () => {
  it('asks its own tenant for an app-only token, and keeps nothing from the answer', async () => {
    const seen = [];
    const r = await M.checkWithMicrosoft({ clientId: CID, tenantId: TID, secret: SECRET }, { fetchImpl: fakeMicrosoft(200, { access_token: 'app-only', token_type: 'Bearer' }, seen) });
    expect(r).toEqual({ ok: true });
    expect(seen).toEqual([{
      url: `https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`,
      form: { grant_type: 'client_credentials', client_id: CID, client_secret: SECRET, scope: 'https://graph.microsoft.com/.default' },
    }]);
  });

  it('says what is wrong, in the words an admin acts on', async () => {
    const answer = (aadsts, status = 401, error = 'invalid_client') => M.checkWithMicrosoft({ clientId: CID, tenantId: TID, secret: SECRET },
      { fetchImpl: fakeMicrosoft(status, { error, error_description: `${aadsts}: the words.\r\nTrace ID: x\r\nCorrelation ID: y` }) });
    expect(await answer('AADSTS7000215')).toEqual({ ok: false, code: 'secret_rejected', aadsts: 'AADSTS7000215' });
    expect(await answer('AADSTS7000222')).toEqual({ ok: false, code: 'secret_expired', aadsts: 'AADSTS7000222' });
    expect(await answer('AADSTS700016', 400, 'unauthorized_client')).toEqual({ ok: false, code: 'app_missing', aadsts: 'AADSTS700016' });
    expect(await answer('AADSTS90002', 400, 'invalid_request')).toEqual({ ok: false, code: 'tenant_missing', aadsts: 'AADSTS90002' });
    expect(await answer('AADSTS900023', 400, 'invalid_request')).toEqual({ ok: false, code: 'tenant_missing', aadsts: 'AADSTS900023' });
    expect(await answer('AADSTS50001', 400, 'invalid_resource')).toEqual({ ok: false, code: 'check_failed', aadsts: 'AADSTS50001' });
    // Microsoft down, busy or unreachable: try again, not "wrong".
    expect(await answer('AADSTS90033', 503)).toEqual({ ok: false, code: 'check_unavailable', aadsts: '' });
    expect(await M.checkWithMicrosoft({ clientId: CID, tenantId: TID, secret: SECRET }, { fetchImpl: async () => { throw new Error('ENOTFOUND'); } }))
      .toEqual({ ok: false, code: 'check_unavailable', aadsts: '' });
  });

  it('a refusal about the app is told apart from one about a person', () => {
    expect(M.appStatusOf('invalid_client AADSTS7000222: The provided client secret keys are expired.')).toBe('secret_expired');
    expect(M.appStatusOf('Token exchange failed (401): {"error":"invalid_client","error_description":"AADSTS7000215: Invalid client secret provided."}')).toBe('secret_rejected');
    // A person's own expired or revoked sign-in is theirs to fix: not the app's.
    for (const t of ['invalid_grant AADSTS70008: The refresh token has expired', 'invalid_grant AADSTS50173: password changed', 'AADSTS700082', '', null]) {
      expect(M.appStatusOf(t), String(t)).toBe(null);
    }
  });
});

describe('the endpoints a flow runs on', () => {
  it('the company’s own tenant, client and secret; the scopes, PKCE and refresh rules as before', () => {
    const cfg = M.providerFor({ clientId: CID, tenantId: TID, secret: SECRET });
    expect(cfg.authUrl).toBe(`https://login.microsoftonline.com/${TID}/oauth2/v2.0/authorize`);
    expect(cfg.tokenUrl).toBe(`https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`);
    expect([cfg.clientId(), cfg.clientSecret()]).toEqual([CID, SECRET]);
    expect(cfg).toMatchObject({ pkce: true, refreshScope: true, accountFromIdToken: true, extras: { prompt: 'select_account' } });
    expect(M.REDIRECT_URI).toBe('http://localhost:43110/oauth-callback');
  });

  it('a member is told what to do: no company, nothing set up, or set up but refused', async () => {
    const db = (rows) => ({ query: async () => ({ rows }) });
    expect(await M.forRequest({}, { db: db([]) })).toMatchObject({ ok: false, status: 409, code: 'microsoft_company_only' });
    const member = { company: { id: CID, role: 'member' } };
    const admin = { company: { id: CID, role: 'admin' } };
    expect(await M.forRequest(member, { db: db([]) })).toEqual({ ok: false, status: 409, code: 'microsoft_not_set_up', error: 'Your organization hasn’t set up Microsoft 365 yet. Ask your admin.' });
    expect((await M.forRequest(admin, { db: db([]) })).error).toBe('Set up Microsoft 365 first: Admin › Data sources › Microsoft 365.');
    const crypto = require('../integrations/crypto');
    const row = (status) => [{ company_id: CID, client_id: CID, tenant_id: TID, secret_enc: crypto.encrypt(SECRET), status }];
    expect(await M.forRequest(member, { db: db(row('secret_expired')) })).toMatchObject({ ok: false, code: 'microsoft_needs_admin', error: 'Microsoft 365 needs attention from your admin. Ask them to check it in Admin › Data sources.' });
    const ok = await M.forRequest(member, { db: db(row('ok')) });
    expect(ok.ok).toBe(true);
    expect(ok.app).toEqual({ companyId: CID, clientId: CID, tenantId: TID, secret: SECRET, status: 'ok', usable: true });
    expect(ok.cfg.tokenUrl).toBe(`https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`);
  });
});

describe('saving: what is refused before Microsoft is asked', () => {
  const nobody = { query: async () => ({ rows: [] }) };
  const never = async () => { throw new Error('Microsoft must not be asked'); };
  const refusal = async (input) => {
    try { await M.saveApp(CID, input, { db: nobody, check: never }); return null; } catch (e) { return [e.status, e.code, e.message]; }
  };

  it('two IDs as Entra shows them, and a secret’s Value (never its ID)', async () => {
    expect(await refusal({ clientId: 'my app', tenantId: TID, secret: SECRET })).toEqual([400, 'client_id_malformed', M.MESSAGES.client_id_malformed]);
    expect(await refusal({ clientId: CID, tenantId: 'modhs.onmicrosoft.com', secret: SECRET })).toEqual([400, 'tenant_id_malformed', M.MESSAGES.tenant_id_malformed]);
    expect(await refusal({ clientId: CID, tenantId: TID, secret: '' })).toEqual([400, 'secret_missing', M.MESSAGES.secret_missing]);
    // The Secret ID sits beside the Value in Entra: a GUID is that wrong copy.
    expect(await refusal({ clientId: CID, tenantId: TID, secret: 'e1d2c3b4-a5f6-4789-8abc-def012345678' })).toEqual([400, 'secret_malformed', M.MESSAGES.secret_malformed]);
    expect(await refusal({ clientId: CID, tenantId: TID, secret: 'short' })).toEqual([400, 'secret_malformed', M.MESSAGES.secret_malformed]);
    expect(await refusal({ clientId: CID, tenantId: TID, secret: 'has a space in it, so it was not copied whole' })).toEqual([400, 'secret_malformed', M.MESSAGES.secret_malformed]);
    expect(await M.saveApp('not-a-company', {}, { db: nobody, check: never }).catch((e) => e.code)).toBe('not_found');
  });

  it('Microsoft’s refusal comes back in its own words, and nothing is saved', async () => {
    const writes = [];
    const db = { query: async (sql) => { if (/INSERT|UPDATE|DELETE/.test(sql)) writes.push(sql); return { rows: [] }; } };
    for (const code of ['secret_rejected', 'secret_expired', 'app_missing', 'tenant_missing', 'check_unavailable']) {
      const e = await M.saveApp(CID, { clientId: CID, tenantId: TID, secret: SECRET }, { db, check: async () => ({ ok: false, code, aadsts: '' }) }).catch((x) => x);
      expect([e.status, e.code, e.message]).toEqual([code === 'check_unavailable' ? 503 : 400, code, M.MESSAGES[code]]);
    }
    const e = await M.saveApp(CID, { clientId: CID, tenantId: TID, secret: SECRET }, { db, check: async () => ({ ok: false, code: 'check_failed', aadsts: 'AADSTS50001' }) }).catch((x) => x);
    expect(e.message).toBe('Microsoft refused it (AADSTS50001). Check the three values and try again.');
    expect(writes).toEqual([]);
  });
});

describe('the steps for the company’s IT', () => {
  const guide = M.itGuide({ companyName: 'MODHS' });

  it('everything IT types, exactly: single tenant, the redirect, every permission, the grant', () => {
    expect(guide).toMatch(/^Microsoft 365 for MODHS's AI app: setup for IT\n/);
    expect(guide).toContain('Accounts in this organizational directory only (Single tenant)');
    expect(guide).toContain('Redirect URI: platform Web, http://localhost:43110/oauth-callback');
    expect(guide).toContain('openid, profile, email, offline_access, User.Read, Mail.Read, Mail.Send, Calendars.ReadWrite, Files.ReadWrite, Files.Read.All, People.Read');
    expect(guide).toContain('Grant admin consent');
    expect(guide).toContain('Copy the Value column right away (it is shown once). Not the Secret ID.');
    expect(guide).toContain('Admin › Data sources › Microsoft 365');
    expect(guide).toContain('"MODHS AI Assistant"');
    expect(M.PERMISSIONS).toEqual(['openid', 'profile', 'email', 'offline_access', ...require('../integrations/config').MICROSOFT_GRAPH_PERMISSIONS]);
  });

  it('names the company, never the vendor; and so does every sentence an admin or member reads', () => {
    expect(guide).not.toMatch(/quick\s?mind|tryquickmind/i);
    expect(M.itGuide({ companyName: '' })).toMatch(/your organization/);
    for (const m of Object.values(M.MESSAGES)) expect(typeof m === 'function' ? m('AADSTS1') : m).not.toMatch(/quick\s?mind/i);
    const src = readFileSync(path.join(SERVER, 'companyMicrosoftApp.js'), 'utf8');
    const said = [...src.matchAll(/error: (?:admin\s*\?\s*)?'([^']+)'(?:\s*:\s*'([^']+)')?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean);
    expect(said.length).toBeGreaterThan(4);
    for (const t of said) expect(t).not.toMatch(/quick\s?mind/i);
  });
});

describe('wiring: no shared app anywhere', () => {
  const read = (f) => readFileSync(path.join(SERVER, f), 'utf8');

  it('nothing reads a Microsoft client, secret or tenant from the environment', () => {
    for (const f of ['integrations/config.js', 'microsoftSignIn.js', 'routes/enterprise.js', 'routes/integrations.js', 'integrations/dataFetchers.js', 'companyMicrosoftApp.js']) {
      expect(read(f), f).not.toMatch(/process\.env\.MICROSOFT_/);
    }
  });

  it('connect, finish, renewal and sign-in all take the company’s app', () => {
    const integ = read('routes/integrations.js');
    expect(integ).toMatch(/if \(cfg\.companyApp\) \{\s*const r = await companyMicrosoftApp\.forRequest\(req\);/);
    expect(integ).toContain('if (msApp && redirectUri !== companyMicrosoftApp.REDIRECT_URI)');
    expect(integ).toContain("extraMeta = { app: { clientId: r.app.clientId, tenantId: r.app.tenantId } };");
    expect(integ).toContain('!msBound(r)');
    const df = read('integrations/dataFetchers.js');
    expect(df).toContain("if (!msApp || !msApp.usable || !bound || bound.clientId !== msApp.clientId || bound.tenantId !== msApp.tenantId) return null;");
    expect(df).toContain("cfg = require('../companyMicrosoftApp').providerFor(msApp);");
    const ent = read('routes/enterprise.js');
    expect(ent).toContain('microsoftSignIn.authorizeUrl({ app, state,');
    expect(ent).toContain('readIdToken(ex.idToken, { clientId: app.clientId, tenantId: app.tenantId, nonce: entry.nonce })');
    expect(ent).toContain("res.json({ ...b, microsoftSignIn: companyAuth.adminReady() && await companyMicrosoftApp.ready(b.id) });");
  });

  it('the admin routes: members read, admins save and remove, saves are capped, the audit names no value', () => {
    const ent = read('routes/enterprise.js');
    expect(ent).toContain("router.get('/microsoft', authenticate, requireMember, async (req, res) => {");
    expect(ent).toContain("router.put('/microsoft', authenticate, requireAdmin, async (req, res) => {");
    expect(ent).toContain("router.delete('/microsoft', authenticate, requireAdmin, async (req, res) => {");
    expect(ent).toContain("if (await limited(res, 'ent-ms-app', req.company.id, 10, 10 * 60)) return;");
    const put = ent.slice(ent.indexOf("router.put('/microsoft'"), ent.indexOf("router.delete('/microsoft'"));
    expect(put).not.toMatch(/meta:/);   // no client ID, tenant or secret in the Admin changes list
    // A member sees only whether there is anything to connect.
    expect(ent).toContain("if (!admin) return res.json({ admin: false, ready: await companyMicrosoftApp.ready(req.company.id) });");
    // The admin-consent flow is gone with the shared app.
    expect(ent).not.toMatch(/admin-consent|microsoft\/approve|microsoftConsent/);
  });
});
