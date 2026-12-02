'use strict';

const { pool } = require('../db');

async function saveUserSettings(userId, settings) {
  await pool.query(
    `INSERT INTO user_settings (user_id, settings, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET settings = CASE
             WHEN COALESCE((user_settings.settings->>'_settingsModifiedAt')::bigint, 0)
               <= COALESCE((EXCLUDED.settings->>'_settingsModifiedAt')::bigint, 0)
             THEN user_settings.settings || EXCLUDED.settings
             ELSE user_settings.settings
           END,
           updated_at = NOW()`,
    [userId, JSON.stringify(settings)]
  );
}

async function mergeUserData(userId, patch) {
  await pool.query(
    `INSERT INTO user_settings (user_id, settings, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET settings = user_settings.settings || EXCLUDED.settings,
           updated_at = NOW()`,
    [userId, JSON.stringify(patch)]
  );
}

async function loadUserSettings(userId) {
  const res = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id = $1',
    [userId]
  );
  return res.rows[0]?.settings || {};
}

async function getActiveConversationId(userId) {
  const res = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id = $1',
    [userId]
  );
  return res.rows[0]?.settings?.active_conversation_id || null;
}

async function setActiveConversationId(userId, convId) {
  await pool.query(
    `INSERT INTO user_settings (user_id, settings, updated_at)
     VALUES ($1, jsonb_build_object('active_conversation_id', $2::text), NOW())
     ON CONFLICT (user_id) DO UPDATE
       SET settings   = user_settings.settings || jsonb_build_object('active_conversation_id', $2::text),
           updated_at = NOW()`,
    [userId, convId]
  );
}

module.exports = {
  saveUserSettings,
  mergeUserData,
  loadUserSettings,
  getActiveConversationId,
  setActiveConversationId,
};
