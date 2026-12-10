'use strict';

const os = require('os');
const crypto = require('crypto');
const logger = require('./logger');
const LT = require('./longTasks');
const { errorText, isUnreachable } = require('./errorText');

const TICK_MS = 10 * 1000;
const FIRST_TICK_MS = 5 * 1000;
const RENEW_MS = 30 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const PROGRESS_CHANNEL = 'long-task:progress';

const KINDS = {
  data_job: () => require('./longTaskDataJob'),
  calculation: () => require('./longTaskCalc'),
};

function _kindOf(row) {
  try { return KINDS[row.kind] ? KINDS[row.kind]() : null; } catch { return null; }
}

function _failLine(row, error) {
  const k = _kindOf(row);
  if (k && k.failLine) return k.failLine(row, error);
  return `The job on ${(row.input && row.input.source) || 'the data source'} did not finish: ${error || 'it stopped'}`;
}

function _defaultDeps() {
  const M = require('./companyMcp');
  const DJ = require('./dataSourceJobs').create({ callTool: M.callTool, taskCall: M.taskCall, resultText: M.resultText });
  return {
    db: require('./db').pool,
    poll: DJ.poll,
    cancel: DJ.cancel,
    complete: (...a) => require('./llmGateway').llmCompletion(...a),
    meter: (...a) => require('./usageMeter').meterLLM(...a),
    recordTool: (t) => require('./usageLedger').recordTool(t),
    runWithLlmAuth: (auth, fn) => require('./llmAuth').runWithLlmAuth(auth, fn),
    runInTxn: (meta, fn) => require('./usageMeter').runInTxn(meta, fn),
    gate: _gate,
    append: (...a) => require('./db/messages').appendAssistant(...a),
    notify: _notify,
    redis: () => require('./redis').client,
    budget: (companyId) => LT.budgetBlock(companyId),
    now: () => Date.now(),
    wait: (ms) => new Promise((resolve) => { const t = setTimeout(resolve, Math.max(0, ms)); if (t.unref) t.unref(); }),
  };
}

async function _gate(row, d) {
  const { rows } = await d.db.query('SELECT supabase_id FROM users WHERE id = $1', [row.user_id]);
  if (!rows[0]) return { ok: false, error: 'The account is gone.' };
  if (!(await LT.enabledFor(row.company_id))) return { ok: false, error: 'Long tasks are turned off for your organization.' };
  let auth;
  try {
    auth = await require('./llmAuth').resolveLlmAuth(rows[0].supabase_id);
  } catch (err) {
    if (err && err.byok) return { ok: false, error: 'The AI key for your account cannot be used right now.' };
    throw err;
  }
  const quota = await d.runWithLlmAuth(auth, () => require('./scheduledTaskRunner')._quotaGate(row));
  if (quota) return { ok: false, error: 'Your AI usage limit is reached.' };
  const priced = d.runWithLlmAuth(auth, () => require('./jobBudget').priced(row.input && row.input.model));
  if (!priced) return { ok: false, error: 'The price of the AI model is not known, so the job was stopped.' };
  return { ok: true, auth };
}

async function _notify(row, { state, error }, d) {
  const source = (row.input && row.input.source) || 'your data source';
  const k = _kindOf(row);
  const title = state === 'done' ? 'Your long task is done' : 'Your long task did not finish';
  const body = state === 'done' ? (k && k.doneNotice ? k.doneNotice(row) : `The answer from ${source} is in your chat.`) : String(error || 'It stopped.');
  await d.db.query(
    `INSERT INTO reminders (user_id, title, body, remind_at, conversation_id) VALUES ($1, $2, $3, NOW(), $4)`,
    [row.user_id, title.slice(0, 500), body.slice(0, 2000), row.conversation_id || null]);
}

function createRunner(overrides = {}) {
  const d = { ..._defaultDeps(), ...overrides };
  const runner = overrides.runnerId || `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
  const inFlight = new Map();
  let timer = null;
  let first = null;
  let current = null;
  let stopping = false;
  let sub = null;
  let lastPrune = 0;
  let kickTimer = null;

  function _publish(id, progress) {
    try {
      const c = d.redis();
      if (c && c.status === 'ready') c.publish(PROGRESS_CHANNEL, JSON.stringify({ id, progress })).catch(() => {});
    } catch { }
  }

  async function _end(row, out) {
    let resultPos = null;
    if (out.state === 'done' && row.conversation_id) {
      try { resultPos = await d.append(row.conversation_id, row.user_id, out.text, { dataLookup: row.kind === 'data_job' }); } catch (e) { logger.warn('long-tasks', `Adding the answer of ${row.id} to its chat failed: ${errorText(e)}`); }
    } else if (out.state === 'failed' && row.conversation_id) {
      try { resultPos = await d.append(row.conversation_id, row.user_id, _failLine(row, out.error)); } catch { }
    }
    const progress = out.state === 'done' ? 'Done' : out.state === 'cancelled' ? 'Cancelled' : 'Stopped';
    const done = await LT.finish(row.id, runner, { state: out.state, error: out.error || null, progress, spentUsd: out.spentUsd == null ? null : out.spentUsd, resultPos }, { db: d.db });
    if (!done) return null;
    _publish(row.id, progress);
    if (out.state !== 'cancelled') {
      try { await d.notify(row, out, d); } catch (e) { logger.warn('long-tasks', `Notice for ${row.id} not saved: ${errorText(e)}`); }
    }
    logger.info('long-tasks', `Long task ${row.id} ended: ${out.state}${out.state === 'failed' && out.error ? ` (${String(out.error).slice(0, 120)})` : ''}`);
    return done;
  }

  async function runJob(row) {
    const kind = KINDS[row.kind] && KINDS[row.kind]();
    const ctrl = new AbortController();
    const entry = { row, ctrl, why: null, done: null };
    const stop = (why) => { if (!entry.why) { entry.why = why; ctrl.abort(); } };
    entry.stop = stop;
    inFlight.set(row.id, entry);
    const beat = setInterval(async () => {
      try {
        const r = await LT.renew(row.id, runner, { db: d.db });
        if (!r.held) stop('lost');
        else if (r.cancel) stop('cancel');
      } catch { }
    }, RENEW_MS);
    if (beat.unref) beat.unref();
    const ctx = {
      signal: ctrl.signal,
      deps: d,
      now: d.now,
      sleep: (ms) => ctx.abortable(d.wait(ms)),
      abortable: (p) => new Promise((resolve, reject) => {
        if (ctrl.signal.aborted) return reject(new Error('aborted'));
        const onAbort = () => reject(new Error('aborted'));
        ctrl.signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(p).then((v) => { ctrl.signal.removeEventListener('abort', onAbort); resolve(v); },
          (e) => { ctrl.signal.removeEventListener('abort', onAbort); reject(e); });
      }),
      save: async (patch) => {
        const ok = await LT.save(row.id, runner, patch, { db: d.db });
        if (!ok) stop('lost');
        if (patch && patch.progress) _publish(row.id, patch.progress);
        return ok;
      },
      step: (s) => LT.addStep(row.id, s, { db: d.db }).catch(() => {}),
      recordTool: ({ source, tool, ms, ok }) => { try { d.recordTool({ kind: 'data_source', source, tool, durationMs: ms, ok, userId: row.user_id }); } catch { } },
      budgetStop: async () => {
        const b = await d.budget(row.company_id);
        return b ? b.message : null;
      },
      cancelSource: () => (kind && kind.cancelSource ? kind.cancelSource(row, d) : Promise.resolve(false)),
    };
    try {
      if (!kind) return await _end(row, { state: 'failed', error: 'This kind of job is not known to this server.' });
      if (row.cancel_requested) stop('cancel');
      if (entry.why === 'cancel') throw new Error('aborted');
      const gate = await d.gate(row, d);
      if (!gate.ok) return await _end(row, { state: 'failed', error: gate.error });
      await ctx.save({ progress: row.steps_done ? 'Picking up where it left off' : 'Started' });
      const meta = { txnId: row.id, label: 'long_task', kind: 'long_task', feature: 'long_task', endpoint: 'long-task', userId: row.user_id, conversationId: row.conversation_id || null };
      const out = await d.runWithLlmAuth(gate.auth, () => d.runInTxn(meta, () => kind.run(row, ctx)));
      if (entry.why) throw new Error('aborted');
      return await _end(row, out);
    } catch (e) {
      if (entry.why === 'shutdown') { await LT.release(row.id, runner, { db: d.db }).catch(() => {}); return null; }
      if (entry.why === 'lost') return null;
      if (entry.why === 'cancel') {
        await ctx.cancelSource().catch((err) => logger.warn('long-tasks', `Cancelling ${row.id} at its data source failed: ${errorText(err)}`));
        return await _end(row, { state: 'cancelled' }).catch(() => null);
      }
      if (isUnreachable(e)) { logger.warn('long-tasks', `Long task ${row.id} waits for the database: ${errorText(e)}`); return null; }
      logger.warn('long-tasks', `Long task ${row.id} failed: ${errorText(e)}`);
      return await _end(row, { state: 'failed', error: 'It stopped on an error.' }).catch(() => null);
    } finally {
      clearInterval(beat);
      inFlight.delete(row.id);
    }
  }

  async function _tick() {
    try {
      const { claimed, failed } = await LT.claim({ runner, budget: d.budget }, { db: d.db });
      for (const row of failed) {
        try { await d.notify(row, { state: 'failed', error: row.error }, d); } catch { }
        if (row.conversation_id) { try { await d.append(row.conversation_id, row.user_id, _failLine(row, row.error)); } catch { } }
      }
      for (const row of claimed) {
        if (stopping) { await LT.release(row.id, runner, { db: d.db }).catch(() => {}); continue; }
        const p = runJob(row);
        const e = inFlight.get(row.id);
        if (e) e.done = p;
      }
      if (!stopping && d.now() - lastPrune >= PRUNE_EVERY_MS) {
        lastPrune = d.now();
        const n = await LT.prune({ db: d.db }).catch(() => 0);
        if (n) logger.info('long-tasks', `Pruned ${n} finished long tasks`);
      }
    } catch (err) {
      if (isUnreachable(err)) logger.warn('long-tasks', `Long tasks are waiting for the database (${errorText(err)}).`);
      else logger.warn('long-tasks', `Long task tick failed: ${errorText(err)}`);
    }
  }

  function tick() {
    if (current || stopping) return current || Promise.resolve();
    current = _tick().finally(() => { current = null; });
    return current;
  }

  function kick(ms = 1000) {
    if (stopping || kickTimer || (!timer && !first)) return;
    kickTimer = setTimeout(() => { kickTimer = null; tick(); }, ms);
    if (kickTimer.unref) kickTimer.unref();
  }

  function cancelLocal(id) {
    const e = inFlight.get(id);
    if (e) e.stop('cancel');
    return !!e;
  }

  function _subscribe() {
    try {
      const c = d.redis();
      if (!c || typeof c.duplicate !== 'function') return;
      sub = c.duplicate();
      sub.on('error', () => {});
      sub.on('message', (channel, id) => { if (channel === LT.CANCEL_CHANNEL) cancelLocal(String(id)); });
      sub.subscribe(LT.CANCEL_CHANNEL).catch(() => {});
    } catch { sub = null; }
  }

  function start() {
    if (timer || first || process.env.LONG_TASKS_DISABLED === '1') return;
    stopping = false;
    _subscribe();
    first = setTimeout(() => {
      first = null;
      tick();
      timer = setInterval(tick, TICK_MS);
      if (timer.unref) timer.unref();
    }, FIRST_TICK_MS);
    if (first.unref) first.unref();
    logger.info('long-tasks', `Long task runner started (every ${TICK_MS / 1000}s)`);
  }

  async function stop({ graceMs = 8_000 } = {}) {
    stopping = true;
    clearTimeout(first); first = null;
    clearInterval(timer); timer = null;
    clearTimeout(kickTimer); kickTimer = null;
    for (const e of inFlight.values()) e.stop('shutdown');
    const until = Date.now() + graceMs;
    while ((inFlight.size || current) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await Promise.all([...inFlight.values()].map((e) => LT.release(e.row.id, runner, { db: d.db }).catch(() => {})));
    if (sub) { try { await sub.quit(); } catch { } sub = null; }
  }

  return { runner, tick, kick, start, stop, runJob, cancelLocal, inFlight, _end };
}

let _default = null;
function _runner() {
  if (!_default) _default = createRunner();
  return _default;
}

module.exports = {
  createRunner,
  startLongTaskRunner: () => _runner().start(),
  stopLongTaskRunner: (opts) => (_default ? _default.stop(opts) : Promise.resolve()),
  kick: () => { if (_default) _default.kick(); },
  cancelLocal: (id) => (_default ? _default.cancelLocal(id) : false),
  TICK_MS, RENEW_MS, PROGRESS_CHANNEL,
};
