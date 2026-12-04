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

const _glob = (s) => String(s).replace(/[*?[\]\\]/g, '\\$&');

async function userCacheKeys(redisClient, userId, { count = 500, maxRounds = 10000 } = {}) {
  if (!redisClient || typeof redisClient.scan !== 'function' || !userId) return [];
  const found = new Set();
  for (const prefix of ['convimg', 'convfile']) {
    let cursor = '0';
    let rounds = 0;
    do {
      const [next, keys] = await redisClient.scan(cursor, 'MATCH', `${prefix}:${_glob(userId)}:*`, 'COUNT', count);
      for (const k of keys || []) found.add(k);
      cursor = String(next);
    } while (cursor !== '0' && ++rounds < maxRounds);
  }
  return Array.from(found);
}

module.exports = { cacheKeys, mayCache, userCacheKeys };
