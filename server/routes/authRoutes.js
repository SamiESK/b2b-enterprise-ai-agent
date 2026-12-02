'use strict';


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


router.post('/refresh', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const token = V.str(req.body?.refresh_token, 'refresh_token', { min: 10, max: 4096 });
    const { access_token, refresh_token } = await refreshAccessToken(token);
    res.json({ access_token, id_token: access_token, ...(refresh_token ? { refresh_token } : {}) });
  } catch (err) {
    const expected = err.status === 400 || err.status === 401;
    const line = `POST /refresh: ${err.message}`;
    if (expected) logger.warn('auth', line);
    else logger.error('auth', line);
    res.status(expected ? 401 : 503).json({ error: err.message || 'Token refresh failed' });
  }
});


router.put('/profile', authenticate, async (req, res) => {
  try {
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

router.get('/onboarding', authenticate, async (req, res, next) => {
  try {
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const { rows } = await pool.query('SELECT onboarded_at, about_answered_at FROM users WHERE id = $1', [userId]);
    const onboardedAt = rows[0] && rows[0].onboarded_at ? rows[0].onboarded_at : null;
    res.json({ onboarded: !!onboardedAt, onboardedAt, aboutDone: !!(rows[0] && rows[0].about_answered_at) });
  } catch (err) { next(err); }
});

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


router.put('/avatar', authenticate, async (req, res) => {
  try {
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
