'use strict';

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { upsertUser } = require('../conversationSync');
const LT           = require('../longTasks');

const router = express.Router();
router.use(authenticate);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const _uuid = (v) => (UUID_RE.test(String(v || '')) ? String(v).toLowerCase() : null);

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    res.json({ tasks: (await LT.list(userId)).map(LT.publicTask) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/results/pending', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    res.json({ tasks: (await LT.pendingResults(userId)).map(LT.publicTask) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/results/:id/delivered', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  try {
    const userId = await resolveUserId(req);
    res.json({ success: await LT.markDelivered(userId, id) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:id', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  try {
    const userId = await resolveUserId(req);
    const row = await LT.get(userId, id);
    if (!row) return res.status(404).json({ error: 'Task not found' });
    res.json({ task: LT.publicTask(row), steps: await LT.steps(row.id) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/:id/files/:name', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  try {
    const userId = await resolveUserId(req);
    const row = await LT.get(userId, id);
    const outputs = row && row.input && Array.isArray(row.input.outputs) ? row.input.outputs : [];
    const out = outputs.find((f) => f.name === req.params.name);
    if (!out) return res.status(404).json({ error: 'File not found' });
    const GF = require('../generatedFiles');
    const file = await GF.find(userId, require('../longTaskCalc').outputSpec(row.id, out.name));
    if (!file) return res.status(410).json({ error: `That file is no longer kept. Files from a calculation are kept for ${GF.KEEP_HOURS} hours.` });
    res.set('Content-Type', file.mime || 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="${String(file.filename).replace(/[^\w.\- ]+/g, '_')}"`);
    res.send(file.buffer);
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/:id/cancel', async (req, res) => {
  const id = _uuid(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad task id' });
  try {
    const userId = await resolveUserId(req);
    const row = await LT.requestCancel(userId, id);
    if (!row) {
      const any = await LT.get(userId, id);
      if (!any) return res.status(404).json({ error: 'Task not found' });
      return res.status(409).json({ error: 'That task has already ended.', task: LT.publicTask(any) });
    }
    try { require('../longTaskRunner').cancelLocal(id); } catch { }
    res.json({ task: LT.publicTask(row) });
  } catch {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
