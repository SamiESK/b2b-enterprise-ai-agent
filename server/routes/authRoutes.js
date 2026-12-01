'use strict';

/**
 * authRoutes.js — Authentication-related API routes.
 *
 * POST /sync    — upsert user from JWT, run migrations, return { userId }
 * POST /login   — proxy email/password login to the auth server
 * POST /signup  — proxy signup to the auth server
 * POST /refresh — exchange refresh_token for new access token
 */

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const V            = require('../middleware/validate');
const { pool }     = require('../db');
const { upsertUser } = require('../conversationSync');
const { signupWithEmail, loginWithEmail, refreshAccessToken, updateUserProfile } = require('../auth');
const { updateAvatar, getAvatarUrl, getUserId } = require('../db/users');
const { client: redisClient } = require('../redis');
const logger = require('../logger');
const { normalizeAbout } = require('../aboutYou');

const router = express.Router();

// ── POST /sync — upsert user and run migrations ───────────────────────────────

router.post('/sync', authenticate, async (req, res, next) => {
  try {
    const { sub, email, name } = req.user;
    const userId = await upsertUser(sub, email, name);
    res.json({ userId });
  } catch (err) {
    logger.error('auth', `POST /sync error: ${err.message}`);
    next(err);
  }
});

// ── POST /login — proxy email/password login to the auth server ───────────────

router.post('/login', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const em = V.email(req.body?.email);
    const pw = V.str(req.body?.password, 'password', { min: 6, max: 256 });
    const tokens = await loginWithEmail(em, pw);
    res.json({ access_token: tokens.access_token, refresh_token: tokens.refresh_token });
  } catch (err) {
    logger.error('auth', `POST /login error: ${err.message}`);
    res.status(401).json({ error: err.message });
  }
});

// ── POST /signup — proxy signup to the auth server ───────────────────────────

router.post('/signup', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const em = V.email(req.body?.email);
    const pw = V.str(req.body?.password, 'password', { min: 6, max: 256 });
    const nm = V.optStr(req.body?.name, 'name', { max: 200 }) || em;
    await signupWithEmail(nm, em, pw);
    res.json({ success: true });
  } catch (err) {
    logger.error('auth', `POST /signup error: ${err.message}`);
    res.status(400).json({ error: err.message });
  }
});

// ── POST /refresh — exchange refresh_token for new access token ───────────────

router.post('/refresh', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const token = V.str(req.body?.refresh_token, 'refresh_token', { min: 10, max: 4096 });
    const { access_token, refresh_token } = await refreshAccessToken(token);
    // The rotated refresh token rides along; a client that keeps the old one
    // is signed out at its next refresh.
    res.json({ access_token, id_token: access_token, ...(refresh_token ? { refresh_token } : {}) });
  } catch (err) {
    // A DEAD REFRESH TOKEN IS NOT A SERVER ERROR. The auth server answering
    // "refresh_token_not_found" is it doing its job: some client is holding a
    // session that no longer exists — one minted by the retired issuer, or left
    // in a browser tab after a sign-out — and it will keep asking on a timer for
    // as long as that tab is open. Logged at ERROR, one stale session produces a
    // steady drip of red that reads like an outage and hides the failures that
    // actually are one. The response is unchanged at 401; only the level moves.
    //
    // AND AN AUTH SERVER THAT DID NOT ANSWER IS NOT A DEAD TOKEN. Only 400/401
    // from it means "this session is over"; the client signs the user out of
    // nothing else (apiClient.js, "Keeping the session alive"). A timeout or a
    // 5xx used to come back 401 too, telling every client that renewed during
    // a GoTrue restart that its session had ended. 503: try again shortly.
    const expected = err.status === 400 || err.status === 401;
    const line = `POST /refresh: ${err.message}`;
    if (expected) logger.warn('auth', line);
    else logger.error('auth', line);
    res.status(expected ? 401 : 503).json({ error: err.message || 'Token refresh failed' });
  }
});

// ── PUT /profile — update user profile (name or password) ───────────────────

router.put('/profile', authenticate, async (req, res) => {
  try {
    // authenticate has already verified the token with the auth server; reuse it.
    const token = req.headers.authorization.slice(7);
    const { name, password } = req.body;
    const updates = {};
    if (name) updates.data = { name };
    if (password) updates.password = password;

    const result = await updateUserProfile(token, updates);
    res.json(result);
  } catch (err) {
    logger.error('auth', `PUT /profile error: ${err.message}`);
    res.status(400).json({ error: err.message || 'Failed to update profile' });
  }
});

// ── GET /onboarding — has THIS ACCOUNT ever completed onboarding? ────────────
// Per-ACCOUNT (not per-machine): a brand-new account returns onboarded:false and
// must run the tour once; any account that finished it before returns true and
// skips straight to the app on any device.
router.get('/onboarding', authenticate, async (req, res, next) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const { rows } = await pool.query('SELECT onboarded_at, about_answered_at FROM users WHERE id = $1', [userId]);
    const onboardedAt = rows[0] && rows[0].onboarded_at ? rows[0].onboarded_at : null;
    // aboutDone: the About you questions were answered or skipped, so a tour
    // resumed after a restart does not ask them again.
    res.json({ onboarded: !!onboardedAt, onboardedAt, aboutDone: !!(rows[0] && rows[0].about_answered_at) });
  } catch (err) { next(err); }
});

// ── POST /onboarding/complete — mark this account onboarded (first time wins) ──
router.post('/onboarding/complete', authenticate, async (req, res, next) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const { rows } = await pool.query(
      'UPDATE users SET onboarded_at = COALESCE(onboarded_at, NOW()) WHERE id = $1 RETURNING onboarded_at',
      [userId]
    );
    res.json({ onboarded: true, onboardedAt: rows[0] ? rows[0].onboarded_at : null });
  } catch (err) { next(err); }
});

// ── POST /onboarding/about — the About you answers (or a skip) ───────────────
// Validated against the one list in aboutYou.js; unknown values are dropped.
// Answering again overwrites (the person can correct themselves); a SKIP never
// overwrites real answers given earlier.
router.post('/onboarding/about', authenticate, async (req, res, next) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const a = normalizeAbout(req.body);
    if (a.skipped) {
      await pool.query(
        `UPDATE users SET about_skipped = COALESCE(about_skipped, true),
                          about_answered_at = COALESCE(about_answered_at, NOW())
          WHERE id = $1`, [userId]);
    } else {
      await pool.query(
        `UPDATE users SET about_role = $2, about_role_other = $3, about_use_cases = $4,
                          about_heard_from = $5, about_heard_other = $6,
                          about_skipped = false, about_answered_at = NOW()
          WHERE id = $1`,
        [userId, a.role, a.roleOther, a.useCases, a.heardFrom, a.heardOther]);
    }
    res.json({ ok: true, skipped: a.skipped });
  } catch (err) { next(err); }
});

// ── PUT /avatar — upload profile photo (base64 data URL stored in DB) ────────

router.put('/avatar', authenticate, async (req, res) => {
  try {
    // Cap at ~700KB to bound a base64 data-URL avatar (~512KB binary) and prevent
    // DB bloat / DoS via an oversized payload.
    const avatar_url = V.str(req.body?.avatar_url, 'avatar_url', { min: 5, max: 700_000 });
    const userId = await getUserId(req.user.sub);
    if (!userId) return res.status(404).json({ error: 'User not found' });
    await updateAvatar(userId, avatar_url);
    logger.info('auth', `PUT /avatar OK — user ${userId} (${Math.round(avatar_url.length / 1024)}KB)`);
    res.json({ ok: true, avatar_url });
  } catch (err) {
    logger.error('auth', `PUT /avatar error: ${err.message}`);
    res.status(400).json({ error: err.message || 'Failed to update avatar' });
  }
});

// ── GET /avatar — fetch profile photo ────────────────────────────────────────

router.get('/avatar', authenticate, async (req, res) => {
  try {
    const userId = await getUserId(req.user.sub);
    if (!userId) return res.status(404).json({ error: 'User not found' });
    const url = await getAvatarUrl(userId);
    logger.info('auth', `GET /avatar — user ${userId} → ${url ? Math.round(url.length / 1024) + 'KB' : 'none'}`);
    res.json({ avatar_url: url });
  } catch (err) {
    logger.error('auth', `GET /avatar error: ${err.message}`);
    res.status(400).json({ error: err.message || 'Failed to get avatar' });
  }
});

// ── DELETE /account — delete the signed-in person's account ────────────────
// The order (billing first, fail closed; then every row; then Redis; then the
// sign-in identity) lives in accountDeletion.js, shared with staff deleting a
// company with its people (routes/admin.js). The sentences here are the
// person's own; a refusal deletes nothing.
const { deleteAccount, AccountDeleteRefused } = require('../accountDeletion');
const SELF_REFUSALS = {
  billing_unavailable: 'Billing is not available right now, so your subscription could not be cancelled and the account was not deleted. Try again later, or email billing@tryquickmind.com.',
  billing_cancel_failed: 'Your subscription could not be cancelled, so the account was not deleted. Try again in a moment, or email billing@tryquickmind.com.',
};

router.delete('/account', authenticate, async (req, res) => {
  try {
    const userId = await getUserId(req.user.sub);
    if (!userId) return res.status(404).json({ error: 'User not found' });

    const { billingCancelled, authIdentityDeleted } = await deleteAccount({ userId, sub: req.user.sub }, { redisClient });

    res.json({
      ok: true,
      dataDeleted: true,
      billingCancelled,
      authIdentityDeleted,
      message: authIdentityDeleted
        ? 'Your account and all associated data have been permanently deleted.'
        : 'All your data has been permanently deleted. Your login identity will be removed shortly.',
    });
  } catch (err) {
    if (err instanceof AccountDeleteRefused) {
      return res.status(err.status).json({ error: SELF_REFUSALS[err.code] || err.message, code: err.code });
    }
    logger.error('auth', `DELETE /account error: ${err.message}`);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

module.exports = router;
