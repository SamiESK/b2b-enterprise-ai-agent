'use strict';

/**
 * settings.js — Express router for user settings.
 *
 * GET  / — load settings for the authenticated user
 * PUT  / — save settings for the authenticated user
 */

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const {
  upsertUser,
  saveUserSettings,
  mergeUserData,
  loadUserSettings,
} = require('../conversationSync');

// PATCH merges only the provided keys into the existing JSONB blob.
// Used by the desktop renderer to sync stats/favs/mic without touching app settings.
const logger = require('../logger');

const router = express.Router();

// All settings routes require authentication
router.use(authenticate);

// ── Helpers ───────────────────────────────────────────────────────────────────

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

// ── GET / — load user settings ────────────────────────────────────────────────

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

// ── PUT / — save user settings ────────────────────────────────────────────────

router.put('/', async (req, res, next) => {
  try {
    const userId   = await resolveUserId(req);
    const V = require('../middleware/validate');
    const settings = V.obj(req.body, 'settings', { maxKeys: 50 });
    // Reject oversized JSONB payloads (1MB max)
    if (JSON.stringify(settings).length > 1_000_000) {
      return res.status(400).json({ error: 'Settings payload too large' });
    }

    // Backfill appScope for any rule saved without one. The Styles & Rules tab's
    // Add/Edit form has no scope field at all, so a rule typed or edited there
    // (e.g. "in Slack, always start with X") would otherwise stay unscoped
    // forever and bleed into every app — the same failure the chat-driven
    // RULE_CREATE/UPDATE path already guards against. Reuses the identical
    // deterministic inference (inferRuleAppScope in memory.js), just with no
    // "current app" to prefer: the user is looking at Settings right now, not
    // the app the rule is about, so the rule's own wording is the only signal.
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
    // If writing rules were part of this save, drop the always-on rules cache so the
    // edit applies on the very next command/dictation instead of after the TTL.
    if (Object.prototype.hasOwnProperty.call(settings, 'writingRules')) {
      try { require('../memory').invalidateWritingRules(userId); } catch {}
    }
    res.json({ success: true });
  } catch (err) {
    logger.error('settings', `PUT / error: ${err.message}`);
    next(err);
  }
});

// ── PATCH / — merge partial settings (stats, favs, micDevice) ────────────────

router.patch('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const patch   = req.body;

    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return res.status(400).json({ error: 'Patch must be a JSON object' });
    }

    // Only allow the safe user-data keys — never overwrite app settings via PATCH
    const allowed = ['_stats', '_favs', '_activeConvId'];
    const safe = {};
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) safe[key] = patch[key];
    }
    if (!Object.keys(safe).length) {
      return res.status(400).json({ error: 'No valid keys in patch' });
    }

    // mergeUserData, NOT saveUserSettings: the latter fences on
    // _settingsModifiedAt, which a patch never carries — so once the stored blob
    // had a watermark (every account that has saved a setting) every patch was
    // silently dropped. That broke _stats/_favs sync outright, and it is why
    // "wipe all data" left the dictation history, summaries and insights in the
    // cloud to be restored on the next sign-in. See db/settings.js.
    await mergeUserData(userId, safe);
    res.json({ success: true });
  } catch (err) {
    logger.error('settings', `PATCH / error: ${err.message}`);
    next(err);
  }
});

module.exports = router;
