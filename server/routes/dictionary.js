'use strict';

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { pool }     = require('../db');
const { upsertUser } = require('../conversationSync');
const { addDictionaryWord } = require('../dictionaryStore');

const router = express.Router();
router.use(authenticate);

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

// GET /api/dictionary
router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `SELECT id, word, sounds_like, created_at FROM dictionary
       WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    res.json({ words: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/dictionary   { word, soundsLike? }
// soundsLike: how the word comes out wrong ("pria" for "Priya"); the desktop
// rewrites that spelling to the word. See dictionaryStore.js.
router.post('/', async (req, res) => {
  const V = require('../middleware/validate');
  const word = V.str(req.body?.word, 'word', { min: 1, max: 200 });
  const soundsLike = req.body?.soundsLike == null ? null
    : V.str(req.body.soundsLike, 'soundsLike', { min: 0, max: 200 });
  try {
    const userId = await resolveUserId(req);
    const r = await addDictionaryWord(userId, { word, soundsLike });
    if (r.error) return res.status(r.code === 'invalid_word' ? 400 : 403).json({ error: r.error, code: r.code });
    res.json(r.duplicate ? { entry: r.entry, duplicate: true } : { entry: r.entry });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/dictionary — clear all dictionary words for the user
router.delete('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM dictionary WHERE user_id = $1', [userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Internal server error' }); }
});

// DELETE /api/dictionary/:id
router.delete('/:id', async (req, res) => {
  const V = require('../middleware/validate');
  const wordId = V.id(req.params.id, 'id');
  // `dictionary.id` is a UUID, but V.id also passes the `local_…` ids the
  // desktop mints while offline. Those name a row that only ever existed in
  // electron-store; handing one to Postgres is an "invalid input syntax for
  // type uuid" 500 for a delete that has already effectively happened.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(wordId)) {
    return res.json({ success: true, deleted: 0 });
  }
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `DELETE FROM dictionary WHERE id = $1 AND user_id = $2`,
      [wordId, userId]
    );
    // Report the row count. `success: true` alone can't distinguish a real
    // delete from a no-op (wrong id, another user's row), and the desktop was
    // treating both as done — so a word that never left the account looked
    // deleted until the next sync pulled it back.
    res.json({ success: true, deleted: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
