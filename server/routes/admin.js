'use strict';

/**
 * routes/admin.js — read-only usage-analytics reports for the operator (you).
 *
 * Gated by a single shared secret, NOT the normal Supabase auth: set
 * ADMIN_API_TOKEN in the environment and pass it as the `x-admin-token` header
 * (header ONLY — a `?token=` query param is rejected, since query strings land in
 * access logs, browser history, and Referer headers). If the env var is unset the
 * whole router 404s, so it can't be probed on deployments that never configured it.
 *
 * Every endpoint joins the per-user usage tables to `users` so a userId is
 * always resolved to a name + email. `?format=csv` on the list endpoints returns
 * a spreadsheet-ready download; otherwise JSON.
 *
 * Data sources:
 *   usage         — per-user, per-DAY rollup (requests, tokens, stt_seconds, cost)
 *   usage_events  — per-REQUEST rows with a feature `endpoint` label + model
 *   users         — id, email, name, created_at
 *   conversations / messages — chat CONTENT, read only by the two
 *                   /user/:id/conversations endpoints at the bottom (audited)
 */

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { pool } = require('../db');
const logger = require('../logger');

// ── auth: shared admin token ────────────────────────────────────────────────
// A token this short is a placeholder, not a secret. Production ran for a
// while with ADMIN_API_TOKEN set to the word "unused" (a filler value typed
// into Secrets Manager), which made the whole admin API, including plan
// changes and two-step resets for ANY account, open to anyone who guessed it.
// Below this length the router stays off, exactly as if the token were unset.
// `openssl rand -hex 32` gives 64 characters.
const ADMIN_TOKEN_MIN_LENGTH = 32;
let _weakTokenWarned = false;

router.use((req, res, next) => {
  const configured = process.env.ADMIN_API_TOKEN;
  if (!configured) return res.status(404).json({ error: 'not found' }); // feature off
  if (configured.length < ADMIN_TOKEN_MIN_LENGTH) {
    if (!_weakTokenWarned) {
      _weakTokenWarned = true;
      logger.warn('admin', `ADMIN_API_TOKEN is shorter than ${ADMIN_TOKEN_MIN_LENGTH} characters — admin API disabled. Set a real one: openssl rand -hex 32`);
    }
    return res.status(404).json({ error: 'not found' });
  }
  // Header ONLY — never read the token from the query string, where it would be
  // captured in access logs, browser history, and the Referer header.
  const supplied = req.get('x-admin-token') || '';
  // Constant-time comparison so the token can't be recovered byte-by-byte via
  // response timing. timingSafeEqual throws on unequal lengths, so guard first —
  // an early length mismatch here doesn't leak the secret (its length is public).
  const a = Buffer.from(String(supplied));
  const b = Buffer.from(configured);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({ error: 'forbidden' });
  }
  next();
});

// Window in days from ?days= (clamped 1..365, default 30).
function days(req) {
  const n = parseInt(req.query.days, 10);
  return Number.isFinite(n) ? Math.min(365, Math.max(1, n)) : 30;
}

// Render rows (array of flat objects) as CSV.
function toCsv(rows) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}

// Send rows as CSV download or JSON depending on ?format.
function send(req, res, rows, filename) {
  if ((req.query.format || '').toLowerCase() === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(toCsv(rows));
  }
  return res.json({ count: rows.length, rows });
}

async function q(sql, params) {
  const { rows } = await pool.query(sql, params);
  return rows;
}

// ── GET /api/admin/usage/summary?days=30 — one-glance overview ───────────────
router.get('/usage/summary', async (req, res) => {
  try {
    const d = days(req);
    const [tot] = await q(
      `SELECT
         (SELECT COUNT(*) FROM users)                                   AS total_users,
         COUNT(DISTINCT user_id)                                        AS active_users,
         COALESCE(SUM(ai_requests), 0)                                  AS requests,
         COALESCE(SUM(input_tokens), 0)                                 AS input_tokens,
         COALESCE(SUM(output_tokens), 0)                                AS output_tokens,
         COALESCE(SUM(stt_seconds), 0)::float                           AS stt_seconds,
         ROUND(COALESCE(SUM(est_cost_usd), 0)::numeric, 4)              AS cost_usd,
         ROUND((COALESCE(SUM(est_cost_usd),0) / NULLIF(COUNT(DISTINCT user_id),0))::numeric, 4) AS avg_cost_per_active_user,
         ROUND((COALESCE(SUM(ai_requests),0)::numeric / NULLIF(COUNT(DISTINCT user_id),0)), 1)  AS avg_requests_per_active_user
       FROM usage WHERE date > CURRENT_DATE - $1::int`,
      [d]
    );
    res.json({ window_days: d, ...tot });
  } catch (e) { logger.warn('admin', `summary: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/usage/by-user?days=30[&format=csv] — per-user rollup ──────
router.get('/usage/by-user', async (req, res) => {
  try {
    const d = days(req);
    const rows = await q(
      `SELECT u.id AS user_id, u.name, u.email,
              u.created_at::date                                 AS joined,
              COUNT(us.date)                                     AS active_days,
              COALESCE(SUM(us.ai_requests), 0)                   AS requests,
              COALESCE(SUM(us.input_tokens), 0)                  AS input_tokens,
              COALESCE(SUM(us.output_tokens), 0)                 AS output_tokens,
              COALESCE(SUM(us.stt_seconds), 0)::float            AS stt_seconds,
              ROUND(COALESCE(SUM(us.est_cost_usd), 0)::numeric, 4) AS cost_usd,
              MAX(us.date)                                       AS last_active
       FROM users u
       LEFT JOIN usage us ON us.user_id = u.id AND us.date > CURRENT_DATE - $1::int
       GROUP BY u.id, u.name, u.email, u.created_at
       ORDER BY cost_usd DESC NULLS LAST, requests DESC`,
      [d]
    );
    send(req, res, rows, `quickmind-usage-by-user-${d}d.csv`);
  } catch (e) { logger.warn('admin', `by-user: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/usage/by-feature?days=30[&format=csv] — per-feature ───────
router.get('/usage/by-feature', async (req, res) => {
  try {
    const d = days(req);
    const rows = await q(
      `SELECT endpoint, kind,
              COUNT(*)                          AS calls,
              COUNT(DISTINCT user_id)           AS users,
              COALESCE(SUM(input_tokens), 0)    AS input_tokens,
              COALESCE(SUM(output_tokens), 0)   AS output_tokens,
              COALESCE(SUM(stt_seconds), 0)::float AS stt_seconds,
              ROUND(COALESCE(SUM(est_cost_usd), 0)::numeric, 4) AS cost_usd
       FROM usage_events
       WHERE created_at > NOW() - ($1 || ' days')::interval
       GROUP BY endpoint, kind
       ORDER BY cost_usd DESC`,
      [String(d)]
    );
    send(req, res, rows, `quickmind-usage-by-feature-${d}d.csv`);
  } catch (e) { logger.warn('admin', `by-feature: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/usage/by-model?days=30[&format=csv] — model distribution ──
// Which models the router actually chose, and what each cost. This is how you
// verify the cost-first routing is working: Flash/Haiku/Lite should dominate
// call counts while Sonnet/Pro/GPT-4o stay a small (earned) slice.
router.get('/usage/by-model', async (req, res) => {
  try {
    const d = days(req);
    const rows = await q(
      `SELECT COALESCE(NULLIF(model, ''), '(unknown)') AS model,
              COUNT(*)                          AS calls,
              COUNT(DISTINCT user_id)           AS users,
              COALESCE(SUM(input_tokens), 0)    AS input_tokens,
              COALESCE(SUM(output_tokens), 0)   AS output_tokens,
              ROUND(COALESCE(SUM(est_cost_usd), 0)::numeric, 4) AS cost_usd,
              ROUND((COALESCE(SUM(est_cost_usd),0) / NULLIF(COUNT(*),0))::numeric, 6) AS avg_cost_per_call
       FROM usage_events
       WHERE created_at > NOW() - ($1 || ' days')::interval
       GROUP BY 1
       ORDER BY calls DESC`,
      [String(d)]
    );
    send(req, res, rows, `quickmind-usage-by-model-${d}d.csv`);
  } catch (e) { logger.warn('admin', `by-model: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/usage/by-day?days=30[&format=csv] — daily totals ──────────
router.get('/usage/by-day', async (req, res) => {
  try {
    const d = days(req);
    const rows = await q(
      `SELECT date,
              COUNT(DISTINCT user_id)          AS active_users,
              COALESCE(SUM(ai_requests), 0)    AS requests,
              COALESCE(SUM(input_tokens), 0)   AS input_tokens,
              COALESCE(SUM(output_tokens), 0)  AS output_tokens,
              COALESCE(SUM(stt_seconds), 0)::float AS stt_seconds,
              ROUND(COALESCE(SUM(est_cost_usd), 0)::numeric, 4) AS cost_usd
       FROM usage WHERE date > CURRENT_DATE - $1::int
       GROUP BY date ORDER BY date DESC`,
      [d]
    );
    send(req, res, rows, `quickmind-usage-by-day-${d}d.csv`);
  } catch (e) { logger.warn('admin', `by-day: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/usage/user/:id?days=30 — drill into one user ──────────────
router.get('/usage/user/:id', async (req, res) => {
  try {
    const d = days(req);
    const id = req.params.id;
    const [user] = await q(`SELECT id, name, email, created_at FROM users WHERE id = $1`, [id]);
    if (!user) return res.status(404).json({ error: 'user not found' });
    const byDay = await q(
      `SELECT date, ai_requests AS requests, input_tokens, output_tokens,
              stt_seconds::float AS stt_seconds, ROUND(est_cost_usd::numeric,4) AS cost_usd
       FROM usage WHERE user_id = $1 AND date > CURRENT_DATE - $2::int ORDER BY date DESC`,
      [id, d]
    );
    const byFeature = await q(
      `SELECT endpoint, kind, COUNT(*) AS calls,
              COALESCE(SUM(input_tokens),0) AS input_tokens,
              COALESCE(SUM(output_tokens),0) AS output_tokens,
              COALESCE(SUM(stt_seconds),0)::float AS stt_seconds,
              ROUND(COALESCE(SUM(est_cost_usd),0)::numeric,4) AS cost_usd
       FROM usage_events WHERE user_id = $1 AND created_at > NOW() - ($2 || ' days')::interval
       GROUP BY endpoint, kind ORDER BY cost_usd DESC`,
      [id, String(d)]
    );
    res.json({ window_days: d, user, by_day: byDay, by_feature: byFeature });
  } catch (e) { logger.warn('admin', `user: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/usage/export.csv?days=30 — raw events + name/email ────────
// The firehose: one row per metered call, attributed, for your own pivots.
router.get('/usage/export.csv', async (req, res) => {
  try {
    const d = days(req);
    const rows = await q(
      `SELECT ue.created_at, u.name, u.email, ue.user_id, ue.kind, ue.endpoint, ue.model,
              ue.input_tokens, ue.output_tokens, ue.stt_seconds, ue.est_cost_usd
       FROM usage_events ue LEFT JOIN users u ON u.id = ue.user_id
       WHERE ue.created_at > NOW() - ($1 || ' days')::interval
       ORDER BY ue.created_at DESC LIMIT 100000`,
      [String(d)]
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="quickmind-usage-events-${d}d.csv"`);
    res.send(toCsv(rows));
  } catch (e) { logger.warn('admin', `export: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/usage/user/:id/transactions?days=30&limit=200 ─────────────
// Every user-facing ACTION (command / dictation / meeting / quickdot) as one row:
// its credit burn, the model that led it, and how many sub-calls it fanned into.
router.get('/usage/user/:id/transactions', async (req, res) => {
  try {
    const d = days(req);
    const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit) || 200));
    const rows = await q(
      `SELECT id, created_at, kind, endpoint, primary_model, models, calls,
              ROUND(total_cost_usd::numeric, 5) AS cost_usd,
              total_credits, premium_credits, duration_ms
       FROM usage_transactions
       WHERE user_id = $1 AND created_at > NOW() - ($2 || ' days')::interval
       ORDER BY created_at DESC LIMIT $3`,
      [req.params.id, String(d), limit]
    );
    // Handy totals so you can eyeball the user's spend without summing by hand.
    const [tot] = await q(
      `SELECT COUNT(*) AS actions,
              ROUND(COALESCE(SUM(total_cost_usd),0)::numeric, 4) AS cost_usd,
              COALESCE(SUM(total_credits),0)   AS credits,
              COALESCE(SUM(premium_credits),0) AS premium_credits
       FROM usage_transactions
       WHERE user_id = $1 AND created_at > NOW() - ($2 || ' days')::interval`,
      [req.params.id, String(d)]
    );
    if ((req.query.format || '').toLowerCase() === 'csv') return send(req, res, rows, `quickmind-user-transactions-${d}d.csv`);
    res.json({ window_days: d, totals: tot, count: rows.length, transactions: rows });
  } catch (e) { logger.warn('admin', `user-transactions: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/usage/transaction/:txnId — one action's sub-call breakdown ─
// The "1, 2, 3": every metered call this single action fanned into, with each
// call's model + credits — so you can see exactly what an AI command consumed.
router.get('/usage/transaction/:txnId', async (req, res) => {
  try {
    const [txn] = await q(
      `SELECT t.*, u.name, u.email FROM usage_transactions t
       LEFT JOIN users u ON u.id = t.user_id WHERE t.id = $1`, [req.params.txnId]);
    if (!txn) return res.status(404).json({ error: 'transaction not found' });
    const calls = await q(
      `SELECT created_at, kind, endpoint, model, input_tokens, output_tokens,
              stt_seconds::float AS stt_seconds, images,
              ROUND(est_cost_usd::numeric, 6) AS cost_usd, credits, is_premium
       FROM usage_events WHERE transaction_id = $1 ORDER BY created_at ASC`,
      [req.params.txnId]
    );
    res.json({ transaction: txn, calls });
  } catch (e) { logger.warn('admin', `transaction: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── POST /api/admin/user/plan — set a user's plan (no Stripe yet) ─────────────
// Body: { plan: 'free'|'pro'|'max', id?: <uuid>, email?: <string> }. Identify the
// user by id OR email. Used to stand up test accounts (a FreeTest / MaxTest) and
// to promote/demote anyone by hand while billing doesn't exist. Busts the
// planGate cache so the change takes effect immediately, not after the 30s TTL.
router.post('/user/plan', async (req, res) => {
  try {
    const plan = String(req.body?.plan || '').toLowerCase();
    const { PLAN_KEYS } = require('../config');
    if (!PLAN_KEYS.includes(plan)) {
      return res.status(400).json({ error: `plan must be one of: ${PLAN_KEYS.join(', ')}` });
    }
    const id = req.body?.id, email = req.body?.email;
    if (!id && !email) return res.status(400).json({ error: 'id or email is required' });
    const { rows } = await pool.query(
      id ? `UPDATE users SET plan = $1 WHERE id = $2 RETURNING id, email, name, plan`
         : `UPDATE users SET plan = $1 WHERE LOWER(email) = LOWER($2) RETURNING id, email, name, plan`,
      [plan, id || email]
    );
    if (!rows.length) return res.status(404).json({ error: 'user not found' });
    try { require('../planGate').bustPlan(rows[0].id); } catch {}
    logger.info('admin', `plan set: ${rows[0].email} → ${plan}`);
    res.json({ user: rows[0] });
  } catch (e) { logger.warn('admin', `set-plan: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── POST /api/admin/user/mfa-reset — the lost-everything case (ADR 0010) ─────
// Body: { email } or { id } (our users.id). Someone lost their authenticator
// AND their recovery codes: the only exit is a person vouching for them, and
// this is that person's one call. Unenrols every factor through GoTrue's
// admin API and deletes the recovery codes, so the next sign-in is password
// only. Identity is verified BEFORE this is called, by a human, against the
// policy in docs/runbooks/mfa-reset.md — the endpoint does not and cannot.
// Logged at WARN with the email: every reset is an audit line.
router.post('/user/mfa-reset', async (req, res) => {
  try {
    const id = req.body?.id, email = req.body?.email;
    if (!id && !email) return res.status(400).json({ error: 'id or email is required' });
    const { rows } = await pool.query(
      id ? `SELECT id, email, supabase_id FROM users WHERE id = $1`
         : `SELECT id, email, supabase_id FROM users WHERE LOWER(email) = LOWER($1)`,
      [id || email]
    );
    if (!rows.length) return res.status(404).json({ error: 'user not found' });
    const user = rows[0];

    const { authUrl, authServiceKey } = require('../authConfig');
    const base = authUrl(), svcKey = authServiceKey();
    if (!base || !svcKey) return res.status(503).json({ error: 'AUTH_URL / AUTH_SERVICE_KEY not configured' });
    const headers = { apikey: svcKey, Authorization: `Bearer ${svcKey}` };

    const ur = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(user.supabase_id)}`, { headers });
    if (!ur.ok) return res.status(502).json({ error: `auth server answered ${ur.status} for the user lookup` });
    const authUser = await ur.json().catch(() => ({}));
    const factors = Array.isArray(authUser.factors) ? authUser.factors : [];
    const failed = [];
    let unenrolled = 0;
    for (const f of factors) {
      const dr = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(user.supabase_id)}/factors/${encodeURIComponent(f.id)}`, { method: 'DELETE', headers });
      if (dr.ok) unenrolled++; else failed.push({ id: f.id, status: dr.status });
    }
    const rc = await pool.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [user.id]);

    logger.warn('admin', `MFA RESET by support: ${user.email} — ${unenrolled}/${factors.length} factor(s) unenrolled, ${rc.rowCount} recovery code(s) deleted${failed.length ? `, FAILED: ${JSON.stringify(failed)}` : ''}`);
    res.status(failed.length ? 207 : 200).json({
      user: { id: user.id, email: user.email },
      factorsFound: factors.length, unenrolled, failed, recoveryCodesDeleted: rc.rowCount,
    });
  } catch (e) { logger.warn('admin', `mfa-reset: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── POST /api/admin/user/reset-usage — wipe a user's usage for retesting ──────
// Body: { id?: <uuid>, email?: <string>, includeMeetings?: bool }. Clears the
// usage rollup + per-event + per-transaction rows so every meter/cap resets to
// zero (AI commands, dictation minutes, premium credits). Meetings/dictation
// pairs are only cleared when includeMeetings is true (that also deletes their
// notes, so it's opt-in). Busts the planGate usage cache so it takes effect now.
router.post('/user/reset-usage', async (req, res) => {
  try {
    const { id, email, includeMeetings } = req.body || {};
    if (!id && !email) return res.status(400).json({ error: 'id or email is required' });
    const found = await q(
      id ? `SELECT id, email FROM users WHERE id = $1`
         : `SELECT id, email FROM users WHERE LOWER(email) = LOWER($1)`,
      [id || email]
    );
    if (!found.length) return res.status(404).json({ error: 'user not found' });
    const uid = found[0].id;

    const cleared = {};
    for (const t of ['usage', 'usage_events', 'usage_transactions']) {
      const r = await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [uid]);
      cleared[t] = r.rowCount;
    }
    if (includeMeetings) {
      for (const t of ['meetings', 'dictation_pairs']) {
        try { const r = await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [uid]); cleared[t] = r.rowCount; }
        catch (e) { logger.warn('admin', `reset-usage ${t}: ${e.message}`); }
      }
    }
    try { const pg = require('../planGate'); pg.bustUsage(uid); pg.bustPlan(uid); } catch {}
    logger.info('admin', `usage reset for ${found[0].email}: ${JSON.stringify(cleared)}`);
    res.json({ ok: true, user: found[0], cleared });
  } catch (e) { logger.warn('admin', `reset-usage: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/users — list users + plan (to find ids for plan-set) ───────
router.get('/users', async (req, res) => {
  try {
    const rows = await q(
      `SELECT id, email, name, plan, created_at FROM users ORDER BY created_at DESC LIMIT 200`);
    res.json({ users: rows });
  } catch (e) { logger.warn('admin', `users: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── Newcomers: who signed up, and what they have DONE ────────────────────────
// Activity only, never content: counts, features, timing. No message,
// dictation, note or meeting text is selected by either endpoint below, and
// nothing from Google. The admin page (website, unlisted path) renders these.
// (Conversation text has its own two endpoints further down, audited.)
// An "action" is one usage_transactions row: command, quickdot, dictation,
// meeting, meeting-keep. Dictations on the local fast path skip the
// transaction and are counted from dictation_pairs instead.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── GET /api/admin/newcomers?days=30 — signups in the window, with activity ──
router.get('/newcomers', async (req, res) => {
  try {
    const d = days(req);
    const rows = await q(
      `SELECT u.id, u.email, u.name, u.plan, u.subscription_status,
              u.created_at, u.onboarded_at,
              u.about_role, u.about_role_other, u.about_use_cases,
              u.about_heard_from, u.about_heard_other, u.about_skipped,
              GREATEST(t.last_action, dp.last_dictation)                   AS last_active,
              COALESCE(t.actions, 0)                                      AS actions,
              COALESCE(t.actions_7d, 0)                                   AS actions_7d,
              COALESCE(t.commands, 0)                                     AS commands,
              COALESCE(t.quickdots, 0)                                    AS quickdots,
              COALESCE(dp.dictations, 0)                                  AS dictations,
              (SELECT COUNT(*) FROM meetings m WHERE m.user_id = u.id)     AS meetings,
              (SELECT COUNT(*) FROM conversations c WHERE c.user_id = u.id) AS conversations,
              (SELECT COUNT(*) FROM notes n WHERE n.user_id = u.id)        AS notes,
              EXISTS (SELECT 1 FROM user_integrations i
                       WHERE i.user_id = u.id AND i.provider = 'google' AND i.access_token IS NOT NULL) AS google_connected,
              EXISTS (SELECT 1 FROM connector_grants g
                       WHERE g.user_id = u.id AND g.revoked_at IS NULL)    AS ai_app_connected,
              (SELECT COUNT(DISTINCT t2.created_at::date) FROM usage_transactions t2
                WHERE t2.user_id = u.id)                                   AS active_days
       FROM users u
       LEFT JOIN LATERAL (
         SELECT MAX(created_at) AS last_action, COUNT(*) AS actions,
                COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days') AS actions_7d,
                COUNT(*) FILTER (WHERE kind = 'command')  AS commands,
                COUNT(*) FILTER (WHERE kind = 'quickdot') AS quickdots
         FROM usage_transactions WHERE user_id = u.id
       ) t ON true
       LEFT JOIN LATERAL (
         SELECT MAX(created_at) AS last_dictation, COUNT(*) AS dictations
         FROM dictation_pairs WHERE user_id = u.id
       ) dp ON true
       WHERE u.created_at > NOW() - make_interval(days => $1::int)
       ORDER BY u.created_at DESC
       LIMIT 300`,
      [d]
    );
    const [totals] = await q(
      `SELECT (SELECT COUNT(*) FROM users)                                                   AS total_users,
              (SELECT COUNT(*) FROM users WHERE created_at > NOW() - INTERVAL '7 days')      AS new_7d,
              (SELECT COUNT(DISTINCT user_id) FROM usage_transactions
                WHERE created_at > NOW() - INTERVAL '7 days')                                AS active_7d,
              (SELECT COUNT(DISTINCT user_id) FROM usage_transactions
                WHERE created_at > NOW() - INTERVAL '1 day')                                 AS active_24h`
    );
    res.json({ window_days: d, totals, count: rows.length, rows });
  } catch (e) { logger.warn('admin', `newcomers: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/user/:id/activity — one user's timeline (no content) ──────
router.get('/user/:id/activity', async (req, res) => {
  try {
    const id = req.params.id;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: 'bad user id' });
    const [user] = await q(
      `SELECT id, email, name, plan, subscription_status, created_at, onboarded_at,
              about_role, about_role_other, about_use_cases, about_heard_from, about_heard_other, about_skipped
       FROM users WHERE id = $1`, [id]);
    if (!user) return res.status(404).json({ error: 'user not found' });

    const [actions, dictations, meetings, byDay] = await Promise.all([
      q(`SELECT created_at, kind, endpoint, primary_model AS model, calls, duration_ms,
                ROUND(total_credits::numeric, 2) AS credits
         FROM usage_transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 150`, [id]),
      q(`SELECT created_at, word_count, skipped_llm
         FROM dictation_pairs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 150`, [id]),
      q(`SELECT started_at, duration_seconds
         FROM meetings WHERE user_id = $1 ORDER BY started_at DESC LIMIT 50`, [id]),
      q(`SELECT created_at::date AS day, kind, COUNT(*) AS n
         FROM usage_transactions WHERE user_id = $1 AND created_at > NOW() - INTERVAL '30 days'
         GROUP BY 1, 2 ORDER BY 1 DESC`, [id]),
    ]);
    res.json({ user, actions, dictations, meetings, by_day: byDay });
  } catch (e) { logger.warn('admin', `user activity: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── Conversations: what a user asked and what QuickMind answered ─────────────
// CONTENT, unlike everything above: what the user sent and what QuickMind
// answered. Read-only, one user at a time. The list returns titles and counts;
// message text comes back one conversation at a time, and every conversation
// opened is logged at WARN with the user's email, the same audit line an MFA
// reset gets. Conversations can include Gmail and Calendar content, which
// Google's Limited Use policy restricts human access to; reading them here is
// an operator decision made knowingly (2026-09-30).

const CONV_LIST_MAX = 500;
const CONV_MESSAGES_MAX = 2000;

// ── GET /api/admin/user/:id/conversations?limit=200 — titles, newest first ───
router.get('/user/:id/conversations', async (req, res) => {
  try {
    const id = req.params.id;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: 'bad user id' });
    const limit = Math.min(CONV_LIST_MAX, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const [user] = await q(`SELECT id FROM users WHERE id = $1`, [id]);
    if (!user) return res.status(404).json({ error: 'user not found' });
    const [conversations, [tot], byDay] = await Promise.all([
      // Counted from messages, not conversations.message_count, which the
      // client maintains and can lag.
      q(`SELECT c.id, c.title, c.source, c.created_at, c.updated_at,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS messages
         FROM conversations c
         WHERE c.user_id = $1
         ORDER BY c.updated_at DESC NULLS LAST, c.created_at DESC
         LIMIT $2`, [id, limit]),
      q(`SELECT COUNT(*) AS total, COALESCE(SUM(message_count), 0) AS messages
         FROM conversations WHERE user_id = $1`, [id]),
      q(`SELECT updated_at::date AS day, COUNT(*) AS n
         FROM conversations
         WHERE user_id = $1 AND updated_at > NOW() - INTERVAL '30 days'
         GROUP BY 1 ORDER BY 1 DESC`, [id]),
    ]);
    res.json({
      total: Number(tot.total), messages: Number(tot.messages),
      count: conversations.length, conversations, by_day: byDay,
    });
  } catch (e) { logger.warn('admin', `user conversations: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/user/:id/conversations/:convId — one conversation's text ──
// Scoped to the user in the path: a conversation id belonging to someone else
// answers 404, so the page can never show one user's chat under another's name.
router.get('/user/:id/conversations/:convId', async (req, res) => {
  try {
    const { id, convId } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ error: 'bad user id' });
    if (!convId || convId.length > 200) return res.status(400).json({ error: 'bad conversation id' });
    const [conv] = await q(
      `SELECT c.id, c.title, c.source, c.created_at, c.updated_at, u.email
       FROM conversations c JOIN users u ON u.id = c.user_id
       WHERE c.id = $1 AND c.user_id = $2`, [convId, id]);
    if (!conv) return res.status(404).json({ error: 'conversation not found' });
    const messages = await q(
      `SELECT role, content, position, created_at, context_label
       FROM messages WHERE conversation_id = $1
       ORDER BY position ASC, created_at ASC
       LIMIT ${CONV_MESSAGES_MAX}`, [convId]);
    logger.warn('admin', `CONVERSATION VIEWED by admin: ${conv.email} — ${conv.id} (${messages.length} message(s))`);
    const { email, ...conversation } = conv;
    res.json({ conversation, count: messages.length, truncated: messages.length >= CONV_MESSAGES_MAX, messages });
  } catch (e) { logger.warn('admin', `user conversation: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── About you: the onboarding answers, for analysis ──────────────────────────
// What people do, what they came for, and where they heard of QuickMind
// (server/aboutYou.js). These are answers people chose to give us, not
// content; the free text is only what they typed into "Other" (80 characters).
const { ROLES, USE_CASES, HEARD_FROM } = require('../aboutYou');

// Every choice, in list order, with its count (zeros included, so a choice
// nobody picked still shows up as nobody).
function tally(list, counts) {
  const by = new Map(counts.map((r) => [r.id, Number(r.n)]));
  return list.map((c) => ({ id: c.id, label: c.label, n: by.get(c.id) || 0 }));
}

// ── GET /api/admin/about?days=30 — the breakdown for signups in the window ────
router.get('/about', async (req, res) => {
  try {
    const d = days(req);
    const win = `u.created_at > NOW() - make_interval(days => $1::int)`;
    const [[totals], roles, uses, heard, otherRoles, otherHeard, byRole] = await Promise.all([
      q(`SELECT COUNT(*)                                                        AS signups,
                COUNT(*) FILTER (WHERE about_answered_at IS NOT NULL)           AS asked,
                COUNT(*) FILTER (WHERE about_answered_at IS NOT NULL AND about_skipped = false) AS answered,
                COUNT(*) FILTER (WHERE about_skipped = true)                    AS skipped
         FROM users u WHERE ${win}`, [d]),
      q(`SELECT about_role AS id, COUNT(*) AS n FROM users u
          WHERE ${win} AND about_role IS NOT NULL GROUP BY 1`, [d]),
      q(`SELECT uc AS id, COUNT(*) AS n FROM users u, unnest(u.about_use_cases) AS uc
          WHERE ${win} GROUP BY 1`, [d]),
      q(`SELECT about_heard_from AS id, COUNT(*) AS n FROM users u
          WHERE ${win} AND about_heard_from IS NOT NULL GROUP BY 1`, [d]),
      q(`SELECT about_role_other AS text, COUNT(*) AS n FROM users u
          WHERE ${win} AND about_role_other IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 50`, [d]),
      q(`SELECT about_heard_other AS text, COUNT(*) AS n FROM users u
          WHERE ${win} AND about_heard_other IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 50`, [d]),
      // Who sticks around, by role: of the people in each role, how many did
      // anything in the last 7 days.
      q(`SELECT u.about_role AS id, COUNT(*) AS users,
                COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM usage_transactions t
                  WHERE t.user_id = u.id AND t.created_at > NOW() - INTERVAL '7 days')) AS active_7d
         FROM users u WHERE ${win} AND u.about_role IS NOT NULL GROUP BY 1`, [d]),
    ]);
    const act = new Map(byRole.map((r) => [r.id, r]));
    res.json({
      window_days: d,
      totals,
      roles: tally(ROLES, roles),
      use_cases: tally(USE_CASES, uses),
      heard_from: tally(HEARD_FROM, heard),
      other_roles: otherRoles,
      other_heard: otherHeard,
      active_by_role: ROLES.map((r) => ({
        id: r.id, label: r.label,
        users: Number((act.get(r.id) || {}).users || 0),
        active_7d: Number((act.get(r.id) || {}).active_7d || 0),
      })),
    });
  } catch (e) { logger.warn('admin', `about: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── GET /api/admin/about/responses?days=30&format=csv — one row per person ────
// For a spreadsheet: each signup's answers next to how much they have used it.
router.get('/about/responses', async (req, res) => {
  try {
    const d = days(req);
    const rows = await q(
      `SELECT u.email, u.name, u.plan, u.created_at,
              u.about_role AS role, u.about_role_other AS role_other,
              array_to_string(u.about_use_cases, ';') AS use_cases,
              u.about_heard_from AS heard_from, u.about_heard_other AS heard_other,
              u.about_skipped AS skipped, u.about_answered_at AS answered_at,
              (SELECT COUNT(*) FROM usage_transactions t WHERE t.user_id = u.id) AS actions,
              (SELECT COUNT(*) FROM dictation_pairs p WHERE p.user_id = u.id)    AS dictations
       FROM users u
       WHERE u.created_at > NOW() - make_interval(days => $1::int)
       ORDER BY u.created_at DESC
       LIMIT 5000`, [d]);
    send(req, res, rows, 'quickmind-about-you.csv');
  } catch (e) { logger.warn('admin', `about responses: ${e.message}`); res.status(500).json({ error: e.message }); }
});

// ── Companies: the License Manager (ADR 0037) ────────────────────────────────
// QuickMind staff add a company here (website/site-src/qm-lic-*.html): the one
// name and logo its people see, its seats, the day its license ends, and its
// admins, who are emailed an invitation in the company's name. The key is
// returned whole only when it is made. Behind the same token as every route
// above; a company's own admins manage their people in routes/enterprise.js.
const companies = require('../companies');
const { inviteEmail } = require('../companyEmails');
const { sendMail } = require('../mailer');

function companyError(res, e, where) {
  if (e && e.status && e.code) return res.status(e.status).json({ error: e.message, code: e.code });
  logger.warn('admin', `companies ${where}: ${e && e.message}`);
  return res.status(500).json({ error: e && e.message ? e.message : 'failed' });
}

async function emailCompanyInvite(company, invite) {
  const downloads = company.downloadUrl ? null : await require('../companyDownloads').availableDownloads(company.id).catch(() => null);
  const m = inviteEmail({
    company, to: invite.email, role: invite.role, inviterName: null,
    apiBase: process.env.PUBLIC_API_URL || 'https://api.tryquickmind.com',
    downloads,
  });
  const sent = await sendMail(m);
  if (sent.ok) await companies.markInviteSent(invite.id);
  return sent;
}

// ── Self-hosted servers' licenses (ADR 0047) ─────────────────────────────────
// A license here is what a customer's own server checks in against; pausing
// it is the kill switch. Its key is shown once, at creation or replacement.
const onpremAuthority = require('../licenseAuthority');
function onpremError(res, e, what) {
  if (e && e.status) return res.status(e.status).json({ error: e.message, code: e.code });
  logger.error('admin', `on-prem license ${what} failed: ${e && e.message}`);
  res.status(500).json({ error: 'Something went wrong.', code: 'error' });
}
router.get('/onprem-licenses', async (_req, res) => {
  try { res.json({ rows: await onpremAuthority.list(), signing: !!onpremAuthority.signingKey() }); } catch (e) { onpremError(res, e, 'list'); }
});
router.post('/onprem-licenses', async (req, res) => {
  try {
    const r = await onpremAuthority.create(req.body || {});
    logger.info('admin', `on-prem license created: ${r.license.name} (${r.license.id}), ${r.license.seats} seats`);
    res.status(201).json(r);
  } catch (e) { onpremError(res, e, 'create'); }
});
router.patch('/onprem-licenses/:id', async (req, res) => {
  try {
    const license = await onpremAuthority.update(req.params.id, req.body || {});
    logger.warn('admin', `on-prem license updated: ${license.name} (${license.id}) ${license.status}, ${license.seats} seats`);
    res.json({ license });
  } catch (e) { onpremError(res, e, 'update'); }
});
router.post('/onprem-licenses/:id/key', async (req, res) => {
  try {
    const r = await onpremAuthority.rotateKey(req.params.id);
    logger.warn('admin', `on-prem license key replaced: ${r.license.name} (…${r.license.keyHint})`);
    res.json(r);
  } catch (e) { onpremError(res, e, 'key'); }
});
router.delete('/onprem-licenses/:id', async (req, res) => {
  try {
    await onpremAuthority.remove(req.params.id);
    logger.warn('admin', `on-prem license deleted: ${req.params.id}`);
    res.json({ ok: true });
  } catch (e) { onpremError(res, e, 'delete'); }
});

router.get('/companies', async (_req, res) => {
  try {
    const rows = await companies.listCompanies();
    res.json({ count: rows.length, rows });
  } catch (e) { companyError(res, e, 'list'); }
});

router.post('/companies', async (req, res) => {
  try {
    const b = req.body || {};
    const adminEmails = Array.isArray(b.adminEmails) ? b.adminEmails : [];
    if (!adminEmails.length) return res.status(400).json({ error: 'Add at least one admin email.', code: 'bad_email' });
    const { company, licenseKey } = await companies.createCompany(b);
    let invites = [];
    try {
      const r = await companies.createInvites(company.id, adminEmails, 'admin', null);
      for (const inv of r.invited) {
        if (b.sendInvites === false) { invites.push({ email: inv.email, sent: false }); continue; }
        const s = await emailCompanyInvite(company, inv);
        invites.push({ email: inv.email, sent: !!s.ok, error: s.ok ? null : 'Not sent. Use Send again.' });
      }
    } catch (e) {
      // The company exists; say what went wrong with its admins instead of
      // losing the key, which is shown only now.
      invites = adminEmails.map((email) => ({ email, sent: false, error: e.message }));
    }
    logger.info('admin', `company created: ${company.name} (${company.id}), ${company.seats} seats`);
    res.status(201).json({ company, licenseKey, invites });
  } catch (e) { companyError(res, e, 'create'); }
});

router.get('/companies/:id', async (req, res) => {
  try {
    const company = await companies.getCompany(req.params.id);
    if (!company) return res.status(404).json({ error: 'No such company.', code: 'not_found' });
    const [people, aiKey] = await Promise.all([companies.getPeople(company.id), aiKeyView(company.id)]);
    res.json({ company, members: people.members, invites: people.invites, aiKey });
  } catch (e) { companyError(res, e, 'get'); }
});

router.patch('/companies/:id', async (req, res) => {
  try {
    const company = await companies.updateCompany(req.params.id, req.body || {});
    logger.info('admin', `company updated: ${company.name} (${company.id}) ${Object.keys(req.body || {}).filter((k) => k !== 'logo').join(', ')}${req.body && req.body.logo ? ', logo' : ''}`);
    res.json({ company });
  } catch (e) { companyError(res, e, 'update'); }
});

// Delete a company for good, with the accounts of the people staff chose
// (companies.deleteCompany). Body: { confirm: "<the company's name>",
// deleteAccounts: [<user ids of its members>] }. Nothing is undone: the
// License Manager makes staff type the name and lists who goes.
router.delete('/companies/:id', async (req, res) => {
  try {
    const b = req.body || {};
    const r = await companies.deleteCompany(req.params.id, {
      confirmName: b.confirm,
      deleteUserIds: Array.isArray(b.deleteAccounts) ? b.deleteAccounts : [],
    });
    logger.info('admin', `company deleted: ${r.company.name} (${r.company.id}); ${r.deleted.length} account(s) deleted, ${r.kept.length} kept as ordinary accounts${r.refused.length ? `, ${r.refused.length} not deleted (billing)` : ''}`);
    res.json(r);
  } catch (e) { companyError(res, e, 'delete'); }
});

router.post('/companies/:id/key', async (req, res) => {
  try {
    const r = await companies.rotateKey(req.params.id);
    logger.warn('admin', `company license key replaced: ${req.params.id} (…${r.keyHint})`);
    res.json(r);
  } catch (e) { companyError(res, e, 'key'); }
});

router.post('/companies/:id/invites', async (req, res) => {
  try {
    const company = await companies.getCompany(req.params.id);
    if (!company) return res.status(404).json({ error: 'No such company.', code: 'not_found' });
    const r = await companies.createInvites(company.id, (req.body || {}).emails, (req.body || {}).role || 'member', null);
    const invited = [];
    for (const inv of r.invited) {
      const s = await emailCompanyInvite(company, inv);
      invited.push({ email: inv.email, sent: !!s.ok });
    }
    res.json({ invited, skipped: r.skipped });
  } catch (e) { companyError(res, e, 'invites'); }
});

router.post('/companies/:id/invites/:inviteId/resend', async (req, res) => {
  try {
    const company = await companies.getCompany(req.params.id);
    if (!company) return res.status(404).json({ error: 'No such company.', code: 'not_found' });
    const inv = await companies.getOpenInvite(company.id, req.params.inviteId);
    if (!inv) return res.status(404).json({ error: 'No such invitation.', code: 'not_found' });
    const s = await emailCompanyInvite(company, inv);
    if (!s.ok) return res.status(502).json({ error: 'The email did not send. Try again.', code: 'mail_failed' });
    res.json({ ok: true });
  } catch (e) { companyError(res, e, 'resend'); }
});

router.delete('/companies/:id/invites/:inviteId', async (req, res) => {
  try {
    await companies.revokeInvite(req.params.id, req.params.inviteId);
    res.json({ ok: true });
  } catch (e) { companyError(res, e, 'revoke'); }
});

// ── An organization's own AI key (ADR 0037, addendum 2026-11-02) ────────────
// Read-only here. The company's admins set, check and remove it in their app
// (Settings › Organization, routes/enterprise.js): the key is the company's,
// so nobody at QuickMind handles it. Staff see whose AI the company runs on,
// whether the key works, who set it and what it spent this month, which is
// what a support question needs. The key itself never leaves the server.
const companyAiKey = require('../companyAiKey');

function aiKeyView(companyId) {
  return companyAiKey.view(companyId);
}

router.get('/companies/:id/ai-key', async (req, res) => {
  try {
    const company = await companies.getCompany(req.params.id);
    if (!company) return res.status(404).json({ error: 'No such company.', code: 'not_found' });
    res.json({ aiKey: await aiKeyView(company.id) });
  } catch (e) { companyError(res, e, 'ai-key'); }
});

module.exports = router;