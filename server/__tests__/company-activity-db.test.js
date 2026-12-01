import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

// The activity console (ADR 0037, addendum 2026-11-06, phase 3) against a
// REAL Postgres: the row a tracked request writes, the Overview, the people,
// the request log's filters and pages, CSV, the admin changes, each member's
// app, and the 120-day prune. CI has no database, so this runs when
// QM_TEST_DATABASE_URL names one, e.g.
//
//   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run __tests__/company-activity-db.test.js
//
// It DROPS AND RECREATES the public schema of that database: never point it at
// one that matters. The -db tests take turns (fixtures/realDbTurn.js).

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('the activity console against a real database', () => {
  let pool, C, AC, AU, K, endTurn;
  let seq = 0;
  const saved = {};
  const sub = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const nextYear = () => new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  const DAY = 86400000;

  async function user(name, email) {
    seq += 1;
    const { rows } = await pool.query("INSERT INTO users (supabase_id, email, name, plan) VALUES ($1, $2, $3, 'free') RETURNING id", [sub(seq), email, name]);
    return { id: rows[0].id, sub: sub(seq), email, name };
  }
  async function member(companyId, u, role = 'member') {
    await pool.query('INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, $3)', [companyId, u.id, role]);
  }
  // A row as the tracker writes it, at a chosen moment.
  async function row(companyId, u, o = {}) {
    await pool.query(
      // created_at from the DB's clock (COALESCE(..., now())) when no explicit
      // time is given — NOT the test process's new Date(). The 'people'/overview
      // windows bound the upper edge with the DB's now(), so a client clock a
      // few ms ahead of the DB (common on CI) pushed the most-recent row past it
      // and it vanished — a flake that only hit the last row inserted before the
      // query (2026-11-28). Production is unaffected: the tracker writes
      // created_at on the server's own clock.
      `INSERT INTO company_requests (company_id, user_id, created_at, feature, model, key_provider, paid_by, input_tokens, output_tokens,
                                     company_cost_usd, duration_ms, first_ms, status, error_code, error_text, app_version, app_platform, sources)
       VALUES ($1, $2, COALESCE($3::timestamptz, now()), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb)`,
      [companyId, u ? u.id : null, o.at || null, o.feature || 'command', o.model === undefined ? 'anthropic/claude-sonnet-4-6' : o.model,
        o.provider || null, o.paidBy || 'quickmind', o.tin || 100, o.tout || 20, o.usd || 0, o.ms == null ? 2000 : o.ms, o.first == null ? 800 : o.first,
        o.status || 'ok', o.code || null, o.text || null, o.ver || '1.0.15', o.plat || 'mac', JSON.stringify(o.sources || [])]
    );
  }

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'INTEGRATION_ENCRYPTION_KEY']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    process.env.INTEGRATION_ENCRYPTION_KEY = 'ab'.repeat(32);
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { STATEMENTS } = require('../migrations');
    const wanted = (s) => /CREATE TABLE IF NOT EXISTS users \(/.test(s)
      || /ALTER TABLE users ADD COLUMN IF NOT EXISTS plan /.test(s)
      || /\b(usage|usage_events|user_llm_keys|companies|company_members|company_invites|company_ai_keys|company_ai_settings|company_requests|company_audit)\b/.test(s);
    for (const s of STATEMENTS.filter(wanted)) await pool.query(s);
    C = require('../companies');
    AC = require('../companyActivity');
    AU = require('../companyAudit');
    K = require('../companyAiKey');
  }, WAIT_MS);

  afterAll(async () => {
    if (pool) await pool.end();
    if (endTurn) await endTurn();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('migrations run twice without change; the table refuses a status or payer the code never writes', async () => {
    const { STATEMENTS } = require('../migrations');
    for (const s of STATEMENTS.filter((x) => /company_requests|company_audit|company_members ADD COLUMN/.test(x))) await pool.query(s);
    const { company } = await C.createCompany({ name: 'Checks', seats: 5, endsOn: nextYear() });
    await expect(pool.query("INSERT INTO company_requests (company_id, feature, status) VALUES ($1, 'command', 'exploded')", [company.id])).rejects.toThrow(/check/i);
    await expect(pool.query("INSERT INTO company_requests (company_id, feature, status, paid_by) VALUES ($1, 'command', 'ok', 'user')", [company.id])).rejects.toThrow(/check/i);
  });

  it('a tracked request writes one row, its person found by their sign-in, its company stamped then', async () => {
    const { company } = await C.createCompany({ name: 'Tracky', seats: 5, endsOn: nextYear() });
    const p = await user('Priya Nair', 'priya@tracky.example');
    await member(company.id, p);
    const res = new EventEmitter();
    res.statusCode = 200; res.writableFinished = false;
    res.write = () => true;
    res.end = () => { res.writableFinished = true; res.emit('finish'); res.emit('close'); };
    res.json = () => res.end();
    const req = { company: { id: company.id }, user: { sub: p.sub }, get: (h) => ({ 'x-qm-app': '1.0.15 win32' })[h] };
    await new Promise((resolve) => AC.track('command')(req, res, () => {
      AC.addUsage({ model: 'anthropic/claude-opus-5.5', inputTokens: 1800, outputTokens: 600, userCostUsd: 0.021, paidBy: 'company' });
      res.write('data: {"type":"chunk","content":"x"}\n\n');
      res.end();
      resolve();
    }));
    let r;
    for (let i = 0; i < 50 && !r; i++) {
      ({ rows: [r] } = await pool.query('SELECT * FROM company_requests WHERE company_id = $1', [company.id]));
      if (!r) await new Promise((x) => setTimeout(x, 20));
    }
    expect(r).toMatchObject({ user_id: p.id, feature: 'command', model: 'anthropic/claude-opus-5.5', paid_by: 'company', input_tokens: 1800, output_tokens: 600, status: 'ok', app_version: '1.0.15', app_platform: 'windows' });
    expect(Number(r.company_cost_usd)).toBeCloseTo(0.021, 6);
    expect(r.first_ms).not.toBe(null);
  });

  it('the Overview: people, requests against the period before, tokens, spend, errors, response times, days, features, models, the most active, what needs attention', async () => {
    const { company } = await C.createCompany({ name: 'Northwind', seats: 30, endsOn: nextYear() });
    const priya = await user('Priya Nair', 'priya@northwind.example');
    const john = await user('John Park', 'john@northwind.example');
    const sarah = await user('Sarah Kim', 'sarah@northwind.example');
    for (const u of [priya, john, sarah]) await member(company.id, u);
    await pool.query("UPDATE company_members SET app_update = 'failed', app_version = '1.0.13' WHERE company_id = $1 AND user_id = $2", [company.id, sarah.id]);
    await K.saveKey(company.id, 'anthropic', 'sk-ant-api03-' + 'a'.repeat(40), 'invalid', { trainingAck: true });
    const now = Date.now();
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    const at = (daysAgo, h = 0) => new Date(Math.max(today.getTime(), now - 3600000) - daysAgo * DAY + h * 60000);
    // Today: Priya twice (one through a failing data source), John once (an error).
    await row(company.id, priya, { at: at(0), model: 'anthropic/claude-opus-5.5', paidBy: 'company', provider: 'anthropic', usd: 0.10, tin: 1000, tout: 300, ms: 4000 });
    await row(company.id, priya, { at: at(0, 1), feature: 'quickdot', model: 'anthropic/claude-haiku-5.5', paidBy: 'company', provider: 'anthropic', usd: 0.001, tin: 300, tout: 50, ms: 700,
      sources: [{ name: 'Compass', tool: 'find', ms: 900, ok: false, error: 'HTTP 403 Forbidden' }], status: 'warn', code: 'data_source' });
    await row(company.id, john, { at: at(0, 2), status: 'error', code: 'byok_invalid_key', model: null, ms: 40, first: null });
    // Two days ago: John and Sarah; a dictation with no model call.
    await row(company.id, john, { at: at(2), feature: 'meeting', model: 'anthropic/claude-sonnet-4-6', paidBy: 'company', usd: 0.05, ms: 9000 });
    await row(company.id, sarah, { at: at(2, 1), feature: 'dictation', model: null, ms: 5 });
    // The 7 days before: two rows (the comparison); 30 days ago: not counted anywhere here.
    await row(company.id, priya, { at: at(9) });
    await row(company.id, priya, { at: at(10) });
    await row(company.id, priya, { at: at(30) });

    const o = await AC.overview(company.id, { range: '7d', tz: 'UTC' });
    expect(o.people).toEqual({ active: 3, seats: 30, members: 3 });
    expect(o.requests).toEqual({ count: 5, previous: 2 });
    expect(o.tokens).toEqual({ input: 1000 + 300 + 100 + 100 + 100, output: 300 + 50 + 20 + 20 + 20 });
    expect(o.spend.companyUsd).toBeCloseTo(0.15, 2);
    expect(o.errors.count).toBe(1);
    // Response times: only requests that called a model and ended well.
    expect(o.latency.medianMs).toBe(4000);
    expect(o.perDay).toHaveLength(7);
    expect(o.perDay[6]).toMatchObject({ requests: 3, errors: 1 });
    expect(o.perDay[4]).toMatchObject({ requests: 2, errors: 0 });
    expect(o.byFeature).toEqual([
      { feature: 'command', label: 'Commands', requests: 2 },
      expect.objectContaining({ requests: 1 }), expect.objectContaining({ requests: 1 }), expect.objectContaining({ requests: 1 }),
    ]);
    expect(o.byModel[0]).toMatchObject({ model: 'anthropic/claude-opus-5.5', label: 'Claude Opus 5.5', requests: 1 });
    expect(o.topPeople.map((x) => [x.name, x.requests])).toEqual([['Priya Nair', 2], ['John Park', 2], ['Sarah Kim', 1]]);
    const kinds = o.attention.map((a) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(['source', 'update', 'key']));
    expect(o.attention.find((a) => a.kind === 'source')).toMatchObject({ title: 'The Compass data source failed 1 time today' });
    expect(o.attention.find((a) => a.kind === 'update').title).toBe("1 person's app can't update");
    expect(o.attention.find((a) => a.kind === 'key').title).toBe('The Anthropic key was rejected');
    // Another company's rows are not this one's.
    const { company: other } = await C.createCompany({ name: 'Other', seats: 5, endsOn: nextYear() });
    expect((await AC.overview(other.id, { range: '7d', tz: 'UTC' })).requests.count).toBe(0);
  });

  it('a range is compared with the same stretch one step back: yesterday by this time, last month so far', async () => {
    const { company } = await C.createCompany({ name: 'Compare', seats: 5, endsOn: nextYear() });
    const { rows: [clock] } = await pool.query(
      `SELECT now() AS now, date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS today,
              date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS month`);
    const now = new Date(clock.now).getTime();
    const today = new Date(clock.today).getTime();
    const b = await AC.bounds('today', 'UTC');
    expect(b.prevFrom.getTime()).toBe(today - DAY);
    expect(Math.abs(b.prevTo.getTime() - (now - DAY))).toBeLessThan(5000);
    const m = await AC.bounds('month', 'UTC');
    const lastMonth = new Date(clock.month); lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1);
    expect(m.prevFrom.getTime()).toBe(lastMonth.getTime());
    // Today: the request yesterday before this time counts, the one after it does not.
    await row(company.id, null, { at: new Date(now - DAY - 60000) });
    if (now - today > 120000) await row(company.id, null, { at: new Date(today - DAY + 1000) });
    await row(company.id, null, { at: new Date(now - DAY + 60000) });
    const o = await AC.overview(company.id, { range: 'today', tz: 'UTC' });
    expect(o.requests.previous).toBe(now - today > 120000 ? 2 : 1);
    // Today's chart is by the hour, up to this one.
    expect(o.perHour.map((h) => h.hour)).toEqual(Array.from({ length: new Date(now).getUTCHours() + 1 }, (_, i) => i));
    expect((await AC.overview(company.id, { range: '7d', tz: 'UTC' })).perHour).toEqual([]);
  });

  it('a failing data source is told without a raw timestamp; the app shows when from `at`', async () => {
    const { company } = await C.createCompany({ name: 'Sourcey', seats: 5, endsOn: nextYear() });
    await row(company.id, null, { status: 'warn', sources: [{ name: 'Compass', tool: 'find', ms: 900, ok: false, error: 'HTTP 403 Forbidden.' }] });
    const a = (await AC.overview(company.id, { range: 'today', tz: 'UTC' })).attention.find((x) => x.kind === 'source');
    expect(a).toMatchObject({ title: 'The Compass data source failed 1 time today', detail: 'HTTP 403 Forbidden. Check it under Data sources.', at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
  });

  it('a zone Postgres does not know falls back to UTC', async () => {
    const { company } = await C.createCompany({ name: 'Zones', seats: 5, endsOn: nextYear() });
    const b = await AC.bounds('today', 'Mars/Olympus_Mons');
    expect(b.tz).toBe('UTC');
    expect((await AC.overview(company.id, { range: 'today', tz: 'Mars/Olympus_Mons' })).tz).toBe('UTC');
  });

  it('a request recorded a moment ago is always counted (the window keeps microseconds)', async () => {
    // The window's end is the DB's now(). It went back to the query as a JS
    // Date — milliseconds only — so a request recorded in the same millisecond
    // fell outside it: about 1 in 5 tries missed on a laptop, and 'By person' below
    // flaked on CI (2026-11-29). Record, then count at once, many times.
    const { company } = await C.createCompany({ name: 'Moment Co', seats: 5, endsOn: nextYear() });
    const u = await user('Mo Ment', 'mo@moment.example');
    await member(company.id, u);
    for (let i = 1; i <= 400; i++) {
      await pool.query("INSERT INTO company_requests (company_id, user_id, feature, status) VALUES ($1, $2, 'command', 'ok')", [company.id, u.id]);
      const p = await AC.people(company.id, { range: 'month', tz: 'UTC' });
      expect(p.people[0].requests, `try ${i}`).toBe(i);
    }
  });

  it('By person: every member with their numbers and their app, and open invitations', async () => {
    const { company } = await C.createCompany({ name: 'People Co', seats: 10, endsOn: nextYear() });
    const a = await user('Dana Ruiz', 'dana@people.example');
    const b = await user('Omar Haddad', 'omar@people.example');
    await member(company.id, a, 'admin');
    await member(company.id, b);
    await C.createInvites(company.id, ['tom@people.example'], 'member', a.id);
    // Awaited: a fixed 100 ms wait lost the race on a slow CI runner (2026-11-13).
    await AC.seen({ company: { id: company.id }, user: { sub: a.sub }, get: (h) => ({ 'x-qm-app': '1.0.15 darwin', 'x-qm-update': 'none' })[h] });
    await AC.seen({ company: { id: company.id }, user: { sub: b.sub }, get: (h) => ({ 'x-qm-app': '1.0.13 win32', 'x-qm-update': 'failed:1.0.15' })[h] });
    await row(company.id, a, { feature: 'command', usd: 0.2, paidBy: 'company', ms: 1500 });
    await row(company.id, a, { feature: 'quickdot', ms: 500 });
    await row(company.id, b, { feature: 'command', status: 'error', code: 'x', ms: 10 });
    const p = await AC.people(company.id, { range: 'month', tz: 'UTC', latestVersion: '1.0.15' });
    const dana = p.people.find((x) => x.email === 'dana@people.example');
    const omar = p.people.find((x) => x.email === 'omar@people.example');
    expect(dana).toMatchObject({ role: 'admin', requests: 2, errors: 0, byFeature: { command: 1, quickdot: 1 }, app: { version: '1.0.15', platform: 'mac', status: 'up_to_date' } });
    expect(dana.companyUsd).toBeCloseTo(0.2, 2);
    expect(dana.lastSeenAt).not.toBe(null);
    expect(omar).toMatchObject({ role: 'member', requests: 1, errors: 1, app: { version: '1.0.13', platform: 'windows', update: 'failed', updateVersion: '1.0.15', status: 'cant_update' } });
    expect(p.invites).toEqual([expect.objectContaining({ email: 'tom@people.example', role: 'member' })]);
    const csv = await AC.peopleCsv(company.id, { range: 'month', tz: 'UTC', latestVersion: '1.0.15' });
    expect(csv.split('\r\n')[0]).toBe('Person,Email,Role,Joined,Last active,Requests,Spend on your keys (USD),Errors,Median response (ms),App version,Platform,App status');
    expect(csv).toContain("Omar Haddad,omar@people.example,Member,");
    expect(csv).toContain("Can't update");
    expect(csv).toContain('tom@people.example,Member');
  });

  it('the request log: filters, a search for a person, and pages that never skip a row (even in one millisecond)', async () => {
    const { company } = await C.createCompany({ name: 'Logco', seats: 10, endsOn: nextYear() });
    const a = await user('Lena Fischer', 'lena@log.example');
    const b = await user('Mike Chen', 'mike@log.example');
    await member(company.id, a);
    await member(company.id, b);
    // 120 rows; pairs share a millisecond and differ in microseconds.
    const base = Date.now() - 3600000;
    for (let i = 0; i < 60; i++) {
      const ms = new Date(base + i * 1000).toISOString().replace('Z', '');
      for (const [j, u] of [[0, a], [1, b]]) {
        await pool.query(
          `INSERT INTO company_requests (company_id, user_id, created_at, feature, model, status) VALUES ($1, $2, ($3 || '${j ? '400' : '100'}+00')::timestamptz, $4, $5, $6)`,
          [company.id, u.id, ms, i % 3 === 0 ? 'quickdot' : 'command', 'anthropic/claude-haiku-5.5', i % 10 === 0 ? 'error' : (i % 10 === 1 ? 'warn' : 'ok')]
        );
      }
    }
    const seen = new Set();
    let before = null;
    let pages = 0;
    let lastAt = Infinity;
    do {
      const page = await AC.requests(company.id, { range: '7d', tz: 'UTC', before });
      for (const r of page.requests) {
        expect(seen.has(r.id)).toBe(false);
        seen.add(r.id);
        expect(Date.parse(r.at)).toBeLessThanOrEqual(lastAt);
        lastAt = Date.parse(r.at);
      }
      before = page.next;
      pages += 1;
    } while (before && pages < 10);
    expect(seen.size).toBe(120);
    expect(pages).toBe(3);
    expect((await AC.requests(company.id, { range: '7d', tz: 'UTC', status: 'error' })).requests).toHaveLength(12);
    expect((await AC.requests(company.id, { range: '7d', tz: 'UTC', status: 'problems' })).requests).toHaveLength(24);
    expect((await AC.requests(company.id, { range: '7d', tz: 'UTC', feature: 'quickdot', limit: 200 })).requests).toHaveLength(40);
    expect((await AC.requests(company.id, { range: '7d', tz: 'UTC', userId: b.id, limit: 200 })).requests.every((r) => r.email === 'mike@log.example')).toBe(true);
    const lena = await AC.requests(company.id, { range: '7d', tz: 'UTC', q: 'lena', limit: 200 });
    expect(lena.requests).toHaveLength(60);
    expect((await AC.requests(company.id, { range: '7d', tz: 'UTC', q: '%', limit: 200 })).requests).toHaveLength(0);   // a wildcard is a character
    const first = lena.requests[0];
    expect(first).toMatchObject({ name: 'Lena Fischer', featureLabel: expect.any(String), modelLabel: 'Claude Haiku 5.5' });
    // A request id from the detail panel or a CSV, whole or its first characters.
    expect((await AC.requests(company.id, { range: '7d', tz: 'UTC', q: first.id })).requests.map((r) => r.id)).toEqual([first.id]);
    expect((await AC.requests(company.id, { range: '7d', tz: 'UTC', q: first.id.slice(0, 13).toUpperCase(), limit: 200 })).requests.map((r) => r.id)).toContain(first.id);
    const csv = await AC.requestsCsv(company.id, { range: '7d', tz: 'UTC' });
    const lines = csv.trim().split('\r\n');
    expect(lines).toHaveLength(121);
    expect(lines[0]).toContain('Time (UTC),Person,Email,Feature,Model,Key,Tokens in,Tokens out');
  });

  it('admin changes: who did what, newest first, in pages', async () => {
    const { company } = await C.createCompany({ name: 'Audited', seats: 5, endsOn: nextYear() });
    const a = await user('Dana Ruiz', 'dana@audited.example');
    await member(company.id, a, 'admin');
    for (let i = 0; i < 55; i++) await AU.record({ companyId: company.id, sub: a.sub, action: 'policy.set', summary: `Change ${i}` });
    const p1 = await AU.list(company.id);
    expect(p1.changes).toHaveLength(50);
    expect(p1.changes[0]).toMatchObject({ summary: 'Change 54', action: 'policy.set', by: { name: 'Dana Ruiz', email: 'dana@audited.example' } });
    const p2 = await AU.list(company.id, { before: p1.next });
    expect(p2.changes.map((c) => c.summary)).toEqual(['Change 4', 'Change 3', 'Change 2', 'Change 1', 'Change 0']);
    expect(p2.next).toBe(null);
    // From where a range starts: an older change is not in it.
    await pool.query("UPDATE company_audit SET created_at = now() - interval '40 days' WHERE company_id = $1 AND summary = 'Change 0'", [company.id]);
    const recent = await AU.list(company.id, { from: new Date(Date.now() - 30 * DAY), limit: 500 });
    expect(recent.changes).toHaveLength(54);
    expect(recent.changes.some((c) => c.summary === 'Change 0')).toBe(false);
    // A bad company id records nothing and says so; it never throws.
    expect(await AU.record({ companyId: 'nope', sub: a.sub, action: 'x', summary: 'y' })).toBe(false);
  });

  it('rows older than 120 days are pruned; newer ones stay', async () => {
    const { company } = await C.createCompany({ name: 'Old', seats: 5, endsOn: nextYear() });
    await row(company.id, null, { at: new Date(Date.now() - 121 * DAY) });
    await row(company.id, null, { at: new Date(Date.now() - 119 * DAY) });
    expect(await AC.prune()).toBeGreaterThanOrEqual(1);
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM company_requests WHERE company_id = $1', [company.id]);
    expect(rows[0].n).toBe(1);
  });
});
