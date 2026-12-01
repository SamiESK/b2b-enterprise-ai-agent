import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ADR 0037, the server's pure parts and its wiring: who a request may come
// from (companyGate), what a company's people receive by mail
// (companyEmails, mailer.fromWithName), how they sign in by code
// (companyAuth), the prompt they get (companyPrompt) and the plan
// (config.getPlan('enterprise')). The SQL is exercised against a real
// database in enterprise-db.test.js.

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(path.join(SERVER, p), 'utf8');

const COMPANY = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const OTHER = '11111111-1111-4111-8111-111111111111';
const lic = (over = {}) => ({ status: 'active', seats: 5, starts_at: '2026-01-01T00:00:00Z', ends_at: null, ...over });
const member = (over = {}) => ({ companyId: COMPANY, role: 'member', userId: 'u1', name: 'Acme', license: lic(), ...over });

describe('companyGate.gate: a database that cannot answer', () => {
  // QuickMind's own apps (no x-company-id) go on as they did before companies
  // existed; their quota and plan reads still refuse what they cannot verify.
  // A company's own app is refused: its license is unverifiable.
  function load(query) {
    const dbPath = require.resolve('../db');
    const gatePath = require.resolve('../companyGate');
    const saved = require.cache[dbPath];
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: { query } } };
    delete require.cache[gatePath];
    const G = require('../companyGate');
    return { G, restore() { if (saved) require.cache[dbPath] = saved; else delete require.cache[dbPath]; delete require.cache[gatePath]; } };
  }
  const reqWith = (headers = {}) => ({ get: (h) => headers[h.toLowerCase()] });
  const resStub = () => { const r = { code: 0, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
  const down = async () => { throw new Error('connection terminated'); };

  it('lets a request from QuickMind\'s own apps through, as a person in no company', async () => {
    const { G, restore } = load(down);
    try {
      const req = reqWith(), res = resStub();
      expect(await G.gate(req, res, { sub: 'sub-1' })).toBe(true);
      expect(res.code).toBe(0);
      expect(req.company).toBeUndefined();
    } finally { restore(); }
  });

  it('refuses a request from a company\'s own app (503 license_unverified)', async () => {
    const { G, restore } = load(down);
    try {
      const res = resStub();
      expect(await G.gate(reqWith({ 'x-company-id': '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c' }), res, { sub: 'sub-1' })).toBe(false);
      expect(res.code).toBe(503);
      expect(res.body.code).toBe('license_unverified');
    } finally { restore(); }
  });
});

describe('companyGate.verdict: who may use the app now', () => {
  const { verdict, appCompanyIdOf } = require('../companyGate');

  it('someone in no company, from the ordinary app, passes', () => {
    expect(verdict({ member: null, appCompanyId: null })).toEqual({ ok: true, member: null });
  });

  it("a company's app refuses anyone who is not its member", () => {
    expect(verdict({ member: null, appCompanyId: COMPANY }).body.code).toBe('not_a_member');
    expect(verdict({ member: member(), appCompanyId: OTHER }).body.code).toBe('not_a_member');
    expect(verdict({ member: member(), appCompanyId: COMPANY }).ok).toBe(true);
  });

  it('a member whose license is not active is refused, everywhere but the routes that say so', () => {
    const paused = member({ license: lic({ status: 'paused' }) });
    const v = verdict({ member: paused, appCompanyId: null });
    expect(v).toMatchObject({ ok: false, status: 403, body: { code: 'license_inactive', reason: 'license_paused' } });
    expect(v.body.error).not.toMatch(/quick\s?mind/i);
    const allowed = verdict({ member: paused, appCompanyId: COMPANY, allowInactive: true });
    expect(allowed.ok).toBe(true);
    expect(allowed.member).toMatchObject({ licenseOk: false, licenseReason: 'license_paused' });
    expect(verdict({ member: member({ license: lic({ ends_at: '2020-01-01T00:00:00Z' }) }) }).body.reason).toBe('license_ended');
  });

  it('reads x-company-id only when it is a company id', () => {
    const req = (v) => ({ get: (h) => (h === 'x-company-id' ? v : undefined) });
    expect(appCompanyIdOf(req(COMPANY.toUpperCase()))).toBe(COMPANY);
    expect(appCompanyIdOf(req('acme'))).toBe(null);
    expect(appCompanyIdOf(req(undefined))).toBe(null);
  });
});

describe('authenticate runs the company gate after the token, on both paths', () => {
  const a = src('middleware/authenticate.js');
  it('cached and fresh verdicts both pass through it, after the two-step gate', () => {
    const calls = a.match(/if \(!\(await companyGate\.gate\(req, res, \w+\)\)\) return;/g) || [];
    expect(calls).toHaveLength(2);
    expect(a.indexOf('companyGate.gate(req, res, cachedUser)')).toBeGreaterThan(a.indexOf('_mfaGate(req, res, cachedUser)'));
    expect(a.indexOf('companyGate.gate(req, res, verdict)')).toBeGreaterThan(a.indexOf('_mfaGate(req, res, verdict)'));
  });
  it('a route opts in to answering a stopped license explicitly', () => {
    expect(a).toMatch(/authenticate\.allowInactiveLicense = function/);
    expect(src('routes/enterprise.js')).toMatch(/router\.get\('\/me', authenticate\.allowInactiveLicense, authenticate,/);
  });
});

describe("a company's mail", () => {
  const { inviteEmail, codeEmail } = require('../companyEmails');
  const company = { id: COMPANY, name: 'Acme', logoHash: 'abc123', downloadUrl: 'https://drive.google.com/acme' };
  const NO_BRAND = /quick\s?mind|tryquickmind/i;

  it('the invitation is in the company\'s name and never says QuickMind', () => {
    const admin = inviteEmail({ company, to: 'jordan@acme.com', role: 'admin', apiBase: 'https://api.example.com' });
    expect(admin.subject).toBe("You're an admin of Acme");
    expect(admin.fromName).toBe('Acme');
    const member = inviteEmail({ company, to: 'sam@acme.com', role: 'member', inviterName: 'Jordan Lee' });
    expect(member.subject).toBe('Jordan Lee invited you to Acme');
    for (const m of [admin, member]) {
      expect(m.text).toContain('sign in with ' + m.to);
      expect(m.text).toContain('https://drive.google.com/acme');
      expect(m.html).toContain('href="https://drive.google.com/acme"');
      expect(m.subject + m.text + m.html.replace(/https:\/\/api\.example\.com[^"]*/g, '')).not.toMatch(NO_BRAND);
    }
    expect(admin.html).toContain('https://api.example.com/api/enterprise/companies/' + COMPANY + '/logo?v=abc123');
  });

  it('without a download link it says to install the app the organization gave', () => {
    const m = inviteEmail({ company: { ...company, downloadUrl: null }, to: 'sam@acme.com', role: 'member' });
    expect(m.text).toMatch(/Install the app your organization gave you/);
    expect(m.html).not.toMatch(/Download the app/);
  });

  it('a name with markup is escaped in the HTML', () => {
    const m = inviteEmail({ company: { ...company, name: 'A<script>&' }, to: 'x@a.com', role: 'member' });
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('A&lt;script&gt;&amp;');
  });

  it('the code', () => {
    const m = codeEmail({ company, to: 'sam@acme.com', code: '042917' });
    expect(m.subject).toBe('042917 is your Acme sign-in code');
    expect(m.text).toContain('042917');
    expect(m.subject + m.text + m.html).not.toMatch(NO_BRAND);
  });
});

describe('mailer.fromWithName: the company\'s name on the sender, safely', () => {
  let prev;
  beforeEach(() => { prev = process.env.ENTERPRISE_MAIL_FROM; });
  afterEach(() => { if (prev === undefined) delete process.env.ENTERPRISE_MAIL_FROM; else process.env.ENTERPRISE_MAIL_FROM = prev; });

  it('keeps the address and replaces the name', () => {
    delete process.env.ENTERPRISE_MAIL_FROM;
    const { fromWithName } = require('../mailer');
    expect(fromWithName('Acme')).toMatch(/^"Acme" <[^<>\s]+@[^<>\s]+>$/);
  });

  it('a neutral sending address is used when set', () => {
    process.env.ENTERPRISE_MAIL_FROM = 'Notifications <noreply@mail.example.net>';
    const { fromWithName } = require('../mailer');
    expect(fromWithName('Acme')).toBe('"Acme" <noreply@mail.example.net>');
  });

  it('a name cannot break out of the header', () => {
    const { fromWithName } = require('../mailer');
    const f = fromWithName('Evil"\r\nBcc: x@y.com <a@b.c>\\');
    expect(f).not.toMatch(/[\r\n]/);
    expect((f.match(/"/g) || []).length).toBe(2);
    expect(f.match(/</g)).toHaveLength(1);
  });
});

describe('signing in by code', () => {
  const A = require('../companyAuth');

  it('codes are six digits from the crypto RNG', () => {
    expect(A.newCode(() => 7)).toBe('000007');
    for (let i = 0; i < 100; i++) expect(A.newCode()).toMatch(/^\d{6}$/);
  });

  it('a right code works once; wrong ones count; five wrong ones end it', async () => {
    const code = await A.issueCode(COMPANY, 'Sam@Acme.com');
    expect(await A.checkCode(COMPANY, 'sam@acme.com', '000000' === code ? '111111' : '000000')).toEqual({ ok: false, reason: 'wrong_code' });
    expect(await A.checkCode(OTHER, 'sam@acme.com', code)).toEqual({ ok: false, reason: 'no_code' });
    expect(await A.checkCode(COMPANY, 'sam@acme.com', ` ${code} `)).toEqual({ ok: true });
    expect(await A.checkCode(COMPANY, 'sam@acme.com', code)).toEqual({ ok: false, reason: 'no_code' });

    const c2 = await A.issueCode(COMPANY, 'b@acme.com');
    const wrong = c2 === '999999' ? '999998' : '999999';
    for (let i = 0; i < 5; i++) expect((await A.checkCode(COMPANY, 'b@acme.com', wrong)).reason).toBe('wrong_code');
    expect(await A.checkCode(COMPANY, 'b@acme.com', c2)).toEqual({ ok: false, reason: 'too_many_attempts' });
  });

  it('a code runs out after ten minutes', async () => {
    vi.useFakeTimers();
    try {
      const code = await A.issueCode(COMPANY, 'late@acme.com');
      vi.advanceTimersByTime(A.CODE_TTL_MS + 1);
      expect(await A.checkCode(COMPANY, 'late@acme.com', code)).toEqual({ ok: false, reason: 'expired' });
    } finally { vi.useRealTimers(); }
  });

  describe('the auth server', () => {
    let env;
    beforeEach(() => {
      env = { url: process.env.AUTH_URL, key: process.env.AUTH_SERVICE_KEY };
      process.env.AUTH_URL = 'https://auth.example.com';
      process.env.AUTH_SERVICE_KEY = 'service-key';
    });
    afterEach(() => {
      if (env.url === undefined) delete process.env.AUTH_URL; else process.env.AUTH_URL = env.url;
      if (env.key === undefined) delete process.env.AUTH_SERVICE_KEY; else process.env.AUTH_SERVICE_KEY = env.key;
    });
    const res = (status, body) => ({ status, json: async () => body });

    it('makes the account confirmed and without a password, or finds it', async () => {
      const calls = [];
      const f = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body), auth: opts.headers.Authorization }); return res(200, { id: 'x' }); };
      expect(await A.ensureAuthUser('sam@acme.com', f)).toEqual({ created: true });
      expect(calls[0]).toEqual({ url: 'https://auth.example.com/auth/v1/admin/users', body: { email: 'sam@acme.com', email_confirm: true }, auth: 'Bearer service-key' });
      expect(await A.ensureAuthUser('sam@acme.com', async () => res(422, { msg: 'A user with this email address has already been registered' }))).toEqual({ created: false });
      await expect(A.ensureAuthUser('sam@acme.com', async () => res(500, {}))).rejects.toMatchObject({ code: 'auth_admin_failed' });
    });

    it('mints a one-time token without mail and exchanges it for a session', async () => {
      const calls = [];
      const f = async (url, opts) => {
        calls.push({ url, body: JSON.parse(opts.body) });
        if (url.endsWith('/admin/generate_link')) return res(200, { hashed_token: 'h4sh', email_otp: '123456' });
        return res(200, { access_token: 'at', refresh_token: 'rt', expires_in: 3600, user: { id: 'sub', email: 'sam@acme.com' } });
      };
      const s = await A.sessionForEmail('sam@acme.com', f);
      expect(s).toMatchObject({ access_token: 'at', refresh_token: 'rt' });
      expect(calls).toEqual([
        { url: 'https://auth.example.com/auth/v1/admin/generate_link', body: { type: 'magiclink', email: 'sam@acme.com' } },
        { url: 'https://auth.example.com/auth/v1/verify', body: { type: 'magiclink', token_hash: 'h4sh' } },
      ]);
      // supabase-js's shape puts the token under properties.
      const nested = async (url) => url.endsWith('/admin/generate_link') ? res(200, { properties: { hashed_token: 'n' } }) : res(200, { access_token: 'a', refresh_token: 'r' });
      expect(await A.sessionForEmail('x@y.com', nested)).toMatchObject({ access_token: 'a' });
      await expect(A.sessionForEmail('x@y.com', async () => res(200, {}))).rejects.toMatchObject({ code: 'auth_admin_failed' });
    });

    it('without the service key, sign-in is unavailable rather than wrong', async () => {
      delete process.env.AUTH_SERVICE_KEY;
      await expect(A.sessionForEmail('x@y.com', async () => res(200, {}))).rejects.toMatchObject({ status: 503, code: 'auth_admin_unavailable' });
    });

    it('the code is not sent when the sign-in could not be finished (production had no key; the code was spent)', () => {
      expect(A.adminReady()).toBe(true);
      delete process.env.AUTH_SERVICE_KEY;
      expect(A.adminReady()).toBe(false);
      const route = src('routes/enterprise.js');
      const start = route.slice(route.indexOf("router.post('/sign-in/start'"), route.indexOf("router.post('/sign-in/verify'"));
      // Checked before anything is counted, issued or mailed.
      expect(start.indexOf('companyAuth.adminReady()')).toBeGreaterThan(-1);
      expect(start.indexOf('companyAuth.adminReady()')).toBeLessThan(start.indexOf('limited('));
      expect(start.indexOf('companyAuth.adminReady()')).toBeLessThan(start.indexOf('issueCode('));
    });
  });
});

describe('the prompt a company\'s people get', () => {
  const { companyPrompt } = require('../companyPrompt');
  const AE = require('../actionEngine');
  const both = (q) => companyPrompt(AE.__prompt.withGuide(AE.__prompt.COMBINED_SYSTEM_PROMPT, q), 'Acme');

  it('names the company, never QuickMind, and says nothing about plans or buying', () => {
    for (const q of ['what can quickmind do?', 'reply to this email']) {
      const out = both(q);
      expect(out).toMatch(/Acme/);
      expect(out).not.toMatch(/quick\s?mind|quick\s?dot|tryquickmind/i);
      expect(out).not.toMatch(/\bSubscription\b|\bBilling\b|\bUpgrade\b|\bPro and Max\b|\bFree plan\b|\$\d+ a month|premium credits/);
    }
  });

  it('keeps what features do', () => {
    const out = both('what can quickmind do?');
    expect(out).toMatch(/- Scheduled tasks: the user asks once/);
    expect(out).toMatch(/- Memory: remembers facts/);
    expect(out).toMatch(/- Notes: create \("put this in my notes"\)/);
  });

  // 2026-11-08: a company's app has no meetings and no MagicDot
  // (desktop/lib/companyFeatures.js). Its assistant never offers either.
  it('says nothing about meetings or MagicDot as things the app does', () => {
    for (const q of ['what can quickmind do?', 'how do I record a meeting?', 'what does the quick dot do?', 'reply to this email']) {
      const out = both(q);
      expect(out, q).not.toMatch(/magic\s?dot|quick\s?dot/i);
      expect(out, q).not.toMatch(/^\s*-\s*(Meetings|QuickDot|MagicDot):/m);
      expect(out, q).not.toMatch(/^(MEETINGS|QUICKDOT|MAGICDOT)\b/m);
      expect(out, q).not.toMatch(/meeting notes|record(?:s|ing)? (?:a )?meetings?|Record Meeting|Meeting detected|voice profiles|recording\b/i);
      expect(out, q).not.toMatch(/chats and meetings|, Meetings,|yesterday's meeting/);
    }
    const out = both('what can quickmind do?');
    expect(out).toMatch(/- Sidebar: Home, Insights, Chats, Dictations, Notes, Tasks, Dictionary,/);
    expect(out).toMatch(/Wipe All Data deletes chats, memory, notes, snippets, dictionary, reminders and note transforms/);
    expect(out).toMatch(/Notification sound and Morning daily brief\./);
    expect(out).toMatch(/or a file\.\n/);
  });

  // Each rewrite names its sentence exactly: if the guide is reworded and one no
  // longer finds it, this fails, rather than a company's assistant offering a
  // meeting again.
  it('every meetings and MagicDot rewrite still finds its sentence in QuickMind\'s prompt and guide', () => {
    const { FEATURE_BLOCKS, FEATURE_LINE, FEATURE_PHRASES } = require('../companyPrompt');
    const full = AE.__prompt.withGuide(AE.__prompt.COMBINED_SYSTEM_PROMPT, 'what can quickmind do?');
    for (const [re] of FEATURE_PHRASES) expect(full, String(re)).toMatch(new RegExp(re.source, re.flags.replace('g', '')));
    const blocks = full.split(/\n{2,}/).map((b) => b.trimStart());
    for (const re of FEATURE_BLOCKS) expect(blocks.some((b) => re.test(b)), String(re)).toBe(true);
    expect(full.split('\n').filter((l) => FEATURE_LINE.test(l))).toHaveLength(2);
  });

  it('is QuickMind\'s own prompt for someone in no company', () => {
    const p = AE.__prompt.COMBINED_SYSTEM_PROMPT;
    expect(companyPrompt(p, null)).toBe(p);
    expect(companyPrompt(p, '  ')).toBe(p);
  });

  it('both command paths and /chat use it', () => {
    const eng = src('actionEngine.js');
    expect(eng).toMatch(/companyPrompt\(withGuide\(livePrompt\(routingOpts\), command\), routingOpts\.companyName\)/);
    expect(eng).toMatch(/companyPrompt\(withGuide\(livePrompt\(routingOpts\), newCommand\), routingOpts\.companyName\)/);
    const ai = src('routes/ai.js');
    expect(ai).toMatch(/companyName: req\.company \? req\.company\.name : null/);
    expect(ai).toMatch(/req\.company \? require\('\.\.\/companyPrompt'\)\.companyPrompt\(systemPrompt, req\.company\.name\) : systemPrompt/);
  });
});

describe('the enterprise plan', () => {
  const { getPlan, PLAN_KEYS, ENTERPRISE_PLAN } = require('../config');
  it('is real but never listed or sold', () => {
    expect(getPlan('enterprise')).toBe(ENTERPRISE_PLAN);
    expect(getPlan('Enterprise').name).toBe('Enterprise');
    expect(PLAN_KEYS).not.toContain('enterprise');
  });
  it("has Max's allowances, no connector in other AI apps and no personal key", () => {
    expect(ENTERPRISE_PLAN).toMatchObject({ memory: true, rules: true, aiApps: false, ownKey: false, dailyAiCommands: null });
  });
  // A GOFSCO admin (2026-11-02): "as a corporate account, nothing related to
  // other models should show". The app has no model picker, so the server pins
  // a company's people to Auto as it pins Free, whatever pick was stored...
  it('runs on Auto, enforced: a stored pick routes nobody anywhere', () => {
    expect(ENTERPRISE_PLAN.modelSelection).toBe(false);
    expect(src('routes/ai.js')).toContain("const _effectiveModel = _plan.modelSelection ? modelPick(preferredModel) : 'auto';");
  });
  // ...and never names the model that answered: not in a command's or a chat's
  // stream, not in QuickDot's, not in a "premium credits used up" card.
  it('never tells a company\'s people which model answered', () => {
    const ai = src('routes/ai.js');
    const forward = ai.slice(ai.indexOf("if (event.type === 'chunk') event.content = sanitizeOutput(event.content);"));
    const skip = forward.indexOf("if (event.type === 'model_used' && _plan.enterprise) continue;");
    expect(skip).toBeGreaterThan(-1);
    expect(skip).toBeLessThan(forward.indexOf('res.write(`data: ${JSON.stringify(event)}'));
    // Recorded for metering BEFORE it is withheld.
    expect(ai.indexOf("if (event.type === 'model_used') { modelUsed = event.model;")).toBeLessThan(ai.indexOf("if (event.type === 'model_used' && _plan.enterprise) continue;"));
    expect(ai).toContain('const _qHideModel = !!getPlan(_qPlanName).enterprise;');
    expect(ai).toContain("if (!_qHideModel) res.write(`data: ${JSON.stringify({ type: 'model_used'");
    // The "premium credits used up" card names the model the user picked; on
    // Auto there is none to name (Auto maps to no model), so it never fires.
    expect(require('../config').OPENROUTER.models.auto).toBeUndefined();
    expect(ai).toContain('const _pickedId = OPENROUTER.models[_effectiveModel];');
  });
  it('a member is never billed', () => {
    const b = src('routes/billing.js');
    for (const r of ['/change', '/checkout', '/topup', '/details', '/portal']) {
      expect(b).toMatch(new RegExp(`router\\.(get|post)\\('${r}', authenticate, noCompanyBilling,`));
    }
  });
});

describe('routes', () => {
  it('the enterprise router is mounted, its logo loads cross-origin', () => {
    expect(src('index.js')).toMatch(/app\.use\('\/api\/enterprise',\s+apiLimiter,\s+enterpriseRouter\)/);
    expect(src('routes/enterprise.js')).toMatch(/'Cross-Origin-Resource-Policy': 'cross-origin'/);
  });

  it('only the brand, logo, activation and sign-in are public; the rest need a member or an admin', () => {
    const e = src('routes/enterprise.js');
    for (const r of ["get('/companies/:id/brand'", "get('/companies/:id/logo'", "post('/activate'", "post('/sign-in/start'", "post('/sign-in/verify'"]) {
      expect(e).toMatch(new RegExp(`router\\.${r.replace(/[()/:.]/g, (c) => '\\' + c)}, async`));
    }
    for (const r of ["get('/people'", "post('/invites'", "post('/invites/:id/resend'", "delete('/invites/:id'", "patch('/members/:userId'", "delete('/members/:userId'", "patch('/company'"]) {
      expect(e).toMatch(new RegExp(`router\\.${r.replace(/[()/:.]/g, (c) => '\\' + c)}, authenticate, requireAdmin, async`));
    }
  });

  it('sign-in is rate limited by address and by IP, and activation by IP', () => {
    const e = src('routes/enterprise.js');
    expect(e).toMatch(/limited\(res, 'ent-signin-email', email, 5, 15 \* 60\)/);
    expect(e).toMatch(/limited\(res, 'ent-signin-ip', req\.ip,/);
    expect(e).toMatch(/limited\(res, 'ent-activate', req\.ip,/);
  });

  it("the License Manager's routes sit behind the admin token", () => {
    const a = src('routes/admin.js');
    expect(a.indexOf("req.get('x-admin-token')")).toBeLessThan(a.indexOf("router.get('/companies'"));
    for (const r of ["get('/companies'", "post('/companies'", "get('/companies/:id'", "patch('/companies/:id'", "post('/companies/:id/key'"]) {
      expect(a).toContain(`router.${r}`);
    }
  });

  it('nothing a company\'s people are told names QuickMind', () => {
    const { SIGN_IN_REFUSALS } = require('../routes/enterprise');
    const { LICENSE_MESSAGES } = require('../companyGate');
    // ...including an organization key that stopped working, and everything an
    // admin is told while setting one (ADR 0037 addendum).
    const { COMPANY_BYOK_MESSAGES, COMPANY_ADMIN_BYOK_MESSAGES } = require('../llmKeyRules');
    const keyMessages = Object.values(require('../companyAiKey').MESSAGES).map((m) => (typeof m === 'function' ? m('openrouter') : m));
    // ...and what an admin is told while changing the policies (addendum 2026-11-06).
    const policyMessages = Object.values(require('../companyPolicies').MESSAGES);
    for (const m of [...Object.values(SIGN_IN_REFUSALS).map((r) => r.error), ...Object.values(LICENSE_MESSAGES),
      ...Object.values(COMPANY_BYOK_MESSAGES), ...Object.values(COMPANY_ADMIN_BYOK_MESSAGES), ...keyMessages, ...policyMessages]) {
      expect(m).not.toMatch(/quick\s?mind/i);
    }
  });
});
