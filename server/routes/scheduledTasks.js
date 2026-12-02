'use strict';


const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { upsertUser } = require('../conversationSync');
const ST           = require('../scheduledTasks');

const router = express.Router();
router.use(authenticate);

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function _uuid(v) {
  const s = String(v || '');
  return UUID_RE.test(s) ? s : null;
}

router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const includeStopped = req.query.include === 'stopped';
    const [tasks, limit] = await Promise.all([ST.listTasks(userId, { includeStopped }), ST.planLimitFor(userId)]);
    res.json({ tasks, limit });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/', async (req, res) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const prompt = typeof b.prompt === 'string' ? b.prompt.slice(0, 2000) : '';
  const R = require('../scheduledTaskRules');
  const title = typeof b.title === 'string' && b.title.trim() ? b.title : R.deriveTitle(prompt);
  try {
    const userId = await resolveUserId(req);
    const conversationId = `qm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const r = await ST.createTask(userId, { title, prompt, cadence: b.cadence, time: b.time, weekday: b.weekday },
      { timezone: typeof b.timezone === 'string' ? b.timezone.slice(0, 64) : 'UTC', conversationId });
    if (!r.ok) {
      const status = r.code === 'task_limit' || r.code === 'task_plan' ? 409 : 400;
      return res.status(status).json({ error: r.message || 'That task could not be set up.', code: r.code, limit: r.limit || null });
    }
    require('../scheduledTaskRunner').runTaskNow(r.task.id, userId).catch(() => {});
    res.status(201).json({ task: r.task });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/tasks/runs/pending — updates not yet shown in any app.
router.get('/runs/pending', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    res.json({ runs: await ST.pendingRuns(userId) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/runs/:runId/delivered', async (req, res) => {
  const runId = _uuid(req.params.runId);
  if (!runId) return res.status(400).json({ error: 'Bad run id' });
  try {
    const userId = await resolveUserId(req);
    await ST.markDelivered(userId, { runId });
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:id', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  try {
    const userId = await resolveUserId(req);
    const task = await ST.getTask(userId, id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 30));
    res.json({ task, runs: await ST.listRuns(userId, id, { limit }) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:id/seen', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  try {
    const userId = await resolveUserId(req);
    await ST.markDelivered(userId, { taskId: id });
    res.json({ success: true });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.patch('/:id', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const patch = {};
  if (typeof b.paused === 'boolean') patch.paused = b.paused;
  for (const k of ['time', 'cadence', 'weekday', 'title', 'timezone']) {
    if (b[k] !== undefined && b[k] !== null) patch[k] = typeof b[k] === 'number' ? b[k] : String(b[k]).slice(0, 200);
  }
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to change' });
  try {
    const userId = await resolveUserId(req);
    const r = await ST.updateTask(userId, id, patch);
    if (r.ok) return res.json({ task: r.task });
    if (r.code === 'not_found') return res.status(404).json({ error: 'Task not found' });
    if (r.code === 'task_limit' || r.code === 'task_stopped') return res.status(409).json({ error: r.message, code: r.code, limit: r.limit || null });
    return res.status(400).json({ error: 'That schedule is not valid.', code: r.code });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:id/run', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  try {
    const userId = await resolveUserId(req);
    const task = await ST.getTask(userId, id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (task.stopped) return res.status(409).json({ error: 'This task was stopped. Ask in chat to start a new one.', code: 'task_stopped' });
    if (task.paused) return res.status(409).json({ error: 'Resume this task to run it.', code: 'task_paused' });
    const { RUN_NOW_PER_DAY } = require('../scheduledTaskRules');
    if (await ST.manualRunsToday(userId, id) >= RUN_NOW_PER_DAY) {
      return res.status(429).json({
        error: `You can run a task yourself ${RUN_NOW_PER_DAY} times a day. This one runs again on its schedule.`,
        code: 'task_run_limit',
      });
    }
    const run = await require('../scheduledTaskRunner').runTaskNow(id, userId, { manual: true });
    if (!run) return res.status(409).json({ error: 'This task is already running.', code: 'task_running' });
    await ST.markDelivered(userId, { runId: run.id });
    res.json({ run: { ...run, delivered: true }, task: await ST.getTask(userId, id) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  try {
    const userId = await resolveUserId(req);
    const task = await ST.stopTask(userId, id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json({ success: true, task });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
