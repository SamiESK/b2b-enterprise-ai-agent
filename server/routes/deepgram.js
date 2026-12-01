'use strict';

/**
 * deepgram.js — Mints short-lived Deepgram keys for the desktop client.
 *
 * The desktop streams audio directly to Deepgram over a WebSocket, so it needs a
 * Deepgram credential client-side. Rather than shipping the permanent key inside
 * the app (where anyone could extract it), the client requests an ephemeral key
 * scoped to `usage:write` with a short TTL. Deepgram auto-deletes expired keys.
 *
 * Setup:
 *   DEEPGRAM_PROJECT_ID     — the Deepgram project to mint keys under
 *   DEEPGRAM_MANAGEMENT_KEY — a key with keys:write scope (falls back to
 *                             DEEPGRAM_API_KEY if it has admin/owner scope)
 *   DEEPGRAM_TOKEN_TTL      — ephemeral key lifetime in seconds (default 300)
 */

const express      = require('express');
const https        = require('https');
const authenticate = require('../middleware/authenticate');
const logger       = require('../logger');
const { TRANSCRIBE } = require('../config');

const router = express.Router();
router.use(authenticate);

const TTL_SECONDS = parseInt(process.env.DEEPGRAM_TOKEN_TTL) || 300;

function postJson(hostname, path, headers, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(
      { hostname, path, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          try { resolve({ status: res.statusCode, data: JSON.parse(raw) }); }
          catch { resolve({ status: res.statusCode, data: raw }); }
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// GET /api/deepgram/token — returns { key, expiresAt } for a fresh ephemeral key.
router.get('/token', async (req, res) => {
  const projectId = process.env.DEEPGRAM_PROJECT_ID;
  const mgmtKey   = process.env.DEEPGRAM_MANAGEMENT_KEY || process.env.DEEPGRAM_API_KEY;

  if (!projectId || !mgmtKey) {
    logger.warn('deepgram', 'Token requested but DEEPGRAM_PROJECT_ID / management key not configured');
    return res.status(503).json({ error: 'Deepgram token minting is not configured' });
  }

  // Abuse gate. This key lets the client stream audio we pay for, so it must not
  // mint unconditionally — a user over the daily cost quota gets no fresh key.
  // (One shared cached token serves both dictation and meetings client-side, so
  // per-purpose plan caps stay at their own choke points — /transcribe and
  // /meetings/summarize; this is the backstop on the raw streaming credential.)
  try {
    const { upsertUser } = require('../conversationSync');
    const { checkQuota } = require('../usageMeter');
    const { checkPlanLimit } = require('../planGate');
    const userId = await upsertUser(req.user.sub, req.user.email, req.user.name);
    const q = await checkQuota(userId);
    if (!q.ok) {
      logger.warn('deepgram', `token mint blocked by daily quota for ${userId}`);
      return res.status(429).json({ error: q.reason || 'Daily usage limit reached.' });
    }
    // Plan gate — Free users get a daily dictation cap. The shared ephemeral key
    // funds dictation streaming client-side, so gate the raw credential here too.
    const p = await checkPlanLimit(userId, 'dictation');
    if (!p.ok) {
      logger.warn('deepgram', `token mint blocked by plan gate for ${userId}: ${p.code}`);
      return res.status(429).json({ error: p.reason, code: p.code });
    }
    // Mint rate-limit — this credential lets the client stream billable audio the
    // server never sees, so a rapid re-mint loop is the cheapest way to run up
    // cost. A generous rolling cap blocks that without touching legit long
    // meetings (which re-mint only as the cached key expires). Backstop only —
    // it fails OPEN, since quota/plan above are the fail-CLOSED cost gates.
    const { hit } = require('../rateLimit');
    const rl = await hit('dgmint', userId, { max: TRANSCRIBE.mintMaxPerWindow, windowSeconds: TRANSCRIBE.mintWindowSeconds });
    if (!rl.ok) {
      logger.warn('deepgram', `token mint rate-limited for ${userId} (${rl.count}/${rl.limit} in ${TRANSCRIBE.mintWindowSeconds}s)`);
      return res.status(429).json({ error: 'Too many streaming sessions started — please wait a moment and try again.', code: 'mint_rate_limited' });
    }
  } catch (e) {
    // Fail CLOSED: this endpoint mints a billable streaming credential, so a gate
    // read failure must DENY, not hand out a key against an unverified quota.
    logger.warn('deepgram', `token mint gate failed — denying (fail closed): ${e.message}`);
    return res.status(503).json({ error: 'Usage check unavailable — please try again shortly.' });
  }

  try {
    const result = await postJson(
      'api.deepgram.com',
      `/v1/projects/${projectId}/keys`,
      { Authorization: `Token ${mgmtKey}` },
      {
        comment: 'quickmind-ephemeral',
        scopes: ['usage:write'],
        time_to_live_in_seconds: TTL_SECONDS,
      },
    );

    if (result.status !== 200 && result.status !== 201) {
      logger.warn('deepgram', `Deepgram key creation failed: ${result.status}`);
      return res.status(502).json({ error: 'Failed to mint Deepgram token' });
    }

    const key = result.data?.key;
    if (!key) {
      logger.warn('deepgram', 'Deepgram key creation returned no key');
      return res.status(502).json({ error: 'Failed to mint Deepgram token' });
    }

    return res.json({ key, expiresAt: Date.now() + TTL_SECONDS * 1000 });
  } catch (err) {
    logger.warn('deepgram', `Token minting error: ${err.message}`);
    return res.status(502).json({ error: 'Failed to mint Deepgram token' });
  }
});

module.exports = router;
