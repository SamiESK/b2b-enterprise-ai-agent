'use strict';

/**
 * /api/mfa — the parts of two-step verification GoTrue does not do (ADR 0010).
 *
 * GoTrue handles enrol / challenge / verify / unenrol directly with the
 * clients (/auth/v1/factors…). This router adds:
 *
 *   GET    /status          — enrolled?, this session's level, recovery codes left
 *   POST   /recovery-codes  — mint a fresh set (aal2 only); returns plaintext ONCE
 *   DELETE /recovery-codes  — drop them (when the user turns 2FA off)
 *   POST   /recover         — lost the phone: one unused code turns 2FA off by
 *                             unenrolling every factor through GoTrue's admin
 *                             API, so the next refresh yields a usable session
 *
 * Every route runs under authenticate with the aal1 gate LIFTED (that is the
 * point of /recover — the caller cannot be aal2, they lost the second step);
 * the one route that must not run at aal1 checks the level itself.
 */

const express = require('express');
const authenticate = require('../middleware/authenticate');
const { pool } = require('../db');
const { upsertUser } = require('../conversationSync');
const { authUrl, authServiceKey } = require('../authConfig');
const rateLimit = require('../rateLimit');
const logger = require('../logger');
const mfa = require('../mfa');

const router = express.Router();
router.use(authenticate.allowAal1, authenticate);

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

async function recoveryCounts(userId) {
  const r = await pool.query(
    `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE used_at IS NULL)::int AS remaining
       FROM mfa_recovery_codes WHERE user_id = $1`,
    [userId]
  );
  return r.rows[0] || { total: 0, remaining: 0 };
}

router.get('/status', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const recovery = await recoveryCounts(userId);
    res.json({ enrolled: !!req.user.mfa.enrolled, aal: req.user.mfa.aal, recovery });
  } catch (err) {
    logger.warn('mfa', `status failed: ${err.message}`);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// A fresh set replaces the old one entirely — codes are not topped up, so
// "I have 3 left" and "I have 8 new ones" are never both true.
router.post('/recovery-codes', async (req, res) => {
  try {
    if (req.user.mfa.aal !== 'aal2') return res.status(403).json({ error: 'A verified two-step session is required', code: 'aal2_required' });
    const userId = await resolveUserId(req);
    const codes = mfa.generateRecoveryCodes();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
      for (const c of codes) {
        await client.query('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, mfa.hashRecoveryCode(c)]);
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    res.json({ codes });
  } catch (err) {
    logger.warn('mfa', `recovery-codes failed: ${err.message}`);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/recovery-codes', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
    res.json({ ok: true });
  } catch (err) {
    logger.warn('mfa', `recovery-codes delete failed: ${err.message}`);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Lost the phone. The caller holds an aal1 session (password was right) and
 * one of their recovery codes. If the code is unused: burn it, unenrol every
 * factor via the admin API, drop the remaining codes, and forget this token's
 * cached verdict so the very next request is judged afresh. The client then
 * refreshes; the new session has no factor to satisfy and passes.
 *
 * Five tries per quarter hour per user, and the limiter failing is a refusal —
 * this is a credential endpoint, not a backstop.
 */
router.post('/recover', async (req, res) => {
  const V = require('../middleware/validate');
  try {
    const code = V.str(req.body?.code ?? '', 'code', { min: 1, max: 32 });
    const svcKey = authServiceKey();
    const base = authUrl();
    if (!svcKey || !base) {
      logger.error('mfa', 'recover: AUTH_SERVICE_KEY / AUTH_URL not configured — cannot unenrol');
      return res.status(503).json({ error: 'Recovery is not available right now' });
    }
    let limit;
    try { limit = await rateLimit.hit('mfa-recover', req.user.sub, { max: 5, windowSeconds: 900 }); }
    catch { limit = { ok: false }; }
    if (!limit.ok) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });

    const userId = await resolveUserId(req);
    const hash = mfa.hashRecoveryCode(code);
    const hit = hash ? await pool.query(
      `UPDATE mfa_recovery_codes SET used_at = NOW()
        WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL
        RETURNING id`,
      [userId, hash]
    ) : { rows: [] };
    if (!hit.rows.length) return res.status(400).json({ error: 'That recovery code is not valid', code: 'invalid_recovery_code' });

    // Every factor goes: a recovery code means "I cannot use my authenticator",
    // and leaving one enrolled would lock them out again on the next sign-in.
    const headers = { apikey: svcKey, Authorization: `Bearer ${svcKey}` };
    const ur = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(req.user.sub)}`, { headers });
    if (!ur.ok) {
      logger.error('mfa', `recover: admin user lookup failed: ${ur.status}`);
      return res.status(502).json({ error: 'Could not reach the sign-in service' });
    }
    const authUser = await ur.json().catch(() => ({}));
    const factors = Array.isArray(authUser.factors) ? authUser.factors : [];
    let removed = 0;
    for (const f of factors) {
      const dr = await fetch(`${base}/auth/v1/admin/users/${encodeURIComponent(req.user.sub)}/factors/${encodeURIComponent(f.id)}`, { method: 'DELETE', headers });
      if (dr.ok) removed++;
      else logger.warn('mfa', `recover: unenrol ${f.id} failed: ${dr.status}`);
    }
    if (factors.length && !removed) return res.status(502).json({ error: 'Could not turn off two-step verification' });

    await pool.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [userId]);
    try { authenticate.invalidateToken(req.headers['authorization'].slice(7)); } catch {}
    logger.warn('mfa', `recover: user ${req.user.sub} used a recovery code — ${removed} factor(s) unenrolled`);
    res.json({ ok: true, unenrolled: removed });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    logger.warn('mfa', `recover failed: ${err.message}`);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
