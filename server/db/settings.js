'use strict';

const { pool } = require('../db');

/**
 * Merge settings into the user's settings JSONB blob.
 * Uses || (JSONB merge) so only provided keys are overwritten —
 * other keys (e.g. _stats, _favs stored by the renderer) are preserved.
 */
async function saveUserSettings(userId, settings) {
  // LAST WRITER WINS, ENFORCED WHERE THE DATA LIVES.
  //
  // This merge used to be unconditional — `settings || EXCLUDED.settings`
  // overwrites every key it is sent, whatever its age. The desktop's
  // last-writer-wins existed only on the PULL side, so any client push — a
  // fresh install racing its own first cloud pull, a machine holding a stale
  // snapshot — clobbered the newest blob for every device the user owns. That
  // is how a reinstall reset hotkeys and writing rules everywhere.
  //
  // The stored blob's own _settingsModifiedAt is the fence: a push carrying an
  // OLDER watermark than what is stored updates nothing but updated_at. A push
  // carrying none is treated as oldest (COALESCE 0) once any stamped blob
  // exists — an unstamped snapshot is by definition one that cannot prove it
  // has seen the current state. Clock skew between two machines can misorder
  // two genuine edits made within the skew of each other; that is the price of
  // LWW-by-client-clock, which is the scheme the desktop already runs — this
  // only makes the server tell the same story.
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

/**
 * Merge the RENDERER'S USER-DATA keys (_stats, _favs, _activeConvId) — unfenced.
 *
 * THE WIPE THAT WIPED NOTHING. "Wipe all data" clears the renderer's
 * localStorage and then PATCHes `{_stats: null, _favs: null, _activeConvId:
 * null}` so the cloud copy dies too. It went through saveUserSettings, whose
 * last-writer-wins fence compares watermarks — and a PATCH carries none, so
 * COALESCE made it 0 and the comparison read
 *
 *     stored 1788549508153 <= 0        → false → ELSE user_settings.settings
 *
 * The write was dropped, the server answered `{success:true}`, and the next
 * sign-in handed the stats straight back: recent dictations, daily summaries,
 * insights, "your voice and commands", all restored from a cloud row the user
 * had just been told was deleted.
 *
 * It was never only the wipe. Once ANY stamped blob exists — which is every
 * account that has saved a setting — the fence discards EVERY patch, so _stats
 * and _favs had silently stopped syncing between machines entirely.
 *
 * The fence is right for what it was built for: a full settings SNAPSHOT from a
 * client that may not have seen the current state. A patch is the opposite —
 * three named user-data keys, written deliberately, with no snapshot to be
 * stale about. It cannot clobber a hotkey or a writing rule because it cannot
 * name one (the route allowlists the keys). So it is not fenced; last write
 * wins, which is the semantics stats always wanted.
 */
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

/**
 * Load the full settings JSONB for a user.
 * Returns {} if no row exists yet.
 */
async function loadUserSettings(userId) {
  const res = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id = $1',
    [userId]
  );
  return res.rows[0]?.settings || {};
}

/**
 * Get the active conversation ID from the user's settings JSONB.
 * Returns null when none is set.
 */
async function getActiveConversationId(userId) {
  const res = await pool.query(
    'SELECT settings FROM user_settings WHERE user_id = $1',
    [userId]
  );
  return res.rows[0]?.settings?.active_conversation_id || null;
}

/**
 * Set or clear the active conversation ID inside the user's settings JSONB.
 * Pass null to clear it.
 */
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
