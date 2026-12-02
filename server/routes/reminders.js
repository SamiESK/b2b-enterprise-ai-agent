'use strict';

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { pool }     = require('../db');
const { upsertUser } = require('../conversationSync');

const router = express.Router();
router.use(authenticate);

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

const COLS = 'id, title, body, remind_at, conversation_id, fired, dismissed, read_at, created_at';

router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `SELECT ${COLS}
       FROM reminders
       WHERE user_id = $1 ORDER BY remind_at ASC`,
      [userId]
    );
    res.json({ reminders: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/', async (req, res) => {
  const V = require('../middleware/validate');
  const title           = V.str(req.body?.title       || '', 'title', { min: 1, max: 500 });
  const body            = V.str(req.body?.body        || '', 'body',  { min: 0, max: 50000 });
  const remind_at       = req.body?.remind_at;
  const conversation_id = req.body?.conversation_id ?? null;

  if (!remind_at) return res.status(400).json({ error: 'remind_at is required' });

  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `INSERT INTO reminders (user_id, title, body, remind_at, conversation_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${COLS}`,
      [userId, title, body, remind_at, conversation_id]
    );
    res.json({ reminder: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/due', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `SELECT ${COLS}
       FROM reminders
       WHERE user_id = $1
         AND remind_at <= NOW()
         AND fired = false
         AND dismissed = false
       ORDER BY remind_at ASC`,
      [userId]
    );
    res.json({ reminders: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.patch('/:id/dismiss', async (req, res) => {
  const V = require('../middleware/validate');
  const reminderId = V.id(req.params.id, 'id');
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `UPDATE reminders SET dismissed = true, read_at = COALESCE(read_at, NOW())
       WHERE id = $1 AND user_id = $2
       RETURNING ${COLS}`,
      [reminderId, userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Reminder not found' });
    res.json({ reminder: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.patch('/:id/read', async (req, res) => {
  const V = require('../middleware/validate');
  const reminderId = V.id(req.params.id, 'id');
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `UPDATE reminders SET read_at = COALESCE(read_at, NOW())
       WHERE id = $1 AND user_id = $2
       RETURNING ${COLS}`,
      [reminderId, userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Reminder not found' });
    res.json({ reminder: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/read-all', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `UPDATE reminders SET read_at = NOW()
       WHERE user_id = $1 AND fired = true AND read_at IS NULL`,
      [userId]
    );
    res.json({ updated: result.rowCount || 0 });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/archive-all', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `UPDATE reminders SET dismissed = true, read_at = COALESCE(read_at, NOW())
       WHERE user_id = $1 AND fired = true AND dismissed = false`,
      [userId]
    );
    res.json({ updated: result.rowCount || 0 });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.patch('/:id/fire', async (req, res) => {
  const V = require('../middleware/validate');
  const reminderId = V.id(req.params.id, 'id');
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `UPDATE reminders SET fired = true
       WHERE id = $1 AND user_id = $2
       RETURNING ${COLS}`,
      [reminderId, userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Reminder not found' });
    res.json({ reminder: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM reminders WHERE user_id = $1', [userId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/:id', async (req, res) => {
  const V = require('../middleware/validate');
  const reminderId = V.id(req.params.id, 'id');
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM reminders WHERE id = $1 AND user_id = $2', [reminderId, userId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
