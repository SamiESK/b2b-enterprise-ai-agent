import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('background calculations, against a real database', () => {
  let pool, LT, RUN, CALC, GF, sandbox, endTurn;
  const saved = {};
  let seq = 0;
  const MODEL = 'anthropic/claude-sonnet-5.5';
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('chart')]);

  const uuid = (k) => `00000000-0000-4000-9000-${String(k).padStart(12, '0')}`;
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const call = (name, args) => ({ id: `c${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const say = (content, calls = []) => ({ choices: [{ message: { content, tool_calls: calls.length ? calls : undefined } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
  const okRun = (over = {}) => ({ ok: true, stdout: 'total 42', stderr: '', charts: [], tables: [], stdoutTruncated: false, chartsDropped: 0, ...over });

  async function user(companyId = null) {
    seq += 1;
    const { rows } = await pool.query('INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id', [uuid(900 + seq), `c${seq}@example.com`, `c${seq}`]);
    if (companyId) await pool.query('INSERT INTO company_members (company_id, user_id) VALUES ($1, $2)', [companyId, rows[0].id]);
    return rows[0].id;
  }
  async function company() {
    const { rows } = await pool.query(`INSERT INTO companies (name, seats) VALUES ('Org', 10) RETURNING id`);
    return rows[0].id;
  }
  async function chat(userId) {
    seq += 1;
    const id = `qm_calc_${seq}`;
    await pool.query(`INSERT INTO conversations (id, user_id, title, message_count) VALUES ($1, $2, 'Sales', 2)`, [id, userId]);
    await pool.query(`INSERT INTO messages (conversation_id, role, content, position) VALUES ($1, 'user', 'forecast', 0), ($1, 'assistant', 'Started.', 1)`, [id]);
    return id;
  }
  const an = (task = 'forecast 2027') => ({ result: { background: { task } }, files: [{ name: 'sales.csv', text: 'month,total\n1,10\n' }], dropped: 0 });
  async function start(userId, companyId, conversationId = null) {
    return CALC.startFromAnalysis(an(), { userId, companyId, conversationId, request: 'forecast next year', model: MODEL, deps: { kick: () => {} } });
  }
  async function openCalcs(userId) {
    return (await pool.query(`SELECT * FROM long_tasks WHERE user_id = $1 AND kind = 'calculation' ORDER BY created_at`, [userId])).rows;
  }

  function runnerWith(calc, extra = {}) {
    const seen = { completes: 0 };
    return {
      seen,
      fakes: {
        redis: () => null,
        wait: async () => {},
        gate: async () => ({ ok: true, auth: null }),
        meter: () => {},
        recordTool: () => {},
        budget: async () => null,
        complete: async (_s, _u, _m, _max, opts) => { seen.completes += 1; opts.onUsage({ prompt_tokens: 1000, completion_tokens: 100 }); return 'Forecast for 2027: 50.'; },
        calc: { enabled: async () => true, limiter: new sandbox.Limiter(2), meter: () => {}, ...calc },
        ...extra,
      },
    };
  }
  async function settle(r) {
    for (let i = 0; i < 300 && r.inFlight.size; i++) await new Promise((x) => setTimeout(x, 20));
  }

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'ANALYSIS_RUNS_PER_DAY']) saved[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await require('../migrations').runMigrations();
    LT = require('../longTasks');
    RUN = require('../longTaskRunner');
    CALC = require('../longTaskCalc');
    GF = require('../generatedFiles');
    sandbox = require('../sandboxClient');
  }, WAIT_MS + 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await pool.end(); } catch { }
    if (endTurn) await endTurn();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM long_tasks');
    await pool.query('DELETE FROM usage_events');
    delete process.env.ANALYSIS_RUNS_PER_DAY;
  });

  it('starting saves a calculation job with its files; at most one per person and two per company at once', async () => {
    const co = await company();
    const a = await user(co);
    const b = await user(co);
    const c = await user(co);
    expect(await start(a, co)).toContain('handed to a background job');
    const [t] = await openCalcs(a);
    expect([t.kind, t.state, t.input.files, t.input.task, Number(t.cost_cap_usd), t.wall_ms]).toEqual(
      ['calculation', 'queued', [{ name: 'sales.csv', source: null, text: 'month,total\n1,10\n' }], 'forecast 2027', 1, 15 * 60 * 1000]);
    expect(await start(a, co)).toContain(CALC.WHY.calc_user_busy);
    expect(await start(b, co)).toContain('handed to a background job');
    expect(await start(c, co)).toContain(CALC.WHY.calc_company_busy);
    expect((await one(`SELECT count(*)::int AS n FROM long_tasks WHERE company_id = $1`, [co])).n).toBe(2);
    const other = await user(await company());
    const all = await Promise.all([start(other, null), start(other, null), start(other, null)]);
    expect(all.filter((x) => x.includes('handed to a background job'))).toHaveLength(1);
  });

  it('many starts at once with a small pool: one short transaction each, no stall, the limits still hold', async () => {
    const { Pool } = require('pg');
    const small = new Pool({ connectionString: URL_, max: 3, connectionTimeoutMillis: 2000 });
    try {
      const co = await company();
      const people = [];
      for (let i = 0; i < 6; i++) people.push(await user(co));
      const solo = await user();
      const go = (u, c) => CALC.startFromAnalysis(an(), { userId: u, companyId: c, request: 'forecast', model: MODEL, deps: { db: small, kick: () => {} } });
      const t0 = Date.now();
      const out = await Promise.all([
        ...people.flatMap((u) => [go(u, co), go(u, co)]),
        ...Array.from({ length: 6 }, () => go(solo, null)),
      ]);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(out.filter((x) => x.includes(CALC.WHY.failed) || x.includes(CALC.WHY.busy))).toEqual([]);
      expect(out.filter((x) => x.includes('handed to a background job'))).toHaveLength(3);
      expect((await one(`SELECT count(*)::int AS n FROM long_tasks WHERE company_id = $1`, [co])).n).toBe(2);
      expect((await openCalcs(solo))).toHaveLength(1);
      expect([small.totalCount <= 3, small.waitingCount]).toEqual([true, 0]);
    } finally {
      await small.end();
    }
  });

  it('a start that waits too long for the start check says the server is busy instead of holding its connection', async () => {
    const u = await user();
    const hold = await pool.connect();
    try {
      await hold.query('BEGIN');
      await hold.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`long_tasks:user:${u}`]);
      const t0 = Date.now();
      const r = await LT.create({ userId: u, kind: 'calculation', costCapUsd: 1, wallMs: 60000, perKind: { perUser: 1, perCompany: 2 } }, { db: pool, lockWaitMs: 300 });
      expect(r).toEqual({ ok: false, code: 'busy' });
      expect(Date.now() - t0).toBeLessThan(3000);
    } finally {
      await hold.query('ROLLBACK').catch(() => {});
      hold.release();
    }
    expect(await openCalcs(u)).toEqual([]);
  }, 10000);

  it('the task list and pending results do not load the input files', async () => {
    const u = await user();
    const conv = await chat(u);
    await start(u, null, conv);
    const [full] = await openCalcs(u);
    await pool.query(`UPDATE long_tasks SET input = input || '{"outputs":[{"name":"f.png","mime":"image/png","size":3}]}'::jsonb WHERE id = $1`, [full.id]);
    const [listed] = await LT.list(u);
    expect(full.input.files).toHaveLength(1);
    expect(listed.input).toEqual({ outputs: [{ name: 'f.png', mime: 'image/png', size: 3 }] });
    const [again] = await openCalcs(u);
    expect(LT.publicTask(listed)).toEqual(LT.publicTask(again));
    await pool.query(`UPDATE long_tasks SET state = 'done', finished_at = NOW() WHERE id = $1`, [full.id]);
    const [pending] = await LT.pendingResults(u);
    expect(pending.input.files).toBeUndefined();
    expect(LT.promptBlock([pending])).toContain('a background calculation');
  });

  it('deleting the chat while the job keeps its files: the files are removed and nothing is written', async () => {
    const u = await user();
    const conv = await chat(u);
    await start(u, null, conv);
    const [t] = await openCalcs(u);
    let removed = false;
    let runs = 0;
    const { seen, fakes } = runnerWith({
      toolCompletion: async () => (runs ? say('Forecast is 50.') : say('', [call('run_python', { code: 'x' })])),
      run: async () => { runs += 1; return okRun({ charts: [{ name: 'forecast.png', buffer: PNG }], tables: [{ name: 'forecast.csv', csv: 'm,v\n1,50\n' }] }); },
      keep: async (...a) => {
        const ok = await GF.keep(...a);
        if (!removed) {
          removed = true;
          const gone = await LT.removeForChat(u, conv, { waitMs: 10 });
          await CALC.forgetOutputs(u, gone.tasks);
        }
        return ok;
      },
    });
    const R = RUN.createRunner({ ...fakes, runnerId: 'D' });
    await R.tick();
    await settle(R);
    expect(removed).toBe(true);
    expect(seen.completes).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM long_tasks WHERE id = $1', [t.id])).n).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM generated_files WHERE user_id = $1', [u])).n).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [conv])).n).toBe(2);
  });

  it('the daily limit is shared with interactive analysis: no start when it is reached', async () => {
    process.env.ANALYSIS_RUNS_PER_DAY = '2';
    const u = await user();
    const AN = require('../agent/analysisLoop');
    expect(await AN.reserveRun(u, 2)).toBeTruthy();
    expect(await AN.reserveRun(u, 2)).toBeTruthy();
    expect(await start(u, null)).toContain(CALC.WHY.limit);
    expect(await openCalcs(u)).toEqual([]);
  });

  it('a restart mid-run: the job waits with its runs counted, a new runner finishes it, the result and charts reach the chat', async () => {
    const co = await company();
    const u = await user(co);
    const conv = await chat(u);
    await start(u, co, conv);
    const [t] = await openCalcs(u);
    let A;
    let runs = 0;
    const model = { n: 0 };
    const calc = {
      toolCompletion: async () => {
        model.n += 1;
        return runs >= 3 ? say('Forecast is 50.') : say('', [call('run_python', { code: 'x' })]);
      },
      run: async (job, opts) => {
        runs += 1;
        if (runs === 2) {
          A.stop({ graceMs: 3000 });
          return new Promise((resolve, reject) => {
            const no = () => reject(new sandbox.SandboxError('cancelled', null, { cancelled: true }));
            if (opts.signal.aborted) no(); else opts.signal.addEventListener('abort', no);
          });
        }
        return okRun({ charts: runs === 3 ? [{ name: 'forecast.png', buffer: PNG }] : [], tables: runs === 3 ? [{ name: 'forecast.csv', csv: 'm,v\n1,50\n' }] : [] });
      },
    };
    const { seen, fakes } = runnerWith(calc);
    A = RUN.createRunner({ ...fakes, runnerId: 'A' });
    await A.tick();
    await settle(A);
    const paused = await one('SELECT * FROM long_tasks WHERE id = $1', [t.id]);
    expect([paused.state, paused.attempts, paused.checkpoint.runs, paused.input.files.length]).toEqual(['queued', 0, 2, 1]);
    expect((await one(`SELECT count(*)::int AS n FROM usage_events WHERE user_id = $1 AND endpoint = 'analysis-run'`, [u])).n).toBe(1);

    const B = RUN.createRunner({ ...fakes, runnerId: 'B' });
    await B.tick();
    await settle(B);
    const row = await one('SELECT * FROM long_tasks WHERE id = $1', [t.id]);
    expect([row.state, row.error, row.progress, row.checkpoint]).toEqual(['done', null, 'Done', {}]);
    expect(row.input.files).toBeUndefined();
    expect(row.input.outputs.map((o) => o.name)).toEqual(['forecast.png', 'forecast.csv']);
    expect(runs).toBe(3);
    expect(seen.completes).toBe(1);
    expect((await one(`SELECT count(*)::int AS n FROM usage_events WHERE user_id = $1 AND endpoint = 'analysis-run'`, [u])).n).toBe(2);
    const msg = await one('SELECT content, position FROM messages WHERE conversation_id = $1 ORDER BY position DESC LIMIT 1', [conv]);
    expect(msg.position).toBe(2);
    expect(msg.content).toContain('Forecast for 2027: 50.');
    expect(msg.content).toContain('Files from this calculation, kept for 24 hours: forecast.png, forecast.csv.');
    const note = await one('SELECT title, body, conversation_id FROM reminders WHERE user_id = $1', [u]);
    expect(note).toEqual({ title: 'Your long task is done', body: 'The result of your calculation is in your chat.', conversation_id: conv });
    const file = await GF.find(u, CALC.outputSpec(t.id, 'forecast.png'));
    expect(file.buffer.equals(PNG)).toBe(true);
    expect(LT.publicTask(row).files.map((f) => f.name)).toEqual(['forecast.png', 'forecast.csv']);
  });

  it('cancel during a run stops the sandbox run and the loop; nothing goes in the chat and the files are dropped', async () => {
    const u = await user();
    const conv = await chat(u);
    await start(u, null, conv);
    const [t] = await openCalcs(u);
    let C;
    let aborted = false;
    let calls = 0;
    const { seen, fakes } = runnerWith({
      toolCompletion: async () => { calls += 1; return say('', [call('run_python', { code: 'x' })]); },
      run: async (job, opts) => {
        setTimeout(async () => { await LT.requestCancel(u, t.id); C.cancelLocal(t.id); }, 20);
        return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => { aborted = true; reject(new sandbox.SandboxError('cancelled', null, { cancelled: true })); }));
      },
    });
    C = RUN.createRunner({ ...fakes, runnerId: 'C' });
    await C.tick();
    await settle(C);
    const row = await one('SELECT state, progress, input FROM long_tasks WHERE id = $1', [t.id]);
    expect([row.state, row.progress, row.input.files]).toEqual(['cancelled', 'Cancelled', undefined]);
    expect(aborted).toBe(true);
    expect(calls).toBe(1);
    expect(seen.completes).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [conv])).n).toBe(2);
    expect((await one(`SELECT count(*)::int AS n FROM usage_events WHERE user_id = $1 AND endpoint = 'analysis-run'`, [u])).n).toBe(0);
  });

  it('a failed calculation says why in the chat and in the notice', async () => {
    const u = await user();
    const conv = await chat(u);
    await start(u, null, conv);
    const { fakes } = runnerWith({
      toolCompletion: async () => say('', [call('run_python', { code: 'x' })]),
      run: async () => { throw new sandbox.SandboxError('unreachable'); },
    });
    const R = RUN.createRunner({ ...fakes, runnerId: 'F' });
    await R.tick();
    await settle(R);
    const msg = await one('SELECT content FROM messages WHERE conversation_id = $1 ORDER BY position DESC LIMIT 1', [conv]);
    expect(msg.content).toBe('The background calculation did not finish: The calculation could not be done: the calculation service could not be reached.');
    const note = await one('SELECT title, body FROM reminders WHERE user_id = $1', [u]);
    expect(note.title).toBe('Your long task did not finish');
  });

  it('deleting the chat removes the job, its inputs and its kept files; turning data analysis off cancels only calculations', async () => {
    const co = await company();
    const u = await user(co);
    const conv = await chat(u);
    await start(u, co, conv);
    const [t] = await openCalcs(u);
    await pool.query(`UPDATE long_tasks SET input = input || '{"outputs":[{"name":"f.png","mime":"image/png","size":3}]}'::jsonb WHERE id = $1`, [t.id]);
    await GF.keep(u, CALC.outputSpec(t.id, 'f.png'), { filename: 'f.png', mime: 'image/png', buffer: PNG });
    const other = await chat(u);
    await pool.query(`UPDATE long_tasks SET state = 'done', finished_at = NOW() WHERE id = $1`, [t.id]);
    await start(u, co, other);
    const gone = await LT.removeForChat(u, conv);
    expect(gone.removed).toBe(1);
    expect(await CALC.forgetOutputs(u, gone.tasks)).toBe(1);
    expect(await GF.find(u, CALC.outputSpec(t.id, 'f.png'))).toBeNull();
    expect((await openCalcs(u)).map((r) => r.conversation_id)).toEqual([other]);

    const F = require('../companyFeatures');
    await F.set(co, { dataAnalysis: true });
    await F.set(co, { dataAnalysis: false });
    const [left] = await openCalcs(u);
    expect([left.state, left.error, left.input.files]).toEqual(['cancelled', 'Stopped: data analysis was turned off for the organization', undefined]);

    await start(u, co, other);
    await require('../accountDeletion').deleteAccount({ userId: u, sub: null }).catch(() => pool.query('DELETE FROM users WHERE id = $1', [u]));
    expect((await one('SELECT count(*)::int AS n FROM long_tasks WHERE user_id = $1', [u])).n).toBe(0);
  });
});
