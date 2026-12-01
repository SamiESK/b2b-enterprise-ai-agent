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

// GET /api/snippets
router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `SELECT id, trigger, expansion, created_at FROM snippets
       WHERE user_id = $1 ORDER BY created_at ASC`,
      [userId]
    );
    res.json({ snippets: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/snippets
router.post('/', async (req, res) => {
  const V = require('../middleware/validate');
  const trigger   = V.str(req.body?.trigger,   'trigger',   { min: 1, max: 500 });
  const expansion = V.str(req.body?.expansion, 'expansion', { min: 1, max: 5000 });
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `INSERT INTO snippets (user_id, trigger, expansion)
       VALUES ($1, $2, $3)
       RETURNING id, trigger, expansion, created_at`,
      [userId, trigger, expansion]
    );
    res.json({ snippet: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/snippets — clear all snippets for the user
router.delete('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM snippets WHERE user_id = $1', [userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Internal server error' }); }
});

// DELETE /api/snippets/:id
router.delete('/:id', async (req, res) => {
  const V = require('../middleware/validate');
  const snippetId = V.id(req.params.id, 'id');
  try {
    const userId = await resolveUserId(req);
    await pool.query(
      `DELETE FROM snippets WHERE id = $1 AND user_id = $2`,
      [snippetId, userId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
