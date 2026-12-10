import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const require_ = createRequire(import.meta.url);
const { runSteps } = require_('../agent/stepLoop.js');
const SP = require_('../agent/splitLookup.js');
const TL = require_('../integrations/toolLoop.js')._internal;
const LEDGER = require_('../usageLedger.js');
const F = require_('../companyFeatures.js');

const CO = '11111111-2222-4333-8444-555555555555';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOW = '2026-09-29 14:05 (UTC-4)';

const svc = {
  listMeetings: async () => ({ meetings: [] }),
  getMeeting: async () => null,
  listNotes: async (_u, { query }) => ({ notes: [{ id: `n-${query}`, title: `Note ${query}`, snippet: 'x' }] }),
  getNote: async (_u, id) => ({ id, document: `# ${id}\nbody of ${id}` }),
  searchMemory: async (_u, { query }) => ({ results: [{ kind: 'memory', text: `fact about ${query}` }] }),
};

const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const reply = (calls) => ({ choices: [{ message: { content: calls.length ? '' : 'DONE', tool_calls: calls } }] });
const partOf = (messages) => (/PART-(\w)/.exec(String(messages[1].content)) || [])[1] || null;

function fakeModel({ parts = ['PART-A', 'PART-B', 'PART-C'], delays = {}, mainCalls = null, partScript = null } = {}) {
  const seen = { main: [], part: {}, inFlight: 0, maxInFlight: 0, starts: {} };
  const complete = async (messages, remaining, tools) => {
    const p = partOf(messages);
    const names = (tools || []).map((t) => t.function.name);
    if (!p) {
      seen.main.push({ names, system: messages[0].content, round: seen.main.length });
      if (seen.main.length === 1) return reply([call('splitLookup', { parts: mainCalls || parts.map((x) => `${x} find it`) }, 'split1')]);
      return reply([]);
    }
    const mine = (seen.part[p] = seen.part[p] || []);
    mine.push({ names, system: messages[0].content, remaining });
    seen.starts[p] = seen.starts[p] || Date.now();
    seen.inFlight++; seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
    try {
      const d = mine.length === 1 ? (delays[p] || 0) : 0;
      if (d > remaining) { await sleep(Math.max(0, remaining)); throw Object.assign(new Error('timed out'), { code: 'timeout' }); }
      if (d) await sleep(d);
      if (partScript) return partScript(p, mine.length, messages);
      return reply(mine.length === 1 ? [call('searchNotes', { query: p }, `${p}1`)] : []);
    } finally { seen.inFlight--; }
  };
  return { complete, seen };
}

const base = (extra = {}) => ({ userId: 'u', command: 'compare several things', lookup: 'several things', userNowStr: NOW, today: '2026-09-29', ...extra });

afterEach(() => { vi.restoreAllMocks(); });

describe('sub-agents: the switch', () => {
  it('is a company switch, off unless set', async () => {
    expect(F.KEYS).toContain('subAgents');
    expect(F.view([]).subAgents.on).toBe(false);
    expect(await SP.forTurn(null)).toBe(null);
    expect(await SP.forTurn({ id: CO }, { isOn: async () => false })).toBe(null);
    expect(await SP.forTurn({ id: CO }, { isOn: async () => { throw new Error('db down'); } })).toBe(null);
    const on = await SP.forTurn({ id: CO }, { isOn: async (_c, f) => f === 'subAgents' });
    expect(on.schema.function.name).toBe('splitLookup');
  });

  it('offers splitLookup only with the switch, and only in the first round', async () => {
    const off = fakeModel();
    await runSteps({ ...base(), deps: { token: null, svc, complete: off.complete } });
    expect(off.seen.main.every((c) => !c.names.includes('splitLookup'))).toBe(true);
    expect(off.seen.main[0].system).not.toContain('splitLookup');

    const on = fakeModel();
    await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: on.complete } });
    expect(on.seen.main[0].names).toContain('splitLookup');
    expect(on.seen.main[0].system).toContain('call splitLookup first');
  });

  it('switch off: the requests and prompts are byte for byte what they were before', async () => {
    const run = async (opts) => {
      const seen = [];
      let i = 0;
      const notes = { ...svc, listNotes: async () => ({ notes: [{ id: 'n1', title: 'Q3', snippet: 'x' }] }), getNote: async () => ({ id: 'n1', document: '# Q3\nbody' }), searchMemory: async () => ({ results: [] }) };
      const complete = async (messages, _r, tools) => {
        seen.push(JSON.stringify({ messages, tools }));
        const r = [[['searchNotes', { query: 'Q3' }]], [['readNote', { id: 'n1' }]], []][i++] || [];
        return { choices: [{ message: { content: r.length ? '' : 'DONE', tool_calls: r.map((c, j) => ({ id: `t${i}${j}`, function: { name: c[0], arguments: JSON.stringify(c[1]) } })) } }] };
      };
      for (const lookup of [null, 'the Q3 note']) {
        i = 0;
        await runSteps({ userId: 'u', command: 'what is in my Q3 note', lookup, userNowStr: NOW, today: '2026-09-29', ...opts, deps: { token: null, svc: notes, complete } });
      }
      return createHash('sha256').update(seen.join('\n')).digest('hex');
    };
    const before = '62ce84aaa4c0d43a07665a53a2cacae387a3eedd81ac15a7bbfebb24406e9df3';
    expect(await run({})).toBe(before);
    expect(await run({ split: null })).toBe(before);
  });
});

describe('sub-agents: parts run at the same time', () => {
  it('total time is near the slowest part, not the sum', async () => {
    const m = fakeModel({ delays: { A: 300, B: 600, C: 900 } });
    const t0 = Date.now();
    const r = await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(1500);
    const starts = Object.values(m.seen.starts);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(100);
    expect(r.lines.filter((l) => /^Part \d of 3/.test(l))).toHaveLength(3);
    expect(r.lines.join('\n')).toMatch(/Part 1 of 3 \("PART-A find it"\):\nNotes matching "A"/);
    expect(m.seen.main).toHaveLength(1);
    expect(r.toolsUsed).toContain('searchNotes');
  });

  it('each part has a fair share of the steps and gets the same tools, without splitLookup', async () => {
    let n = 0;
    const m = fakeModel({ partScript: (p, k) => reply([call('searchMemory', { query: `${p}${k}a` }, `${p}${k}a`), call('searchMemory', { query: `${p}${k}b` }, `${p}${k}b`)]) });
    const r = await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    for (const p of ['A', 'B', 'C']) {
      expect(m.seen.part[p].length).toBeLessThanOrEqual(SP.PART_ROUNDS);
      expect(r.steps.filter((s) => s.part === ['A', 'B', 'C'].indexOf(p) + 1 && /^p\ds\d+$/.test(s.id)).length).toBe(Math.min(SP.PART_STEPS, Math.floor(8 / 3)));
      for (const c of m.seen.part[p]) {
        expect(c.names).not.toContain('splitLookup');
        expect(c.names).toEqual(m.seen.main[0].names.filter((x) => x !== 'splitLookup'));
        expect(c.system).not.toContain('call splitLookup first');
      }
      n += m.seen.part[p].length;
    }
    expect(n).toBeGreaterThan(0);
  });

  it('a part cannot split again', async () => {
    const m = fakeModel({ partScript: (p, k) => reply(k === 1 ? [call('splitLookup', { parts: ['x', 'y'] }, `${p}s`)] : []) });
    const r = await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(Object.values(m.seen.part).flat().length).toBe(4);
    expect(r.steps.filter((s) => /^p\dp/.test(s.id))).toHaveLength(0);
    expect(r.lines.join('\n')).toContain('Part 1 of 3 ("PART-A find it"): it could not be looked up');
  });

  it('parts share the one overall deadline; a slow part is reported and the others still count', async () => {
    const m = fakeModel({ delays: { A: 50, B: 5000, C: 80 } });
    const t0 = Date.now();
    const r = await runSteps({ ...base(), deadlineMs: 1500, split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(Date.now() - t0).toBeLessThan(1700);
    for (const p of ['A', 'B', 'C']) expect(m.seen.part[p][0].remaining).toBeLessThanOrEqual(1500);
    const text = r.lines.join('\n');
    expect(text).toMatch(/Part 1 of 3 \("PART-A find it"\):\nNotes matching "A"/);
    expect(text).toContain('Part 2 of 3 ("PART-B find it"): it ran out of time. Nothing was read for this part: tell the user so');
    expect(text).toMatch(/Part 3 of 3 \("PART-C find it"\):\nNotes matching "C"/);
    expect(r.steps.find((s) => s.id === 'p2')).toMatchObject({ state: 'fail', result: 'out of time' });
    expect(r.steps.find((s) => s.id === 'p1')).toMatchObject({ state: 'done' });
  });

  it('a failing part is reported and the others still count', async () => {
    const m = fakeModel({ partScript: (p, k) => { if (p === 'B') throw new Error('provider down'); return reply(k === 1 ? [call('searchNotes', { query: p }, `${p}1`)] : []); } });
    const r = await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    const text = r.lines.join('\n');
    expect(text).toContain('Part 2 of 3 ("PART-B find it"): it could not be looked up.');
    expect(text).toMatch(/Notes matching "A"/);
    expect(text).toMatch(/Notes matching "C"/);

    const sp = SP.make({ companyId: CO, run: async ({ lookup, idPrefix }) => { if (/two/.test(lookup)) throw new Error('boom'); return { lines: [`found ${lookup}`], steps: [{ id: `${idPrefix}s1`, state: 'done', label: 'x' }], toolsUsed: ['searchNotes'] }; } });
    const out = await sp.run({ parts: ['one', 'two'] }, { deadline: Date.now() + 5000 });
    expect(out.lines).toEqual(['Part 1 of 2 ("one"):', 'found one', 'Part 2 of 2 ("two"): it failed. Nothing was read for this part: tell the user so, and do not answer it as if nothing matched.']);
    expect(out.steps.map((s) => [s.id, s.state, s.part])).toEqual([['p1', 'done', 1], ['p1s1', 'done', 1], ['p2', 'fail', 2]]);
  });
});

describe('sub-agents: limits', () => {
  it('runs at most 4 parts and says the rest was not looked up', async () => {
    const m = fakeModel({ mainCalls: ['PART-A', 'PART-B', 'PART-C', 'PART-D', 'PART-E', 'PART-F'] });
    const r = await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(Object.keys(m.seen.part).sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(r.lines[0]).toBe('(The lookup was split into 6 parts and only the first 4 were looked up: tell the user the rest was not looked up.)');
  });

  it('fewer than 2 parts is refused and the loop goes on without the split', async () => {
    const m = fakeModel({ mainCalls: ['PART-A only'] });
    await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(m.seen.part).toEqual({});
    expect(m.seen.main).toHaveLength(2);
    expect(m.seen.main[1].names).not.toContain('splitLookup');
  });

  it('caps model calls running at once per company (env)', async () => {
    expect(SP.maxParallel({})).toBe(8);
    expect(SP.maxParallel({ SUBAGENTS_MAX_PARALLEL: '2' })).toBe(2);
    const m = fakeModel({ parts: ['PART-A', 'PART-B', 'PART-C', 'PART-D'], delays: { A: 200, B: 200, C: 200, D: 200 } });
    const t0 = Date.now();
    const r = await runSteps({ ...base(), split: SP.make({ companyId: CO, env: { SUBAGENTS_MAX_PARALLEL: '2' } }), deps: { token: null, svc, complete: m.complete } });
    expect(m.seen.maxInFlight).toBe(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400);
    expect(r.lines.filter((l) => /^Part \d of 4 \(.*\):$/.test(l))).toHaveLength(4);
    expect(SP._internal._slots.size).toBe(0);
  });

  it('a call that waits for a slot past the deadline gives up', async () => {
    const gate = SP._internal.gateFor('busy-co', 1);
    const slow = gate(() => sleep(300), Date.now() + 1000);
    await expect(gate(async () => 'x', Date.now() + 50)).rejects.toMatchObject({ code: 'busy' });
    await slow;
    expect(await gate(async () => 'y', Date.now() + 50)).toBe('y');
  });

  it('keeps the results within the size limit and says what was cut', async () => {
    const big = 'z'.repeat(300000);
    const sp = SP.make({ companyId: CO, run: async ({ lookup }) => ({ lines: [`${lookup}: ${big}`], steps: [{ id: 's1', state: 'done', label: 'x' }], toolsUsed: [] }) });
    const out = await sp.run({ parts: ['one', 'two', 'three'] }, { deadline: Date.now() + 5000 });
    const total = out.lines.join('').length;
    expect(total).toBeLessThan(500000 + 2000);
    expect(out.lines.filter((l) => /cut: the first/.test(l))).toHaveLength(3);
  });
});

describe('sub-agents: what the person sees and what it costs', () => {
  it('each part has a header step and its steps carry the part number', async () => {
    const events = [];
    const m = fakeModel();
    await runSteps({ ...base(), onStep: (s) => events.push(s), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(events.filter((e) => e.id === 'p1').map((e) => e.state)).toEqual(['run', 'done']);
    expect(events.find((e) => e.id === 'p1').label).toBe('Part 1 of 3: PART-A find it');
    const partSteps = events.filter((e) => /^p\ds\d+$/.test(e.id));
    expect(partSteps.length).toBeGreaterThan(0);
    for (const e of partSteps) expect(e.part).toBe(Number(e.id[1]));
    expect(events.some((e) => /^w\d/.test(e.id))).toBe(false);
  });

  it('every model call is in the usage ledger, the parts with their own label', async () => {
    const labels = [];
    vi.spyOn(LEDGER, 'recordCall').mockImplementation((c) => { labels.push(c.label); });
    const m = fakeModel();
    const real = TL._toolCompletion;
    TL._toolCompletion = async (_model, messages, remaining, tools) => ({ ...(await m.complete(messages, remaining, tools)), usage: { prompt_tokens: 10, completion_tokens: 2 } });
    try {
      await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, msToken: null, svc } });
    } finally { TL._toolCompletion = real; }
    const partCalls = Object.values(m.seen.part).flat().length;
    expect(labels.filter((l) => l === 'steps')).toHaveLength(m.seen.main.length);
    expect(labels.filter((l) => l === 'steps-part')).toHaveLength(partCalls);
    expect(partCalls).toBe(4);
  });
});

const ERP = 'erp_find';
function fakeSource({ ms = 0, seen = { inFlight: 0, max: 0, calls: 0 }, extra = [] } = {}) {
  const names = new Set([ERP, ...extra.map((t) => t.function.name)]);
  return {
    seen,
    tools: [{ type: 'function', function: { name: ERP, description: '[ERP] find', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }, ...extra],
    sources: ['ERP'], guides: [], labels: Object.fromEntries([...names].map((n) => [n, 'ERP'])),
    has: (n) => names.has(n),
    read: () => 0,
    async run(name, args) {
      seen.calls++; seen.inFlight++; seen.max = Math.max(seen.max, seen.inFlight);
      try { if (ms) await sleep(ms); return { source: 'ERP', tool: name, text: `${name} ${JSON.stringify(args)}` }; } finally { seen.inFlight--; }
    },
  };
}

describe('sub-agents: one budget for the whole answer (#226)', () => {
  it('all parts together use no more model calls and tool calls than one lookup', async () => {
    const m = fakeModel({ parts: ['PART-A', 'PART-B', 'PART-C', 'PART-D'], partScript: (p, k) => reply([0, 1, 2, 3].map((j) => call('searchMemory', { query: `${p}${k}${j}` }, `${p}${k}${j}`))) });
    const r = await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    const partCalls = Object.values(m.seen.part).flat().length;
    expect(m.seen.main.length + partCalls).toBeLessThanOrEqual(5);
    expect(Object.keys(m.seen.part).sort()).toEqual(['A', 'B', 'C', 'D']);
    expect(r.steps.filter((s) => /^p\ds\d+$/.test(s.id)).length).toBeLessThanOrEqual(8);
  });

  it('the budget for a split answer can be raised by env, within a cap', async () => {
    expect(SP.answerBudget({})).toEqual({ calls: 5, steps: 8 });
    expect(SP.answerBudget({ SUBAGENTS_MODEL_CALLS: '9', SUBAGENTS_TOOL_CALLS: '12' })).toEqual({ calls: 9, steps: 12 });
    expect(SP.answerBudget({ SUBAGENTS_MODEL_CALLS: '999', SUBAGENTS_TOOL_CALLS: '999' })).toEqual({ calls: 16, steps: 32 });
    const m = fakeModel({ partScript: (p, k) => reply([call('searchMemory', { query: `${p}${k}` }, `${p}${k}`)]) });
    await runSteps({ ...base(), split: SP.make({ companyId: CO, env: { SUBAGENTS_MODEL_CALLS: '10', SUBAGENTS_TOOL_CALLS: '12' } }), deps: { token: null, svc, complete: m.complete } });
    expect(m.seen.main.length + Object.values(m.seen.part).flat().length).toBeLessThanOrEqual(10);
  });

  it('parts asked for when too few calls are left are not looked up, and that is said', async () => {
    const sp = SP.make({ companyId: CO, run: async ({ lookup }) => ({ lines: [`found ${lookup}`], steps: [{ id: 's1', state: 'done', label: 'x' }], toolsUsed: [] }) });
    const out = await sp.run({ parts: ['one', 'two', 'three'] }, { deadline: Date.now() + 5000, budget: { calls: 2, steps: 8 } });
    expect(out.lines[0]).toBe('(The lookup was split into 3 parts and only the first 2 were looked up: tell the user the rest was not looked up.)');
    expect((await sp.run({ parts: ['one', 'two'] }, { deadline: Date.now() + 5000, budget: { calls: 1, steps: 8 } })).error).toMatch(/too few calls left/);
  });

  it('data source calls from parts wait for a per-company slot (env)', async () => {
    expect(SP.maxSourceParallel({})).toBe(2);
    expect(SP.maxSourceParallel({ SUBAGENTS_SOURCE_PARALLEL: '1' })).toBe(1);
    const src = fakeSource({ ms: 150 });
    const m = fakeModel({ parts: ['PART-A', 'PART-B', 'PART-C', 'PART-D'], partScript: (p, k) => reply(k === 1 ? [call(ERP, { q: p }, `${p}e`)] : []) });
    const r = await runSteps({ ...base(), orgTools: src, split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(src.seen.calls).toBe(4);
    expect(src.seen.max).toBe(2);
    expect(r.lines.join('\n')).toContain('From ERP');
    expect(SP._internal._slots.size).toBe(0);
  });
});

describe('sub-agents: results of parts can be calculated on (#226)', () => {
  const CALC = { type: 'function', function: { name: 'runCalculation', description: 'calc', parameters: { type: 'object', properties: { results: { type: 'array', items: { type: 'string' } } } } } };

  it('after a split, the main loop goes on with only the tools that work on results, and gets the result ids', async () => {
    const src = fakeSource({ extra: [CALC] });
    const seen = [];
    let partCalls = 0;
    const complete = async (messages, _r, tools) => {
      const names = tools.map((t) => t.function.name);
      const p = partOf(messages);
      if (p) partCalls++;
      if (p) return reply(messages.length === 2 ? [call(ERP, { q: p }, `${p}e`)] : []);
      seen.push({ names, last: messages[messages.length - 1] });
      if (seen.length === 1) return reply([call('splitLookup', { parts: ['PART-A site', 'PART-B site'] }, 'sp')]);
      if (seen.length === 2) return reply([call('runCalculation', { results: ['p1s1', 'p2s1'] }, 'c1')]);
      return reply([]);
    };
    const r = await runSteps({ ...base(), orgTools: src, split: SP.make({ companyId: CO }), deps: { token: null, svc, complete } });
    expect(seen).toHaveLength(2);
    expect(seen.length + partCalls).toBeLessThanOrEqual(5);
    expect(seen[1].names).toEqual(['runCalculation']);
    const told = JSON.parse(seen[1].last.content);
    expect(told.results.map((x) => x.results.map((y) => y.id))).toEqual([['p1s1'], ['p2s1']]);
    expect(r.toolsUsed).toContain('runCalculation');
    expect(r.steps.map((s) => s.id)).toContain('s1');
  });

  it('without such a tool the main loop still stops after the split', async () => {
    const m = fakeModel();
    await runSteps({ ...base(), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(m.seen.main).toHaveLength(1);
  });

  it('parts get the options of the main lookup, the shared web object with all its fields, their own result ids, and keep results without being offered the calculation', async () => {
    const got = [];
    const calc = { tools: [{ type: 'function', function: { name: 'runCalculation', description: 'calc', parameters: { type: 'object', properties: {} } } }], prompt: ' calc prompt', budgetMs: 120000, has: (n) => n === 'runCalculation', keep: () => {} };
    const sp = SP.make({ companyId: CO, run: async (o) => { got.push(o); return { lines: ['x'], steps: [{ id: `${o.idPrefix}s1`, state: 'done', label: 'x' }], toolsUsed: [] }; } });
    const m = fakeModel();
    const webPages = { allowedText: 'see https://example.com/a', files: ['f1'], images: ['i1'] };
    await runSteps({ ...base(), calc, webPages, split: sp, deps: { token: null, svc, complete: m.complete, readWebPage: async () => ({}) } });
    expect(got).toHaveLength(3);
    for (const [i, o] of got.entries()) {
      expect(o.calc.keep).toBe(calc.keep);
      expect(o.calc.tools).toEqual([]);
      expect(o.calc.prompt).toBe('');
      expect(o.calc.has('runCalculation')).toBe(false);
      expect(o.endBy).toBeLessThanOrEqual(Date.now() + 20000);
      expect(o.webPages.files).toEqual(['f1']);
      expect(o.webPages.images).toEqual(['i1']);
      expect(o.webPages.shared).toBe(got[0].webPages.shared);
      expect(o.idPrefix).toBe(`p${i + 1}`);
      expect(o.split).toBe(null);
      expect(o.budget).toBe(got[0].budget);
    }
  });
});

describe('sub-agents with the tool catalogue (#226)', () => {
  const M = require_('../companyMcp.js');
  const MEASURE = require_('../scripts/measure-step-tools.js');
  const CAT = require_('../agent/toolCatalogue.js');
  const source = (id, name, count) => ({ id, name, description: `The made-up ${name} system`, ready: true, tools: MEASURE.madeUpTools(name, count), guide: null });
  const bigSources = (seen, ms = 0) => M.stepTools([source('s1', 'Sales CRM', 9), source('s2', 'Service Desk', 30)], 'u', {
    call: async (_s, _u, tool) => {
      seen.calls++; seen.inFlight++; seen.max = Math.max(seen.max, seen.inFlight);
      try { if (ms) await sleep(ms); return { text: `rows from ${tool}` }; } finally { seen.inFlight--; }
    },
  });
  const loadThenRead = (log) => (p, k, names) => {
    log.push({ p, k, names });
    if (k === 1) return reply([call('findTools', { groups: ['Sales CRM'] }, `${p}f`)]);
    if (k === 2) return reply([call(names.find((n) => n !== 'findTools'), {}, `${p}t`)]);
    return reply([]);
  };
  function model({ parts, script, mainFirst = [] }) {
    const main = [];
    const count = {};
    const complete = async (messages, _remaining, tools) => {
      const names = tools.map((t) => t.function.name);
      const p = partOf(messages);
      if (!p) {
        main.push(names);
        if (main.length <= mainFirst.length) return reply([mainFirst[main.length - 1]]);
        if (main.length === mainFirst.length + 1) return reply([call('splitLookup', { parts: parts.map((x) => `${x} find it`) }, 'sp')]);
        return reply([]);
      }
      count[p] = (count[p] || 0) + 1;
      return script(p, count[p], names);
    };
    return { complete, main, count };
  }

  it('every part loads its tools and runs them, inside the budget of one lookup', async () => {
    const seen = { calls: 0, inFlight: 0, max: 0 };
    const log = [];
    const m = model({ parts: ['PART-A', 'PART-B', 'PART-C'], script: loadThenRead(log) });
    const orgTools = bigSources(seen, 60);
    expect(CAT.create(orgTools.tools)).not.toBe(null);
    const r = await runSteps({ ...base(), orgTools, split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });

    expect(m.main[0]).toEqual(['findTools', 'splitLookup']);
    for (const p of ['A', 'B', 'C']) {
      const mine = log.filter((x) => x.p === p);
      expect(mine[0].names).toEqual(['findTools']);
      expect(mine[1].names.length).toBe(10);
      expect(mine[1].names).not.toContain('splitLookup');
    }
    expect(seen.calls).toBe(3);
    expect(seen.max).toBe(2);
    expect(r.steps.filter((s) => /^p\d$/.test(s.id)).map((s) => s.state)).toEqual(['done', 'done', 'done']);
    expect(r.lines.join('\n')).not.toContain('Nothing was read for this part');
    expect(r.lines.filter((l) => l.startsWith('From Sales CRM'))).toHaveLength(3);

    const loads = log.filter((x) => x.k === 1).length;
    const modelCalls = m.main.length + log.length;
    expect(modelCalls - loads).toBeLessThanOrEqual(5);
    expect(loads + seen.calls).toBeLessThanOrEqual(8);
  });

  it('with the catalogue off the same split runs the same tools', async () => {
    process.env.STEP_TOOLS_CATALOGUE_CHARS = String(Number.MAX_SAFE_INTEGER);
    try {
      const seen = { calls: 0, inFlight: 0, max: 0 };
      const m = model({ parts: ['PART-A', 'PART-B', 'PART-C'], script: (p, k, names) => reply(k === 1 ? [call(names.find((n) => n.startsWith('sales_crm')), {}, `${p}t`)] : []) });
      const r = await runSteps({ ...base(), orgTools: bigSources(seen), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
      expect(seen.calls).toBe(3);
      expect(r.steps.filter((s) => /^p\d$/.test(s.id)).map((s) => s.state)).toEqual(['done', 'done', 'done']);
    } finally { delete process.env.STEP_TOOLS_CATALOGUE_CHARS; }
  });

  it('a part always has a tool call left after loading: fewer parts run, and the rest is said', async () => {
    const seen = { calls: 0, inFlight: 0, max: 0 };
    const log = [];
    const m = model({ parts: ['PART-A', 'PART-B', 'PART-C', 'PART-D'], script: loadThenRead(log), mainFirst: [call('findTools', { groups: ['notes'] }, 'mf')] });
    const r = await runSteps({ ...base(), orgTools: bigSources(seen), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(m.main[1]).toContain('splitLookup');
    expect(Object.keys(m.count).sort()).toEqual(['A', 'B', 'C']);
    expect(seen.calls).toBe(3);
    expect(r.steps.filter((s) => /^p\d$/.test(s.id)).map((s) => s.state)).toEqual(['done', 'done', 'done']);
    expect(r.lines[0]).toBe('(The lookup was split into 4 parts and only the first 3 were looked up: tell the user the rest was not looked up.)');
  });

  it('loading tools over and over still ends: each load uses one of the tool calls', async () => {
    const seen = { calls: 0, inFlight: 0, max: 0 };
    const m = model({ parts: ['PART-A', 'PART-B', 'PART-C', 'PART-D'], script: (p, k) => reply([call('findTools', { groups: ['notes'] }, `${p}${k}`)]) });
    const r = await runSteps({ ...base(), orgTools: bigSources(seen), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    const partCalls = Object.values(m.count).reduce((a, b) => a + b, 0);
    expect(partCalls).toBe(8);
    expect(m.main.length).toBe(1);
    expect(seen.calls).toBe(0);
    expect(r.lines.filter((l) => l.includes('Nothing was read for this part'))).toHaveLength(4);
  });

  it('parts that load and then keep calling tools stop at the shared budget', async () => {
    const seen = { calls: 0, inFlight: 0, max: 0 };
    const log = [];
    const m = model({ parts: ['PART-A', 'PART-B', 'PART-C', 'PART-D'], script: (p, k, names) => {
      log.push({ p, k });
      if (k === 1) return reply([call('findTools', { groups: ['Sales CRM'] }, `${p}f`)]);
      const tool = names.find((n) => n !== 'findTools');
      return reply([0, 1, 2, 3].map((j) => call(tool, { j }, `${p}${k}${j}`)));
    } });
    await runSteps({ ...base(), orgTools: bigSources(seen), split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    const loads = log.filter((x) => x.k === 1).length;
    expect(loads).toBe(4);
    expect(m.main.length + log.length - loads).toBeLessThanOrEqual(5);
    expect(seen.calls).toBe(4);
    expect(loads + seen.calls).toBeLessThanOrEqual(8);
  });
});

describe('sub-agents with tool chaining (#226)', () => {
  const C = require_('../agent/calcTool.js');
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('img')]);
  const ROWS = 'month,work_orders\n2026-01,12\n2026-02,9\n';
  const calcFor = ({ runMs = 0 } = {}) => {
    const jobs = [];
    const turns = () => {
      const t = [
        { choices: [{ message: { content: '', tool_calls: [{ id: 'py', type: 'function', function: { name: 'run_python', arguments: JSON.stringify({ code: 'print(1)' }) } }] } }] },
        { choices: [{ message: { content: 'Site A had more.' } }] },
      ];
      return async () => t.shift();
    };
    let complete = turns();
    const calc = C.forTurn({ userId: 'u', command: 'x', model: 'm', deps: {
      complete: (...a) => complete(...a),
      run: async (job) => { jobs.push(job); if (runMs) await sleep(runMs); return { ok: true, stdout: 'site  n\nA  21\n', stderr: '', charts: [{ name: 'sites.png', buffer: PNG }], tables: [], timedOut: false, stopped: null }; },
      runsToday: async () => 0, reserveRun: async () => 1, releaseRun: async () => {},
    } });
    return { calc, jobs, again: () => { complete = turns(); } };
  };
  const rowsSource = () => {
    const src = fakeSource();
    return { ...src, run: async (name) => { src.seen.calls++; return { source: 'ERP', tool: name, text: ROWS }; } };
  };

  it('parts look up, the main lookup calculates on what they found, and a tool call is kept for it', async () => {
    const { calc, jobs } = calcFor();
    const src = rowsSource();
    const main = [], partNames = [], partAnswers = [];
    const complete = async (messages, _r, tools) => {
      const names = tools.map((t) => t.function.name);
      const p = partOf(messages);
      if (p) {
        partNames.push(names);
        if (messages.length === 2) return reply([call(ERP, { q: p }, `${p}0`)]);
        partAnswers.push(...messages.filter((x) => x.role === 'tool').map((x) => x.content));
        return reply([1, 2, 3].map((j) => call(ERP, { q: `${p}${j}` }, `${p}${j}`)));
      }
      main.push(names);
      if (main.length === 1) return reply([call('splitLookup', { parts: ['PART-A site', 'PART-B site'] }, 'sp')]);
      if (main.length === 2) return reply([call('runCalculation', { task: 'compare the sites', results: ['p1s1', 'p2s1'] }, 'c1')]);
      return reply([]);
    };
    const r = await runSteps({ ...base(), orgTools: src, calc, split: SP.make({ companyId: CO, env: { SUBAGENTS_MODEL_CALLS: '8' } }), deps: { token: null, svc, complete } });

    expect(main[0]).toContain('runCalculation');
    expect(main[0]).toContain('splitLookup');
    expect(main[1]).toEqual(['runCalculation']);
    for (const names of partNames) expect(names).not.toContain('runCalculation');
    expect(partAnswers.some((a) => a.startsWith('result p1s1: '))).toBe(true);
    expect(partAnswers.some((a) => a.startsWith('result p2s1: '))).toBe(true);
    expect(src.seen.calls).toBe(6);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].files.map((f) => f.name)).toEqual(['p1s1 ERP erp_find.csv', 'p2s1 ERP erp_find.csv']);
    expect(r.toolsUsed).toContain('runCalculation');
    expect(calc.charts).toHaveLength(1);
    expect(r.lines.join('\n')).toContain('Calculation "compare the sites" on results p1s1, p2s1');
    expect(r.lines.join('\n')).not.toContain('it did not run');
    expect(r.steps.filter((s) => /^p\d$/.test(s.id)).map((s) => s.state)).toEqual(['done', 'done']);
    expect(r.steps.filter((s) => !s.part).map((s) => `${s.id} ${s.state}`)).toEqual(['s1 done']);
  });

  it('a part ends with the main lookup even when it asks for a calculation', async () => {
    vi.useFakeTimers();
    try {
      const { calc, jobs } = calcFor({ runMs: 30000 });
      const src = rowsSource();
      const t0 = Date.now();
      const partLeft = [];
      let splitBackAt = null, mainCalls = 0;
      const complete = async (messages, remaining) => {
        const p = partOf(messages);
        if (p) {
          partLeft.push(remaining);
          if (messages.length === 2) return reply([call(ERP, { q: p }, `${p}e`)]);
          if (messages.length === 4) return reply([call('runCalculation', { task: 'early', results: [`p${p === 'A' ? 1 : 2}s1`] }, `${p}c`)]);
          return reply([]);
        }
        mainCalls++;
        if (mainCalls === 1) return reply([call('splitLookup', { parts: ['PART-A site', 'PART-B site'] }, 'sp')]);
        splitBackAt = splitBackAt || Date.now();
        return reply([]);
      };
      const run = runSteps({ ...base(), deadlineMs: 20000, orgTools: src, calc, split: SP.make({ companyId: CO, env: { SUBAGENTS_MODEL_CALLS: '9' } }), deps: { token: null, svc, complete } });
      await vi.runAllTimersAsync();
      const r = await run;

      expect(partLeft.length).toBeGreaterThanOrEqual(6);
      expect(Math.max(...partLeft)).toBeLessThanOrEqual(20000);
      expect(jobs).toHaveLength(0);
      expect(splitBackAt - t0).toBeLessThan(20000);
      expect(r.steps.filter((s) => /^p\d$/.test(s.id)).map((s) => s.state)).toEqual(['done', 'done']);
      expect(r.lines.join('\n')).not.toContain('ran out of time');
      expect(r.lines.filter((l) => l.startsWith('From ERP'))).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it('a lookup told when to end does not move past it for a calculation', async () => {
    vi.useFakeTimers();
    try {
      const CALC = { type: 'function', function: { name: 'runCalculation', description: 'calc', parameters: { type: 'object', properties: {} } } };
      const ends = [], left = [];
      const calc = { tools: [CALC], prompt: '', budgetMs: 120000, has: (n) => n === 'runCalculation', keep: () => {}, lines: () => [], failed: () => ['the calculation did not run'],
        run: async (_n, _a, { deadline }) => { ends.push(deadline); throw new Error('no time'); } };
      const t0 = Date.now();
      let k = 0;
      const complete = async (_m, remaining) => { left.push(remaining); k++; return reply(k === 1 ? [call('runCalculation', {}, 'c')] : []); };
      const capped = runSteps({ ...base(), deadlineMs: 20000, endBy: t0 + 15000, calc, deps: { token: null, svc, complete } });
      await vi.runAllTimersAsync();
      await capped;
      expect(ends).toEqual([t0 + 15000]);
      expect(Math.max(...left)).toBeLessThanOrEqual(15000);

      k = 0; ends.length = 0;
      const t1 = Date.now();
      const free = runSteps({ ...base(), deadlineMs: 20000, calc, deps: { token: null, svc, complete } });
      await vi.runAllTimersAsync();
      await free;
      expect(ends).toEqual([t1 + 120000]);
    } finally { vi.useRealTimers(); }
  });

  it('a background job started by a part is handed back with the lookup', async () => {
    const src = { ...fakeSource(), jobs: true, where: (fn) => ({ sourceId: 'erp', tool: fn }), run: async (name) => ({ source: 'ERP', tool: name, job: { id: 'job-1' } }) };
    const m = fakeModel({ parts: ['PART-A', 'PART-B'], partScript: (p, k) => reply(p === 'A' && k === 1 ? [call(ERP, { q: p }, `${p}e`)] : (k === 1 ? [call('searchMemory', { query: p }, `${p}m`)] : [])) });
    const r = await runSteps({ ...base(), orgTools: src, split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(r.pending).toEqual([{ sourceId: 'erp', tool: ERP, fn: ERP, args: { q: 'A' }, job: { id: 'job-1' } }]);
    expect(r.lines.join('\n')).toContain('a job that runs in the background');
  });
});

describe('sub-agents: review fixes (#226)', () => {
  const WEB = require_('../webPage.js');

  it('a part that waited for a model slot never runs past the end, and the lookup ends near the deadline', async () => {
    const ends = [];
    let first = true;
    const complete = async (messages, remaining) => {
      const p = partOf(messages);
      if (!p) {
        if (first) { first = false; return reply([call('splitLookup', { parts: ['PART-A find it', 'PART-B find it'] }, 'sp')]); }
        return reply([]);
      }
      ends.push(Date.now() + remaining);
      await sleep(Math.min(1500, remaining));
      if (remaining < 1500) throw Object.assign(new Error('timed out'), { code: 'timeout' });
      return reply([call('searchNotes', { query: p }, `${p}1`)]);
    };
    const t0 = Date.now();
    const r = await runSteps({ ...base(), deadlineMs: 2000, split: SP.make({ companyId: 'gate-co', env: { SUBAGENTS_MAX_PARALLEL: '1' } }), deps: { token: null, svc, complete } });
    const took = Date.now() - t0;
    expect(took).toBeLessThan(2300);
    for (const e of ends) expect(e).toBeLessThanOrEqual(t0 + 2000 - 250 + 20);
    expect(ends).toHaveLength(1);
    expect(r.lines.join('\n')).toContain('Part 2 of 2 ("PART-B find it"): it ran out of time');
  });

  it('a part that waited gets the time left after the wait, not before it', async () => {
    const seen = [];
    let first = true;
    const complete = async (messages, remaining) => {
      const p = partOf(messages);
      if (!p) {
        if (first) { first = false; return reply([call('splitLookup', { parts: ['PART-A find it', 'PART-B find it'] }, 'sp')]); }
        return reply([]);
      }
      seen.push({ p, at: Date.now(), remaining });
      if (seen.filter((x) => x.p === p).length === 1) { await sleep(400); return reply([call('searchNotes', { query: p }, `${p}1`)]); }
      return reply([]);
    };
    const t0 = Date.now();
    await runSteps({ ...base(), deadlineMs: 3000, split: SP.make({ companyId: 'gate-co2', env: { SUBAGENTS_MAX_PARALLEL: '1' } }), deps: { token: null, svc, complete } });
    const b = seen.find((x) => x.p === 'B');
    expect(b.at - t0).toBeGreaterThanOrEqual(390);
    for (const x of seen) expect(x.at + x.remaining).toBeLessThanOrEqual(t0 + 3000 - 250 + 20);
  });

  it('model calls from parts also wait for a server-wide slot shared by all companies (env)', async () => {
    expect(SP.maxParallelTotal({})).toBe(32);
    expect(SP.maxParallelTotal({ SUBAGENTS_MAX_PARALLEL_TOTAL: '3' })).toBe(3);
    expect(SP.maxParallelTotal({ SUBAGENTS_MAX_PARALLEL_TOTAL: '0' })).toBe(32);
    expect(SP.maxParallelTotal({ SUBAGENTS_MAX_PARALLEL_TOTAL: '9999' })).toBe(256);
    const all = { inFlight: 0, max: 0 };
    const counted = () => {
      const m = fakeModel({ parts: ['PART-A', 'PART-B'], delays: { A: 150, B: 150 } });
      const complete = async (messages, remaining, tools) => {
        if (!partOf(messages)) return m.complete(messages, remaining, tools);
        all.inFlight++; all.max = Math.max(all.max, all.inFlight);
        try { return await m.complete(messages, remaining, tools); } finally { all.inFlight--; }
      };
      return complete;
    };
    const env = { SUBAGENTS_MAX_PARALLEL_TOTAL: '2' };
    const t0 = Date.now();
    const [r1, r2] = await Promise.all([
      runSteps({ ...base(), split: SP.make({ companyId: 'co-one', env }), deps: { token: null, svc, complete: counted() } }),
      runSteps({ ...base(), split: SP.make({ companyId: 'co-two', env }), deps: { token: null, svc, complete: counted() } }),
    ]);
    expect(all.max).toBe(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    for (const r of [r1, r2]) expect(r.lines.filter((l) => /^Part \d of 2 \(.*\):$/.test(l))).toHaveLength(2);
    expect(SP._internal._slots.size).toBe(0);
  });

  it('the server-wide slot is taken after the company slot and both are given back', async () => {
    const gate = SP._internal.gateFor('co-x', 4, 1);
    const slow = gate(() => sleep(200), Date.now() + 1000);
    await expect(SP._internal.gateFor('co-y', 4, 1)(async () => 'x', Date.now() + 50)).rejects.toMatchObject({ code: 'busy', message: /on this server/ });
    await slow;
    expect(SP._internal._slots.size).toBe(0);
    expect(await SP._internal.gateFor('co-y', 4, 1)(async () => 'y', Date.now() + 50)).toBe('y');
  });

  it('SUBAGENTS_MAX_PARALLEL is read like the other settings', () => {
    expect(SP.maxParallel({ SUBAGENTS_MAX_PARALLEL: '0' })).toBe(8);
    expect(SP.maxParallel({ SUBAGENTS_MAX_PARALLEL: 'many' })).toBe(8);
    expect(SP.maxParallel({ SUBAGENTS_MAX_PARALLEL: '500' })).toBe(64);
  });

  it('parts share one list of background jobs: the same job is not started twice', async () => {
    let started = 0;
    const src = { ...fakeSource(), jobs: true, where: (fn) => ({ sourceId: 'erp', tool: fn }), run: async (name) => { started++; await sleep(100); return { source: 'ERP', tool: name, job: { id: `job-${started}` } }; } };
    const m = fakeModel({ parts: ['PART-A', 'PART-B'], partScript: (p, k) => reply(k === 1 ? [call(ERP, { q: p }, `${p}e`)] : []) });
    const r = await runSteps({ ...base(), orgTools: src, split: SP.make({ companyId: CO }), deps: { token: null, svc, complete: m.complete } });
    expect(started).toBe(1);
    expect(r.pending).toHaveLength(1);
    expect(r.steps.filter((s) => /^p\ds1$/.test(s.id)).map((s) => s.state).sort()).toEqual(['done', 'fail']);
  });

  it('a part that ends on its own just before the end is not said to have run out of time', async () => {
    const sp = SP.make({ companyId: CO, run: async ({ lookup, idPrefix, endBy, onOutOfTime }) => {
      await sleep(Math.max(0, endBy - Date.now() - 100));
      if (/two/.test(lookup)) onOutOfTime();
      return { lines: [`found ${lookup}`], steps: [{ id: `${idPrefix}s1`, state: 'done', label: 'x' }], toolsUsed: [] };
    } });
    const out = await sp.run({ parts: ['one', 'two'] }, { deadline: Date.now() + 800 });
    expect(out.lines[0]).toBe('Part 1 of 2 ("one"):');
    expect(out.lines.join('\n')).toContain('Part 2 of 2 ("two") (it ran out of time');
    expect(out.steps.filter((s) => /^p\d$/.test(s.id)).map((s) => s.state)).toEqual(['done', 'fail']);
  });

  it('a lookup says when it stopped because of the deadline, and only then', async () => {
    let k = 0;
    const done = async () => reply(k++ === 0 ? [call('searchNotes', { query: 'x' }, 'n1')] : []);
    let late = false;
    await runSteps({ ...base(), lookup: null, onOutOfTime: () => { late = true; }, deps: { token: null, svc, complete: done } });
    expect(late).toBe(false);
    const slow = async () => { await sleep(700); return reply([call('searchNotes', { query: 'x' }, `n${k++}`)]); };
    await runSteps({ ...base(), lookup: null, deadlineMs: 1000, onOutOfTime: () => { late = true; }, deps: { token: null, svc, complete: slow } });
    expect(late).toBe(true);
  });

  it('parts reading images at the same time stay within the image limit of a turn', async () => {
    const links = ['a', 'b', 'c', 'd'].map((x) => `https://example.com/${x}.png`);
    const asked = [];
    const readWebPage = async (url, { images }) => {
      asked.push(images);
      await sleep(50);
      if (!images) throw new Error('Only 3 linked images can be used in one answer.');
      return { url, image: { buffer: Buffer.from('x'), mime: 'image/png' }, text: 'an image' };
    };
    const m = fakeModel({ parts: ['PART-A', 'PART-B', 'PART-C', 'PART-D'], partScript: (p, k) => reply(k === 1 ? [call('readWebPage', { url: links['ABCD'.indexOf(p)] }, `${p}w`)] : []) });
    const pages = WEB.MAX_PAGES_PER_TURN;
    WEB.MAX_PAGES_PER_TURN = 10;
    let r;
    try {
      r = await runSteps({ ...base(), webPages: { allowedText: links.join(' '), files: true }, split: SP.make({ companyId: CO, env: { SUBAGENTS_TOOL_CALLS: '12' } }), deps: { token: null, svc, complete: m.complete, readWebPage } });
    } finally { WEB.MAX_PAGES_PER_TURN = pages; }
    expect(asked).toHaveLength(4);
    expect(asked.filter(Boolean)).toHaveLength(WEB.MAX_IMAGES_PER_TURN);
    expect(r.webImages.length).toBeLessThanOrEqual(WEB.MAX_IMAGES_PER_TURN);
  });
});
