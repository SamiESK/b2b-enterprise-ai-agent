'use strict';


const express      = require('express');
const authenticate = require('../middleware/authenticate');
const {
  upsertUser,
  saveUserSettings,
  mergeUserData,
  loadUserSettings,
} = require('../conversationSync');

const logger = require('../logger');

const router = express.Router();

router.use(authenticate);

// ── Helpers ───────────────────────────────────────────────────────────────────

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}


router.get('/', async (req, res, next) => {
  try {
    const userId   = await resolveUserId(req);
    const settings = await loadUserSettings(userId);
    res.json({ settings });
  } catch (err) {
    logger.error('settings', `GET / error: ${err.message}`);
    next(err);
  }
});


router.put('/', async (req, res, next) => {
  try {
    const userId   = await resolveUserId(req);
    const V = require('../middleware/validate');
    const settings = V.obj(req.body, 'settings', { maxKeys: 50 });
    if (JSON.stringify(settings).length > 1_000_000) {
      return res.status(400).json({ error: 'Settings payload too large' });
    }

    if (Object.prototype.hasOwnProperty.call(settings, 'writingRules') && Array.isArray(settings.writingRules)) {
      try {
        const { inferRuleAppScope } = require('../memory');
        settings.writingRules = settings.writingRules.map(r => {
          if (!r || typeof r !== 'object' || r.appScope) return r;
          const scope = inferRuleAppScope(`${r.name || ''} ${r.instructions || ''}`, null);
          return scope ? { ...r, appScope: scope } : r;
        });
      } catch (e) { logger.warn('settings', `appScope backfill failed: ${e.message}`); }
    }

    await saveUserSettings(userId, settings);
    if (Object.prototype.hasOwnProperty.call(settings, 'writingRules')) {
      try { require('../memory').invalidateWritingRules(userId); } catch {}
    }
    res.json({ success: true });
  } catch (err) {
    logger.error('settings', `PUT / error: ${err.message}`);
    next(err);
  }
});


router.patch('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const patch   = req.body;

    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return res.status(400).json({ error: 'Patch must be a JSON object' });
    }

    const allowed = ['_stats', '_favs', '_activeConvId'];
    const safe = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) safe[key] = patch[key];
    }
    if (!Object.keys(safe).length) {
      return res.status(400).json({ error: 'No valid keys in patch' });
    }

    await mergeUserData(userId, safe);
    res.json({ success: true });
  } catch (err) {
    logger.error('settings', `PATCH / error: ${err.message}`);
    next(err);
  }
});

module.exports = router;
