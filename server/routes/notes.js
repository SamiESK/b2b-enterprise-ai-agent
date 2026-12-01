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

// GET /api/notes
router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `SELECT id, title, body, created_at, updated_at FROM notes
       WHERE user_id = $1 ORDER BY updated_at DESC`,
      [userId]
    );
    res.json({ notes: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Limits the clients also enforce (desktop/src/shared/note-saver.js callers);
// exported so a test can pin that the two agree.
const TITLE_MAX = 500;
const BODY_MAX  = 50000;

// POST /api/notes  (create)
//
// Validation is INSIDE the try: V.str throws, the handler is async, and Express
// 4 does not catch a rejected handler — an oversized body used to crash the
// process (no rejection listener) or hang the request (with Sentry's). The
// global asyncErrors patch now catches that class everywhere; the try here is
// belt to that brace, and it answers 400 with the reason the client can show.
router.post('/', async (req, res) => {
  const V = require('../middleware/validate');
  try {
    const title = V.str(req.body?.title || '', 'title', { min: 0, max: TITLE_MAX });
    const body  = V.str(req.body?.body  || '', 'body',  { min: 0, max: BODY_MAX });
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `INSERT INTO notes (user_id, title, body)
       VALUES ($1, $2, $3)
       RETURNING id, title, body, created_at, updated_at`,
      [userId, title, body]
    );
    res.json({ note: result.rows[0] });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/notes/:id  (update)
//
// `base_updated_at` (optional) is the version the editor loaded. With it, the
// UPDATE is conditional: if the note changed since, nothing is written and the
// answer is 409 with the CURRENT note, so the editor can reconcile instead of
// overwriting an edit made on the other surface. Without it (undo cards, older
// clients) the write is unconditional, as before.
router.put('/:id', async (req, res) => {
  const V = require('../middleware/validate');
  try {
    const noteId = V.id(req.params.id, 'id');
    const title  = V.str(req.body?.title ?? '', 'title', { min: 0, max: TITLE_MAX });
    const body   = V.str(req.body?.body  ?? '', 'body',  { min: 0, max: BODY_MAX });
    const base   = V.optStr(req.body?.base_updated_at, 'base_updated_at', { max: 64 });
    if (base && Number.isNaN(Date.parse(base))) return res.status(400).json({ error: 'base_updated_at must be a timestamp' });
    const userId = await resolveUserId(req);
    const result = await pool.query(
      // Millisecond precision on BOTH sides: the column holds microseconds,
      // but the client only ever saw the JSON Date (milliseconds), so an exact
      // compare would 409 every conditional save.
      `UPDATE notes SET title = $1, body = $2, updated_at = NOW()
       WHERE id = $3 AND user_id = $4
         AND ($5::timestamptz IS NULL
              OR date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $5::timestamptz))
       RETURNING id, title, body, created_at, updated_at`,
      [title, body, noteId, userId, base]
    );
    if (result.rows.length) return res.json({ note: result.rows[0] });
    // Nothing written: gone, or changed since `base`. Tell them which.
    const cur = await pool.query(
      `SELECT id, title, body, created_at, updated_at FROM notes WHERE id = $1 AND user_id = $2`,
      [noteId, userId]
    );
    if (!cur.rows.length) return res.status(404).json({ error: 'Note not found' });
    res.status(409).json({ error: 'Note changed since it was loaded', note: cur.rows[0] });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/notes — clear all notes for the user
router.delete('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM notes WHERE user_id = $1', [userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Internal server error' }); }
});

// DELETE /api/notes/:id
router.delete('/:id', async (req, res) => {
  const V = require('../middleware/validate');
  try {
    const noteId = V.id(req.params.id, 'id');
    const userId = await resolveUserId(req);
    await pool.query(`DELETE FROM notes WHERE id = $1 AND user_id = $2`, [noteId, userId]);
    res.json({ success: true });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
module.exports.TITLE_MAX = TITLE_MAX;
module.exports.BODY_MAX = BODY_MAX;
