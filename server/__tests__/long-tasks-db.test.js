import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('long tasks, against a real database', () => {
  let pool, LT, RUN, endTurn;
  const saved = {};
  let seq = 0;
  const MODEL = 'anthropic/claude-sonnet-5.5';
  const JOB = { kind: 'convention', id: 'j-1', pollTool: 'get_result', cancelTool: 'stop_export', afterSeconds: 5 };

  const uuid = (k) => `00000000-0000-4000-9000-${String(k).padStart(12, '0')}`;
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

  async function user(companyId = null) {
    seq += 1;
    const { rows } = await pool.query('INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id', [uuid(700 + seq), `u${seq}@example.com`, `u${seq}`]);
    if (companyId) await pool.query('INSERT INTO company_members (company_id, user_id) VALUES ($1, $2)', [companyId, rows[0].id]);
    return rows[0].id;
  }
  async function company() {
    const { rows } = await pool.query(`INSERT INTO companies (name, seats) VALUES ('Org', 10) RETURNING id`);
    return rows[0].id;
  }
  async function chat(userId) {
    seq += 1;
    const id = `qm_test_${seq}`;
    await pool.query(`INSERT INTO conversations (id, user_id, title, message_count) VALUES ($1, $2, 'Sales', 2)`, [id, userId]);
    await pool.query(`INSERT INTO messages (conversation_id, role, content, position) VALUES ($1, 'user', 'export 2026 sales', 0), ($1, 'assistant', 'Started.', 1)`, [id]);
    return id;
  }
  async function job(userId, companyId = null, over = {}) {
    const r = await LT.create({
      userId, companyId, conversationId: over.conversationId || null, kind: 'data_job', request: 'export 2026 sales',
      input: { serverId: uuid(1), source: 'Sales', tool: 'start_export', job: JOB, model: over.model || MODEL },
      checkpoint: { lines: ['From Sales: started'] }, costCapUsd: 0.5, wallMs: 15 * 60 * 1000,
    });
    expect(r.ok).toBe(true);
    return r.task;
  }

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await require('../migrations').runMigrations();
    LT = require('../longTasks');
    RUN = require('../longTaskRunner');
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM long_tasks');
  });

  it('the migrations run again on a database that already has the tables and rows', async () => {
    const u = await user();
    await job(u);
    await require('../migrations').runMigrations();
    expect((await one('SELECT count(*)::int AS n FROM long_tasks')).n).toBe(1);
  });

  it('two runners claiming at once never take the same job, and one person runs one job at a time', async () => {
    const co = await company();
    const a = await user(co);
    const b = await user(co);
    for (let i = 0; i < 3; i++) await job(a, co);
    await job(b, co);
    const [r1, r2] = await Promise.all([LT.claim({ runner: 'r1' }), LT.claim({ runner: 'r2' })]);
    const ids = [...r1.claimed, ...r2.claimed].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(2);
    const running = (await pool.query(`SELECT user_id FROM long_tasks WHERE state = 'running'`)).rows.map((r) => r.user_id).sort();
    expect(running).toEqual([a, b].sort());
    expect((await LT.claim({ runner: 'r3' })).claimed).toEqual([]);
  });

  it('the server-wide and per-company limits queue jobs rather than refuse them', async () => {
    const co = await company();
    const users = [await user(co), await user(co), await user(co), await user(co)];
    for (const u of users) await job(u, co);
    const env = { ...process.env, LONG_TASKS_PER_COMPANY: '3' };
    expect((await LT.claim({ runner: 'r1', env })).claimed).toHaveLength(3);
    expect((await one(`SELECT count(*)::int AS n FROM long_tasks WHERE state = 'queued'`)).n).toBe(1);
    await pool.query('DELETE FROM long_tasks');
    for (const u of users) await job(u, co);
    expect((await LT.claim({ runner: 'r1', env: { ...process.env, LONG_TASKS_AT_ONCE: '1' } })).claimed).toHaveLength(1);
  });

  it('a person can have three jobs waiting; a fourth is refused with a plain message', async () => {
    const u = await user();
    for (let i = 0; i < 3; i++) await job(u);
    const r = await LT.create({ userId: u, kind: 'data_job', costCapUsd: 0.5, wallMs: 1000 });
    expect(r).toMatchObject({ ok: false, code: 'too_many' });
  });

  it('a lease is renewed only by its runner; a stale lease is taken over and counted; three interruptions end the job', async () => {
    const u = await user();
    const t = await job(u);
    const { claimed } = await LT.claim({ runner: 'r1' });
    expect(claimed[0].id).toBe(t.id);
    expect((await LT.renew(t.id, 'r1')).held).toBe(true);
    expect((await LT.renew(t.id, 'other')).held).toBe(false);

    for (let attempt = 1; attempt <= 2; attempt++) {
      await pool.query(`UPDATE long_tasks SET lease_until = NOW() - interval '1 second' WHERE id = $1`, [t.id]);
      const r = await LT.claim({ runner: `r${attempt + 1}` });
      expect(r.claimed.map((x) => [x.id, x.attempts, x.runner])).toEqual([[t.id, attempt, `r${attempt + 1}`]]);
    }
    await pool.query(`UPDATE long_tasks SET lease_until = NOW() - interval '1 second' WHERE id = $1`, [t.id]);
    const last = await LT.claim({ runner: 'r9' });
    expect(last.claimed).toEqual([]);
    expect(last.failed.map((x) => [x.id, x.state, x.error])).toEqual([[t.id, 'failed', 'It was interrupted too many times.']]);
  });

  it('a released job keeps its checkpoint and attempts, and is claimed again', async () => {
    const u = await user();
    const t = await job(u);
    await LT.claim({ runner: 'r1' });
    expect(await LT.save(t.id, 'r1', { checkpoint: { polls: 2, lines: ['x'] }, progress: 'Waiting for Sales', stepsDone: 2, spentUsd: 0.01 })).toBe(true);
    expect(await LT.save(t.id, 'other', { progress: 'nope' })).toBe(false);
    expect(await LT.release(t.id, 'r1')).toBe(true);
    const row = await one('SELECT * FROM long_tasks WHERE id = $1', [t.id]);
    expect([row.state, row.attempts, row.checkpoint, row.steps_done, Number(row.spent_usd)]).toEqual(['queued', 0, { polls: 2, lines: ['x'] }, 2, 0.01]);
    const again = await LT.claim({ runner: 'r2' });
    expect(again.claimed[0].checkpoint).toEqual({ polls: 2, lines: ['x'] });
  });

  it('cancel: a waiting job ends at once; a running one is flagged for its runner', async () => {
    const u = await user();
    const t1 = await job(u);
    const t2 = await job(u);
    await LT.claim({ runner: 'r1' });
    expect((await LT.requestCancel(u, t2.id)).state).toBe('cancelled');
    const r = await LT.requestCancel(u, t1.id);
    expect([r.state, r.cancel_requested]).toEqual(['running', true]);
    expect(await LT.renew(t1.id, 'r1')).toEqual({ held: true, cancel: true });
    expect(await LT.requestCancel(await user(), t1.id)).toBeNull();
  });

  function runnerWith(over) {
    const seen = { polls: 0, completes: 0, cancels: [], txns: [] };
    const fakes = {
      redis: () => null,
      wait: async () => {},
      gate: async () => ({ ok: true, auth: null }),
      meter: () => {},
      recordTool: () => { seen.txns.push(require('../usageMeter').currentTxn().id); },
      complete: async (_s, _u, _m, _max, opts) => { seen.completes += 1; opts.onUsage({ prompt_tokens: 1000, completion_tokens: 100 }); return 'Sales 2026: 42 rows.'; },
      cancel: async (...a) => { seen.cancels.push(a); return true; },
      ...over(seen),
    };
    return { seen, fakes };
  }
  async function settle(r) {
    for (let i = 0; i < 200 && r.inFlight.size; i++) await new Promise((x) => setTimeout(x, 20));
  }

  it('a deploy mid-job: the runner stops, the job waits with its checkpoint, and a new runner finishes it from there', async () => {
    const co = await company();
    const u = await user(co);
    const conv = await chat(u);
    const t = await job(u, co, { conversationId: conv });
    let A;
    const { seen, fakes } = runnerWith((s) => ({
      poll: async () => {
        s.polls += 1;
        if (s.polls === 2) A.stop({ graceMs: 2000 });
        if (s.polls < 3) return { status: 'running', progress: `${s.polls * 30}%` };
        return { status: 'done', text: 'ROWS 42' };
      },
    }));
    A = RUN.createRunner({ ...fakes, runnerId: 'A' });
    await A.tick();
    await settle(A);
    const paused = await one('SELECT * FROM long_tasks WHERE id = $1', [t.id]);
    expect([paused.state, paused.attempts, paused.checkpoint.polls, paused.steps_done, paused.progress]).toEqual(['queued', 0, 2, 2, 'Sales: 60%']);

    const B = RUN.createRunner({ ...fakes, runnerId: 'B' });
    await B.tick();
    await settle(B);
    const row = await one('SELECT * FROM long_tasks WHERE id = $1', [t.id]);
    expect([row.state, row.checkpoint, row.error, row.progress]).toEqual(['done', {}, null, 'Done']);
    expect(seen.polls).toBe(3);
    expect(seen.completes).toBe(1);
    expect(Number(row.spent_usd)).toBeCloseTo((1000 * 2 + 100 * 10) / 1e6, 6);
    const msg = await one('SELECT content, position FROM messages WHERE conversation_id = $1 ORDER BY position DESC LIMIT 1', [conv]);
    expect(msg).toEqual({ content: 'Sales 2026: 42 rows.', position: 2 });
    expect(row.result_message_pos).toBe(2);
    expect((await one('SELECT message_count FROM conversations WHERE id = $1', [conv])).message_count).toBe(3);
    const note = await one('SELECT title, body, conversation_id, fired FROM reminders WHERE user_id = $1', [u]);
    expect(note).toEqual({ title: 'Your long task is done', body: 'The answer from Sales is in your chat.', conversation_id: conv, fired: false });
    const steps = (await pool.query('SELECT label, ok FROM long_task_steps WHERE task_id = $1 ORDER BY id', [t.id])).rows;
    expect(steps.map((s) => s.label)).toEqual(['Checked Sales', 'Checked Sales', 'Sales finished the job']);
    expect(seen.txns).toEqual([t.id, t.id, t.id]);
    expect((await LT.pendingResults(u)).map((r) => r.id)).toEqual([t.id]);
    expect(await LT.markDelivered(u, t.id)).toBe(true);
    expect(await LT.pendingResults(u)).toEqual([]);
  });

  it('cancel while running: the source is told to cancel, nothing is added to the chat, no notice', async () => {
    const u = await user();
    const conv = await chat(u);
    const t = await job(u, null, { conversationId: conv });
    let C;
    const { seen, fakes } = runnerWith((s) => ({
      poll: async () => {
        s.polls += 1;
        await LT.requestCancel(u, t.id);
        C.cancelLocal(t.id);
        return { status: 'running' };
      },
    }));
    const slowEnd = {
      query: async (sql, params) => {
        if (/UPDATE long_tasks SET state = \$3/.test(sql)) await new Promise((x) => setTimeout(x, 300));
        return pool.query(sql, params);
      },
      connect: () => pool.connect(),
    };
    C = RUN.createRunner({ ...fakes, runnerId: 'C', db: slowEnd });
    await C.tick();
    await settle(C);
    const row = await one('SELECT state, progress FROM long_tasks WHERE id = $1', [t.id]);
    expect(row).toEqual({ state: 'cancelled', progress: 'Cancelled' });
    expect(seen.cancels).toEqual([[uuid(1), u, JOB]]);
    expect(seen.completes).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [conv])).n).toBe(2);
    expect((await one('SELECT count(*)::int AS n FROM reminders WHERE user_id = $1', [u])).n).toBe(0);
  });

  it('with the switch off (the default), a job does not run: it fails closed and says why in the chat', async () => {
    const co = await company();
    const u = await user(co);
    const conv = await chat(u);
    const t = await job(u, co, { conversationId: conv });
    const { seen, fakes } = runnerWith((s) => ({ poll: async () => { s.polls += 1; return { status: 'done', text: 'x' }; } }));
    delete fakes.gate;
    const D = RUN.createRunner({ ...fakes, runnerId: 'D' });
    await D.tick();
    await settle(D);
    const row = await one('SELECT state, error FROM long_tasks WHERE id = $1', [t.id]);
    expect(row).toEqual({ state: 'failed', error: 'Long tasks are turned off for your organization.' });
    expect(seen.polls).toBe(0);
    const msg = await one('SELECT content FROM messages WHERE conversation_id = $1 ORDER BY position DESC LIMIT 1', [conv]);
    expect(msg.content).toBe('The job on Sales did not finish: Long tasks are turned off for your organization.');
  });

  async function overBudget(co, member) {
    await require('../companyBudget').set(co, { limitUsd: 1, warnPct: 80 });
    await pool.query(`INSERT INTO usage_events (user_id, kind, endpoint, paid_by, user_cost_usd) VALUES ($1, 'llm', 'command', 'company', 2)`, [member]);
  }

  it('a company that reached its monthly AI budget: a waiting job is not claimed; it ends with a plain message in the chat and a notice', async () => {
    const co = await company();
    const u = await user(co);
    const conv = await chat(u);
    const t = await job(u, co, { conversationId: conv });
    const free = await company();
    const v = await user(free);
    await require('../companyBudget').set(free, { limitUsd: 100, warnPct: 80 });
    const t2 = await job(v, free);
    await overBudget(co, u);
    const { fakes } = runnerWith((s) => ({ poll: async () => { s.polls += 1; return s.polls > 20 ? { status: 'failed', error: 'test guard' } : { status: 'running' }; } }));
    const E = RUN.createRunner({ ...fakes, runnerId: 'E', gate: async () => ({ ok: true, auth: null }) });
    await E.tick();
    for (const id of [...E.inFlight.keys()]) { await LT.requestCancel(v, id); E.cancelLocal(id); }
    await settle(E);
    const row = await one('SELECT state, error, started_at FROM long_tasks WHERE id = $1', [t.id]);
    expect(row).toEqual({ state: 'failed', error: LT.BUDGET_REACHED, started_at: null });
    expect((await one('SELECT started_at FROM long_tasks WHERE id = $1', [t2.id])).started_at).not.toBeNull();
    const msg = await one('SELECT content FROM messages WHERE conversation_id = $1 ORDER BY position DESC LIMIT 1', [conv]);
    expect(msg.content).toBe(`The job on Sales did not finish: ${LT.BUDGET_REACHED}`);
    expect((await one('SELECT title, body FROM reminders WHERE user_id = $1', [u]))).toEqual({ title: 'Your long task did not finish', body: LT.BUDGET_REACHED });
  });

  it('the budget reached while a job runs: it finishes the poll it is on, then stops with the same message', async () => {
    const co = await company();
    const u = await user(co);
    const conv = await chat(u);
    const t = await job(u, co, { conversationId: conv });
    const { seen, fakes } = runnerWith((s) => ({
      poll: async () => { s.polls += 1; if (s.polls === 1) await overBudget(co, u); return s.polls > 20 ? { status: 'failed', error: 'test guard' } : { status: 'running' }; },
    }));
    const G = RUN.createRunner({ ...fakes, runnerId: 'G' });
    await G.tick();
    await settle(G);
    const row = await one('SELECT state, error, steps_done FROM long_tasks WHERE id = $1', [t.id]);
    expect(row).toEqual({ state: 'failed', error: LT.BUDGET_REACHED, steps_done: 1 });
    expect(seen.polls).toBe(1);
    expect(seen.completes).toBe(0);
    expect(seen.cancels).toHaveLength(1);
  });

  it('no budget set: nothing is blocked, however much was spent', async () => {
    const co = await company();
    const u = await user(co);
    await pool.query(`INSERT INTO usage_events (user_id, kind, endpoint, paid_by, user_cost_usd) VALUES ($1, 'llm', 'command', 'company', 5000)`, [u]);
    await job(u, co);
    expect((await LT.claim({ runner: 'r1' })).claimed).toHaveLength(1);
  });

  it('claiming is fair across companies: a company with many waiting jobs does not keep another one waiting', async () => {
    const busy = await company();
    process.env.LONG_TASKS_QUEUED_PER_COMPANY = '100';
    try {
      for (let i = 0; i < 20; i++) {
        const u = await user(busy);
        for (let k = 0; k < 3; k++) await job(u, busy);
      }
    } finally { delete process.env.LONG_TASKS_QUEUED_PER_COMPANY; }
    const other = await company();
    const o = await user(other);
    const late = await job(o, other);
    const { claimed } = await LT.claim({ runner: 'r1', env: { ...process.env, LONG_TASKS_AT_ONCE: '4', LONG_TASKS_PER_COMPANY: '3' } });
    expect(claimed.map((r) => r.id)).toContain(late.id);
    expect(claimed.filter((r) => r.company_id === busy)).toHaveLength(3);
  });

  it('a company has a limit on waiting jobs too', async () => {
    const co = await company();
    const env = { ...process.env, LONG_TASKS_QUEUED_PER_COMPANY: '2' };
    const make = async () => LT.create({ userId: await user(co), companyId: co, kind: 'data_job', costCapUsd: 0.5, wallMs: 1000 }, { env });
    expect((await make()).ok).toBe(true);
    expect((await make()).ok).toBe(true);
    expect(await make()).toMatchObject({ ok: false, code: 'company_busy' });
  });

  it('cancelAllFor stops waiting and running jobs and asks the source to cancel each', async () => {
    const co = await company();
    const a = await user(co);
    const b = await user(co);
    const t1 = await job(a, co);
    const t2 = await job(b, co);
    await LT.claim({ runner: 'r1' });
    await pool.query(`UPDATE long_tasks SET state = 'queued', runner = NULL WHERE id = $1`, [t2.id]);
    const asked = [];
    expect(await LT.cancelAllFor({ companyId: co, why: 'Stopped: test' }, { cancel: async (...x) => { asked.push(x[1]); } })).toBe(2);
    const rows = (await pool.query('SELECT id, state, cancel_requested FROM long_tasks WHERE company_id = $1 ORDER BY created_at', [co])).rows;
    expect(rows.map((r) => [r.id, r.state, r.cancel_requested])).toEqual([[t1.id, 'running', true], [t2.id, 'cancelled', true]]);
    expect(asked.sort()).toEqual([a, b].sort());
  });

  it('removing someone from one organization stops only their jobs there, and only after they were removed', async () => {
    const co = await company();
    const other = await company();
    const admin = await user(co);
    await pool.query(`UPDATE company_members SET role = 'admin' WHERE user_id = $1`, [admin]);
    const m = await user(other);
    const theirs = await job(m, other);
    await expect(require('../companies').removeMember(co, m)).rejects.toMatchObject({ status: 404 });
    expect((await one('SELECT state, cancel_requested FROM long_tasks WHERE id = $1', [theirs.id]))).toEqual({ state: 'queued', cancel_requested: false });
    await pool.query(`UPDATE company_members SET company_id = $1 WHERE user_id = $2`, [co, m]);
    const here = await job(m, co);
    await require('../companies').removeMember(co, m);
    expect((await one('SELECT state FROM long_tasks WHERE id = $1', [here.id])).state).toBe('cancelled');
    expect((await one('SELECT state, cancel_requested FROM long_tasks WHERE id = $1', [theirs.id]))).toEqual({ state: 'queued', cancel_requested: false });
  });

  it('cancelAllFor with a person and an organization stops only that person\'s jobs in that organization', async () => {
    const a = await company();
    const b = await company();
    const u = await user(a);
    const inA = await job(u, a);
    const inB = await job(u, b);
    const other = await job(await user(a), a);
    expect(await LT.cancelAllFor({ userId: u, companyId: a, why: 'Stopped: test' }, { cancel: async () => {} })).toBe(1);
    const st = async (t) => (await one('SELECT state FROM long_tasks WHERE id = $1', [t.id])).state;
    expect([await st(inA), await st(inB), await st(other)]).toEqual(['cancelled', 'queued', 'queued']);
  });

  it('switching long tasks off, removing a member or deleting an account stops their jobs', async () => {
    const F = require('../companyFeatures');
    const co = await company();
    const admin = await user(co);
    await pool.query(`UPDATE company_members SET role = 'admin' WHERE user_id = $1`, [admin]);
    const m = await user(co);
    await F.set(co, { longTasks: true });
    const t1 = await job(m, co);
    await F.set(co, { longTasks: false });
    expect((await one('SELECT state FROM long_tasks WHERE id = $1', [t1.id])).state).toBe('cancelled');
    const t2 = await job(m, co);
    await require('../companies').removeMember(co, m);
    expect((await one('SELECT state, error FROM long_tasks WHERE id = $1', [t2.id]))).toEqual({ state: 'cancelled', error: 'Stopped: the person left the organization' });
    const src = require('fs').readFileSync(require.resolve('../accountDeletion.js'), 'utf8');
    expect(src.indexOf('cancelAllFor({ userId')).toBeGreaterThan(0);
    expect(src.indexOf('cancelAllFor({ userId')).toBeLessThan(src.indexOf("DELETE FROM users WHERE id = $1"));
    const del = require('fs').readFileSync(require.resolve('../companies.js'), 'utf8');
    expect(del.indexOf("cancelAllFor({ companyId: company.id")).toBeLessThan(del.indexOf("DELETE FROM companies WHERE id = $1"));
  });

  it('finished jobs and their steps are pruned after 30 days', async () => {
    const u = await user();
    const t = await job(u);
    await LT.claim({ runner: 'r1' });
    await LT.addStep(t.id, { kind: 'poll', label: 'Checked Sales' });
    await LT.finish(t.id, 'r1', { state: 'done' });
    expect(await LT.prune({ now: new Date(Date.now() + 29 * 86400000) })).toBe(0);
    expect(await LT.prune({ now: new Date(Date.now() + 31 * 86400000) })).toBe(1);
    expect((await one('SELECT count(*)::int AS n FROM long_task_steps')).n).toBe(0);
  });

  it('deleting the account removes its jobs', async () => {
    const u = await user();
    await job(u);
    await pool.query('DELETE FROM users WHERE id = $1', [u]);
    expect((await one('SELECT count(*)::int AS n FROM long_tasks WHERE user_id = $1', [u])).n).toBe(0);
  });
});
