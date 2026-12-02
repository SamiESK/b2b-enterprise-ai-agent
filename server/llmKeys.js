'use strict';


const { pool } = require('./db');
const crypto = require('./integrations/crypto');
const R = require('./llmKeyRules');

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

const PUBLIC_COLS = 'provider, key_hint, status, active, training_ack_at, workspace_id, checked_at, updated_at';

async function listKeys(userId) {
  const { rows } = await pool.query(
    `SELECT ${PUBLIC_COLS} FROM user_llm_keys WHERE user_id = $1 ORDER BY provider`,
    [userId]
  );
  return rows.map(R.publicKey);
}

async function saveKey(userId, provider, apiKey, status, { workspaceId = null } = {}) {
  if (!R.isProvider(provider)) throw httpError(400, 'unknown_provider', 'Unknown provider.');
  if (!R.STATUSES.includes(status)) throw httpError(500, 'bad_status', 'Unknown key status.');
  if (!crypto.isConfigured()) {
    throw httpError(503, 'storage_unavailable', 'Saving keys is not available on this server right now.');
  }
  const { rows } = await pool.query(
    `INSERT INTO user_llm_keys (user_id, provider, key_enc, key_hint, status, workspace_id, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (user_id, provider) DO UPDATE
       SET key_enc = EXCLUDED.key_enc, key_hint = EXCLUDED.key_hint, status = EXCLUDED.status,
           workspace_id = EXCLUDED.workspace_id, checked_at = NOW(), updated_at = NOW()
     RETURNING ${PUBLIC_COLS}`,
    [userId, provider, crypto.encrypt(apiKey), R.keyHint(apiKey), status, workspaceId || null]
  );
  return R.publicKey(rows[0]);
}

async function readKey(userId, provider) {
  const { rows } = await pool.query(
    'SELECT key_enc, workspace_id FROM user_llm_keys WHERE user_id = $1 AND provider = $2',
    [userId, provider]
  );
  if (!rows.length) return null;
  const key = crypto.decrypt(rows[0].key_enc);
  if (!key) throw httpError(409, 'key_unreadable', 'That key can no longer be read. Paste it again.');
  return { apiKey: key, workspaceId: rows[0].workspace_id || null };
}

async function setActive(userId, provider, { acknowledgeTraining = false } = {}) {
  if (provider === null) {
    await pool.query(
      'UPDATE user_llm_keys SET active = FALSE, updated_at = NOW() WHERE user_id = $1 AND active',
      [userId]
    );
    return;
  }
  if (!R.isProvider(provider)) throw httpError(400, 'unknown_provider', 'Unknown provider.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT status, training_ack_at FROM user_llm_keys WHERE user_id = $1 AND provider = $2 FOR UPDATE',
      [userId, provider]
    );
    if (!rows.length) throw httpError(404, 'key_not_found', `Add your ${R.LABELS[provider]} key first.`);
    if (!R.USABLE.has(provider)) {
      throw httpError(409, 'provider_not_available_yet', `QuickMind can't use ${R.LABELS[provider]} keys yet.`);
    }
    if (rows[0].status === 'invalid') {
      throw httpError(409, 'key_invalid', `Your ${R.LABELS[provider]} key was rejected. Paste a new one first.`);
    }
    const ackNeeded = R.NEEDS_TRAINING_ACK.has(provider) && !rows[0].training_ack_at;
    if (ackNeeded && acknowledgeTraining !== true) {
      throw httpError(409, 'training_ack_required',
        `Confirm that your ${R.LABELS[provider]} account does not share API data for training.`);
    }
    await client.query(
      'UPDATE user_llm_keys SET active = FALSE, updated_at = NOW() WHERE user_id = $1 AND provider <> $2 AND active',
      [userId, provider]
    );
    await client.query(
      `UPDATE user_llm_keys
          SET active = TRUE,
              training_ack_at = COALESCE(training_ack_at, CASE WHEN $3 THEN NOW() END),
              updated_at = NOW()
        WHERE user_id = $1 AND provider = $2`,
      [userId, provider, ackNeeded]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err && err.code === '23505') throw httpError(409, 'switch_conflict', 'Another change is in progress. Try again.');
    throw err;
  } finally {
    client.release();
  }
}

async function removeKey(userId, provider) {
  const { rowCount } = await pool.query(
    'DELETE FROM user_llm_keys WHERE user_id = $1 AND provider = $2',
    [userId, provider]
  );
  return rowCount > 0;
}

async function recordCheck(userId, provider, status) {
  if (!R.STATUSES.includes(status)) throw httpError(500, 'bad_status', 'Unknown key status.');
  await pool.query(
    `UPDATE user_llm_keys SET status = $3, checked_at = NOW(), updated_at = NOW()
      WHERE user_id = $1 AND provider = $2`,
    [userId, provider, status]
  );
}

async function markStatus(userId, provider, status) {
  if (!userId || !R.STATUSES.includes(status)) return;
  await pool.query(
    `UPDATE user_llm_keys SET status = $3, checked_at = NOW(), updated_at = NOW()
      WHERE user_id = $1 AND provider = $2 AND status <> $3`,
    [userId, provider, status]
  );
}

async function activeKeyForSubject(subject) {
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, u.plan, cm.company_id, cm.role AS company_role,
            k.provider, k.key_enc, k.status, k.workspace_id,
            ck.keys AS company_keys,
            cs.models_mode, cs.model_commands, cs.model_quick, cs.model_long, cs.model_web
       FROM users u
       LEFT JOIN company_members cm ON cm.user_id = u.id
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object('provider', provider, 'key_enc', key_enc, 'status', status, 'workspace_id', workspace_id)) AS keys
           FROM company_ai_keys WHERE company_id = cm.company_id
       ) ck ON TRUE
       LEFT JOIN company_ai_settings cs ON cs.company_id = cm.company_id
       LEFT JOIN user_llm_keys k ON k.user_id = u.id AND k.active AND cm.user_id IS NULL
      WHERE u.supabase_id = $1
      LIMIT 1`,
    [subject]
  );
  if (!rows.length) return null;
  const row = rows[0];
  if (row.company_id) {
    const base = { userId: row.user_id, plan: 'enterprise', companyId: row.company_id, role: row.company_role === 'admin' ? 'admin' : 'member' };
    const stored = Array.isArray(row.company_keys) ? row.company_keys : [];
    if (!stored.length) return { ...base, provider: null };
    const ORDER = ['openrouter', 'anthropic', 'openai'];
    stored.sort((a, b) => ORDER.indexOf(a.provider) - ORDER.indexOf(b.provider));
    const keys = stored.map((ck) => {
      const apiKey = crypto.isConfigured() ? crypto.decrypt(ck.key_enc) : null;
      if (!apiKey) throw R.byokError('byok_unavailable', ck.provider, { company: true, admin: base.role === 'admin' });
      return { provider: ck.provider, status: ck.status, apiKey, workspaceId: ck.workspace_id || null };
    });
    const first = keys[0];
    return {
      ...base, owner: 'company', provider: first.provider, status: first.status,
      apiKey: first.apiKey, workspaceId: first.workspaceId, keys,
      models: require('./companyModels').settingsOut(row),
    };
  }
  if (!row.provider) return { userId: row.user_id, plan: row.plan, provider: null };
  const apiKey = crypto.isConfigured() ? crypto.decrypt(row.key_enc) : null;
  if (!apiKey) throw R.byokError('byok_unavailable', row.provider);
  return { userId: row.user_id, plan: row.plan, provider: row.provider, status: row.status, apiKey, workspaceId: row.workspace_id || null };
}

module.exports = { listKeys, saveKey, readKey, setActive, removeKey, recordCheck, markStatus, activeKeyForSubject };
