import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// ADR 0023 — running a scheduled task, and making one. These run the real
// runner, task service, usageMeter, planGate and llmAuth against a stand-in
// database, a stand-in key store and a stand-in model, and pin what must hold
// with nobody watching: every gate fails CLOSED before any AI is spent, a run
// pays with the right key and counts as an action, the plan's task limit
// cannot be passed, and nothing a run writes can create anything.

const dbPath = require.resolve('../db');
const STUBS = {
  [require.resolve('../aiServices')]: () => ({ fastChatCompletionStream: fakeStream }),
  [require.resolve('../actionEngine')]: () => ({ WEB_SEARCH_INSTRUCTION: '\n\nLIVE WEB SEARCH IS ACTIVE' }),
  [require.resolve('../llmKeys')]: () => ({ activeKeyForSubject: async (sub) => keys[sub] || null }),
};
const RELOAD = ['../llmAuth', '../usageMeter', '../planGate', '../config', '../scheduledTaskRules', '../scheduledTaskRunner', '../scheduledTasks'];
const saved = {};

let queries;
let users;          // id → { supabase_id, plan }
let keys;           // supabase_id → key row (llmKeys.activeKeyForSubject)
let olderActive;    // COUNT of the user's older active tasks
let activeNow;      // COUNT of the user's active tasks (createTask, resume)
let failUsageRead;
let failPlanRead;   // the plan's read fails (a database blip)
let aiCalls;
let aiChunks;
let lockedRow;      // what updateTask's SELECT … FOR UPDATE finds
let recentStatuses; // the task's latest runs that ran, newest first (the failure streak)
let pruned;         // rows the prune's DELETE removes
let Run, ST, A;

function fakeQuery(sql, params = []) {
  queries.push({ sql, params });
  if (/SELECT supabase_id, plan FROM users WHERE id/.test(sql)) return ok(users[params[0]] ? [users[params[0]]] : []);
  if (/SELECT u\.plan, \(cm\.user_id IS NOT NULL\) AS is_member/.test(sql)) {
    if (failPlanRead) return Promise.reject(new Error('connection terminated'));
    return ok(users[params[0]] ? [{ plan: users[params[0]].plan, is_member: false }] : []);
  }
  if (/COUNT\(\*\)::int AS n FROM scheduled_tasks WHERE user_id = \$1 AND paused = false AND created_at < \$2/.test(sql)) return ok([{ n: olderActive }]);
  if (/COUNT\(\*\)::int AS n FROM scheduled_tasks WHERE user_id = \$1 AND paused = false/.test(sql)) return ok([{ n: activeNow }]);
  if (/CASE WHEN date = CURRENT_DATE THEN ai_requests/.test(sql)) {
    return failUsageRead ? Promise.reject(new Error('connection terminated')) : ok([{ ai_requests: 0, est_cost_usd: 0, month_cost_usd: 0 }]);
  }
  if (/FROM usage_events\s+WHERE user_id = \$1 AND is_premium = true/.test(sql)) return ok([{ used: 0 }]);
  if (/FROM credit_topups/.test(sql)) return ok([{ topup: 0 }]);
  if (/SELECT result FROM scheduled_task_runs/.test(sql)) return ok([{ result: '**2 sales.**\n| Sale | Source |' }]);
  if (/SELECT status FROM scheduled_task_runs WHERE task_id = \$1 AND status IN \('ok', 'error'\)/.test(sql)) {
    return ok(recentStatuses.slice(0, params[1]).map((status) => ({ status })));
  }
  if (/DELETE FROM scheduled_task_runs WHERE id IN/.test(sql)) return Promise.resolve({ rows: [], rowCount: pruned });
  if (/SELECT \* FROM scheduled_tasks WHERE id = \$1 AND user_id = \$2 FOR UPDATE/.test(sql)) return ok(lockedRow ? [lockedRow] : []);
  if (/INSERT INTO scheduled_task_runs/.test(sql)) {
    return ok([{ id: 'run-1', task_id: params[0], status: params[2], reason: params[3], summary: params[4], result: params[5], sources: params[6] ? JSON.parse(params[6]) : null, delivered: false }]);
  }
  if (/INSERT INTO scheduled_tasks/.test(sql)) {
    return ok([{ id: 'task-new', user_id: params[0], title: params[1], prompt: params[2], cadence: params[3], weekday: params[4], local_time: params[5], timezone: params[6], conversation_id: params[7], next_run_at: params[8], paused: false, run_count: 0 }]);
  }
  return ok([]);
}
function ok(rows) { return Promise.resolve({ rows }); }

async function* fakeStream(system, user, routing) {
  aiCalls.push({ system, user, routing, paidByUser: A.paidByUser() });
  for (const c of aiChunks) yield c;
}

beforeAll(() => {
  saved[dbPath] = require.cache[dbPath];
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: { pool: { query: fakeQuery, connect: async () => ({ query: fakeQuery, release() {} }) } },
  };
  for (const [p, make] of Object.entries(STUBS)) {
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: make() };
  }
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
  A = require('../llmAuth');
  Run = require('../scheduledTaskRunner');
  ST = require('../scheduledTasks');
});

afterAll(() => {
  for (const p of [dbPath, ...Object.keys(STUBS)]) {
    if (saved[p]) require.cache[p] = saved[p]; else delete require.cache[p];
  }
  for (const m of RELOAD) delete require.cache[require.resolve(m)];
});

let seq = 0;
beforeEach(() => {
  queries = []; aiCalls = []; olderActive = 0; activeNow = 0; failUsageRead = false; failPlanRead = false; lockedRow = null;
  recentStatuses = []; pruned = 0;
  // A fresh user each test: planGate and checkQuota cache per user for 30s.
  seq += 1;
  users = {
    [`u-pro-${seq}`]: { supabase_id: `sub-pro-${seq}`, plan: 'pro' },
    [`u-byo-${seq}`]: { supabase_id: `sub-byo-${seq}`, plan: 'byo' },
  };
  keys = {
    [`sub-pro-${seq}`]: { userId: `u-pro-${seq}`, plan: 'pro', provider: null },
    [`sub-byo-${seq}`]: { userId: `u-byo-${seq}`, plan: 'byo', provider: null },
  };
  aiChunks = [
    { __modelId: 'google/gemini-2.5-flash' },
    '**3 garage sales today, 1 new.**\n\n| Sale | Source |\n|---|---|\n| 12 Oak St [NEW] | [1] |\n',
    '[REMINDER]{"title":"x","remind_at":"2026-10-10T12:00:00Z"}[/REMINDER]\n',
    '[TASK]{"title":"another","prompt":"make another task please"}[/TASK]\n',
    'ACTION_JSON:{"type":"send_email","to":"a@b.c"}\n',
    { __annotations: [{ n: 1, url: 'https://example.com/sales', title: 'Sales', domain: 'example.com' }] },
    { __usage: { prompt_tokens: 900, completion_tokens: 120, cost: 0.004 } },
  ];
});

const task = (user, extra = {}) => ({
  id: 'task-1', user_id: user, title: 'Garage sales', prompt: 'Find garage sales near 7716 Pine Fork Drive, Orlando FL',
  cadence: 'daily', weekday: null, local_time: '08:00', timezone: 'America/New_York',
  created_at: new Date('2026-10-01T12:00:00Z'), next_run_at: new Date('2026-10-10T12:00:00Z'), ...extra,
});
const sqlOf = (re) => queries.filter((q) => re.test(q.sql));

describe('a run that goes ahead', () => {
  it('searches the web on a base model, records the update, and releases the claim', async () => {
    const run = await Run.runTask(task(`u-pro-${seq}`), { now: new Date('2026-10-10T12:00:00Z') });
    expect(aiCalls).toHaveLength(1);
    expect(aiCalls[0].routing).toMatchObject({ web: true, allowPremium: false, preferredModel: 'auto' });
    expect(aiCalls[0].system).toMatch(/running a scheduled task/);
    expect(aiCalls[0].system).toMatch(/LIVE WEB SEARCH IS ACTIVE/);
    expect(aiCalls[0].user).toMatch(/PREVIOUS UPDATE, for comparison only/);
    expect(run.status).toBe('ok');
    expect(run.summary).toBe('3 garage sales today, 1 new.');
    expect(run.sources).toEqual([{ n: 1, url: 'https://example.com/sales', title: 'Sales', domain: 'example.com' }]);
    const [rel] = sqlOf(/UPDATE scheduled_tasks\s+SET running_since = NULL, last_run_at = NOW\(\)/);
    expect(rel.params).toEqual(['task-1', 'ok', '3 garage sales today, 1 new.', false, null, false]);
  });

  it('a run makes nothing: control blocks it wrote anyway are gone from the update', async () => {
    const run = await Run.runTask(task(`u-pro-${seq}`));
    expect(run.result).not.toMatch(/\[REMINDER\]|\[TASK\]|ACTION_JSON/);
    expect(run.result).toMatch(/12 Oak St \[NEW\]/);
    expect(sqlOf(/INSERT INTO reminders|INSERT INTO scheduled_tasks/)).toHaveLength(0);
  });

  it('is metered as scheduled-task and counted as one action of kind task', async () => {
    await Run.runTask(task(`u-pro-${seq}`));
    const [ev] = sqlOf(/INSERT INTO usage_events/);
    expect(ev.params).toContain('scheduled-task');
    await new Promise((r) => setTimeout(r, 0));
    const [tx] = sqlOf(/INSERT INTO usage_transactions/);
    expect(tx.params[2]).toBe('task');
  });

  it('runs on QuickMind\'s key when the user has none of their own', async () => {
    await Run.runTask(task(`u-pro-${seq}`));
    expect(aiCalls[0].paidByUser).toBe(false);
  });
});

describe('every gate fails closed, before any AI is spent', () => {
  it('Bring Your Own with no key switched on: no run, never QuickMind\'s key', async () => {
    const run = await Run.runTask(task(`u-byo-${seq}`));
    expect(aiCalls).toHaveLength(0);
    expect(run).toMatchObject({ status: 'skipped', reason: 'byok_key_required' });
  });

  it('a usage count that cannot be read is no run', async () => {
    failUsageRead = true;
    const run = await Run.runTask(task(`u-pro-${seq}`));
    expect(aiCalls).toHaveLength(0);
    expect(run).toMatchObject({ status: 'skipped', reason: 'quota_unavailable' });
  });

  it('past the plan\'s task limit (a downgrade): skipped and paused, the oldest keep running', async () => {
    olderActive = 10;   // Pro keeps 10; this task is the eleventh
    const run = await Run.runTask(task(`u-pro-${seq}`));
    expect(aiCalls).toHaveLength(0);
    expect(run).toMatchObject({ status: 'skipped', reason: 'over_limit' });
    const [rel] = sqlOf(/UPDATE scheduled_tasks\s+SET running_since = NULL/);
    expect(rel.params[3]).toBe(true);   // paused = paused OR true
    expect(rel.params[4]).toBe('over_limit');   // last_reason, for the Tasks page
  });

  it('Free (tasks locked): a task made before the lock pauses at its next run, before any AI', async () => {
    users[`u-free-${seq}`] = { supabase_id: `sub-free-${seq}`, plan: 'free' };
    const run = await Run.runTask(task(`u-free-${seq}`));
    expect(aiCalls).toHaveLength(0);
    expect(run).toMatchObject({ status: 'skipped', reason: 'plan' });
    const [rel] = sqlOf(/UPDATE scheduled_tasks\s+SET running_since = NULL/);
    expect(rel.params[3]).toBe(true);     // paused
    expect(rel.params[4]).toBe('plan');   // "your plan doesn't include tasks, so it was paused"
  });

  it('a plan that cannot be read is an error, never Free: the task is not paused', async () => {
    // A paying user's task once paused here: the read's "could not tell" came
    // back as Free, and Free pauses tasks. Now it is no run, as any failed read.
    failPlanRead = true;
    const run = await Run.runTask(task(`u-pro-${seq}`));
    expect(aiCalls).toHaveLength(0);
    expect(run).toMatchObject({ status: 'error', reason: 'run_failed' });
    const [rel] = sqlOf(/UPDATE scheduled_tasks\s+SET running_since = NULL/);
    expect(rel.params[3]).toBe(false);   // not paused
  });

  it('a user who is gone: no run', async () => {
    const run = await Run.runTask(task('u-nobody'));
    expect(aiCalls).toHaveLength(0);
    expect(run).toMatchObject({ status: 'skipped', reason: 'no_user' });
  });

  it('a model failure is a recorded error, never a throw that kills the tick', async () => {
    const bad = { fastChatCompletionStream: async function* () { yield { __modelId: 'm' }; throw new Error('upstream 502'); } };
    const p = require.resolve('../aiServices');
    const keep = require.cache[p].exports;
    require.cache[p].exports = bad;
    try {
      const run = await Run.runTask(task(`u-pro-${seq}`));
      expect(run).toMatchObject({ status: 'error', reason: 'run_failed' });
    } finally {
      require.cache[p].exports = keep;
    }
  });
});

describe('making a task: the plan\'s limit', () => {
  const raw = { title: 'Garage sales', prompt: 'Find garage sales near 7716 Pine Fork Drive', cadence: 'daily', time: '8:00' };

  it('under the limit: made, scheduled on the user\'s clock, behind a per-user lock', async () => {
    const r = await ST.createTask(`u-pro-${seq}`, raw, { timezone: 'America/New_York', conversationId: 'qm_1', now: new Date('2026-10-09T11:00:00Z') });
    expect(r.ok).toBe(true);
    expect(r.task).toMatchObject({ title: 'Garage sales', schedule: 'Every day at 8:00 AM', local_time: '08:00', timezone: 'America/New_York' });
    expect(new Date(r.task.next_run_at).toISOString()).toBe('2026-10-09T12:00:00.000Z');
    const lockAt = queries.findIndex((q) => /pg_advisory_xact_lock/.test(q.sql));
    const countAt = queries.findIndex((q) => /COUNT\(\*\)::int AS n FROM scheduled_tasks/.test(q.sql));
    const insertAt = queries.findIndex((q) => /INSERT INTO scheduled_tasks/.test(q.sql));
    expect(lockAt).toBeGreaterThan(-1);
    expect(lockAt).toBeLessThan(countAt);
    expect(countAt).toBeLessThan(insertAt);
  });

  it('at the limit: refused with task_limit, nothing written', async () => {
    activeNow = 10;
    const r = await ST.createTask(`u-pro-${seq}`, raw, { timezone: 'America/New_York' });
    expect(r).toMatchObject({ ok: false, code: 'task_limit', limit: 10 });
    expect(sqlOf(/INSERT INTO scheduled_tasks/)).toHaveLength(0);
    expect(sqlOf(/ROLLBACK/)).toHaveLength(1);
  });

  it('Free has none (a paid feature): refused with task_plan, nothing written', async () => {
    users[`u-free-${seq}`] = { supabase_id: 'x', plan: 'free' };
    const r = await ST.createTask(`u-free-${seq}`, raw, {});
    expect(r).toMatchObject({ ok: false, code: 'task_plan', message: 'Scheduled tasks come with Pro, Max and Bring Your Own.' });
    expect(sqlOf(/INSERT INTO scheduled_tasks|pg_advisory_xact_lock/)).toHaveLength(0);
  });

  it('Free cannot resume a task made before the lock either', async () => {
    users[`u-free-${seq}`] = { supabase_id: 'x', plan: 'free' };
    lockedRow = { ...task(`u-free-${seq}`), paused: true, stopped_at: null };
    expect(await ST.updateTask(`u-free-${seq}`, 'task-1', { paused: false })).toMatchObject({ ok: false, code: 'task_plan' });
    expect(sqlOf(/UPDATE scheduled_tasks\s+SET title/)).toHaveLength(0);
  });

  it('a task that is not a task never reaches the database', async () => {
    const r = await ST.createTask(`u-pro-${seq}`, { title: 'x', prompt: 'hi' }, {});
    expect(r).toMatchObject({ ok: false, code: 'task_prompt_missing' });
    expect(queries).toHaveLength(0);
  });
});

describe('stopping a task keeps its updates (its chat still reads whole)', () => {
  it('stop marks it stopped and paused; nothing is deleted', async () => {
    await ST.stopTask(`u-pro-${seq}`, 'task-1');
    expect(sqlOf(/DELETE FROM scheduled_tasks|DELETE FROM scheduled_task_runs/)).toHaveLength(0);
    const [u] = sqlOf(/UPDATE scheduled_tasks SET stopped_at = NOW\(\), paused = true/);
    expect(u.params).toEqual(['task-1', `u-pro-${seq}`]);
    expect(u.sql).toMatch(/AND stopped_at IS NULL/);
  });

  it('the list leaves stopped tasks out, unless a chat asks for them', async () => {
    await ST.listTasks('u1');
    expect(queries.at(-1).sql).toMatch(/AND stopped_at IS NULL/);
    await ST.listTasks('u1', { includeStopped: true });
    expect(queries.at(-1).sql).not.toMatch(/stopped_at IS NULL/);
  });

  it('a stopped task cannot be resumed or rescheduled', async () => {
    lockedRow = { ...task(`u-pro-${seq}`), paused: true, stopped_at: new Date() };
    expect(await ST.updateTask(`u-pro-${seq}`, 'task-1', { paused: false })).toMatchObject({ ok: false, code: 'task_stopped' });
    expect(sqlOf(/UPDATE scheduled_tasks\s+SET title/)).toHaveLength(0);
  });

  it('a stopped task is never claimed, nor run now', () => {
    const runner = read('scheduledTaskRunner.js');
    expect(runner).toMatch(/WHERE paused = false AND stopped_at IS NULL AND next_run_at <= \$1/);
    expect(runner).toMatch(/WHERE id = \$1 AND user_id = \$2 AND stopped_at IS NULL AND/);
    expect(read('routes/scheduledTasks.js')).toMatch(/if \(task\.stopped\) return res\.status\(409\)/);
  });

  it('it says so in its row: stopped, and no next run', () => {
    const p = ST.present({ ...task('u'), paused: true, stopped_at: new Date(), next_run_at: new Date() });
    expect(p).toMatchObject({ stopped: true, next_run_at: null });
  });
});

describe('the wiring', () => {
  const runner = read('scheduledTaskRunner.js');
  const ai = read('routes/ai.js');
  const index = read('index.js');

  it('the run is bound with run(), never enterWith (that leaks a key into the next run)', () => {
    expect(runner).toMatch(/runWithLlmAuth\(gate\.auth, \(\) => runInTxn\(/);
    expect(runner).not.toMatch(/\.enterWith\(/);
    expect(read('usageMeter.js')).toMatch(/return await _txn\.run\(store, fn\);/);
  });

  it('the quota is read inside the run\'s key context, like a typed question', () => {
    expect(runner).toMatch(/async \(\) => \(await _quotaGate\(row\)\) \|\| _generate\(row, now\)/);
  });

  it('claims are row-locked and move next_run_at on before the run starts', () => {
    expect(runner).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(runner.indexOf('next_run_at = $3')).toBeLessThan(runner.indexOf("await client.query('COMMIT')"));
  });

  it('the daily AI cap and the Subscription screen count a run as an action', () => {
    expect(read('planGate.js')).toMatch(/kind IN \('command','quickdot','task'\)/);
    expect(read('routes/subscription.js')).toMatch(/kind IN \('command','quickdot','task'\)/);
  });

  it('chat makes, stops and changes tasks, then starts the first run in the background', () => {
    const at = ai.indexOf('// Parse [TASK] / [TASK_STOP] blocks');
    const block = ai.slice(at, at + 3000);
    expect(block).toMatch(/_ST\.createTask\(userId, raw, \{ timezone: clientTz, conversationId: activeConvId \}\)/);
    expect(block).toMatch(/_sse\(\{ type: 'task_created', task: r\.task \}\)/);
    expect(block).toMatch(/runTaskNow\(r\.task\.id, userId\)/);
    expect(block).toMatch(/_sse\(\{ type: 'task_stopped', task: t \}\)/);
    expect(block).toMatch(/_sse\(\{ type: 'task_updated', task: r\.task \}\)/);
    expect(block).toMatch(/_sse\(\{ type: 'task_failed'/);
  });

  it('a task made on a chat\'s first message still belongs to that chat', () => {
    const at = ai.indexOf('// Parse [TASK] / [TASK_STOP] blocks');
    const block = ai.slice(at, at + 3500);
    expect(block).toMatch(/if \(creates\.length && !activeConvId && !skipSave\)/);
    expect(block.indexOf('await setActiveConversationId(userId, activeConvId)')).toBeLessThan(block.indexOf('_ST.createTask('));
  });

  it('the task list goes to the model with ids, but never to the web model', () => {
    expect(ai).toMatch(/remindersCtx \+ tasksCtx \+ notesCtx/);
    expect(ai).toMatch(/const _webContext = timeCtx \+ _planCapsCtx \+ writingRulesCtx;/);
  });

  it('a standing-task ask does not also run its own web search', () => {
    // (Nor does a question about the user's own tasks: scheduled-tasks.test.js.)
    expect(ai).toMatch(/const _wantsWeb = !_hasShot && !_standingAsk && !_ownDataAsk && \(/);
  });

  it('the server mounts the routes, starts the runner after it listens, and drains it on shutdown', () => {
    expect(index).toMatch(/app\.use\('\/api\/tasks',\s+apiLimiter,\s+scheduledTasksRouter\);/);
    expect(index).toMatch(/startBackgroundJobs\(\);[\s\S]{0,300}startScheduledTaskRunner\(\)/);
    const shut = index.slice(index.indexOf('async function shutdown'));
    expect(shut.indexOf('stopScheduledTaskRunner')).toBeLessThan(shut.indexOf('await pool.end()'));
    expect(shut).toMatch(/await Promise\.race\(\[tasksDrained/);
  });

  it('the runs table cannot outlive its task or its user', () => {
    const m = read('migrations.js');
    expect(m).toMatch(/task_id\s+UUID NOT NULL REFERENCES scheduled_tasks\(id\) ON DELETE CASCADE/);
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS scheduled_tasks \([\s\S]{0,200}user_id\s+UUID NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  });
});

describe('the safety nets (ADR 0023)', () => {
  // The rules are pure: any instance reads the same numbers and words.
  const R = require('../scheduledTaskRules');
  const failingModel = { fastChatCompletionStream: async function* () { yield { __modelId: 'm' }; throw new Error('upstream 502'); } };
  async function withModel(fake, fn) {
    const p = require.resolve('../aiServices');
    const keep = require.cache[p].exports;
    require.cache[p].exports = fake;
    try { return await fn(); } finally { require.cache[p].exports = keep; }
  }

  it('a task the run will not do is stopped for good, with its sentence, and the run still metered', async () => {
    aiChunks = [
      { __modelId: 'google/gemini-2.5-flash' },
      '[TASK_DECLINED]{"reason":"I can\'t keep watch on a private person."}[/TASK_DECLINED]',
      { __usage: { prompt_tokens: 700, completion_tokens: 20, cost: 0.021 } },
    ];
    const run = await Run.runTask(task(`u-pro-${seq}`));
    expect(run).toMatchObject({ status: 'skipped', reason: 'declined', summary: "I can't keep watch on a private person." });
    const [rel] = sqlOf(/UPDATE scheduled_tasks\s+SET running_since = NULL/);
    expect(rel.params[4]).toBe('declined');
    expect(rel.params[5]).toBe(true);   // stop
    expect(rel.sql).toMatch(/stopped_at = CASE WHEN \$6 AND stopped_at IS NULL THEN NOW\(\) ELSE stopped_at END/);
    expect(rel.sql).toMatch(/paused = paused OR \$4 OR \$6/);
    expect(sqlOf(/INSERT INTO usage_events/)).toHaveLength(1);   // the search was paid for: it counts
  });

  it('an update with a stray decline block in it is an update: never stopped, block removed', async () => {
    aiChunks = [
      { __modelId: 'google/gemini-2.5-flash' },
      `**4 sales today.**\n\n${'| 12 Oak St | Sat 8-2 | [1] |\n'.repeat(12)}`,
      '[TASK_DECLINED]{"reason":"no"}[/TASK_DECLINED]',
    ];
    const run = await Run.runTask(task(`u-pro-${seq}`));
    expect(run.status).toBe('ok');
    expect(run.result).not.toMatch(/TASK_DECLINED/);
    const [rel] = sqlOf(/UPDATE scheduled_tasks\s+SET running_since = NULL/);
    expect(rel.params[5]).toBe(false);
  });

  it('the run is taught when (and when not) to decline', () => {
    const p = R.runSystemPrompt({ title: 'x', cadence: 'daily', localTime: '08:00', timezone: 'UTC' }, new Date());
    expect(p).toContain('[TASK_DECLINED]{"reason":');
    expect(p).toMatch(/watching, tracking or finding a private person/);
    expect(p).toMatch(/Never use it because results are thin, nothing new turned up, or the task is broad or odd/);
    expect(p).toMatch(/a request to email, text or send the results is not a reason either/);
  });

  it('the third run in a row that did not work pauses the task, and says why', async () => {
    recentStatuses = ['error', 'error'];
    const run = await withModel(failingModel, () => Run.runTask(task(`u-pro-${seq}`)));
    expect(run).toMatchObject({ status: 'error', reason: 'failing' });
    const [rel] = sqlOf(/UPDATE scheduled_tasks\s+SET running_since = NULL/);
    expect(rel.params[3]).toBe(true);        // paused
    expect(rel.params[4]).toBe('failing');
  });

  it('two failures, or a working run between them, do not pause it; skips are not counted', async () => {
    recentStatuses = ['error', 'ok'];
    let run = await withModel(failingModel, () => Run.runTask(task(`u-pro-${seq}`)));
    expect(run.reason).toBe('run_failed');
    recentStatuses = ['error'];
    run = await withModel(failingModel, () => Run.runTask(task(`u-pro-${seq}`)));
    expect(run.reason).toBe('run_failed');
    const streak = sqlOf(/SELECT status FROM scheduled_task_runs/);
    expect(streak[0].sql).toMatch(/status IN \('ok', 'error'\)/);   // skipped runs never break or make a streak
    expect(streak[0].params).toEqual(['task-1', R.FAILS_BEFORE_PAUSE - 1]);
  });

  it('Run now runs are marked as asked for; a first run on being made is not', async () => {
    await Run.runTask(task(`u-pro-${seq}`), { manual: true });
    const [ins] = sqlOf(/INSERT INTO scheduled_task_runs/);
    expect(ins.sql).toMatch(/sources, manual\)/);
    expect(ins.params[7]).toBe(true);
    queries = [];
    await Run.runTask(task(`u-pro-${seq}`));
    expect(sqlOf(/INSERT INTO scheduled_task_runs/)[0].params[7]).toBe(false);
  });

  it('updates older than 90 days are pruned, a bounded batch at a time', async () => {
    pruned = 3;
    const now = new Date('2026-10-09T12:00:00Z');
    expect(await Run.pruneOldRuns(now)).toBe(3);
    const [del] = sqlOf(/DELETE FROM scheduled_task_runs/);
    expect(del.sql).toMatch(/WHERE ran_at < \$1 LIMIT 5000/);
    expect(del.params[0].toISOString()).toBe('2026-07-11T12:00:00.000Z');
  });
});
