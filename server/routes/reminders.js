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

// What a reminder is to a client. `fired`: its time came and it was shown.
// `read_at`: the user has seen it in the bell (2026-10-23). `dismissed`: it is
// archived, and an archived reminder never fires. Read and archived used to be
// one flag (hovering a reminder archived it), so the bell had no Archived list
// to show and no "Mark all as read" that left anything in place.
const COLS = 'id, title, body, remind_at, conversation_id, fired, dismissed, read_at, created_at';

// GET /api/reminders — list all reminders for the user, ordered by remind_at ASC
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

// POST /api/reminders — create a reminder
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

// GET /api/reminders/due — reminders where remind_at <= NOW() and not fired/dismissed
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

// PATCH /api/reminders/:id/dismiss — mark a reminder as dismissed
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

// PATCH /api/reminders/:id/read — the user has seen it; it stays in the bell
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

// POST /api/reminders/read-all — everything that has gone off, seen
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

// POST /api/reminders/archive-all — everything that has gone off, archived.
// Never one still to come: archiving it would stop it firing (/due skips
// dismissed), and "Archive all" in the bell is not "cancel my reminders".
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

// PATCH /api/reminders/:id/fire — mark a reminder as fired (used by polling)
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

// DELETE /api/reminders — clear all reminders for the user
router.delete('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM reminders WHERE user_id = $1', [userId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/reminders/:id — delete a specific reminder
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
