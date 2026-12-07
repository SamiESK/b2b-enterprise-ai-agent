'use strict';

const logger = require('../logger');
const { runSteps, _internal: SL } = require('./stepLoop');
const { _internal: TL } = require('../integrations/toolLoop');

const FEATURE = 'subAgents';
const MIN_PARTS = 2;
const MAX_PARTS = 4;
const PART_ROUNDS = 3;
const PART_STEPS = 4;
const PART_MAX_CHARS = 400;
const END_MARGIN_MS = 250;
const LATE_MS = 600;
const DEFAULT_PARALLEL = 8;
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

function maxParallel(env = process.env) {
  const n = parseInt(env && env.SUBAGENTS_MAX_PARALLEL, 10);
  return n > 0 ? n : DEFAULT_PARALLEL;
}

const _slots = new Map();

function _acquire(key, limit, deadline) {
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
      reject(Object.assign(new Error('too many lookups are running for this organization right now'), { code: 'busy' }));
    }, Math.max(0, deadline - Date.now()));
    if (t.unref) t.unref();
    s.queue.push(go);
  });
}

function gateFor(key, limit) {
  return async (fn, deadline) => {
    const release = await _acquire(key, limit, deadline);
    try { return await fn(); } finally { release(); }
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
  const gate = gateFor(String(companyId || ''), maxParallel(env));
  return {
    schema: SCHEMA,
    prompt: PROMPT,
    async run(args, { deadline, emit = () => {}, base = {} } = {}) {
      const asked = cleanParts(args);
      if (asked.length < MIN_PARTS) return { error: `Give ${MIN_PARTS} to ${MAX_PARTS} parts, each a short lookup that makes sense on its own, or look it up without splitting.` };
      const parts = asked.slice(0, MAX_PARTS);
      const n = parts.length;
      const end = deadline - END_MARGIN_MS;
      const share = Math.floor(SL.LINES_MAX_CHARS / n);
      const t0 = Date.now();
      const head = (i) => ({ id: `p${i + 1}`, part: i + 1, label: clip(`Part ${i + 1} of ${n}: ${parts[i]}`) });
      parts.forEach((_p, i) => emit({ ...head(i), state: 'run' }));

      const settled = await Promise.allSettled(parts.map((p, i) => run({
        ...base,
        lookup: p,
        deadlineMs: Math.max(0, end - Date.now()),
        maxRounds: PART_ROUNDS,
        maxSteps: PART_STEPS,
        meterLabel: LABEL,
        gate,
        split: null,
        onStep: (s) => emit({ ...s, id: `p${i + 1}${s.id}`, part: i + 1 }),
      }).then((r) => ({ r, at: Date.now() }))));

      const lines = [], steps = [], toolsUsed = new Set();
      if (asked.length > MAX_PARTS) {
        lines.push(`(The lookup was split into ${asked.length} parts and only the first ${MAX_PARTS} were looked up: tell the user the rest was not looked up.)`);
      }
      const summary = [];
      settled.forEach((s, i) => {
        const r = s.status === 'fulfilled' ? s.value.r : null;
        const late = s.status === 'fulfilled' && s.value.at >= end - LATE_MS;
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
          steps.push(...r.steps.map((x) => ({ ...x, id: `p${i + 1}${x.id}`, part: i + 1 })));
          r.toolsUsed.forEach((t) => toolsUsed.add(t));
        }
        if (s.status === 'rejected') logger.warn('steps', `part ${i + 1} of ${n} failed: ${s.reason && s.reason.message}`);
        summary.push(ok ? 'done' : 'not done');
      });
      logger.info('steps', `split into ${n} parts: ${Date.now() - t0}ms (${summary.join(', ')})`);
      return {
        lines, steps, toolsUsed: [...toolsUsed],
        forModel: JSON.stringify({ parts: n, results: 'The parts were looked up; their results go to the answer.' }),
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

module.exports = { forTurn, make, maxParallel, SCHEMA, PROMPT, FEATURE, MIN_PARTS, MAX_PARTS, PART_ROUNDS, PART_STEPS, LABEL, _internal: { _acquire, gateFor, cleanParts, _slots } };
