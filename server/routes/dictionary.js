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

router.delete('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM dictionary WHERE user_id = $1', [userId]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: 'Internal server error' }); }
});

router.delete('/:id', async (req, res) => {
  const V = require('../middleware/validate');
  const wordId = V.id(req.params.id, 'id');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(wordId)) {
    return res.json({ success: true, deleted: 0 });
  }
  try {
    const userId = await resolveUserId(req);
    const result = await pool.query(
      `DELETE FROM dictionary WHERE id = $1 AND user_id = $2`,
      [wordId, userId]
    );
    res.json({ success: true, deleted: result.rowCount });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
