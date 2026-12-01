import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);

// "Continue with Microsoft" in a company's app (ADR 0043, addendum
// 2026-11-08): "if the username matches who got invited it should work".
// The rules on their own with real signed tokens, then both routes over HTTP
// through the real routes/enterprise.js, the real one-time state and the real
// checks, with Microsoft's token endpoint and keys, the database and the auth
// server stood in for. What it must keep:
//   - only the app's own loopback, only "openid profile email", PKCE and a
//     nonce bound to the one sign-in; a state used once, for its company;
//   - it runs on the COMPANY'S OWN Microsoft app, on its own tenant
//     (companyMicrosoftApp.js, 2026-11-08): no app set up, no Microsoft;
//   - a token is believed only when Microsoft's key signed it, for the
//     company's app, from the company's own tenant, fresh, with this
//     sign-in's nonce; personal accounts and other organizations are refused;
//   - an address signs in only when Microsoft vouches the organization owns
//     it (the sign-in name, an email marked xms_edov): an email claim on its
//     own never does ("nOAuth");
//   - the invitation decides, by the code's own rule, and the session is the
//     one the code would have given.

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const OTHER = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const USER_ID = '99999999-8888-4777-8666-555555555555';
const TID = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const CLIENT = 'app-client-id';
const LOOPBACK = 'http://localhost:43110/oauth-callback';
// The company's own app, as companyMicrosoftApp.readApp hands it to a flow.
const APP = { companyId: CO, clientId: CLIENT, tenantId: TID, secret: 'app-secret', status: 'ok', usable: true };
const OTHER_TID = 'f8cdef31-a31e-4b4a-93e4-5f571e91255a';

const jose = require('jose');
let privateKey, otherKey, keys;
async function signed(claims, { key = privateKey, kid = 'k1', iat, exp = '1h' } = {}) {
  const t = new jose.SignJWT({ aud: CLIENT, iss: `https://login.microsoftonline.com/${TID}/v2.0`, tid: TID, oid: 'oid-1', name: 'Jordan Rivera', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' });
  if (iat) t.setIssuedAt(iat); else t.setIssuedAt();
  return t.setExpirationTime(exp).sign(key);
}

beforeAll(async () => {
  const a = await jose.generateKeyPair('RS256');
  const b = await jose.generateKeyPair('RS256');
  privateKey = a.privateKey; otherKey = b.privateKey;
  const jwk = { ...(await jose.exportJWK(a.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  keys = jose.createLocalJWKSet({ keys: [jwk] });
});

// Whether the company has its own Microsoft app set up (and which).
let msApp = APP;
const setConfigured = (on) => { msApp = on ? APP : null; };

describe('what Microsoft’s answer proves', () => {
  const S = () => require('../microsoftSignIn');

  it('the sign-in name, an email Microsoft marks as its domain owner’s, and verified emails; never a bare email', () => {
    const v = (c) => S().vouchedAddresses(c);
    expect(v({ preferred_username: 'Jordan@MODHS.org' })).toEqual(['jordan@modhs.org']);
    expect(v({ preferred_username: 'jordan@modhs.org', email: 'ceo@gofsco.com' })).toEqual(['jordan@modhs.org']);
    expect(v({ preferred_username: 'jordan@modhs.org', email: 'jordan.rivera@modhs.org', xms_edov: true })).toEqual(['jordan@modhs.org', 'jordan.rivera@modhs.org']);
    expect(v({ preferred_username: 'x', email: 'a@b.co', xms_edov: '1' })).toEqual(['a@b.co']);
    expect(v({ preferred_username: 'x', email: 'a@b.co', xms_edov: false })).toEqual([]);
    expect(v({ preferred_username: 'alice_contoso.com#EXT#@fabrikam.onmicrosoft.com' })).toEqual([]);
    expect(v({ preferred_username: '+1 555 0100', verified_primary_email: ['Lee@x.io'], verified_secondary_email: 'lee2@x.io' })).toEqual(['lee@x.io', 'lee2@x.io']);
  });

  it('a token Microsoft signed, for this app, from its own tenant, fresh, for this sign-in', async () => {
    const ok = await S().readIdToken(await signed({ nonce: 'n1', preferred_username: 'jordan@modhs.org' }), { clientId: CLIENT, tenantId: TID, nonce: 'n1', keys });
    expect(ok).toEqual({ ok: true, tenantId: TID, objectId: 'oid-1', name: 'Jordan Rivera', addresses: ['jordan@modhs.org'] });
    const bad = async (claims, opts = {}, check = {}) => (await S().readIdToken(await signed({ nonce: 'n1', preferred_username: 'jordan@modhs.org', ...claims }, opts), { clientId: CLIENT, tenantId: TID, nonce: 'n1', keys, ...check }));
    expect(await bad({}, { key: otherKey })).toMatchObject({ ok: false, reason: 'microsoft_failed' });                 // another key
    expect(await bad({ aud: 'someone-else' })).toMatchObject({ ok: false, reason: 'microsoft_failed' });               // another app
    expect(await bad({ iss: 'https://login.microsoftonline.com/f8cdef31-a31e-4b4a-93e4-5f571e91255a/v2.0' })).toMatchObject({ ok: false, detail: 'id_token: the issuer is not its tenant' });
    expect(await bad({ nonce: 'n2' })).toMatchObject({ ok: false, detail: 'id_token: not this sign-in (nonce)' });
    expect(await bad({}, {}, { nonce: '' })).toMatchObject({ ok: false, reason: 'microsoft_failed' });
    expect(await bad({}, { exp: Math.floor(Date.now() / 1000) - 3600 })).toMatchObject({ ok: false, reason: 'microsoft_failed' });  // expired
    expect(await bad({}, { iat: Math.floor(Date.now() / 1000) - 3600, exp: '2h' })).toMatchObject({ ok: false, reason: 'microsoft_failed' });  // stale
    expect(await bad({ tid: 'organizations' })).toMatchObject({ ok: false, detail: 'id_token: no tenant' });
    // Another organization's account, even one Microsoft signed properly: the
    // company's app is its own tenant's (and stays so if IT made it multitenant).
    expect(await bad({ tid: OTHER_TID, iss: `https://login.microsoftonline.com/${OTHER_TID}/v2.0` })).toEqual({ ok: false, reason: 'microsoft_other_org', detail: `id_token: tenant ${OTHER_TID}` });
    expect(await bad({}, {}, { tenantId: undefined })).toMatchObject({ ok: false, reason: 'microsoft_other_org' });   // no tenant to hold it to
    // An unsigned token is not believed either.
    const none = new jose.UnsecuredJWT({ aud: CLIENT, iss: `https://login.microsoftonline.com/${TID}/v2.0`, tid: TID, nonce: 'n1' }).setIssuedAt().setExpirationTime('1h').encode();
    expect(await S().readIdToken(none, { clientId: CLIENT, nonce: 'n1', keys })).toMatchObject({ ok: false, reason: 'microsoft_failed' });
  });

  it('a personal Microsoft account is refused', async () => {
    const consumer = '9188040d-6c67-4c5b-b112-36a304b66dad';
    const r = await S().readIdToken(await signed({ nonce: 'n1', tid: consumer, iss: `https://login.microsoftonline.com/${consumer}/v2.0`, preferred_username: 'someone@outlook.com' }), { clientId: CLIENT, tenantId: TID, nonce: 'n1', keys });
    expect(r).toEqual({ ok: false, reason: 'microsoft_personal' });
  });

  it('the first address that may sign in; else the organization’s own refusal before “not invited”', async () => {
    const rule = (m) => async (_c, e) => m[e] || { ok: false, reason: 'not_invited' };
    expect(await S().pickAddress(CO, ['a@x.io', 'b@x.io'], rule({ 'b@x.io': { ok: true, how: 'invite' } }))).toMatchObject({ ok: true, email: 'b@x.io' });
    expect(await S().pickAddress(CO, ['a@x.io', 'b@x.io'], rule({ 'b@x.io': { ok: false, reason: 'seats_full' } }))).toEqual({ ok: false, reason: 'seats_full', email: 'b@x.io' });
    expect(await S().pickAddress(CO, ['a@x.io'], rule({}))).toEqual({ ok: false, reason: 'not_invited', email: 'a@x.io' });
    expect(await S().pickAddress(CO, [], rule({}))).toEqual({ ok: false, reason: 'microsoft_no_address', email: null });
  });
});

// ── The routes ───────────────────────────────────────────────────────────────

const paths = {
  db: require.resolve('../db'),
  logger: require.resolve('../logger'),
  auth: require.resolve('../middleware/authenticate'),
  companies: require.resolve('../companies'),
  companyAuth: require.resolve('../companyAuth'),
  emails: require.resolve('../companyEmails'),
  mailer: require.resolve('../mailer'),
  users: require.resolve('../db/users'),
  rate: require.resolve('../rateLimit'),
  msApp: require.resolve('../companyMicrosoftApp'),
  enterprise: require.resolve('../routes/enterprise'),
};
const saved = {};
const logs = [];
const calls = [];
let eligibility, tokenAnswer, tokenRequests, server, base;
const realFetch = globalThis.fetch;
const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

describe('the sign-in, over HTTP', () => {
  beforeAll(async () => {
    fake(paths.db, { pool: { query: async () => ({ rows: [] }) } });
    const log = (level) => (...a) => logs.push([level, a.join(' ')]);
    fake(paths.logger, { info: log('info'), warn: log('warn'), error: log('error'), debug() {} });
    const authenticate = (_req, _res, next) => next();
    authenticate.allowInactiveLicense = (_req, _res, next) => next();
    fake(paths.auth, authenticate);
    const realCompanies = require('../companies');
    fake(paths.companies, {
      cleanEmail: realCompanies.cleanEmail,
      getBrand: async (id) => (id === CO ? { id: CO, name: 'MODHS', logoHash: null } : id === OTHER ? { id: OTHER, name: 'GOFSCO', logoHash: null } : null),
      signInEligibility: async (companyId, email) => { calls.push(['eligibility', companyId, email]); return eligibility(companyId, email); },
      joinOnSignIn: async (companyId, userId, email) => { calls.push(['join', companyId, userId, email]); return { joined: true, role: 'member' }; },
    });
    fake(paths.companyAuth, {
      adminReady: () => true,
      ensureAuthUser: async (email) => { calls.push(['ensureAuthUser', email]); return { created: true }; },
      sessionForEmail: async (email) => { calls.push(['sessionForEmail', email]); return { access_token: 'AT', refresh_token: 'RT', expires_in: 3600, expires_at: 2000000000, user: { id: 'auth-1', email, user_metadata: {} } }; },
    });
    fake(paths.emails, { inviteEmail: () => ({}), codeEmail: () => ({}) });
    fake(paths.mailer, { sendMail: async () => ({ ok: true }) });
    fake(paths.users, { upsertUser: async (sub, email, name) => { calls.push(['upsertUser', sub, email, name]); return USER_ID; } });
    fake(paths.rate, { hit: async () => ({ ok: true }) });
    // The company's own Microsoft app: the real module, its rows stood in for.
    const realApp = require('../companyMicrosoftApp');
    fake(paths.msApp, {
      ...realApp,
      readApp: async (id) => (msApp && id === CO ? msApp : null),
      ready: async (id) => !!(msApp && msApp.usable && id === CO),
      markStatus: async (companyId, status) => { calls.push(['markStatus', companyId, status]); return true; },
    });
    saved[paths.enterprise] = require.cache[paths.enterprise];
    delete require.cache[paths.enterprise];
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/enterprise', require('../routes/enterprise'));
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}`;
    require('../microsoftSignIn')._setKeysForTests(keys);
    // Microsoft's token endpoint; everything else (this test's own calls) as is.
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).startsWith('https://login.microsoftonline.com/')) {
        const form = Object.fromEntries(new URLSearchParams(String(opts.body)));
        tokenRequests.push({ url: String(url), form });
        const [status, json] = await tokenAnswer(form);
        return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
      }
      return realFetch(url, opts);
    };
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    require('../microsoftSignIn')._setKeysForTests(null);
    await new Promise((r) => server.close(r));
    for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
  });

  let claims;
  beforeEach(() => {
    setConfigured(true);
    calls.length = 0; logs.length = 0;
    tokenRequests = [];
    claims = { preferred_username: 'jordan@modhs.org' };
    eligibility = (_c, e) => (e === 'jordan@modhs.org' ? { ok: true, how: 'invite', role: 'member' } : { ok: false, reason: 'not_invited' });
    // Signs whatever the sign-in asked for: its nonce, from its own page.
    tokenAnswer = async (form) => [200, { id_token: await signed({ ...claims, nonce: nonceFor(form) }), access_token: 'graph-at', token_type: 'Bearer' }];
  });

  const nonces = new Map();     // state → the nonce its page carried
  const verifierOk = new Map(); // state → its code challenge
  const nonceFor = () => [...nonces.values()].pop();
  async function call(method, p, body) {
    const r = await fetch(base + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }
  async function start(extra = {}) {
    const r = await call('POST', '/api/enterprise/sign-in/microsoft/start', { companyId: CO, redirectUri: LOOPBACK, ...extra });
    if (r.status === 200) {
      const u = new URL(r.body.url);
      nonces.set(r.body.state, u.searchParams.get('nonce'));
      verifierOk.set(r.body.state, u.searchParams.get('code_challenge'));
    }
    return r;
  }
  const complete = (state, extra = {}) => call('POST', '/api/enterprise/sign-in/microsoft/complete', { companyId: CO, state, code: 'the-code', ...extra });

  it('the sign-in screen is told whether to offer it', async () => {
    expect((await call('GET', `/api/enterprise/companies/${CO}/brand`)).body).toEqual({ id: CO, name: 'MODHS', logoHash: null, microsoftSignIn: true });
    setConfigured(false);
    expect((await call('GET', `/api/enterprise/companies/${CO}/brand`)).body.microsoftSignIn).toBe(false);
  });

  it('start: Microsoft’s page for who they are and nothing more, on the company’s own app and tenant, back to the app’s loopback', async () => {
    const r = await start({ loginHint: ' Jordan@modhs.org ' });
    expect(r.status).toBe(200);
    expect(r.body.state).toMatch(/^[0-9a-f]{48}$/);
    const u = new URL(r.body.url);
    expect(`${u.origin}${u.pathname}`).toBe(`https://login.microsoftonline.com/${TID}/oauth2/v2.0/authorize`);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: CLIENT, response_type: 'code', response_mode: 'query', redirect_uri: LOOPBACK, scope: 'openid profile email',
      state: r.body.state, code_challenge_method: 'S256', prompt: 'select_account', login_hint: 'jordan@modhs.org',
    });
    expect(u.searchParams.get('nonce')).toMatch(/^[0-9a-f]{32}$/);
    expect(u.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.toString()).not.toContain('app-secret');
    expect(new URL((await start({ loginHint: 'not an address' })).body.url).searchParams.has('login_hint')).toBe(false);
  });

  it('start refuses what it cannot finish: no Microsoft app, another redirect, no such company', async () => {
    // (127.0.0.1 too: the company's IT registers only localhost, which Microsoft's form takes)
    for (const redirectUri of ['https://evil.example/cb', 'quickmind://oauth-callback', 'http://127.0.0.1:9999/oauth-callback', 'http://127.0.0.1:43110/oauth-callback', '']) {
      expect((await start({ redirectUri })).body.code).toBe('bad_redirect');
    }
    expect((await start({ companyId: '11111111-1111-4111-8111-111111111111' })).status).toBe(404);
    expect((await start({ companyId: OTHER })).body.code).toBe('microsoft_not_configured');   // GOFSCO has no app
    setConfigured(false);
    expect(await start()).toEqual({ status: 503, body: { error: 'Signing in with Microsoft isn’t set up for your organization yet. Use the emailed code.', code: 'microsoft_not_configured' } });
    msApp = { ...APP, status: 'secret_expired', usable: false };
    expect((await start()).body.code).toBe('microsoft_not_configured');
  });

  it('the invited work account signs in: the code’s rule, then the session the code would have given', async () => {
    const s = (await start()).body.state;
    const r = await complete(s);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      access_token: 'AT', refresh_token: 'RT', expires_in: 3600, expires_at: 2000000000,
      user: { email: 'jordan@modhs.org', name: 'Jordan Rivera' },
      company: { id: CO, name: 'MODHS', logoHash: null }, role: 'member', firstTime: true,
    });
    expect(calls).toEqual([
      ['eligibility', CO, 'jordan@modhs.org'],
      ['ensureAuthUser', 'jordan@modhs.org'],
      ['sessionForEmail', 'jordan@modhs.org'],
      ['upsertUser', 'auth-1', 'jordan@modhs.org', 'Jordan Rivera'],
      ['join', CO, USER_ID, 'jordan@modhs.org'],
    ]);
    // The code went back with this sign-in's PKCE verifier, to the loopback it named, as the app.
    const t = tokenRequests[0];
    expect(t.url).toBe(`https://login.microsoftonline.com/${TID}/oauth2/v2.0/token`);
    expect(t.form).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', redirect_uri: LOOPBACK, client_id: CLIENT, client_secret: 'app-secret', scope: 'openid profile email' });
    expect(crypto.createHash('sha256').update(t.form.code_verifier).digest('base64url')).toBe(verifierOk.get(s));
    expect(logs.some(([l, m]) => l === 'info' && m === `enterprise sign-in (Microsoft): joined member of ${CO}`)).toBe(true);
  });

  it('a state is used once, and only for the company it was made for', async () => {
    const s = (await start()).body.state;
    expect((await complete(s)).status).toBe(200);
    expect((await complete(s)).body.code).toBe('microsoft_expired');
    const s2 = (await start()).body.state;
    expect((await complete(s2, { companyId: OTHER })).body.code).toBe('microsoft_expired');
    for (const bad of ['x', 'a'.repeat(48), undefined]) expect((await complete(bad)).body.code).toBe('microsoft_expired');
    expect(tokenRequests).toHaveLength(1);
  });

  it('nOAuth: an email claim matching the invitation signs nobody in unless Microsoft vouches for it', async () => {
    eligibility = (_c, e) => (e === 'ceo@modhs.org' ? { ok: true, how: 'invite', role: 'admin' } : { ok: false, reason: 'not_invited' });
    claims = { preferred_username: 'mallory@evil.onmicrosoft.com', email: 'ceo@modhs.org' };
    let r = await complete((await start()).body.state);
    expect(r).toEqual({ status: 403, body: { error: 'mallory@evil.onmicrosoft.com isn’t invited. Use the email your invitation went to, or ask your admin to invite mallory@evil.onmicrosoft.com.', code: 'not_invited', email: 'mallory@evil.onmicrosoft.com' } });
    expect(calls.map((c) => c[0])).toEqual(['eligibility']);
    // The same email, marked as its domain owner's by the tenant: that is the person.
    calls.length = 0;
    claims = { preferred_username: 'jordan@modhs.onmicrosoft.com', email: 'ceo@modhs.org', xms_edov: true };
    r = await complete((await start()).body.state);
    expect(r.status).toBe(200);
    expect(calls.filter((c) => c[0] === 'sessionForEmail')).toEqual([['sessionForEmail', 'ceo@modhs.org']]);
  });

  it('a personal account, a token not for this sign-in, a refused code: each said, nobody signed in', async () => {
    const consumer = '9188040d-6c67-4c5b-b112-36a304b66dad';
    claims = { preferred_username: 'jordan@outlook.com', tid: consumer, iss: `https://login.microsoftonline.com/${consumer}/v2.0` };
    expect((await complete((await start()).body.state)).body.code).toBe('microsoft_personal');
    claims = { preferred_username: 'jordan@modhs.org' };
    tokenAnswer = async () => [200, { id_token: await signed({ ...claims, nonce: 'someone-elses' }) }];
    expect((await complete((await start()).body.state)).body.code).toBe('microsoft_failed');
    tokenAnswer = async (form) => [200, { id_token: await signed({ ...claims, nonce: nonceFor(form) }, { key: otherKey }) }];
    expect((await complete((await start()).body.state)).body.code).toBe('microsoft_failed');
    tokenAnswer = async () => [400, { error: 'invalid_grant', error_description: 'AADSTS54005: OAuth2 Authorization code was already redeemed.\r\nTrace ID: x' }];
    const r = await complete((await start()).body.state);
    expect(r).toEqual({ status: 502, body: { error: 'Microsoft didn’t finish the sign-in. Try again, or use the emailed code.', code: 'microsoft_failed' } });
    expect(logs.some(([l, m]) => l === 'warn' && /token endpoint 400 invalid_grant AADSTS54005/.test(m) && !/Trace ID/.test(m))).toBe(true);
    expect(calls.filter((c) => c[0] === 'sessionForEmail')).toEqual([]);
  });

  it('an account of another organization: refused, even when Microsoft signed it', async () => {
    claims = { preferred_username: 'jordan@modhs.org', tid: OTHER_TID, iss: `https://login.microsoftonline.com/${OTHER_TID}/v2.0` };
    const r = await complete((await start()).body.state);
    expect(r).toEqual({ status: 403, body: { error: 'That Microsoft account belongs to another organization. Sign in with your work account, or use the emailed code.', code: 'microsoft_other_org' } });
    expect(calls.filter((c) => c[0] === 'eligibility' || c[0] === 'sessionForEmail')).toEqual([]);
  });

  it('a secret Microsoft refuses is the app’s: its admins’ card says so, and nobody is signed in', async () => {
    for (const [aadsts, status] of [['AADSTS7000222', 'secret_expired'], ['AADSTS7000215', 'secret_rejected']]) {
      calls.length = 0;
      tokenAnswer = async () => [401, { error: 'invalid_client', error_description: `${aadsts}: The provided client secret keys for app '${CLIENT}' are expired.` }];
      expect((await complete((await start()).body.state)).body.code).toBe('microsoft_failed');
      expect(calls).toEqual([['markStatus', CO, status]]);
    }
  });

  it('the app changed between the click and the answer: start again', async () => {
    const s = (await start()).body.state;
    msApp = { ...APP, clientId: 'a-new-app' };
    expect((await complete(s)).body.code).toBe('microsoft_not_configured');
    expect(tokenRequests).toHaveLength(0);
  });

  it('the organization’s own answer: another organization, every seat taken, a paused license', async () => {
    for (const reason of ['other_company', 'seats_full', 'license_paused']) {
      eligibility = () => ({ ok: false, reason });
      const r = await complete((await start()).body.state);
      expect(r.body.code).toBe(reason);
      expect(r.body.error).not.toMatch(/QuickMind/);
    }
    expect(calls.filter((c) => c[0] === 'sessionForEmail')).toEqual([]);
  });

  it('no address Microsoft vouches for: the code instead', async () => {
    claims = { preferred_username: 'alice_x.com#EXT#@fabrikam.onmicrosoft.com', email: 'alice@x.com' };
    expect((await complete((await start()).body.state)).body).toEqual({ error: 'Your Microsoft account didn’t say which email address is yours. Sign in with the emailed code instead.', code: 'microsoft_no_address' });
  });

  it('no sentence names QuickMind', async () => {
    const src = require('node:fs').readFileSync(require.resolve('../routes/enterprise'), 'utf8');
    const block = src.slice(src.indexOf('const MS_SIGN_IN_REFUSALS'), src.indexOf("router.post('/sign-in/microsoft/start'"));
    expect(block).not.toMatch(/QuickMind/i);
  });
});
