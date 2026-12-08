import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { brandKitDb, png } = require('./fixtures/brandKitDb');

const CO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const USER_ID = '99999999-8888-4777-8666-555555555555';
const TOKEN = 't'.repeat(40);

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
  authority: require.resolve('../licenseAuthority'),
  aiKey: require.resolve('../companyAiKey'),
};
const RELOAD = ['../companyBrandKit', '../companyAudit', '../companyFeatures', '../routes/enterprise', '../routes/admin'].map((p) => require.resolve(p));
const saved = {};
const fake = (p, exports) => { saved[p] = require.cache[p]; require.cache[p] = { id: p, filename: p, loaded: true, exports }; };

let db, who, rateOk, server, base, prevToken;

beforeAll(async () => {
  prevToken = process.env.ADMIN_API_TOKEN;
  process.env.ADMIN_API_TOKEN = TOKEN;
  db = brandKitDb();
  fake(paths.db, { pool: { query: (...a) => db.query(...a) } });
  fake(paths.logger, { info() {}, warn() {}, error() {}, debug() {} });
  const authenticate = (req, _res, next) => {
    req.user = { sub: 'auth-sub-1', email: 'robin@northfield.example', name: 'Robin' };
    if (who) req.company = who;
    next();
  };
  authenticate.allowInactiveLicense = (_req, _res, next) => next();
  fake(paths.auth, authenticate);
  fake(paths.companies, { getCompany: async (id) => ([CO, OTHER].includes(id) ? { id, name: id === CO ? 'Northfield Supplies' : 'Harbour Freight Lines' } : null) });
  fake(paths.companyAuth, {});
  fake(paths.emails, { inviteEmail: () => ({}), codeEmail: () => ({}) });
  fake(paths.mailer, { sendMail: async () => ({ ok: true }) });
  fake(paths.users, { upsertUser: async () => USER_ID });
  fake(paths.rate, { hit: async () => ({ ok: rateOk }) });
  fake(paths.authority, {});
  fake(paths.aiKey, { view: async () => null, getKey: async () => null });
  for (const p of RELOAD) { saved[p] = require.cache[p]; delete require.cache[p]; }
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/admin', require('../routes/admin'));
  app.use('/api/enterprise', require('../routes/enterprise'));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  if (prevToken === undefined) delete process.env.ADMIN_API_TOKEN; else process.env.ADMIN_API_TOKEN = prevToken;
  for (const [p, entry] of Object.entries(saved)) { if (entry) require.cache[p] = entry; else delete require.cache[p]; }
});

beforeEach(() => { who = { id: CO, role: 'admin' }; rateOk = true; db.rows.clear(); db.audits.length = 0; });

async function call(method, p, { body, file, token } = {}) {
  const headers = {};
  if (token) headers['x-admin-token'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (file) headers['content-type'] = 'application/octet-stream';
  const r = await fetch(base + p, { method, headers, body: file || (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { }
  return { status: r.status, body: json };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('a company admin manages the brand kit', () => {
  it('reads none, sets one, uploads a logo, and removes it', async () => {
    let r = await call('GET', '/api/enterprise/brand-kit');
    expect(r).toMatchObject({ status: 200, body: { brandKit: null } });
    expect(r.body.fonts).toContain('Georgia');

    r = await call('PUT', '/api/enterprise/brand-kit', { body: { primary: '#1A4F8B', accent: '#B8451F', headingFont: 'Georgia', bodyFont: 'Verdana', footer: 'Northfield Supplies, internal' } });
    expect(r.status).toBe(200);
    expect(r.body.brandKit).toMatchObject({ enabled: true, primary: '#1A4F8B', accent: '#B8451F', headingFont: 'Georgia', bodyFont: 'Verdana', footer: 'Northfield Supplies, internal', logo: null });
    expect(db.rows.get(CO).updated_by).toBe(USER_ID);

    const logo = png(240, 80);
    r = await call('PUT', '/api/enterprise/brand-kit/logo', { file: logo });
    expect(r.status).toBe(200);
    expect(r.body.brandKit.logo).toMatchObject({ type: 'image/png', width: 240, height: 80, bytes: logo.length });
    expect(JSON.stringify(r.body)).not.toContain(logo.toString('base64').slice(0, 40));
    expect(db.rows.get(CO).logo.equals(logo)).toBe(true);

    r = await call('PUT', '/api/enterprise/brand-kit', { body: { enabled: false } });
    expect(r.body.brandKit).toMatchObject({ enabled: false, primary: '#1A4F8B' });

    r = await call('DELETE', '/api/enterprise/brand-kit');
    expect(r).toMatchObject({ status: 200, body: { ok: true } });
    expect(db.rows.has(CO)).toBe(false);
    expect((await call('DELETE', '/api/enterprise/brand-kit'))).toMatchObject({ status: 404, body: { code: 'no_kit' } });

    await settle();
    expect(db.audits.map((a) => a.action)).toEqual(['brand_kit.set', 'brand_kit.logo', 'brand_kit.set', 'brand_kit.remove']);
    expect(db.audits[0]).toMatchObject({ companyId: CO, sub: 'auth-sub-1' });
    expect(db.audits[0].summary).toBe('Changed the brand kit for files (on: primary #1A4F8B, accent #B8451F, headings in Georgia, text in Verdana, a footer line)');
  });

  it('a member, and someone in no organization, can do none of it', async () => {
    for (const [as, code] of [[{ id: CO, role: 'member' }, 'not_admin'], [null, 'not_a_member']]) {
      who = as;
      for (const [method, p, opts] of [['GET', '/brand-kit'], ['PUT', '/brand-kit', { body: { primary: '#1A4F8B' } }], ['PUT', '/brand-kit/logo', { file: png(240, 80) }], ['DELETE', '/brand-kit']]) {
        const r = await call(method, `/api/enterprise${p}`, opts);
        expect(r, `${method} ${p}`).toMatchObject({ status: 403, body: { code } });
      }
    }
    expect(db.rows.size).toBe(0);
    expect(db.audits).toHaveLength(0);
  });

  it('an admin only ever touches the kit of their own company', async () => {
    db.rows.set(OTHER, { company_id: OTHER, enabled: true, primary_color: '5B2A86', logo_every_slide: false });
    expect((await call('GET', '/api/enterprise/brand-kit')).body.brandKit).toBeNull();
    await call('PUT', '/api/enterprise/brand-kit', { body: { primary: '#1A4F8B', companyId: OTHER } });
    expect(db.rows.has(CO)).toBe(false);
    await call('PUT', '/api/enterprise/brand-kit', { body: { primary: '#1A4F8B' } });
    expect(db.rows.get(OTHER).primary_color).toBe('5B2A86');
    expect(db.rows.get(CO).primary_color).toBe('1A4F8B');
  });

  it('refusals come back as plain messages and store nothing', async () => {
    const cases = [
      [{ primary: 'blue' }, 400, 'bad_colour', 'The primary colour must look like #RRGGBB, for example #1A4F8B.'],
      [{ primary: '#FFD400' }, 400, 'low_contrast', null],
      [{ headingFont: 'Papyrus' }, 400, 'bad_font', null],
      [{ footer: 'x'.repeat(101) }, 400, 'footer_long', 'The footer line can be up to 100 characters; this one has 101.'],
      [{ logo: 'https://example.com/logo.png' }, 400, 'bad_logo', 'Upload the logo as a file; send logo as null to take it off.'],
      [{}, 400, 'nothing_to_change', 'Nothing to change.'],
    ];
    for (const [body, status, code, error] of cases) {
      const r = await call('PUT', '/api/enterprise/brand-kit', { body });
      expect(r, JSON.stringify(body)).toMatchObject({ status, body: { code } });
      if (error) expect(r.body.error).toBe(error);
    }
    let r = await call('PUT', '/api/enterprise/brand-kit/logo', { file: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
    expect(r).toMatchObject({ status: 400, body: { code: 'bad_logo', error: 'The logo must be a PNG or JPEG image. This file is neither, whatever its name says.' } });
    r = await call('PUT', '/api/enterprise/brand-kit/logo', { file: Buffer.concat([png(240, 80), Buffer.alloc(1024 * 1024 + 10)]) });
    expect(r).toMatchObject({ status: 413, body: { code: 'logo_large' } });
    r = await call('PUT', '/api/enterprise/brand-kit/logo');
    expect(r).toMatchObject({ status: 400, body: { code: 'bad_logo' } });
    expect(db.rows.size).toBe(0);
    expect(db.audits).toHaveLength(0);
  });

  it('too many changes in an hour are held back', async () => {
    rateOk = false;
    expect(await call('PUT', '/api/enterprise/brand-kit', { body: { primary: '#1A4F8B' } })).toMatchObject({ status: 429, body: { code: 'rate_limited' } });
    expect(db.rows.size).toBe(0);
  });
});

describe('the staff endpoint, which qm-onprem brand uses', () => {
  it('needs the staff token', async () => {
    for (const token of [undefined, 'x'.repeat(40)]) {
      for (const [method, p, opts] of [['GET', ''], ['PUT', '', { body: { primary: '#1A4F8B' } }], ['PUT', '/logo', { file: png(240, 80) }], ['DELETE', '']]) {
        const r = await call(method, `/api/admin/companies/${CO}/brand-kit${p}`, { ...opts, token });
        expect(r.status, `${method} ${p}`).toBe(403);
      }
    }
    expect(db.rows.size).toBe(0);
  });

  it('reads, sets, uploads and removes for the company it names, and writes it in that company\'s activity log', async () => {
    const at = `/api/admin/companies/${CO}/brand-kit`;
    expect((await call('GET', at, { token: TOKEN })).body).toMatchObject({ brandKit: null });
    let r = await call('PUT', at, { token: TOKEN, body: { primary: '#1A4F8B', footer: 'Northfield Supplies, internal', logoOnEverySlide: true } });
    expect(r.body.brandKit).toMatchObject({ primary: '#1A4F8B', footer: 'Northfield Supplies, internal', logoOnEverySlide: true });
    r = await call('PUT', `${at}/logo`, { token: TOKEN, file: png(300, 90) });
    expect(r.body.brandKit.logo).toMatchObject({ width: 300, height: 90 });
    expect(db.rows.has(OTHER)).toBe(false);
    expect((await call('GET', `/api/admin/companies/${OTHER}/brand-kit`, { token: TOKEN })).body.brandKit).toBeNull();
    r = await call('DELETE', at, { token: TOKEN });
    expect(r).toMatchObject({ status: 200, body: { ok: true } });
    expect(db.audits.map((a) => [a.companyId, a.action, a.meta.by])).toEqual([[CO, 'brand_kit.set', 'provider'], [CO, 'brand_kit.logo', 'provider'], [CO, 'brand_kit.remove', 'provider']]);
  });

  it('refuses the same things with the same messages, and an unknown company', async () => {
    const at = `/api/admin/companies/${CO}/brand-kit`;
    expect(await call('PUT', at, { token: TOKEN, body: { accent: '#FFFF00' } })).toMatchObject({ status: 400, body: { code: 'low_contrast' } });
    expect(await call('PUT', `${at}/logo`, { token: TOKEN, file: Buffer.from('GIF89a' + 'x'.repeat(40)) })).toMatchObject({ status: 400, body: { code: 'bad_logo' } });
    expect(await call('DELETE', at, { token: TOKEN })).toMatchObject({ status: 404, body: { code: 'no_kit' } });
    expect(await call('GET', '/api/admin/companies/33333333-3333-4333-8333-333333333333/brand-kit', { token: TOKEN })).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(db.rows.size).toBe(0);
  });
});
