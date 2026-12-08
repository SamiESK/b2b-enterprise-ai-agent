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

  it('parts get every option of the main lookup, the shared web object with all its fields, and their own result ids', async () => {
    const got = [];
    const calc = { tools: [], prompt: '', budgetMs: 0, has: () => false, keep: () => {} };
    const sp = SP.make({ companyId: CO, run: async (o) => { got.push(o); return { lines: ['x'], steps: [{ id: `${o.idPrefix}s1`, state: 'done', label: 'x' }], toolsUsed: [] }; } });
    const m = fakeModel();
    const webPages = { allowedText: 'see https://example.com/a', files: ['f1'], images: ['i1'] };
    await runSteps({ ...base(), calc, webPages, split: sp, deps: { token: null, svc, complete: m.complete, readWebPage: async () => ({}) } });
    expect(got).toHaveLength(3);
    for (const [i, o] of got.entries()) {
      expect(o.calc).toBe(calc);
      expect(o.webPages.files).toEqual(['f1']);
      expect(o.webPages.images).toEqual(['i1']);
      expect(o.webPages.shared).toBe(got[0].webPages.shared);
      expect(o.idPrefix).toBe(`p${i + 1}`);
      expect(o.split).toBe(null);
      expect(o.budget).toBe(got[0].budget);
    }
  });
});
