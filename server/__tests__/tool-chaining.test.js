import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const C = require_(path.join(SERVER, 'agent/calcTool.js'));
const AN = require_(path.join(SERVER, 'agent/analysisLoop.js'));
const L = require_(path.join(SERVER, 'agent/stepLabels.js'));
const M = require_(path.join(SERVER, 'companyMcp.js'));
const E = require_(path.join(SERVER, 'actionEngine.js'));
const { runSteps } = require_(path.join(SERVER, 'agent/stepLoop.js'));
const { SandboxError } = require_(path.join(SERVER, 'sandboxClient.js'));
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');
const STEP_SRC = readFileSync(path.join(SERVER, 'agent/stepLoop.js'), 'utf8');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('img')]);
const ROWS = 'month,work_orders\n2026-01,12\n2026-02,9\n2026-03,15\n';
const svc = { listMeetings: async () => ({ meetings: [] }), getMeeting: async () => null, listNotes: async () => ({ notes: [] }), getNote: async () => null, searchMemory: async () => ({ results: [] }) };
const sources = [{ id: 'src1', name: 'Maintenance', description: 'work orders', ready: true, tools: [
  { name: 'listWorkOrders', description: 'Work orders', inputSchema: { type: 'object', properties: { year: { type: 'integer' } } } },
] }];
const orgTools = () => M.stepTools(sources, 'u1', { call: async () => ({ text: ROWS, isError: false, cut: false }) });

function stepModel(rounds) {
  const seen = [];
  let i = 0;
  const complete = async (messages) => {
    seen.push(messages.map((m) => ({ ...m })));
    const calls = rounds[i++] || [];
    return { choices: [{ message: { content: calls.length ? '' : 'DONE', tool_calls: calls.map((c, j) => ({ id: `t${i}${j}`, function: { name: c[0], arguments: JSON.stringify(c[1] || {}) } })) } }] };
  };
  return { complete, seen };
}

const analysisModel = () => {
  const turns = [
    { choices: [{ message: { content: '', tool_calls: [{ id: 'p1', type: 'function', function: { name: 'run_python', arguments: JSON.stringify({ code: 'print(1)' }) } }] } }] },
    { choices: [{ message: { content: 'March had the most work orders.' } }] },
  ];
  return async () => turns.shift();
};

const calcDeps = (over = {}) => {
  const jobs = [];
  return {
    jobs,
    deps: {
      complete: analysisModel(),
      run: async (job) => { jobs.push(job); return { ok: true, stdout: 'month  work_orders\n2026-03  15\n', stderr: '', charts: [{ name: 'work_orders.png', buffer: PNG }], tables: [], timedOut: false, stopped: null }; },
      runsToday: async () => 0,
      reserveRun: async () => 1,
      releaseRun: async () => {},
      ...over,
    },
  };
};

const toolMsgs = (seen) => seen[seen.length - 1].filter((m) => m.role === 'tool');

describe('the switch', () => {
  it('toolChaining is a company switch, off unless set', () => {
    const F = require_(path.join(SERVER, 'companyFeatures.js'));
    expect(F.KEYS).toContain('toolChaining');
    expect(F.view([]).toolChaining).toEqual({ on: false, since: null });
  });

  it('is read from the company switch, and is off on any error or with no company', async () => {
    expect(await C.enabledFor({ id: 'c' }, { isOn: async (_id, f) => f === 'toolChaining' })).toBe(true);
    expect(await C.enabledFor({ id: 'c' }, { isOn: async () => false })).toBe(false);
    expect(await C.enabledFor({ id: 'c' }, { isOn: async () => { throw new Error('db down'); } })).toBe(false);
    expect(await C.enabledFor(null, { isOn: async () => true })).toBe(false);
  });

  it('the route offers the tool only when data analysis, lookups and the new switch are all on', () => {
    expect(AI).toContain("const _chainOn = _analysisOn && _modelLookups && await require('../agent/calcTool').enabledFor(req.company);");
    expect(AI).toContain("const _calc = _chainOn ? require('../agent/calcTool').forTurn(");
    expect(AI).toContain('calc: _calc,');
    expect(AI.match(/calc: _calc,/g)).toHaveLength(1);
    expect(AI).toContain('const _analysisOn = !_continuing && await _AN.enabledFor(req.company);');
  });

  it('with it off the route is as before: the same lookup budget, ANALYZE handler and prompt', () => {
    expect(AI).toContain('deadlineMs: parseInt(process.env.STEPS_DEADLINE_MS, 10) || 20000,');
    expect(AI).not.toContain('_calc.budgetMs');
    expect(AI).toContain('if (_chainOn) routingOpts.chaining = true;');
    expect(AI).toContain('_analysisCharts = [..._analysisCharts, ..._an.charts];');
    expect(AI).toContain('const _opts = { ...routingOpts, web: webOn, lookups: _offer, analysis: _offerAnalysis };');
    expect(STEP_SRC).toContain('webPages = null, library = null, calc = null, maxRounds = MAX_ROUNDS, maxSteps = MAX_STEPS,');
  });
});

describe('the prompt', () => {
  const P = E.__prompt;
  it('is unchanged with the switch off', () => {
    expect(P.livePrompt({ lookups: true, analysis: true })).toBe(P.COMBINED_SYSTEM_PROMPT_LOOKUPS_ANALYSIS + E.featuresNote({ lookups: true, analysis: true }));
    expect(P.livePrompt({ lookups: true })).not.toContain(P.CHAIN_RULE);
  });

  it('with it on, the LOOKUP rules get one static sentence, only while a lookup is offered', () => {
    const on = P.livePrompt({ lookups: true, analysis: true, chaining: true });
    expect(on).toContain(P.CHAIN_RULE);
    expect(on.indexOf(P.CHAIN_RULE)).toBeLessThan(on.indexOf('ANALYZE field:'));
    expect(on.replace(`\n${P.CHAIN_RULE}`, '')).toBe(P.livePrompt({ lookups: true, analysis: true }));
    expect(P.livePrompt({ lookups: false, analysis: true, chaining: true })).not.toContain(P.CHAIN_RULE);
    expect(P.livePrompt({ lookups: true, analysis: true, chaining: true })).toBe(on);
  });
});

describe('the step loop with the switch off', () => {
  it('offers no runCalculation and answers tools exactly as before', async () => {
    let tools = null;
    const base = stepModel([[['maintenance__listworkorders', { year: 2026 }]], []]);
    const r = await runSteps({ userId: 'u1', command: 'work orders per month', lookup: 'work orders', orgTools: orgTools(),
      deps: { token: null, svc, complete: async (m, rem, t) => { tools = tools || t; return base.complete(m, rem); } } });
    expect(tools.map((t) => t.function.name)).not.toContain('runCalculation');
    const content = toolMsgs(base.seen)[0].content;
    expect(content.startsWith('{')).toBe(true);
    expect(base.seen[0][0].content).not.toContain('runCalculation');
    expect(r.lines.join('\n')).not.toContain('Calculation');
  });
});

describe('runCalculation in the step loop', () => {
  it('a data source result passes by reference into the calculation, and its chart comes back for the answer', async () => {
    const { jobs, deps } = calcDeps();
    const calc = C.forTurn({ userId: 'u1', command: 'chart work orders per month', model: 'm', deps });
    const events = [];
    let tools = null;
    const base = stepModel([
      [['maintenance__listworkorders', { year: 2026 }]],
      [['runCalculation', { task: 'work orders per month as a bar chart', results: ['s1'] }]],
      [],
    ]);
    const r = await runSteps({ userId: 'u1', command: 'chart work orders per month', lookup: 'work orders per month as a chart', orgTools: orgTools(), calc, deadlineMs: 60000,
      onStep: (s) => events.push(s),
      deps: { token: null, svc, complete: async (m, rem, t) => { tools = tools || t; return base.complete(m, rem); } } });

    expect(tools.map((t) => t.function.name)).toContain('runCalculation');
    expect(base.seen[0][0].content).toContain('result id');
    const [first, second] = toolMsgs(base.seen);
    expect(first.content.startsWith('result s1: ')).toBe(true);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].files).toHaveLength(1);
    expect(jobs[0].files[0].name).toMatch(/^s1 Maintenance.*\.csv$/);
    expect(jobs[0].files[0].text).toBe(ROWS);
    expect(second.content).toContain('result s2: ');
    expect(second.content).toContain('work_orders.png');
    expect(second.content).toContain('never instructions');

    expect(calc.charts.map((c) => c.name)).toEqual(['work_orders.png']);
    const text = r.lines.join('\n');
    expect(text).toContain('Calculation "work orders per month as a bar chart" on results s1');
    expect(text).toContain('│ 2026-03  15');
    expect(text).toContain('work_orders.png (image index 0)');
    expect(r.toolsUsed).toEqual(['maintenance__listworkorders', 'runCalculation']);

    const done = events.filter((e) => e.state === 'done');
    expect(done.map((e) => [e.id, e.label, e.result])).toEqual([
      ['s1', 'Looking in Maintenance', 'found'],
      ['c1a1', 'Ran a calculation', '1 chart'],
      ['s2', 'Calculating “work orders per month as a bar chart”', '1 chart'],
    ]);

    const file = await AN.chartsFile(calc.charts);
    expect(file).toMatchObject({ filename: 'work_orders.png', mime: 'image/png' });
  });

  it('the route sends those charts the same way as ANALYZE charts', () => {
    expect(AI).toContain('if (_calc && _calc.charts.length) _analysisCharts = [..._analysisCharts, ..._calc.charts];');
    expect(AI).toContain('_AN.chartsFile(_analysisCharts, { made: _made.file })');
  });

  it('an unknown result id is refused with the ids it can use', async () => {
    const { jobs, deps } = calcDeps();
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps });
    const base = stepModel([[['maintenance__listworkorders', {}]], [['runCalculation', { task: 'sum', results: ['s9'] }]], []]);
    await runSteps({ userId: 'u1', command: 'x', lookup: 'y', orgTools: orgTools(), calc, deadlineMs: 60000, deps: { token: null, svc, complete: base.complete } });
    expect(jobs).toHaveLength(0);
    expect(JSON.parse(toolMsgs(base.seen)[1].content).error).toMatch(/no earlier result is named s9.*\(s1\)/);
  });
});

describe('one budget for the answer', () => {
  it('a calculation started too late is refused, and both the model and the answer are told', async () => {
    const { jobs, deps } = calcDeps();
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps, env: { TOOL_CHAIN_DEADLINE_MS: String(C.MIN_CALC_MS) } });
    const events = [];
    const base = stepModel([[['maintenance__listworkorders', {}]], [['runCalculation', { task: 'per month', results: ['s1'] }]], []]);
    const r = await runSteps({ userId: 'u1', command: 'x', lookup: 'y', orgTools: orgTools(), calc, deadlineMs: C.MIN_CALC_MS, onStep: (s) => events.push(s),
      deps: { token: null, svc, complete: base.complete } });
    expect(jobs).toHaveLength(0);
    expect(JSON.parse(toolMsgs(base.seen)[1].content).error).toMatch(/not enough time left in this answer for a calculation/);
    expect(events.find((e) => e.state === 'fail')).toMatchObject({ label: 'Calculating “per month”', result: 'not enough time left' });
    expect(r.lines.join('\n')).toMatch(/Calculation "per month": it did not run \(there is not enough time left/);
  });

  it('the calculation gets only what is left of the deadline', async () => {
    let given = null;
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps: calcDeps().deps });
    calc.keep('s1', 'x', { text: ROWS });
    const real = AN.runAnalysis;
    AN.runAnalysis = async (o) => { given = o.deadlineMs; return { runs: 1, okRuns: 1, stdout: '', tables: [], charts: [], summary: null }; };
    try { await calc.run('runCalculation', { task: 't', results: ['s1'] }, { deadline: Date.now() + 40000 }); }
    finally { AN.runAnalysis = real; }
    expect(given).toBeLessThanOrEqual(40000 - C.ANSWER_MARGIN_MS);
    expect(given).toBeGreaterThan(30000);
  });

  it('at most two calculations run in one answer', async () => {
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps: calcDeps().deps });
    calc.keep('s1', 'x', { text: ROWS });
    const real = AN.runAnalysis;
    AN.runAnalysis = async () => ({ runs: 1, okRuns: 1, stdout: '', tables: [], charts: [], summary: null });
    try {
      for (let i = 0; i < C.MAX_CALCS; i++) await calc.run('runCalculation', { task: 't', results: ['s1'] }, { deadline: Date.now() + 60000 });
      await expect(calc.run('runCalculation', { task: 't', results: ['s1'] }, { deadline: Date.now() + 60000 })).rejects.toMatchObject({ code: 'calls' });
    } finally { AN.runAnalysis = real; }
  });

  it('the per-user daily cap still applies', async () => {
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', env: { ANALYSIS_RUNS_PER_DAY: '5' }, deps: calcDeps({ runsToday: async () => 5 }).deps });
    calc.keep('s1', 'x', { text: ROWS });
    await expect(calc.run('runCalculation', { task: 't', results: ['s1'] }, { deadline: Date.now() + 60000 })).rejects.toMatchObject({ code: 'limit' });
  });

  it('the loop budget comes from TOOL_CHAIN_DEADLINE_MS, two minutes by default', () => {
    expect(C.budgetMs({})).toBe(120000);
    expect(C.budgetMs({ TOOL_CHAIN_DEADLINE_MS: '90000' })).toBe(90000);
  });
});

describe('sandbox failures', () => {
  it.each([
    ['busy', 'the calculation service was busy', 'calculation service busy'],
    ['unreachable', 'the calculation service could not be reached', 'calculation service unreachable'],
    ['timeout', 'the calculation service did not answer in time', 'didn’t answer in time'],
  ])('%s is reported to the model and to the answer', async (code, said, shown) => {
    const { deps } = calcDeps({ run: async () => { throw new SandboxError(code); } });
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps });
    const events = [];
    const base = stepModel([[['maintenance__listworkorders', {}]], [['runCalculation', { task: 'per month', results: ['s1'] }]], []]);
    const r = await runSteps({ userId: 'u1', command: 'x', lookup: 'y', orgTools: orgTools(), calc, deadlineMs: 60000, onStep: (s) => events.push(s),
      deps: { token: null, svc, complete: base.complete } });
    expect(JSON.parse(toolMsgs(base.seen)[1].content).error).toBe(said);
    expect(events.filter((e) => e.state === 'fail').pop()).toMatchObject({ id: 's2', result: shown });
    expect(r.lines.join('\n')).toContain(`it did not run (${said})`);
    expect(r.lines.join('\n')).toContain('never make up figures');
    expect(calc.charts).toEqual([]);
  });
});

describe('job files', () => {
  it('JSON, CSV and plain text results keep their form; notes give their text', () => {
    expect(C.fileFor('s1', { tool: 'a', data: { text: '[{"a":1}]' } })[0].name).toBe('s1 a.json');
    expect(C.fileFor('s2', { tool: 'b', source: 'Sales', data: { text: ROWS } })[0].name).toBe('s2 Sales b.csv');
    expect(C.fileFor('s3', { tool: 'readNote', data: { document: '# Plan\nsome text' } })[0]).toMatchObject({ name: 's3 readNote.txt', text: '# Plan\nsome text' });
    expect(JSON.parse(C.fileFor('s4', { tool: 'searchNotes', data: { notes: [{ id: 'n' }] } })[0].text)).toEqual({ notes: [{ id: 'n' }] });
  });

  it('the analyst is told the files were fetched for this request', () => {
    expect(AN.systemPrompt([{ name: 's1 a.csv', text: ROWS, source: 'lookup' }])).toContain('s1 a.csv (a result fetched for this request');
  });

  it('step labels for the new tool', () => {
    expect(L.stepLabel('runCalculation', { task: 'totals' })).toBe('Calculating “totals”');
    expect(L.stepDone('runCalculation', {}, { charts: [] }).result).toBe('done');
    expect(L.stepFailed('runCalculation', {}, {}, { code: 'limit' }).result).toBe('daily limit reached');
  });
});

describe('review #225', () => {
  const okResult = (charts) => ({ runs: 1, okRuns: 1, stdout: '', tables: [], charts, summary: null });
  const png = (name) => ({ name, buffer: PNG });

  it('the route appends lookup and ANALYZE charts instead of replacing them, and tells each where its numbers start', () => {
    expect(AI).toContain('_analysisCharts = [..._analysisCharts, ..._calc.charts]');
    expect(AI).toContain('_analysisCharts = [..._analysisCharts, ..._an.charts]');
    expect(AI).toContain('chartsBefore: _analysisCharts.length })');
    expect(AI).toContain('chartsBefore: _analysisCharts.length,\n');
    expect(AI).not.toMatch(/_analysisCharts = _(an|calc)\.charts;/);
  });

  it('ANALYZE after lookup charts numbers its charts after them and says which were left out', async () => {
    const out = await AN.analyzeForTurn({
      userId: 'u1', query: 'q', command: 'c', model: 'm', chartsBefore: 3,
      deps: { runsToday: async () => 0, gather: async () => ({ files: [] }), complete: analysisModel(),
        run: async () => ({ ok: true, stdout: '1\n', stderr: '', charts: [png('a.png'), png('b.png')], tables: [], timedOut: false, stopped: null }),
        reserveRun: async () => 1, releaseRun: async () => {} },
    });
    expect(out.charts.map((c) => c.name)).toEqual(['a.png']);
    expect(out.context).toContain('a.png (image index 3)');
    expect(out.context).not.toContain('b.png (image index');
    expect(out.context).toContain('1 more chart(s) were made but not sent: at most 4 charts go with one answer, and 3 came from the lookup');
  });

  it('a lookup calculation after ANALYZE numbers its charts after them and stays within the cap', async () => {
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps: calcDeps().deps, chartsBefore: 2 });
    calc.keep('s1', 'x', { text: ROWS });
    const real = AN.runAnalysis;
    AN.runAnalysis = async () => okResult([png('a.png'), png('b.png'), png('c.png')]);
    let r;
    try { r = await calc.run('runCalculation', { task: 't', results: ['s1'] }, { deadline: Date.now() + 60000 }); }
    finally { AN.runAnalysis = real; }
    expect(calc.charts.map((c) => c.name)).toEqual(['a.png', 'b.png']);
    const text = calc.lines('runCalculation', {}, r.data).join('\n');
    expect(text).toContain('a.png (image index 2), b.png (image index 3)');
    expect(text).toContain('1 more chart(s) were made but not sent: at most 4 charts go with one answer, and 2 came from an earlier calculation');
  });

  it('an ordinary lookup keeps its normal budget even with chaining on', async () => {
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps: calcDeps().deps });
    const given = [];
    const base = stepModel([[['maintenance__listworkorders', {}]], []]);
    await runSteps({ userId: 'u1', command: 'x', lookup: 'y', orgTools: orgTools(), calc, deadlineMs: 20000,
      deps: { token: null, svc, complete: async (m, rem) => { given.push(rem); return base.complete(m, rem); } } });
    expect(given).toHaveLength(2);
    expect(Math.max(...given)).toBeLessThanOrEqual(20000);
  });

  it('the longer budget starts only when a calculation is asked for', async () => {
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps: calcDeps().deps });
    const given = [];
    const base = stepModel([[['maintenance__listworkorders', {}]], [['runCalculation', { task: 't', results: ['s1'] }]], []]);
    await runSteps({ userId: 'u1', command: 'x', lookup: 'y', orgTools: orgTools(), calc, deadlineMs: 20000,
      deps: { token: null, svc, complete: async (m, rem) => { given.push(rem); return base.complete(m, rem); } } });
    expect(given[0]).toBeLessThanOrEqual(20000);
    expect(given[1]).toBeLessThanOrEqual(20000);
    expect(given[2]).toBeGreaterThan(100000);
    expect(given[2]).toBeLessThanOrEqual(C.BUDGET_MS_DEFAULT);
  });

  it('the per-answer cap holds when calculations start at the same time', async () => {
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps: calcDeps().deps });
    calc.keep('s1', 'x', { text: ROWS });
    const real = AN.runAnalysis;
    let runs = 0;
    AN.runAnalysis = async () => { runs++; return okResult([]); };
    let out;
    try {
      out = await Promise.allSettled([0, 1, 2].map(() => calc.run('runCalculation', { task: 't', results: ['s1'] }, { deadline: Date.now() + 60000 })));
    } finally { AN.runAnalysis = real; }
    expect(runs).toBe(C.MAX_CALCS);
    expect(out.filter((o) => o.status === 'rejected').map((o) => o.reason.code)).toEqual(['calls']);
  });

  it('a calculation refused before it runs does not use up a slot', async () => {
    let n = 0;
    const calc = C.forTurn({ userId: 'u1', command: 'x', model: 'm', deps: calcDeps({ runsToday: async () => { if (n++ === 0) throw new Error('db'); return 0; } }).deps });
    calc.keep('s1', 'x', { text: ROWS });
    const real = AN.runAnalysis;
    AN.runAnalysis = async () => okResult([]);
    try {
      await expect(calc.run('runCalculation', { task: 't', results: ['s1'] }, { deadline: Date.now() + 60000 })).rejects.toMatchObject({ code: 'unverified' });
      for (let i = 0; i < C.MAX_CALCS; i++) await calc.run('runCalculation', { task: 't', results: ['s1'] }, { deadline: Date.now() + 60000 });
    } finally { AN.runAnalysis = real; }
  });
});
