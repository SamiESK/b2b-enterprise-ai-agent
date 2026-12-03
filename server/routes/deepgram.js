'use strict';


const express      = require('express');
const https        = require('https');
const authenticate = require('../middleware/authenticate');
const logger       = require('../logger');
const { TRANSCRIBE } = require('../config');
const { requireFeature } = require('../companyFeatures');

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

router.get('/token', requireFeature('voice'), async (req, res) => {
  const projectId = process.env.DEEPGRAM_PROJECT_ID;
  const mgmtKey   = process.env.DEEPGRAM_MANAGEMENT_KEY || process.env.DEEPGRAM_API_KEY;

  if (!projectId || !mgmtKey) {
    logger.warn('deepgram', 'Token requested but DEEPGRAM_PROJECT_ID / management key not configured');
    return res.status(503).json({ error: 'Deepgram token minting is not configured' });
  }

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
    const p = await checkPlanLimit(userId, 'dictation');
    if (!p.ok) {
      logger.warn('deepgram', `token mint blocked by plan gate for ${userId}: ${p.code}`);
      return res.status(429).json({ error: p.reason, code: p.code });
    }
    const { hit } = require('../rateLimit');
    const rl = await hit('dgmint', userId, { max: TRANSCRIBE.mintMaxPerWindow, windowSeconds: TRANSCRIBE.mintWindowSeconds });
    if (!rl.ok) {
      logger.warn('deepgram', `token mint rate-limited for ${userId} (${rl.count}/${rl.limit} in ${TRANSCRIBE.mintWindowSeconds}s)`);
      return res.status(429).json({ error: 'Too many streaming sessions started — please wait a moment and try again.', code: 'mint_rate_limited' });
    }
  } catch (e) {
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
