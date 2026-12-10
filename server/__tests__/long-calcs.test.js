import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';

const require = createRequire(import.meta.url);
const AN = require('../agent/analysisLoop');
const CALC = require('../longTaskCalc');
const sandbox = require('../sandboxClient');
const LT = require('../longTasks');

const MODEL = 'anthropic/claude-sonnet-5.5';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('chart')]);

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const say = (content, calls = []) => ({ choices: [{ message: { content, tool_calls: calls.length ? calls : undefined } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } });

function script(replies) {
  const seen = [];
  return {
    seen,
    fn: async (model, messages, remaining, tools) => {
      seen.push({ tools: tools.map((t) => t.function.name), system: messages[0].content, n: messages.length });
      const r = replies[Math.min(seen.length - 1, replies.length - 1)];
      return typeof r === 'function' ? r() : r;
    },
  };
}

const okRun = (over = {}) => ({ ok: true, stdout: 'total 42', stderr: '', charts: [], tables: [], stdoutTruncated: false, chartsDropped: 0, ...over });

function ctxFor({ signal = new AbortController().signal, budgetStop = null, saves = [], steps = [], calc = {}, complete, now = () => Date.now() } = {}) {
  const ctx = {
    signal,
    now,
    sleep: async () => {},
    abortable: (p) => new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('aborted'));
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      Promise.resolve(p).then(resolve, reject);
    }),
    save: async (p) => { saves.push(JSON.parse(JSON.stringify(p))); return true; },
    step: async (s) => { steps.push(s); },
    budgetStop,
    deps: {
      db: { query: async () => ({ rows: [], rowCount: 1 }) },
      meter: () => {},
      complete: complete || (async (_s, _u, _m, _max, opts) => { opts.onUsage({ prompt_tokens: 2000, completion_tokens: 200 }); return 'Total sales were 42.'; }),
      calc: {
        enabled: async () => true,
        limiter: new sandbox.Limiter(2),
        meter: () => {},
        keep: async () => true,
        keepHours: 24,
        runsPerDay: () => 60,
        reserve: async () => 'ticket',
        release: async () => {},
        saveOutputs: async () => true,
        ...calc,
      },
    },
  };
  return ctx;
}

function row(over = {}) {
  return {
    id: '00000000-0000-4000-9000-000000000001', user_id: 'u1', company_id: 'c1', conversation_id: 'qm_1', kind: 'calculation',
    request: 'forecast next year from the 2026 sales', started_at: new Date().toISOString(), wall_ms: 15 * 60 * 1000,
    cost_cap_usd: 1, spent_usd: 0, checkpoint: {},
    input: { task: 'forecast 2027 sales by month', model: MODEL, maxRuns: 10, dropped: 0, files: [{ name: 'sales.csv', text: 'month,total\n1,10\n2,32\n' }] },
    ...over,
  };
}

const loop = (s) => (messages, remaining) => s.fn(MODEL, messages, remaining, [AN.RUN_PYTHON]);

describe('the analysis loop and the background tool', () => {
  it('offers run_in_background only when asked, and a call to it hands the calculation up', async () => {
    const TL = require('../integrations/toolLoop')._internal;
    const real = TL._toolCompletion;
    const plain = script([say('done')]);
    const offered = script([say('done')]);
    const meter = require('../usageMeter');
    const realMeter = meter.meterLLM;
    try {
      TL._toolCompletion = plain.fn;
      await AN.runAnalysis({ userId: 'u', task: 't', files: [], model: MODEL, deps: {} });
      TL._toolCompletion = offered.fn;
      await AN.runAnalysis({ userId: 'u', task: 't', files: [], model: MODEL, deps: { background: { runs: 10, minutes: 15 } } });
    } finally { TL._toolCompletion = real; meter.meterLLM = realMeter; }
    expect(plain.seen[0].tools).toEqual(['run_python']);
    expect(offered.seen[0].tools).toEqual(['run_python', 'run_in_background']);

    const bg = script([say('', [call('c1', 'run_in_background', { task: 'forecast 2027 sales' })])]);
    const runs = [];
    const out = await AN.runAnalysis({
      userId: 'u', task: 't', files: [], model: MODEL,
      deps: { complete: loop(bg), background: { runs: 10, minutes: 15 }, run: async (j) => { runs.push(j); return okRun(); } },
    });
    expect(bg.seen[0].system).toContain('up to 10 runs and 15 minutes');
    expect(bg.seen).toHaveLength(1);
    expect(runs).toHaveLength(0);
    expect(out.background).toEqual({ task: 'forecast 2027 sales' });
  });

  it('a call to run_in_background without the offer is an unknown tool', async () => {
    const s = script([say('', [call('c1', 'run_in_background', { task: 'x' })]), say('fine')]);
    const out = await AN.runAnalysis({ userId: 'u', task: 't', files: [], model: MODEL, deps: { complete: loop(s) } });
    expect(out.background).toBeUndefined();
    expect(out.summary).toBe('fine');
  });

  it('maxRuns raises the run limit and the prompt says it', async () => {
    const s = script([() => say('', [call(`c${Math.random()}`, 'run_python', { code: 'print(1)' })])]);
    let n = 0;
    const out = await AN.runAnalysis({ userId: 'u', task: 't', files: [], model: MODEL, deadlineMs: 60_000, deps: { complete: loop(s), maxRuns: 7, run: async () => { n += 1; return okRun(); } } });
    expect(n).toBe(7);
    expect(out.runs).toBe(7);
    expect(s.seen[0].system).toContain('at most 7 runs, 30 seconds and 1 GB each');
    const four = script([() => say('', [call(`c${Math.random()}`, 'run_python', { code: 'print(1)' })])]);
    let m = 0;
    await AN.runAnalysis({ userId: 'u', task: 't', files: [], model: MODEL, deadlineMs: 60_000, deps: { complete: loop(four), run: async () => { m += 1; return okRun(); } } });
    expect(m).toBe(AN.MAX_RUNS);
  });

  it('the interactive turn passes the offer on and reports files left out', async () => {
    const s = script([say('', [call('c1', 'run_in_background', { task: 'big forecast' })])]);
    const an = await AN.analyzeForTurn({
      userId: 'u', query: 'q', command: 'c', model: MODEL, background: { runs: 10, minutes: 15 },
      deps: { complete: loop(s), runsToday: async () => 0, gather: async () => ({ files: [{ name: 'a.csv', text: 'x\n1\n' }], dropped: 2 }) },
    });
    expect(an.result.background).toEqual({ task: 'big forecast' });
    expect(an.dropped).toBe(2);
    expect(an.files.map((f) => f.name)).toEqual(['a.csv']);
  });
});

describe('sandbox slots: interactive requests keep priority', () => {
  it('a background run starts only when no request waits and a slot stays free after it', async () => {
    const lim = new sandbox.Limiter(2);
    expect(CALC.slotFree(lim)).toBe(true);
    lim.running = 1;
    expect(CALC.slotFree(lim)).toBe(false);
    lim.running = 0;
    lim.queue.push({});
    expect(CALC.slotFree(lim)).toBe(false);
  });

  it('a background run of a company that is at its cap waits, and is counted against that company', async () => {
    const lim = new sandbox.Limiter(3, 10, 1);
    let release;
    const interactive = lim.run(() => new Promise((r) => { release = r; }), 5000, 'company-a');
    await new Promise((r) => setImmediate(r));
    expect(CALC.slotFree(lim, 'company-a')).toBe(false);
    expect(CALC.slotFree(lim, 'company-b')).toBe(true);
    let waited = 0;
    const seen = [];
    const p = CALC.runInSlot({ code: 'x' }, {
      limiter: lim, deadlineAt: Date.now() + 60_000, companyId: 'company-a',
      sleep: async () => { waited += 1; if (waited === 2) release(); await new Promise((r) => setImmediate(r)); },
      run: async (job, opts) => { seen.push(opts.companyId); return opts.limiter.run(async () => { seen.push(lim.byCompany.get('company-a')); return okRun(); }, opts.waitMs, opts.companyId); },
    });
    await interactive;
    expect((await p).ok).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(2);
    expect(seen).toEqual(['company-a', 1]);
  });

  it('a background run waits while an interactive run holds a slot, then runs through the shared limiter', async () => {
    const lim = new sandbox.Limiter(2);
    let release;
    const interactive = lim.run(() => new Promise((r) => { release = r; }));
    let waited = 0;
    const seenRunning = [];
    const p = CALC.runInSlot({ code: 'x' }, {
      limiter: lim, deadlineAt: Date.now() + 60_000,
      sleep: async () => { waited += 1; if (waited === 3) release(); await new Promise((r) => setImmediate(r)); },
      run: async (job, opts) => { seenRunning.push(opts.limiter.running, opts.waitMs); return opts.limiter.run(async () => okRun(), opts.waitMs); },
    });
    await interactive;
    const r = await p;
    expect(r.ok).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(3);
    expect(seenRunning).toEqual([0, 0]);
    expect(CALC._state().bgRunning).toBe(0);
  });

  it('two background runs never run at once, so they can never take both slots', async () => {
    const lim = new sandbox.Limiter(2);
    let open = 0;
    let most = 0;
    const job = () => CALC.runInSlot({}, {
      limiter: lim, deadlineAt: Date.now() + 60_000,
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      run: (j, opts) => opts.limiter.run(async () => { open += 1; most = Math.max(most, open); await new Promise((r) => setTimeout(r, 20)); open -= 1; return okRun(); }, opts.waitMs),
    });
    await Promise.all([job(), job(), job()]);
    expect(most).toBe(1);
  });

  it('no slot before the time runs out is "busy" and was never sent; a cancel while waiting is "cancelled"', async () => {
    const lim = new sandbox.Limiter(2);
    lim.running = 1;
    const e1 = await CALC.runInSlot({}, { limiter: lim, deadlineAt: Date.now() + 100, sleep: async () => {}, run: async () => okRun() }).catch((e) => e);
    expect([e1.code, e1.neverSent]).toEqual(['busy', true]);
    const ac = new AbortController();
    ac.abort();
    const e2 = await CALC.runInSlot({}, { limiter: lim, deadlineAt: Date.now() + 60_000, signal: ac.signal, sleep: async () => {}, run: async () => okRun() }).catch((e) => e);
    expect([e2.code, e2.neverSent]).toEqual(['cancelled', true]);
  });

  it('a cancel hangs up on the sandbox, which stops the job there', async () => {
    let closed = false;
    const srv = http.createServer((req) => { req.on('close', () => { closed = true; }); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const ac = new AbortController();
    const env = { SANDBOX_URL: `http://127.0.0.1:${srv.address().port}` };
    const p = sandbox.runPython({ code: 'x' }, { env, signal: ac.signal, limiter: new sandbox.Limiter(2) }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 100));
    ac.abort();
    const e = await p;
    await new Promise((r) => setTimeout(r, 50));
    srv.close();
    expect([e.code, e.cancelled]).toEqual(['cancelled', true]);
    expect(closed).toBe(true);
  });
});

describe('a background calculation job', () => {
  it('runs with the larger limits, keeps its charts and tables as files, and says every cut', async () => {
    const charts = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png'];
    const m = script([
      say('', [call('c1', 'run_python', { code: 'one' })]),
      say('', [call('c2', 'run_python', { code: 'two' })]),
      say('Forecast is 50.'),
    ]);
    const kept = [];
    const saves = [];
    const steps = [];
    const outputs = [];
    let n = 0;
    const ctx = ctxFor({
      saves, steps,
      calc: {
        toolCompletion: m.fn,
        run: async (job, opts) => {
          n += 1;
          expect(opts.waitMs).toBe(0);
          expect(job.files.map((f) => f.name)).toEqual(['sales.csv']);
          return n === 1 ? okRun({ charts: charts.slice(0, 3).map((name) => ({ name, buffer: PNG })) })
            : okRun({ stdout: 'forecast 50', stdoutTruncated: true, charts: charts.slice(3).map((name) => ({ name, buffer: PNG })), tables: [{ name: 'f.csv', csv: 'm,v\n1,50\n', truncated: true }] });
        },
        keep: async (userId, spec, f) => { kept.push([userId, spec, f.filename, f.mime]); return f.filename !== 'd.png'; },
        saveOutputs: async (db, id, o) => { outputs.push(...o); return true; },
      },
    });
    const out = await CALC.run(row({ input: { ...row().input, dropped: 1 } }), ctx);
    expect(out.state).toBe('done');
    expect(m.seen[0].system).toContain('at most 10 runs');
    expect(m.seen[0].tools).toEqual(['run_python']);
    expect(kept.map((k) => k[2])).toEqual(['a.png', 'b.png', 'c.png', 'd.png', 'f.csv']);
    expect(kept[0][1]).toEqual({ type: 'long_task_output', taskId: row().id, name: 'a.png' });
    expect(outputs.map((o) => o.name)).toEqual(['a.png', 'b.png', 'c.png', 'f.csv']);
    expect(out.text).toContain('Total sales were 42.');
    expect(out.text).toContain('1 of the data files were left out');
    expect(out.text).toContain('only its first part was read');
    expect(out.text).toContain('Only the first part of f.csv');
    expect(out.text).toContain('1 more chart was made than can be kept');
    expect(out.text).toContain('These files could not be saved: d.png.');
    expect(out.text).toContain('Files from this calculation, kept for 24 hours: a.png, b.png, c.png, f.csv.');
    expect(saves.find((s) => s.checkpoint && s.checkpoint.runs === 2)).toBeTruthy();
    expect(saves[saves.length - 1].progress).toBe('Writing the answer');
    expect(steps.map((s) => s.label)).toEqual(['Ran a calculation', 'Ran a calculation', 'Calculation finished after 2 runs']);
    expect(out.spentUsd).toBeGreaterThan(0);
  });

  it('a job whose task was removed while it kept its files removes those files and writes no answer', async () => {
    const m = script([say('', [call('c1', 'run_python', { code: 'one' })]), say('Done.')]);
    const forgotten = [];
    let answered = 0;
    const ctx = ctxFor({
      complete: async () => { answered += 1; return 'x'; },
      calc: {
        toolCompletion: m.fn,
        run: async () => okRun({ charts: [{ name: 'a.png', buffer: PNG }], tables: [{ name: 't.csv', csv: 'a\n1\n' }] }),
        saveOutputs: async () => false,
        forget: async (userId, tasks) => { forgotten.push([userId, tasks]); return 2; },
      },
    });
    const out = await CALC.run(row(), ctx);
    expect(out.state).toBe('cancelled');
    expect(answered).toBe(0);
    expect(forgotten).toEqual([[row().user_id, [{ id: row().id, input: { outputs: [
      { name: 'a.png', mime: 'image/png', size: PNG.length }, { name: 't.csv', mime: 'text/csv', size: 4 }] } }]]]);
  });

  it('a resumed job with its result saved only writes the answer', async () => {
    let calls = 0;
    const ctx = ctxFor({ calc: { toolCompletion: async () => { calls += 1; return say('x'); }, run: async () => { throw new Error('must not run'); } } });
    const out = await CALC.run(row({ checkpoint: { runs: 3, result: { task: 't', okRuns: 3, runs: 3, stdout: 'total 42', tables: [], charts: [], outputs: [], notSaved: [] } } }), ctx);
    expect(out.state).toBe('done');
    expect(calls).toBe(0);
  });

  it('a job resumed after a restart only gets the runs it has left', async () => {
    const m = script([() => say('', [call(`c${Math.random()}`, 'run_python', { code: 'x' })])]);
    let n = 0;
    const ctx = ctxFor({ calc: { toolCompletion: m.fn, run: async () => { n += 1; return okRun(); } } });
    const out = await CALC.run(row({ checkpoint: { runs: 8 } }), ctx);
    expect(n).toBe(2);
    expect(out.state).toBe('done');
    const none = await CALC.run(row({ checkpoint: { runs: 10 } }), ctxFor({ calc: { toolCompletion: m.fn } }));
    expect(none).toMatchObject({ state: 'failed', error: 'It had already used all its calculation runs when the server restarted.' });
  });

  it('fails in words when nothing ran, when data analysis is off, and when the cost cap is reached', async () => {
    const m = script([say('', [call('c1', 'run_python', { code: 'x' })]), say('gave up')]);
    const bad = await CALC.run(row(), ctxFor({ calc: { toolCompletion: m.fn, run: async () => okRun({ ok: false, stderr: 'boom' }) } }));
    expect(bad).toMatchObject({ state: 'failed', error: 'The calculation could not be done: the code did not run without errors.' });

    const off = await CALC.run(row(), ctxFor({ calc: { enabled: async () => false } }));
    expect(off.error).toMatch(/Data analysis is turned off/);

    const cheap = await CALC.run(row({ cost_cap_usd: 0.000001 }), ctxFor({ calc: { toolCompletion: m.fn, run: async () => okRun() } }));
    expect(cheap).toMatchObject({ state: 'failed', error: 'The calculation was stopped: it reached the most this job may spend on the AI model.' });

    const unknown = await CALC.run(row({ input: { ...row().input, model: 'openai/gpt-unknown' } }), ctxFor({ calc: { toolCompletion: m.fn } }));
    expect(unknown.error).toBe('The calculation was stopped: the price of the AI model is not known.');
  });

  it('a reached daily limit stops the job, and with results it says it stopped early', async () => {
    const m = script([() => say('', [call(`c${Math.random()}`, 'run_python', { code: 'x' })])]);
    let tickets = 0;
    const ctx = ctxFor({ calc: { toolCompletion: m.fn, run: async () => okRun(), reserve: async () => (++tickets <= 2 ? `t${tickets}` : null) } });
    const out = await CALC.run(row(), ctx);
    expect(out.state).toBe('done');
    expect(out.text).toContain('The calculation stopped early (the daily limit of calculations for this user is reached');
    const none = await CALC.run(row(), ctxFor({ calc: { toolCompletion: m.fn, run: async () => okRun(), reserve: async () => null } }));
    expect(none.error).toBe('The calculation could not be done: the daily limit of calculations for this user is reached (it resets within 24 hours).');
  });

  it('a cancel during a sandbox run aborts that run and the loop', async () => {
    const ac = new AbortController();
    const m = script([() => say('', [call(`c${Math.random()}`, 'run_python', { code: 'x' })])]);
    let aborted = false;
    let runs = 0;
    const released = [];
    const ctx = ctxFor({
      signal: ac.signal,
      calc: {
        toolCompletion: m.fn,
        release: async (t) => { released.push(t); },
        run: (job, opts) => new Promise((resolve, reject) => {
          runs += 1;
          opts.signal.addEventListener('abort', () => { aborted = true; reject(new sandbox.SandboxError('cancelled', null, { cancelled: true })); });
          setTimeout(() => ac.abort(), 10);
        }),
      },
    });
    const e = await CALC.run(row(), ctx).catch((x) => x);
    expect(e.message).toBe('aborted');
    expect(aborted).toBe(true);
    expect(runs).toBe(1);
    expect(m.seen).toHaveLength(1);
    expect(released).toEqual(['ticket']);
  });
});

describe('starting a background calculation from a turn', () => {
  const an = { result: { background: { task: 'forecast 2027' } }, files: [{ name: 'a.csv', text: 'x\n1\n' }, { name: 'b.xlsx', data: Buffer.from('PK') }], dropped: 1 };
  const fakeLT = (create) => ({ budgetBlock: async () => null, create, publicTask: LT.publicTask });

  it('says plainly why it could not start: daily limit, unknown price, budget', async () => {
    const no = async () => { throw new Error('must not save'); };
    const limit = await CALC.startFromAnalysis(an, { userId: 'u', model: MODEL, deps: { longTasks: fakeLT(no), runsToday: async () => 60 } });
    expect(limit).toContain('could NOT be started in the background, because the daily limit of calculations');
    const unpriced = await CALC.startFromAnalysis(an, { userId: 'u', model: 'openai/gpt-unknown', deps: { longTasks: fakeLT(no), runsToday: async () => 0 } });
    expect(unpriced).toContain(CALC.WHY.unpriced);
    const broke = await CALC.startFromAnalysis(an, { userId: 'u', model: MODEL, deps: { longTasks: fakeLT(no), budget: async () => ({ code: 'budget_reached' }), runsToday: async () => 0 } });
    expect(broke).toContain(CALC.WHY.budget_reached);
    const unread = await CALC.startFromAnalysis(an, { userId: 'u', model: MODEL, deps: { longTasks: fakeLT(no), runsToday: async () => { throw new Error('db'); } } });
    expect(unread).toContain(CALC.WHY.unverified);
  });

  it('stores the files with the job and tells the model what started', async () => {
    let saved = null;
    const started = [];
    let kicked = 0;
    const db = { connect: async () => { throw new Error('the start check must not take its own connection'); } };
    const ctx = await CALC.startFromAnalysis(an, {
      userId: 'u', companyId: '00000000-0000-4000-9000-000000000009', conversationId: 'qm_1', request: 'forecast', model: MODEL,
      onStarted: (t) => started.push(t),
      deps: {
        db, runsToday: async () => 0, kick: () => { kicked += 1; },
        longTasks: fakeLT(async (args) => { saved = args; return { ok: true, task: { id: 't1', kind: 'calculation', state: 'queued', input: args.input } }; }),
      },
    });
    expect(saved.kind).toBe('calculation');
    expect(saved.perKind).toEqual({ perUser: 1, perCompany: 2, userCode: 'calc_user_busy', companyCode: 'calc_company_busy' });
    expect(saved.input.files).toEqual([{ name: 'a.csv', source: null, text: 'x\n1\n' }, { name: 'b.xlsx', source: null, base64: Buffer.from('PK').toString('base64') }]);
    expect(saved.input).toMatchObject({ task: 'forecast 2027', model: MODEL, dropped: 1, maxRuns: 10 });
    expect([saved.costCapUsd, saved.wallMs]).toEqual([1, 15 * 60 * 1000]);
    expect(started).toHaveLength(1);
    expect(kicked).toBe(1);
    expect(ctx).toContain('handed to a background job on the server (at most 10 runs and 15 minutes in total)');
    expect(ctx).toContain('1 more were left out');
  });

  it('is offered only when long tasks are on, with the limits from env', async () => {
    expect(await CALC.offerFor('c1', { enabled: async () => false })).toBeNull();
    expect(await CALC.offerFor(null, { enabled: async () => true })).toBeNull();
    expect(await CALC.offerFor('c1', { enabled: async () => true, env: { LONG_CALC_RUNS: '6', LONG_CALC_MINUTES: '20' } })).toEqual({ runs: 6, minutes: 20 });
    expect(CALC.limits({ LONG_CALC_RUNS: '500' }).runs).toBe(30);
  });

  it('a background calculation shows as such in the prompt and lists its files', () => {
    const r = { id: 't', kind: 'calculation', state: 'done', input: { outputs: [{ name: 'a.png', mime: 'image/png', size: 9 }], files: [{ name: 'x' }] }, created_at: new Date() };
    expect(LT.promptBlock([r])).toContain('a background calculation');
    expect(LT.publicTask(r).files).toEqual([{ name: 'a.png', mime: 'image/png', size: 9 }]);
  });
});
