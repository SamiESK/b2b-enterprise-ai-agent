'use strict';

/**
 * companyAiKey.js — an organization's own AI key (ADR 0037, addendum 2026-11-02).
 *
 * One key per company, set by the company's ADMINS in its app (Settings ›
 * Organization, routes/enterprise.js). QuickMind staff see it in the License
 * Manager, read-only (routes/admin.js): the key is the company's, so its
 * people manage it and nobody at QuickMind has to handle it.
 *
 * While a company has one, every member's AI runs on it, the way a person's
 * own key works (ADR 0022): the same three providers, the same check with the
 * provider before it is saved, the same scope (command, chat, MagicDot,
 * meetings, memory import, tasks; dictation, voice, embeddings and the daily
 * brief stay QuickMind's), and the same rule when it cannot be used: the
 * request STOPS. It never moves to QuickMind's key instead.
 *
 * It is not a person's own key. The enterprise plan keeps those off (a
 * company's data must not leave on a personal account), and this key is the
 * company's, chosen by its admins for all its people.
 *
 * Stored like a person's key: AES-256-GCM (integrations/crypto.js), and only
 * its last four characters are ever shown. Reading it for a request is part of
 * llmKeys.activeKeyForSubject's one query (the hot path); this file is the
 * rest: what an admin sees, saves, checks and removes, and what live traffic
 * learns about it (refused, out of credit).
 *
 * Every sentence here reaches a company's admin in the company's app, so none
 * names QuickMind (enterprise-server.test.js reads them all).
 */

const { pool } = require('./db');
const crypto = require('./integrations/crypto');
const R = require('./llmKeyRules');
const logger = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Each check is a call to the provider with the company's key: capped per
// company, so a page left retrying cannot hammer a provider.
const CHECKS = { max: 10, windowSeconds: 600 };

const MESSAGES = {
  not_found: 'No such organization.',
  unknown_provider: 'Pick OpenRouter, Anthropic or OpenAI.',
  key_missing: 'Paste the key.',
  key_malformed: "That doesn't look like an API key. Copy it again from the provider.",
  key_wrong_provider: 'That key belongs to a different provider.',
  key_rejected: (p) => `${R.LABELS[p]} rejected that key. Check all of it was copied.`,
  check_unavailable: (p) => `${R.LABELS[p]} couldn't be reached to check the key. Try again in a moment.`,
  key_needs_workspace: "This Anthropic key isn't tied to a workspace. Add the workspace ID, or use a key made inside a workspace.",
  workspace_malformed: "That doesn't look like a workspace ID. It starts with wrkspc_ (console.anthropic.com → Settings → Workspaces).",
  workspace_not_supported: 'Only Anthropic keys take a workspace ID.',
  workspace_rejected: "Anthropic didn't accept that workspace for this key. Check its ID in console.anthropic.com → Settings → Workspaces.",
  training_ack_required: (p) => `Confirm that your ${R.LABELS[p]} account does not use API data for training.`,
  too_many_checks: 'Too many key checks. Try again in a few minutes.',
  key_not_found: 'Your organization has no AI key.',
  key_unreadable: 'That key can no longer be read. Paste it again.',
  storage_unavailable: 'Saving keys is not available right now. Try again later.',
};

function httpError(status, code, provider) {
  const m = MESSAGES[code];
  const message = typeof m === 'function' ? m(provider) : (m || 'Something went wrong. Try again.');
  return Object.assign(new Error(message), { status, code });
}

function _id(companyId) {
  const id = String(companyId == null ? '' : companyId).trim();
  if (!UUID_RE.test(id)) throw httpError(404, 'not_found');
  return id.toLowerCase();
}

/** The stored key as an admin (and staff) see it. Never the key, never its ciphertext. */
function publicKey(row) {
  if (!row) return null;
  return {
    provider: row.provider,
    label: R.LABELS[row.provider] || row.provider,
    hint: row.key_hint,
    status: row.status,
    workspaceId: row.workspace_id || null,
    trainingAcknowledged: !!row.training_ack_at,
    setBy: row.set_by_email ? { name: row.set_by_name || null, email: row.set_by_email } : null,
    checkedAt: row.checked_at || null,
    updatedAt: row.updated_at || null,
  };
}

// The order keys are listed in (and the "primary" one an installed app's
// single-key page shows: OpenRouter reaches every model, then Anthropic).
const ORDER = ['openrouter', 'anthropic', 'openai'];
const _byOrder = (a, b) => ORDER.indexOf(a.provider) - ORDER.indexOf(b.provider);

/**
 * The company's keys, one per provider at most (ADR 0037 addendum 2026-11-06,
 * phase 2), as admins see them. Empty: its people use the AI included with
 * the license.
 */
async function getKeys(companyId) {
  const id = _id(companyId);
  const { rows } = await pool.query(
    `SELECT k.provider, k.key_hint, k.status, k.workspace_id, k.training_ack_at, k.checked_at, k.updated_at,
            u.name AS set_by_name, u.email AS set_by_email
       FROM company_ai_keys k
       LEFT JOIN users u ON u.id = k.set_by
      WHERE k.company_id = $1`,
    [id]
  );
  return rows.map(publicKey).sort(_byOrder);
}

/** The providers the company holds a key for (pickProvider's `present`). */
async function providersOf(companyId) {
  const id = _id(companyId);
  const { rows } = await pool.query('SELECT provider FROM company_ai_keys WHERE company_id = $1', [id]);
  return new Set(rows.map((r) => r.provider));
}

/**
 * One key: `provider`'s, or (no provider: an installed app's single-key page)
 * the first in ORDER. Null when there is none.
 */
async function getKey(companyId, provider = null) {
  const keys = await getKeys(companyId);
  return (provider ? keys.find((k) => k.provider === provider) : keys[0]) || null;
}

/**
 * Store (or replace) a key that has already been checked with its provider.
 * The training confirmation goes with the key it was given for: replacing a
 * key asks for it again. `setBy` is the admin who saved it.
 */
async function saveKey(companyId, provider, apiKey, status, { workspaceId = null, trainingAck = false, setBy = null } = {}) {
  const id = _id(companyId);
  if (!R.isProvider(provider)) throw httpError(400, 'unknown_provider');
  if (!R.STATUSES.includes(status)) throw Object.assign(new Error('Unknown key status.'), { status: 500, code: 'bad_status' });
  // Never store a key in the clear: no encryption key, no storage.
  if (!crypto.isConfigured()) throw httpError(503, 'storage_unavailable');
  try {
    await pool.query(
      `INSERT INTO company_ai_keys (company_id, provider, key_enc, key_hint, status, workspace_id, training_ack_at, set_by, checked_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::boolean THEN NOW() END, $8, NOW())
       ON CONFLICT (company_id, provider) DO UPDATE
         SET key_enc = EXCLUDED.key_enc, key_hint = EXCLUDED.key_hint,
             status = EXCLUDED.status, workspace_id = EXCLUDED.workspace_id,
             training_ack_at = EXCLUDED.training_ack_at, set_by = EXCLUDED.set_by,
             checked_at = NOW(), updated_at = NOW()`,
      [id, provider, crypto.encrypt(apiKey), R.keyHint(apiKey), status, workspaceId || null, !!trainingAck, setBy || null]
    );
  } catch (err) {
    if (err && err.code === '23503') throw httpError(404, 'not_found');   // the company is gone
    throw err;
  }
  return getKey(id, provider);
}

/**
 * A decrypted key, its provider and workspace, for checking it again:
 * `provider`'s, or the first in ORDER. Null when there is none.
 */
async function readKey(companyId, provider = null) {
  const id = _id(companyId);
  const { rows } = await pool.query(
    'SELECT provider, key_enc, workspace_id FROM company_ai_keys WHERE company_id = $1',
    [id]
  );
  const row = provider ? rows.find((r) => r.provider === provider) : rows.sort(_byOrder)[0];
  if (!row) return null;
  const apiKey = crypto.isConfigured() ? crypto.decrypt(row.key_enc) : null;
  if (!apiKey) throw httpError(409, 'key_unreadable');
  return { provider: row.provider, apiKey, workspaceId: row.workspace_id || null };
}

/** Record an explicit re-check of one provider's key: status and time, even when unchanged. */
async function recordCheck(companyId, provider, status) {
  const id = _id(companyId);
  if (!R.STATUSES.includes(status)) throw Object.assign(new Error('Unknown key status.'), { status: 500, code: 'bad_status' });
  await pool.query(
    'UPDATE company_ai_keys SET status = $3, checked_at = NOW(), updated_at = NOW() WHERE company_id = $1 AND provider = $2',
    [id, provider, status]
  );
}

/**
 * What a provider last said about the key, from live traffic (llmAuth): best
 * effort, and a write only on a change, so a busy company costs no extra
 * writes. A key that stops working stops the company's AI, so the change is
 * logged where staff will look.
 */
async function markStatus(companyId, provider, status) {
  if (!companyId || !UUID_RE.test(String(companyId)) || !R.STATUSES.includes(status)) return;
  const { rowCount } = await pool.query(
    `UPDATE company_ai_keys SET status = $3, checked_at = NOW(), updated_at = NOW()
      WHERE company_id = $1 AND provider = $2 AND status <> $3`,
    [companyId, provider, status]
  );
  if (!rowCount) return;
  const label = R.LABELS[provider] || provider;
  if (status === 'ok') logger.info('company-key', `company ${companyId}: its ${label} key works again`);
  else logger.warn('company-key', `company ${companyId}: its ${label} key is now "${status}"; its people's AI on it is stopped until an admin fixes it in Admin › AI models & keys`);
}

/**
 * Remove `provider`'s key, or (no provider: an installed app's single-key
 * page) the key that page showed, the first in ORDER. With none left, the
 * company's people are back on the AI included with the license.
 */
async function removeKey(companyId, provider = null) {
  const id = _id(companyId);
  const which = provider || ((await getKey(id)) || {}).provider;
  if (!which) return false;
  const { rowCount } = await pool.query('DELETE FROM company_ai_keys WHERE company_id = $1 AND provider = $2', [id, which]);
  return rowCount > 0;
}

/**
 * What the key spent this calendar month (UTC) and on how many calls. An
 * estimate at list prices, from the usage events its members' calls left
 * (paid_by 'company'); the provider's own bill is the real figure.
 */
async function spendThisMonth(companyId) {
  const id = _id(companyId);
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(e.user_cost_usd), 0) AS cost_usd, COUNT(*)::int AS calls
       FROM usage_events e
       JOIN company_members m ON m.user_id = e.user_id AND m.company_id = $1
      WHERE e.paid_by = 'company' AND e.created_at >= date_trunc('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [id]
  );
  const r = rows[0] || {};
  return { costUsd: Number(r.cost_usd || 0), calls: Number(r.calls || 0) };
}

async function _spend(companyId) {
  try { return await spendThisMonth(companyId); } catch (e) { logger.warn('company-key', `spend for ${companyId}: ${e.message}`); return null; }
}

/**
 * One key (`provider`'s, or the first in ORDER) with this month's spend on
 * ALL the company's keys, or null. What an installed app's single-key page and
 * the old routes show. A spend that cannot be read is left out, never guessed.
 */
async function view(companyId, provider = null) {
  const key = await getKey(companyId, provider);
  if (!key) return null;
  return { ...key, spend: await _spend(companyId) };
}

/** Every key, and this month's spend on all of them together. */
async function viewAll(companyId) {
  const keys = await getKeys(companyId);
  return { keys, spend: keys.length ? await _spend(companyId) : null };
}

// ── The flows an admin runs (routes/enterprise.js) ──────────────────────────
// `checkKey` and `hit` come in as arguments so the routes' tests can stand
// them in; production passes llmKeyCheck.checkKey and rateLimit.hit.

/**
 * Check a pasted key with its provider, then save it for the company. Throws
 * an error with { status, code, message } for anything the admin must fix.
 * The key is used for the check and the save and kept nowhere else.
 */
async function setChecked(companyId, input, { setBy = null, checkKey, hit } = {}) {
  const id = _id(companyId);
  const provider = input && input.provider;
  const apiKey = R.cleanKey(input && input.apiKey);
  const workspaceId = R.cleanWorkspaceId(input && input.workspaceId);
  if (!R.isProvider(provider)) throw httpError(400, 'unknown_provider');
  const problem = R.keyProblem(provider, apiKey) || R.workspaceProblem(provider, workspaceId);
  if (problem) throw httpError(400, problem, provider);
  // Anthropic and OpenAI cannot be told per request not to train on a prompt
  // (OpenRouter can, and is, on every request: providerPrivacy.js). So the
  // admin confirms their account does not.
  const needsAck = R.NEEDS_TRAINING_ACK.has(provider);
  if (needsAck && !(input && input.acknowledgeTraining === true)) throw httpError(400, 'training_ack_required', provider);
  const rl = await hit('companykeycheck', id, CHECKS);
  if (!rl.ok) throw httpError(429, 'too_many_checks', provider);

  const { outcome } = await checkKey(provider, apiKey, { workspaceId });
  if (outcome === 'invalid') throw httpError(400, 'key_rejected', provider);
  if (outcome === 'needs_workspace') throw httpError(400, 'key_needs_workspace', provider);
  if (outcome === 'workspace_rejected') throw httpError(400, 'workspace_rejected', provider);
  if (outcome === 'retry') throw httpError(503, 'check_unavailable', provider);

  const saved = await saveKey(id, provider, apiKey, outcome === 'no_credit' ? 'no_credit' : 'ok', { workspaceId, trainingAck: needsAck, setBy });
  logger.warn('company-key', `company ${id}: AI key set by an admin: ${provider} ${saved.hint} (${outcome}); its people's AI runs on it`);
  return view(id, provider);
}

/**
 * Check a stored key with its provider again (`provider`'s, or the first in
 * ORDER) and record what it says: a refused key stops the AI that runs on it.
 */
async function recheck(companyId, { provider = null, checkKey, hit } = {}) {
  const id = _id(companyId);
  const stored = await readKey(id, provider);
  if (!stored) throw httpError(404, 'key_not_found');
  const rl = await hit('companykeycheck', id, CHECKS);
  if (!rl.ok) throw httpError(429, 'too_many_checks', stored.provider);
  const { outcome } = await checkKey(stored.provider, stored.apiKey, { workspaceId: stored.workspaceId });
  if (outcome === 'needs_workspace') throw httpError(400, 'key_needs_workspace', stored.provider);
  if (outcome === 'workspace_rejected') throw httpError(400, 'workspace_rejected', stored.provider);
  if (outcome === 'retry') throw httpError(503, 'check_unavailable', stored.provider);
  await recordCheck(id, stored.provider, outcome);   // ok, no_credit, or invalid
  logger.info('company-key', `company ${id}: AI key checked: ${stored.provider} → ${outcome}`);
  return view(id, stored.provider);
}

/**
 * Remove a key (an admin): `provider`'s, or the first in ORDER. Refused while
 * a model the admins chose for a task runs only on it (companyModels): the
 * choice changes first, so nobody's request is moved to another model.
 */
async function remove(companyId, provider = null) {
  const id = _id(companyId);
  const which = provider || ((await getKey(id)) || {}).provider;
  if (!which) return;
  const companyModels = require('./companyModels');
  const inUse = companyModels.tasksOnProvider(await companyModels.getSettings(id), which, await providersOf(id));
  if (inUse.length) {
    const label = R.LABELS[which] || which;
    throw Object.assign(new Error(companyModels.inUseMessage(inUse, label)), { status: 409, code: 'key_in_use', tasks: inUse });
  }
  if (await removeKey(id, which)) logger.warn('company-key', `company ${id}: ${which} key removed by an admin`);
}

module.exports = {
  MESSAGES, CHECKS, ORDER, publicKey, getKey, getKeys, providersOf, saveKey, readKey, recordCheck, markStatus, removeKey,
  spendThisMonth, view, viewAll, setChecked, recheck, remove,
};
