'use strict';

const logger = require('../logger');
const { runSteps, MAX_ROUNDS, MAX_STEPS, _internal: SL } = require('./stepLoop');
const { _internal: TL } = require('../integrations/toolLoop');

const FEATURE = 'subAgents';
const MIN_PARTS = 2;
const MAX_PARTS = 4;
const PART_ROUNDS = 3;
const PART_STEPS = 4;
const PART_MAX_CHARS = 400;
const END_MARGIN_MS = 250;
const DEFAULT_PARALLEL = 8;
const DEFAULT_PARALLEL_TOTAL = 32;
const TOTAL_KEY = '\u0000server';
const DEFAULT_SOURCE_PARALLEL = 2;
const LABEL = 'steps-part';
const LABEL_MAX = 80;

const SCHEMA = {
  type: 'function',
  function: {
    name: 'splitLookup',
    description: 'Split a request that covers several separate things into 2-4 parts that are looked up at the same time, each with a few steps of its own. '
      + 'Use it as your first call, only when the parts do not depend on each other. You cannot add more calls after it.',
    parameters: {
      type: 'object',
      properties: {
        parts: {
          type: 'array', minItems: MIN_PARTS, maxItems: MAX_PARTS,
          items: { type: 'string' },
          description: 'Each part is one short lookup instruction that makes sense on its own: what to find and where.',
        },
      },
      required: ['parts'],
    },
  },
};

const PROMPT = ' When the request covers several separate things that each need their own searches, call splitLookup first.';

const san = (v) => TL._sanitizeField(v);
const clip = (s, n = LABEL_MAX) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

const _env = (env, name, dflt, min, max) => {
  const n = parseInt(env && env[name], 10);
  return Number.isFinite(n) && n >= min ? Math.min(n, max) : dflt;
};

const maxParallel = (env = process.env) => _env(env, 'SUBAGENTS_MAX_PARALLEL', DEFAULT_PARALLEL, 1, 64);
const maxParallelTotal = (env = process.env) => _env(env, 'SUBAGENTS_MAX_PARALLEL_TOTAL', DEFAULT_PARALLEL_TOTAL, 1, 256);

const maxSourceParallel = (env = process.env) => _env(env, 'SUBAGENTS_SOURCE_PARALLEL', DEFAULT_SOURCE_PARALLEL, 1, 64);

function answerBudget(env = process.env) {
  return {
    calls: _env(env, 'SUBAGENTS_MODEL_CALLS', MAX_ROUNDS, MIN_PARTS + 1, 16),
    steps: _env(env, 'SUBAGENTS_TOOL_CALLS', MAX_STEPS, MIN_PARTS, 32),
  };
}

const _slots = new Map();

function _acquire(key, limit, deadline, busy = 'too many lookups are running for this organization right now') {
  let s = _slots.get(key);
  if (!s) { s = { busy: 0, queue: [] }; _slots.set(key, s); }
  const release = () => {
    s.busy--;
    const next = s.queue.shift();
    if (next) next();
    else if (!s.busy && _slots.get(key) === s) _slots.delete(key);
  };
  if (s.busy < limit) { s.busy++; return Promise.resolve(release); }
  return new Promise((resolve, reject) => {
    const go = () => { clearTimeout(t); s.busy++; resolve(release); };
    const t = setTimeout(() => {
      const i = s.queue.indexOf(go);
      if (i >= 0) s.queue.splice(i, 1);
      reject(Object.assign(new Error(busy), { code: 'busy' }));
    }, Math.max(0, deadline - Date.now()));
    if (t.unref) t.unref();
    s.queue.push(go);
  });
}

function gateFor(key, limit, total = null) {
  return async (fn, deadline) => {
    const release = await _acquire(key, limit, deadline);
    let all = null;
    try {
      if (total) all = await _acquire(TOTAL_KEY, total, deadline, 'too many lookups are running on this server right now');
      return await fn();
    } finally {
      if (all) all();
      release();
    }
  };
}

function cleanParts(args) {
  const asked = Array.isArray(args && args.parts) ? args.parts : [];
  return asked.map((p) => String(p == null ? '' : p).replace(/\s+/g, ' ').trim().slice(0, PART_MAX_CHARS)).filter(Boolean);
}

function _why(settled, late, r) {
  if (settled.status === 'rejected') return 'it failed';
  if (late) return r && r.lines.length ? 'it ran out of time, so only part of it was looked up' : 'it ran out of time';
  return r ? 'nothing matched' : 'it could not be looked up';
}

function make({ companyId, env = process.env, run = runSteps } = {}) {
  const co = String(companyId || '');
  const gate = gateFor(co, maxParallel(env), maxParallelTotal(env));
  const sourceGate = gateFor(`${co}/sources`, maxSourceParallel(env));
  return {
    schema: SCHEMA,
    prompt: PROMPT,
    budget: () => answerBudget(env),
    async run(args, { deadline, emit = () => {}, base = {}, budget = answerBudget(env), reserve = 0, minSteps = 1 } = {}) {
      const asked = cleanParts(args);
      if (asked.length < MIN_PARTS) return { error: `Give ${MIN_PARTS} to ${MAX_PARTS} parts, each a short lookup that makes sense on its own, or look it up without splitting.` };
      const free = budget.steps - reserve;
      const room = Math.min(MAX_PARTS, budget.calls - reserve, Math.floor(free / minSteps));
      if (room < MIN_PARTS) return { error: 'This answer has too few calls left to split: look it up without splitting.' };
      const parts = asked.slice(0, room);
      const n = parts.length;
      budget.calls -= n + reserve;
      const partSteps = Math.min(PART_STEPS, Math.floor(free / n));
      const end = deadline - END_MARGIN_MS;
      const share = Math.floor(SL.LINES_MAX_CHARS / n);
      const t0 = Date.now();
      const jobs = Array.isArray(base.pendingJobs) ? base.pendingJobs.slice() : [];
      const seed = jobs.length;
      const ranOut = parts.map(() => false);
      const head = (i) => ({ id: `p${i + 1}`, part: i + 1, label: clip(`Part ${i + 1} of ${n}: ${parts[i]}`) });
      parts.forEach((_p, i) => emit({ ...head(i), state: 'run' }));

      const settled = await Promise.allSettled(parts.map((p, i) => run({
        ...base,
        lookup: p,
        deadlineMs: Math.max(0, end - Date.now()),
        endBy: end,
        maxRounds: PART_ROUNDS,
        maxSteps: partSteps,
        meterLabel: LABEL,
        gate,
        sourceGate,
        split: null,
        budget,
        paidCalls: 1,
        idPrefix: `p${i + 1}`,
        pendingJobs: jobs,
        onOutOfTime: () => { ranOut[i] = true; },
        onStep: (s) => emit({ ...s, part: i + 1 }),
      })));
      budget.calls += reserve;

      const lines = [], steps = [], toolsUsed = new Set(), pending = jobs.slice(seed);
      if (asked.length > n) {
        lines.push(`(The lookup was split into ${asked.length} parts and only the first ${n} were looked up: tell the user the rest was not looked up.)`);
      }
      const outcome = [], results = [];
      settled.forEach((s, i) => {
        const r = s.status === 'fulfilled' ? s.value : null;
        const late = s.status === 'fulfilled' && ranOut[i];
        const title = `Part ${i + 1} of ${n} ("${san(parts[i])}")`;
        const ok = !!(r && r.lines.length) && !late;
        if (r && r.lines.length) {
          lines.push(`${title}${late ? ' (it ran out of time, so only part of it was looked up: say so)' : ''}:`, ...SL.cutLines(r.lines, share));
        } else {
          const why = _why(s, late, r);
          lines.push(`${title}: ${why}. Nothing was read for this part: tell the user so, and do not answer it as if nothing matched.`);
        }
        const done = r ? r.steps.length : 0;
        const step = { ...head(i), state: ok ? 'done' : 'fail', result: ok ? `${done} step${done === 1 ? '' : 's'}` : (late ? 'out of time' : (s.status === 'rejected' ? 'couldn’t finish' : 'nothing found')) };
        steps.push(step);
        emit(step);
        if (r) {
          steps.push(...r.steps.map((x) => ({ ...x, part: i + 1 })));
          r.toolsUsed.forEach((t) => toolsUsed.add(t));
        }
        if (s.status === 'rejected') logger.warn('steps', `part ${i + 1} of ${n} failed: ${s.reason && s.reason.message}`);
        outcome.push(ok ? 'done' : 'not done');
        results.push({ part: i + 1, lookup: parts[i], done: ok, results: r ? r.steps.filter((x) => x.state === 'done').map((x) => ({ id: x.id, step: x.label })) : [] });
      });
      logger.info('steps', `split into ${n} parts: ${Date.now() - t0}ms (${outcome.join(', ')}), ${budget.calls} model calls and ${budget.steps} tool calls left`);
      return {
        lines, steps, toolsUsed: [...toolsUsed], pending,
        forModel: JSON.stringify({ parts: n, note: 'The parts were looked up; their results go to the answer. A tool that works on earlier results can use these result ids.', results }),
      };
    },
  };
}

async function forTurn(company, { isOn, env = process.env } = {}) {
  if (!company || !company.id) return null;
  const check = isOn || require('../companyFeatures').isOn;
  let on = false;
  try { on = (await check(company.id, FEATURE)) === true; } catch { on = false; }
  return on ? make({ companyId: company.id, env }) : null;
}

module.exports = { forTurn, make, maxParallel, maxParallelTotal, maxSourceParallel, answerBudget, SCHEMA, PROMPT, FEATURE, MIN_PARTS, MAX_PARTS, PART_ROUNDS, PART_STEPS, LABEL, _internal: { _acquire, gateFor, cleanParts, _slots, TOTAL_KEY } };
