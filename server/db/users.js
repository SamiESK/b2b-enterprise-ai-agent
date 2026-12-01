'use strict';

const { pool } = require('../db');

/**
 * Insert or update a user row keyed by supabase_id.
 * Returns the internal UUID used as user_id in all other tables.
 */
async function upsertUser(supabaseId, email, name) {
  const res = await pool.query(
    `INSERT INTO users (supabase_id, email, name)
     VALUES ($1, $2, $3)
     ON CONFLICT (supabase_id) DO UPDATE
       SET email      = EXCLUDED.email,
           name       = EXCLUDED.name,
           updated_at = NOW()
     RETURNING id`,
    [supabaseId, email || null, name || null]
  );
  return res.rows[0].id;
}

/**
 * Look up the internal UUID for a given supabase_id.
 * Returns null if the user does not exist.
 */
async function getUserId(supabaseId) {
  const res = await pool.query(
    'SELECT id FROM users WHERE supabase_id = $1 LIMIT 1',
    [supabaseId]
  );
  return res.rows[0]?.id || null;
}

async function updateAvatar(userId, avatarUrl) {
  await pool.query(
    'UPDATE users SET avatar_url = $1, updated_at = NOW() WHERE id = $2',
    [avatarUrl, userId]
  );
}

async function getAvatarUrl(userId) {
  const res = await pool.query(
    'SELECT avatar_url FROM users WHERE id = $1 LIMIT 1',
    [userId]
  );
  return res.rows[0]?.avatar_url || null;
}

module.exports = { upsertUser, getUserId, updateAvatar, getAvatarUrl };
