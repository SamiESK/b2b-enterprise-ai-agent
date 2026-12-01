'use strict';

/**
 * scheduledTaskRunner.js — runs the standing tasks users give QuickMind
 * (ADR 0023): "every morning, send me the garage sales near my house".
 *
 * A timer in the API process claims due tasks once a minute and runs each as
 * an ordinary, web-searching AI request, on the same terms as a question the
 * user typed:
 *
 *   PLAN      the plan must allow scheduled tasks, and only as many as it
 *             allows run (a downgrade pauses the newest extras)
 *   QUOTA     checkQuota and the plan's daily AI cap, FAIL CLOSED: a check
 *             that cannot be made, or says no, means no run (CLAUDE.md
 *             invariant 1). The run is recorded as skipped, with why.
 *   WHOSE KEY resolved per run like any request (ADR 0022). Bring Your Own
 *             with no usable key gets no run, never QuickMind's key. Bound
 *             with run(), never enterWith().
 *   METERING  meterLLM with endpoint 'scheduled-task', counted as a request,
 *             so it shows up and is capped like everything else.
 *
 * And the safety nets (scheduledTaskRules for the numbers): a task the run
 * will not do is stopped and the user told why ([TASK_DECLINED]); three runs
 * in a row that did not work pause it; "Run now" is capped per task per day
 * (the route); updates older than KEEP_RUNS_DAYS are pruned.
 *
 * Claiming is a row lock (FOR UPDATE SKIP LOCKED) that moves next_run_at on
 * before the run starts, so two processes (the ECS era, or a deploy overlap)
 * never run the same task twice, and a slow or failed run never retries in a
 * loop. A claim left by a process that died is picked up again after
 * STALE_RUN_MS.
 *
 * The result goes to scheduled_task_runs, not to the conversations table:
 * opening a task shows its runs (the desktop's Tasks view), and History stays
 * the user's own chats.
 */

const { pool } = require('./db');
const logger = require('./logger');
const R = require('./scheduledTaskRules');
const { errorText, isUnreachable } = require('./errorText');

const TICK_MS = 60 * 1000;
const FIRST_TICK_MS = 45 * 1000;
const BATCH = 5;
const STALE_RUN_MS = 10 * 60 * 1000;
const RESULT_MAX = 20000;

function _taskOf(row) {
  return {
    id: row.id, user_id: row.user_id, title: row.title, prompt: row.prompt,
    cadence: row.cadence, weekday: row.weekday, localTime: row.local_time, timezone: row.timezone,
  };
}

/** Claim up to BATCH due tasks: mark them running and move next_run_at on. */
async function claimDue(now = new Date()) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM scheduled_tasks
        WHERE paused = false AND stopped_at IS NULL AND next_run_at <= $1
          AND (running_since IS NULL OR running_since < $2)
        ORDER BY next_run_at
        LIMIT ${BATCH}
        FOR UPDATE SKIP LOCKED`,
      [now, new Date(now.getTime() - STALE_RUN_MS)]
    );
    for (const row of rows) {
      const next = R.nextRunAt(_taskOf(row), now);
      await client.query(
        'UPDATE scheduled_tasks SET running_since = $2, next_run_at = $3, updated_at = NOW() WHERE id = $1',
        [row.id, now, next]
      );
      row._due = row.next_run_at;
      row.next_run_at = next;
    }
    await client.query('COMMIT');
    return rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Claim one task for "Run now": refused while it is already running. */
async function claimOne(taskId, userId, now = new Date()) {
  const { rows } = await pool.query(
    `UPDATE scheduled_tasks SET running_since = $3, updated_at = NOW()
      WHERE id = $1 AND user_id = $2 AND stopped_at IS NULL AND (running_since IS NULL OR running_since < $4)
      RETURNING *`,
    [taskId, userId, now, new Date(now.getTime() - STALE_RUN_MS)]
  );
  return rows[0] || null;
}

async function _previousResult(taskId) {
  const { rows } = await pool.query(
    `SELECT result FROM scheduled_task_runs WHERE task_id = $1 AND status = 'ok' ORDER BY ran_at DESC LIMIT 1`,
    [taskId]
  );
  return rows[0] ? rows[0].result : '';
}

/**
 * What a run must pass before its key is known: the plan keeps this task, and
 * the key that pays resolves. Returns { ok: true, auth } or a skipped outcome.
 * Anything that throws is the caller's 'error', which is also no run.
 */
async function _gate(row) {
  const { getPlan } = require('./config');
  const { rows } = await pool.query('SELECT supabase_id, plan FROM users WHERE id = $1', [row.user_id]);
  const user = rows[0];
  if (!user) return { status: 'skipped', reason: 'no_user' };

  // The plan as every gate reads it (a company's member is on 'enterprise',
  // ADR 0037), not the bare column. Strict: a read that fails throws (an
  // error, no run) instead of reading as Free, which would PAUSE the task.
  const limit = R.planTaskLimit(getPlan(await require('./planGate').getUserPlanStrict(row.user_id)));
  if (!limit) return { status: 'skipped', reason: 'plan', pause: true };
  // After a downgrade the OLDEST tasks keep running, up to the new limit.
  const { rows: older } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM scheduled_tasks WHERE user_id = $1 AND paused = false AND created_at < $2',
    [row.user_id, row.created_at]
  );
  if (older[0].n >= limit) return { status: 'skipped', reason: 'over_limit', pause: true };

  try {
    const auth = await require('./llmAuth').resolveLlmAuth(user.supabase_id);
    return { ok: true, auth };
  } catch (err) {
    if (err && err.byok) return { status: 'skipped', reason: err.code || 'byok' };
    throw err;
  }
}

/**
 * The quota and the plan's daily AI cap, read INSIDE the run's key context the
 * way a typed question reads them: checkQuota's cost ceilings lift on the
 * user's own key, the command counts do not. Null when the run may go ahead.
 */
async function _quotaGate(row) {
  const { checkQuota } = require('./usageMeter');
  const quota = await checkQuota(row.user_id);
  if (!quota || !quota.ok) return { status: 'skipped', reason: (quota && quota.code) || 'quota' };
  const { checkPlanLimit } = require('./planGate');
  const cap = await checkPlanLimit(row.user_id, 'ai');
  if (!cap || !cap.ok) return { status: 'skipped', reason: (cap && cap.code) || 'plan_limit' };
  return null;
}

/** The AI part of a run, inside the user's key context. */
async function _generate(row, now) {
  const { fastChatCompletionStream } = require('./aiServices');
  const { WEB_SEARCH_INSTRUCTION } = require('./actionEngine');
  const { sanitizeOutput, OPENROUTER } = require('./config');
  const { meterLLM } = require('./usageMeter');
  const { normalizeControlMarkers } = require('./controlMarkers');

  const task = _taskOf(row);
  const system = R.runSystemPrompt(task, now) + WEB_SEARCH_INSTRUCTION;
  const user = R.runUserMessage(task, await _previousResult(row.id));
  // Base models only: a run nobody watches must not quietly spend premium
  // credits. On the user's own key the routed model maps to their provider.
  const routing = { preferredModel: 'auto', command: task.prompt, historyLength: 0, web: true, contextText: '', hasImage: false, allowPremium: false };

  let text = '';
  let sources = null;
  let modelId = null;
  let usage = null;
  for await (const chunk of fastChatCompletionStream(system, user, routing)) {
    if (chunk && typeof chunk === 'object') {
      if (chunk.__modelId) modelId = chunk.__modelId;
      if (chunk.__usage) usage = chunk.__usage;
      if (chunk.__annotations) sources = chunk.__annotations;
      continue;
    }
    text += sanitizeOutput(String(chunk));
  }
  meterLLM(row.user_id, {
    endpoint: 'scheduled-task',
    model: modelId || OPENROUTER.models['gemini-flash'],
    usage: usage || undefined,
    inputText: `${system}\n${user}`,
    outputText: text,
  });

  // A task it must not do, or cannot (runSystemPrompt): stopped for good, so
  // it is not refused (and its search paid for) again every day, and the
  // user is told why, in the run's own sentence.
  const declined = R.parseDecline(text);
  if (declined) return { status: 'skipped', reason: 'declined', summary: declined, stop: true };

  // A run never creates anything, so any control block it wrote anyway goes.
  let clean = normalizeControlMarkers ? normalizeControlMarkers(text) : text;
  clean = R.stripTaskBlocks(clean)
    .replace(/\[(REMINDER|FILE|NOTE_[A-Z]+|RULE_[A-Z]+|TASK_DECLINED)\][\s\S]*?\[\/\1\]/g, '')
    .replace(/^ACTION_JSON:.*$/gm, '')
    .trim();
  if (!clean) return { status: 'error', reason: 'empty' };
  return { status: 'ok', result: clean.slice(0, RESULT_MAX), sources: Array.isArray(sources) && sources.length ? sources : null, summary: R.summarizeRun(clean) };
}

/**
 * Store the outcome and release the claim. Returns the run row. `manual`
 * marks a run the user asked for (Run now), which the route caps per day.
 */
async function _record(row, outcome, { manual = false } = {}) {
  // FAILS_BEFORE_PAUSE runs in a row that did not work: pause it rather than
  // pay for another, and say why ('failing'). Only runs that ran count: a
  // skipped one (quota, the user's key) says nothing about the task, and
  // "nothing new today" is a run that worked.
  if (outcome.status === 'error') {
    const { rows: prev } = await pool.query(
      `SELECT status FROM scheduled_task_runs WHERE task_id = $1 AND status IN ('ok', 'error')
        ORDER BY ran_at DESC LIMIT $2`,
      [row.id, R.FAILS_BEFORE_PAUSE - 1]
    );
    if (prev.length === R.FAILS_BEFORE_PAUSE - 1 && prev.every((p) => p.status === 'error')) {
      outcome = { ...outcome, reason: 'failing', pause: true };
    }
  }
  const { rows } = await pool.query(
    `INSERT INTO scheduled_task_runs (task_id, user_id, status, reason, summary, result, sources, manual)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     RETURNING id, task_id, ran_at, status, reason, summary, result, sources, delivered`,
    [row.id, row.user_id, outcome.status, outcome.reason || null, outcome.summary || null,
     outcome.result || null, outcome.sources ? JSON.stringify(outcome.sources) : null, !!manual]
  );
  await pool.query(
    `UPDATE scheduled_tasks
        SET running_since = NULL, last_run_at = NOW(), last_status = $2,
            last_summary = CASE WHEN $2 = 'ok' THEN $3 ELSE last_summary END,
            last_reason = CASE WHEN $2 = 'ok' THEN NULL ELSE $5 END,
            run_count = run_count + CASE WHEN $2 = 'ok' THEN 1 ELSE 0 END,
            paused = paused OR $4 OR $6,
            stopped_at = CASE WHEN $6 AND stopped_at IS NULL THEN NOW() ELSE stopped_at END,
            updated_at = NOW()
      WHERE id = $1`,
    [row.id, outcome.status, outcome.summary || null, !!outcome.pause, outcome.reason || null, !!outcome.stop]
  );
  return rows[0];
}

// Runs in flight in this process, so a shutdown can hand back what it cuts off.
const _inFlight = new Set();

/** Run one claimed task end to end. Never throws: every failure is a recorded run. */
async function runTask(row, { now = new Date(), manual = false } = {}) {
  _inFlight.add(row);
  try {
    let outcome;
    try {
      const gate = await _gate(row);
      if (!gate.ok) outcome = gate;
      else {
        const { runWithLlmAuth } = require('./llmAuth');
        const { runInTxn } = require('./usageMeter');
        // One action in usage_transactions, kind 'task': the daily AI cap and the
        // fair-use ceiling count it like a question the user typed.
        outcome = await runWithLlmAuth(gate.auth, () => runInTxn(
          { label: 'task', userId: row.user_id, kind: 'task', endpoint: 'scheduled-task' },
          async () => (await _quotaGate(row)) || _generate(row, now)
        ));
      }
    } catch (err) {
      // A user's key failing mid-run is theirs to fix, and says so.
      outcome = err && err.byok
        ? { status: 'skipped', reason: err.code || 'byok' }
        : { status: 'error', reason: 'run_failed' };
      if (!(err && err.byok)) logger.warn('tasks', `Task ${row.id} failed: ${err && err.message}`);
    }
    if (row._released) return null;   // shutdown handed it back: the next process runs it
    try {
      const run = await _record(row, outcome, { manual });
      // What was stored: _record may have made a third failure 'failing'.
      const said = run || outcome;
      logger.info('tasks', `Task ${row.id} ran: ${said.status}${said.reason ? ` (${said.reason})` : ''}`);
      return run;
    } catch (err) {
      logger.error('tasks', `Recording task ${row.id} failed: ${err.message}`);
      return null;
    }
  } finally {
    _inFlight.delete(row);
  }
}

/**
 * Hand back a claim this process will not finish (shutdown): not running, and
 * due when it was, so the next process runs it at once. A "Run now" claim has
 * no due time of its own and simply ends.
 */
async function _release(row) {
  row._released = true;
  try {
    await pool.query(
      'UPDATE scheduled_tasks SET running_since = NULL, next_run_at = COALESCE($2, next_run_at), updated_at = NOW() WHERE id = $1',
      [row.id, row._due || null]
    );
  } catch (err) {
    logger.warn('tasks', `Releasing task ${row.id} failed: ${err.message}`);
  }
}

/**
 * "Run now": claim, run, return the run. Null when it is already running or
 * not theirs. `manual` when the user pressed it (the route caps those); a
 * task's first run, on being made, is not.
 */
async function runTaskNow(taskId, userId, { manual = false } = {}) {
  const row = await claimOne(taskId, userId);
  if (!row) return null;
  return runTask(row, { manual });
}

// Updates are kept KEEP_RUNS_DAYS (ADR 0023): about once an hour, a bounded
// batch at a time, so a backlog never holds a long lock. Several processes
// pruning at once only find less to delete.
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const PRUNE_BATCH = 5000;
let _lastPrune = 0;

async function pruneOldRuns(now = new Date()) {
  const cutoff = new Date(now.getTime() - R.KEEP_RUNS_DAYS * 24 * 3600 * 1000);
  const { rowCount } = await pool.query(
    `DELETE FROM scheduled_task_runs WHERE id IN (
       SELECT id FROM scheduled_task_runs WHERE ran_at < $1 LIMIT ${PRUNE_BATCH})`,
    [cutoff]
  );
  if (rowCount) logger.info('tasks', `Pruned ${rowCount} task updates older than ${R.KEEP_RUNS_DAYS} days`);
  return rowCount || 0;
}

let _timer = null;
let _first = null;
let _current = null;   // the tick in flight
let _stopping = false;
const MAX_BATCHES_PER_TICK = 10;

// While the database cannot be reached (a dev server whose .env names a
// database that is not there, a laptop that slept, the network down), the
// tick says so once with the reason, then at most every DOWN_NOTE_MS, and
// says when it is back: it was a bare "Scheduled task tick failed: " every
// minute (2026-10-22). It keeps trying every tick all the same.
const DOWN_NOTE_MS = 15 * 60 * 1000;
let _downSince = 0;
let _lastDownNote = 0;

function _noteDown(err, now = Date.now()) {
  if (_downSince && now - _lastDownNote < DOWN_NOTE_MS) return;
  const forMin = _downSince ? Math.round((now - _downSince) / 60000) : 0;
  logger.warn('tasks', `Scheduled tasks are waiting for the database (${errorText(err)})${forMin ? `, ${forMin} min so far` : ''}. They run again once it answers; the next note is in ${DOWN_NOTE_MS / 60000} min.`);
  if (!_downSince) _downSince = now;
  _lastDownNote = now;
}

function _noteUp(now = Date.now()) {
  if (!_downSince) return;
  logger.info('tasks', `The database answers again after ${Math.max(1, Math.round((now - _downSince) / 60000))} min: scheduled tasks are running.`);
  _downSince = 0;
  _lastDownNote = 0;
}

async function _tick() {
  try {
    // Batches of BATCH run side by side; a burst of 8:00 tasks drains in a
    // few batches instead of one at a time. A shutdown stops between batches.
    for (let i = 0; i < MAX_BATCHES_PER_TICK && !_stopping; i++) {
      const due = await claimDue();
      if (!due.length) break;
      await Promise.all(due.map((row) => (_stopping ? _release(row) : runTask(row))));
    }
    _noteUp();
    if (!_stopping && Date.now() - _lastPrune >= PRUNE_EVERY_MS) {
      _lastPrune = Date.now();
      await pruneOldRuns().catch((err) => logger.warn('tasks', `Pruning old task updates failed: ${errorText(err)}`));
    }
  } catch (err) {
    if (isUnreachable(err)) _noteDown(err);
    else logger.warn('tasks', `Scheduled task tick failed: ${errorText(err)}`);
  }
}

function tick() {
  if (_current || _stopping) return _current || Promise.resolve();
  _current = _tick().finally(() => { _current = null; });
  return _current;
}

function startScheduledTaskRunner() {
  if (_timer || _first || process.env.SCHEDULED_TASKS_DISABLED === '1') return;
  _stopping = false;
  _first = setTimeout(() => {
    _first = null;
    tick();
    _timer = setInterval(tick, TICK_MS);
    _timer.unref();
  }, FIRST_TICK_MS);
  _first.unref();
  logger.info('tasks', `Scheduled task runner started (every ${TICK_MS / 1000}s)`);
}

/**
 * Stop claiming, give runs in flight up to `graceMs` to be recorded, then hand
 * back whatever is still running so the next process does it. Resolves once
 * that is done; the caller closes the DB pool after.
 */
async function stopScheduledTaskRunner({ graceMs = 8_000 } = {}) {
  _stopping = true;
  clearTimeout(_first); _first = null;
  clearInterval(_timer); _timer = null;
  const until = Date.now() + graceMs;
  while ((_inFlight.size || _current) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await Promise.all([..._inFlight].map(_release));
}

module.exports = {
  startScheduledTaskRunner, stopScheduledTaskRunner, runTaskNow, runTask, claimDue, claimOne, tick,
  pruneOldRuns, _gate, _quotaGate, STALE_RUN_MS,
};
