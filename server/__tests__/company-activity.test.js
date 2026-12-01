import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// The activity console's request log (ADR 0037, addendum 2026-11-06, phase 3):
// one row per request a company's person makes of the AI, failures included,
// "details of requests, never what anyone asked, dictated or recorded". These
// drive the real tracker with a stand-in request and response and a database
// that records what it is asked to write; company-activity-db.test.js runs the
// SQL against a real Postgres.

const CO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const SECRET_WORDS = 'Please draft the merger letter to Globex about the layoffs';

let AC, A, writes;
const db = { query: async (sql, params) => { writes.push({ sql, params }); return { rows: [], rowCount: 1 }; } };
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeAll(() => {
  AC = require('../companyActivity');
  A = require('../llmAuth');
});
beforeEach(() => { writes = []; });

// A stand-in Express response: write/json/end, statusCode, finish and close.
function fakeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.writableFinished = false;
  res.chunks = [];
  res.write = function (chunk) { this.chunks.push(String(chunk)); return true; };
  res.end = function () { this.writableFinished = true; this.emit('finish'); this.emit('close'); };
  res.json = function (body) { this.chunks.push(JSON.stringify(body)); this.end(); return this; };
  res.status = function (c) { this.statusCode = c; return this; };
  return res;
}
const fakeReq = ({ company = { id: CO, role: 'member' }, sub = 'sub-1', headers = {}, body = { command: SECRET_WORDS } } = {}) => ({
  company, user: sub ? { sub } : undefined, body,
  get: (h) => headers[h.toLowerCase()] || undefined,
});
const sse = (o) => `data: ${JSON.stringify(o)}\n\n`;

// Run `handler` behind the tracker as Express would; resolves once the row is written.
async function run(feature, handler, reqOpts) {
  const req = fakeReq(reqOpts);
  const res = fakeRes();
  await new Promise((resolve) => AC.track(feature, { db })(req, res, async () => { await handler(req, res); resolve(); }));
  await flush();
  return { req, res, row: writes.find((w) => /INSERT INTO company_requests/.test(w.sql)) };
}
const P = { company: 0, sub: 1, feature: 2, model: 3, provider: 4, paidBy: 5, tin: 6, tout: 7, usd: 8, ms: 9, first: 10, status: 11, code: 12, text: 13, ver: 14, plat: 15, sources: 16 };

describe('which requests are recorded', () => {
  it('a company member\'s, with the company stamped as it is written; QuickMind\'s own app: nothing', async () => {
    const { row } = await run('command', (req, res) => { res.write(sse({ type: 'chunk', content: 'Sure.' })); res.end(); });
    expect(row.params[P.company]).toBe(CO);
    expect(row.params[P.sub]).toBe('sub-1');
    expect(row.sql).toMatch(/\(SELECT id FROM users WHERE supabase_id = \$2\)/);
    writes = [];
    const none = await run('command', (req, res) => res.end(), { company: null });
    expect(none.row).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it('details only: nothing the person asked, dictated or got back is in the row', async () => {
    const { row } = await run('command', (req, res) => {
      res.write(sse({ type: 'chunk', content: 'The merger letter is drafted below.' }));
      res.end();
    });
    expect(JSON.stringify(row.params)).not.toMatch(/merger|Globex|layoffs|drafted/);
  });
});

describe('how a request ended, read from what the route sent', () => {
  it('an answer: OK, with when its first words came', async () => {
    const { row } = await run('command', async (req, res) => {
      await new Promise((r) => setTimeout(r, 5));
      res.write(sse({ type: 'status', phase: 'thinking' }));
      res.write(sse({ type: 'chunk', content: 'Hi' }));
      res.end();
    });
    expect(row.params[P.status]).toBe('ok');
    expect(row.params[P.first]).toBeGreaterThanOrEqual(4);
    expect(row.params[P.ms]).toBeGreaterThanOrEqual(row.params[P.first]);
  });

  it('a refusal before any answer: an error, with our code and sentence', async () => {
    const { row } = await run('command', (req, res) => {
      res.write(sse({ type: 'error', code: 'plan_limit', error: 'You have used today\'s commands.' }));
      res.end();
    });
    expect(row.params[P.status]).toBe('error');
    expect(row.params[P.code]).toBe('plan_limit');
    expect(row.params[P.text]).toBe('You have used today\'s commands.');
    expect(row.params[P.first]).toBe(null);
  });

  it('a failure after the answer began (an action refused): a warning, not an error', async () => {
    const { row } = await run('command', (req, res) => {
      res.write(sse({ type: 'chunk', content: 'Done.' }));
      res.write(sse({ type: 'error', code: 'plan_locked_rules', error: 'Custom rules are a Pro feature.' }));
      res.end();
    });
    expect(row.params[P.status]).toBe('warn');
    expect(row.params[P.code]).toBe('plan_locked_rules');
  });

  it('a JSON refusal (the key could not be used, 409): an error with its code', async () => {
    const { row } = await run('quickdot', (req, res) => res.status(409).json({ error: "Your organization's AI key was refused.", code: 'byok_invalid_key' }));
    expect(row.params[P.status]).toBe('error');
    expect(row.params[P.code]).toBe('byok_invalid_key');
  });

  it('a meeting saved without its notes: a warning', async () => {
    const { row } = await run('meeting', (req, res) => res.json({ id: 'm1', summary: '', summary_failed: true, summary_error_code: 'byok_no_credit' }));
    expect(row.params[P.status]).toBe('warn');
    expect(row.params[P.code]).toBe('byok_no_credit');
    expect(row.params[P.text]).toBe('The meeting was saved without its notes.');
  });

  it('closed by the person before the end: stopped', async () => {
    const { row } = await run('command', (req, res) => { res.write(sse({ type: 'chunk', content: 'Hel' })); res.emit('close'); });
    expect(row.params[P.status]).toBe('stopped');
  });

  it('a feature it does not know is not recorded', async () => {
    const { row } = await run('telepathy', (req, res) => res.end());
    expect(row).toBeUndefined();
  });
});

describe('what the request used: models, tokens, the company\'s spend, data sources', () => {
  const co = (keys) => A.userAuth({
    userId: 'u1', companyId: CO, role: 'member', provider: keys[0], status: 'ok', apiKey: 'k',
    keys: keys.map((p) => ({ provider: p, status: 'ok', apiKey: `k-${p}` })),
    models: { mode: 'auto' },
  });

  it('every metered call adds to the row; the answer\'s model is the one that wrote most; the key is the one it ran on', async () => {
    const { row } = await run('command', (req, res) => A.runWithLlmAuth(co(['openrouter', 'anthropic']), () => {
      AC.addUsage({ model: 'anthropic/claude-sonnet-4-6', inputTokens: 3000, outputTokens: 400, userCostUsd: 0.015, paidBy: 'company' });
      AC.addUsage({ model: 'google/gemini-2.5-flash-lite', inputTokens: 200, outputTokens: 12, userCostUsd: 0.0001, paidBy: 'company' });
      res.write(sse({ type: 'chunk', content: 'x' }));
      res.end();
    }));
    expect(row.params[P.model]).toBe('anthropic/claude-sonnet-4-6');
    expect(row.params[P.provider]).toBe('anthropic');
    expect(row.params[P.paidBy]).toBe('company');
    expect(row.params[P.tin]).toBe(3200);
    expect(row.params[P.tout]).toBe(412);
    expect(row.params[P.usd]).toBeCloseTo(0.0151, 6);
  });

  it('the AI included with the license: tokens, no spend of the company\'s, no key', async () => {
    const { row } = await run('quickdot', (req, res) => {
      AC.addUsage({ model: 'anthropic/claude-haiku-5.5', inputTokens: 500, outputTokens: 90, userCostUsd: 0, paidBy: 'quickmind' });
      res.end();
    });
    expect(row.params[P.paidBy]).toBe('quickmind');
    expect(row.params[P.usd]).toBe(0);
    expect(row.params[P.provider]).toBe(null);
  });

  it('a data source that failed: listed with its tool and time, and the request is a warning', async () => {
    const { row } = await run('command', (req, res) => {
      AC.addSource({ name: 'Compass', tool: 'find', ms: 1210.4, ok: true });
      AC.addSource({ name: 'Compass', tool: 'get', ms: 300, ok: false, error: 'HTTP 403 Forbidden' });
      res.write(sse({ type: 'chunk', content: 'x' }));
      res.end();
    });
    expect(JSON.parse(row.params[P.sources])).toEqual([
      { name: 'Compass', tool: 'find', ms: 1210, ok: true },
      { name: 'Compass', tool: 'get', ms: 300, ok: false, error: 'HTTP 403 Forbidden' },
    ]);
    expect(row.params[P.status]).toBe('warn');
    expect(row.params[P.code]).toBe('data_source');
  });

  it('nothing is added after the row is written (memory work after the answer is not this request\'s)', async () => {
    let later;
    const { row } = await run('command', (req, res) => { res.end(); later = () => AC.addUsage({ model: 'x/y', inputTokens: 1, outputTokens: 1 }); });
    later();
    expect(row.params[P.tin]).toBe(0);
    expect(AC.current()).toBe(null);
  });
});

describe('the app that sent it', () => {
  it('version and platform from x-qm-app; update state from x-qm-update; nonsense is nothing', () => {
    const r = (h) => AC.parseApp(fakeReq({ headers: h }));
    expect(r({ 'x-qm-app': '1.0.15 darwin', 'x-qm-update': 'failed:1.0.16' })).toEqual({ version: '1.0.15', platform: 'mac', update: 'failed', updateVersion: '1.0.16' });
    expect(r({ 'x-qm-app': '1.0.14 win32', 'x-qm-update': 'none' })).toEqual({ version: '1.0.14', platform: 'windows', update: 'none', updateVersion: null });
    expect(r({ 'x-qm-app': '<script>', 'x-qm-update': 'exploded' })).toEqual({ version: null, platform: null, update: null, updateVersion: null });
    expect(r({})).toEqual({ version: null, platform: null, update: null, updateVersion: null });
  });

  it('the row carries the version and platform', async () => {
    const { row } = await run('dictation', (req, res) => res.json({ ok: true }), { headers: { 'x-qm-app': '1.0.15 win32' } });
    expect([row.params[P.ver], row.params[P.plat]]).toEqual(['1.0.15', 'windows']);
  });

  it('each member\'s app and last moment seen: written at most every 5 minutes unless it changed', () => {
    const q = [];
    const sdb = { query: async (sql, params) => { q.push(params); return { rowCount: 1 }; } };
    const req = (h) => fakeReq({ sub: `seen-${Math.random()}`.slice(0, 12), headers: h });
    const r1 = req({ 'x-qm-app': '1.0.15 darwin', 'x-qm-update': 'none' });
    AC.seen(r1, { db: sdb, now: 1_000_000 });
    AC.seen(r1, { db: sdb, now: 1_000_000 + 60_000 });
    expect(q).toHaveLength(1);
    r1.get = (h) => ({ 'x-qm-app': '1.0.15 darwin', 'x-qm-update': 'downloaded:1.0.16' })[h];
    AC.seen(r1, { db: sdb, now: 1_000_000 + 120_000 });
    expect(q).toHaveLength(2);
    expect(q[1]).toEqual([CO, r1.user.sub, '1.0.15', 'mac', 'downloaded', '1.0.16']);
    AC.seen(r1, { db: sdb, now: 1_000_000 + 120_000 + 5 * 60_000 + 1 });
    expect(q).toHaveLength(3);
    AC.seen(fakeReq({ company: null }), { db: sdb });
    expect(q).toHaveLength(3);
  });

  it('how an app stands against the company\'s newest build', () => {
    expect(AC.appStatus({ version: '1.0.15' }, '1.0.15')).toBe('up_to_date');
    expect(AC.appStatus({ version: '1.0.13' }, '1.0.15')).toBe('behind');
    expect(AC.appStatus({ version: '1.0.13', update: 'failed' }, '1.0.15')).toBe('cant_update');
    expect(AC.appStatus({ version: '1.0.14', update: 'downloaded' }, '1.0.15')).toBe('update_ready');
    expect(AC.appStatus({ version: '1.0.15' }, null)).toBe('unknown');
    expect(AC.appStatus({}, '1.0.15')).toBe('unknown');
    expect(AC.cmpVersion('1.0.10', '1.0.9')).toBe(1);
  });
});

describe('reading it: ranges, zones, CSV', () => {
  it('a range it does not know is this month; a zone it does not trust is UTC', () => {
    expect(AC.cleanRange('7d')).toBe('7d');
    expect(AC.cleanRange('forever')).toBe('month');
    expect(AC.cleanTz('America/New_York')).toBe('America/New_York');
    expect(AC.cleanTz("UTC'; DROP TABLE users; --")).toBe('UTC');
  });

  it('a CSV cell a spreadsheet would run as a formula is written as text', () => {
    expect(AC.csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(AC.csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(AC.csvCell('Dana, Ruiz')).toBe('"Dana, Ruiz"');
    expect(AC.csvCell(null)).toBe('');
  });
});

describe('wired where the work happens', () => {
  it('every person\'s AI request goes through it, before the key is resolved', () => {
    const ai = read('routes/ai.js');
    for (const [route, f] of [['/command', 'command'], ['/quickdot', 'quickdot'], ['/chat', 'chat']]) {
      expect(ai).toContain(`router.post('${route}', activity.track('${f}'), withLlmAuth,`);
    }
    expect(ai).toContain("router.post('/transcribe', activity.track('dictation_cleanup'),");
    expect(ai).toContain("router.post('/log-dictation', activity.track('dictation'),");
    const meetings = read('routes/meetings.js');
    expect(meetings).toContain("router.post('/summarize', activity.track('meeting'), withLlmAuthOrRefusal,");
    expect(meetings).toContain("router.post('/:id/resummarize', activity.track('meeting'), withLlmAuth,");
  });

  it('metering, the data sources, the gate and the daily prune feed it', () => {
    expect(read('usageMeter.js').match(/_activity\(\{ model: m\.model/g)).toHaveLength(2);
    expect(read('companyMcp.js')).toMatch(/addSource\(\{ name: v\.source, tool: v\.tool, ms: Date\.now\(\) - t0, ok: false/);
    expect(read('companyGate.js')).toContain("require('./companyActivity').seen(req)");
    expect(read('jobs.js')).toMatch(/_acquireJobLock\('company-activity-prune'/);
  });
});

afterAll(() => {});
