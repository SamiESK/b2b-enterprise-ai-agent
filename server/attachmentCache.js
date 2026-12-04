'use strict';

function cacheKeys(userId, conversationId) {
  if (!userId || !conversationId) return null;
  const at = `${userId}:${conversationId}`;
  return { img: `convimg:${at}`, file: `convfile:${at}` };
}

async function mayCache(pool, conversationId, userId) {
  if (!userId || !conversationId) return false;
  const { rows } = await pool.query('SELECT user_id FROM conversations WHERE id = $1', [conversationId]);
  if (!rows.length) return true;
  return String(rows[0].user_id) === String(userId);
}

module.exports = { cacheKeys, mayCache };
