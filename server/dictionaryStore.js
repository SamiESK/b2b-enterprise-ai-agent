'use strict';

/**
 * Adding a word to a user's dictionary — the one implementation behind both
 * the Dictionary page (POST /api/dictionary) and "add Priya to my dictionary"
 * in a chat ([DICT_ADD], routes/ai.js). Two copies of the dedupe and the
 * Free-plan cap would drift; this is the only one.
 *
 * `soundsLike` is how the word comes out WRONG ("pria" for "Priya"). The
 * desktop rewrites that spelling to the word after transcription (ipc/pill.js
 * _applyDictionarySubstitutions, where it is called `from`). It used to live
 * only in that one computer's local store; the column makes it follow the
 * account.
 */

const { pool } = require('./db');
const { getUserPlan, checkResourceLimit } = require('./planGate');

const MAX_WORD = 200;

const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, MAX_WORD);

/** The misheard spelling, or null when it adds nothing (empty, or the word itself). Pure. */
function normalizeSoundsLike(word, soundsLike) {
  const s = clean(soundsLike);
  if (!s || s.toLowerCase() === clean(word).toLowerCase()) return null;
  return s;
}

/**
 * @returns {Promise<{entry: object, duplicate?: boolean} | {error: string, code: string}>}
 */
async function addDictionaryWord(userId, { word, soundsLike } = {}) {
  const w = clean(word);
  if (!w) return { error: 'A word is required.', code: 'invalid_word' };
  const sl = normalizeSoundsLike(w, soundsLike);

  // Deduplicate case-insensitively. Re-adding an existing word WITH a
  // sounds-like sets the rule on the row that is already there.
  const existing = await pool.query(
    'SELECT id, word, sounds_like, created_at FROM dictionary WHERE user_id = $1 AND LOWER(word) = LOWER($2)',
    [userId, w]
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    if (sl && sl !== row.sounds_like) {
      const { rows } = await pool.query(
        'UPDATE dictionary SET sounds_like = $1 WHERE id = $2 AND user_id = $3 RETURNING id, word, sounds_like, created_at',
        [sl, row.id, userId]
      );
      return { entry: rows[0] || row, duplicate: true };
    }
    return { entry: row, duplicate: true };
  }

  // Plan cap — Free is limited to N words (Pro/Max unlimited). Only net-new
  // words count; a duplicate returned above.
  const { rows: cnt } = await pool.query('SELECT COUNT(*)::int AS n FROM dictionary WHERE user_id = $1', [userId]);
  const cap = checkResourceLimit(await getUserPlan(userId), 'dictionary', cnt[0].n);
  if (!cap.ok) return { error: cap.reason, code: cap.code };

  const { rows } = await pool.query(
    'INSERT INTO dictionary (user_id, word, sounds_like) VALUES ($1, $2, $3) RETURNING id, word, sounds_like, created_at',
    [userId, w, sl]
  );
  return { entry: rows[0] };
}

module.exports = { addDictionaryWord, normalizeSoundsLike, MAX_WORD };
