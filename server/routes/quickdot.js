'use strict';

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { pool }     = require('../db');
const { upsertUser } = require('../conversationSync');
const { getUserPlan, checkResourceLimit } = require('../planGate');

const router = express.Router();
router.use(authenticate);

// Polish, Shorten, Explain — and the swap of untouched Prompt Engineer /
// Improve presets for them (server/quickdotDefaults.js).
const { DEFAULT_PROMPTS, planRetirement } = require('../quickdotDefaults');

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

// Seed the built-in presets when the user has NONE of them. Gating on the
// absence of BUILTINS (not total count) is deliberate: a brand-new user gets
// them, AND a user who lost them — e.g. their first server write was a custom
// prompt before any seed ran, which used to return just that one prompt and
// wipe the client-side defaults — gets them back. A user who deleted SOME
// defaults but kept others keeps their choices (builtin count is still > 0).
async function ensureDefaults(userId) {
  const check = await pool.query(
    `SELECT COUNT(*) FROM quickdot_prompts WHERE user_id = $1 AND is_builtin = true`, [userId]
  );
  if (parseInt(check.rows[0].count) === 0) {
    for (const p of DEFAULT_PROMPTS) {
      await pool.query(
        `INSERT INTO quickdot_prompts (id, user_id, name, description, prompt, shortcut, is_builtin, settings, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT DO NOTHING`,
        [p.id, userId, p.name, p.description, p.prompt, p.shortcut, p.is_builtin, JSON.stringify(p.settings), p.position]
      );
    }
  }
}

// Swap a user's UNTOUCHED Prompt Engineer / Improve for Shorten / Explain, in
// the same position and on the same shortcut. Edited or deleted ones are left
// alone (planRetirement). Idempotent: once swapped there is nothing to plan.
async function retireOldDefaults(userId) {
  const { rows } = await pool.query(
    `SELECT id, name, prompt, shortcut, is_builtin, position FROM quickdot_prompts
     WHERE user_id = $1 AND id = ANY($2::text[])`,
    [userId, ['prompt-engineer', 'improve', 'shorten', 'explain']]
  );
  for (const { from, to } of planRetirement(rows)) {
    await pool.query('DELETE FROM quickdot_prompts WHERE user_id = $1 AND id = $2', [userId, from.id]);
    await pool.query(
      `INSERT INTO quickdot_prompts (id, user_id, name, description, prompt, shortcut, is_builtin, settings, position)
       VALUES ($1, $2, $3, $4, $5, $6, true, $7, $8)
       ON CONFLICT DO NOTHING`,
      [to.id, userId, to.name, to.description, to.prompt, from.shortcut, JSON.stringify(to.settings), from.position]
    );
  }
}

// GET /api/quickdot
router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await ensureDefaults(userId);
    await retireOldDefaults(userId);
    const result = await pool.query(
      `SELECT id, name, description, prompt, shortcut, is_builtin, settings, position
       FROM quickdot_prompts WHERE user_id = $1 ORDER BY position ASC, created_at ASC`,
      [userId]
    );
    res.json({ prompts: result.rows.map(r => ({
      id: r.id, name: r.name, description: r.description, prompt: r.prompt,
      shortcut: r.shortcut, isBuiltin: r.is_builtin, settings: r.settings || {},
      position: r.position, kind: (r.settings || {}).kind || 'replace',
    })) });
  } catch (err) {
    console.error('[quickdot] GET error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quickdot  (create or update — upsert by id)
router.post('/', async (req, res) => {
  // Note: isBuiltin is intentionally NOT read from the request — it's a
  // server-controlled flag. Built-in presets are seeded by the app, never by a
  // client, so user-created/updated prompts are always is_builtin = false.
  const { id, name, description, prompt, shortcut, settings, position, kind } = req.body || {};
  const mergedSettings = { ...(settings || {}), ...(kind ? { kind } : {}) };
  if (!id || !name) return res.status(400).json({ error: 'id and name are required' });
  try {
    const userId = await resolveUserId(req);
    // Make sure the built-in presets exist BEFORE adding a custom prompt, so the
    // returned list (which the client overwrites its local cache with) always
    // includes the defaults instead of just the one being saved.
    await ensureDefaults(userId);
    // Plan cap — Free is limited to N user-created prompts. Only NEW ids count
    // (editing an existing custom prompt is an upsert on the same id and stays
    // allowed); built-ins never count. Pro/Max return ok.
    const { rows: exists } = await pool.query(
      'SELECT 1 FROM quickdot_prompts WHERE user_id = $1 AND id = $2', [userId, id]);
    if (exists.length === 0) {
      const { rows: cnt } = await pool.query(
        'SELECT COUNT(*)::int AS n FROM quickdot_prompts WHERE user_id = $1 AND is_builtin = false', [userId]);
      const _cap = checkResourceLimit(await getUserPlan(userId), 'quickdot', cnt[0].n);
      if (!_cap.ok) return res.status(403).json({ error: _cap.reason, code: _cap.code });
    }
    await pool.query(
      `INSERT INTO quickdot_prompts (id, user_id, name, description, prompt, shortcut, is_builtin, settings, position, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       ON CONFLICT (user_id, id) DO UPDATE SET
         name = EXCLUDED.name, description = EXCLUDED.description, prompt = EXCLUDED.prompt,
         shortcut = EXCLUDED.shortcut, settings = EXCLUDED.settings, position = EXCLUDED.position,
         updated_at = NOW()`,
      [id, userId, name, description || '', prompt || '', shortcut || null, false, JSON.stringify(mergedSettings), position ?? 99]
    );
    // Return full list
    const result = await pool.query(
      `SELECT id, name, description, prompt, shortcut, is_builtin, settings, position
       FROM quickdot_prompts WHERE user_id = $1 ORDER BY position ASC, created_at ASC`,
      [userId]
    );
    res.json({ prompts: result.rows.map(r => ({
      id: r.id, name: r.name, description: r.description, prompt: r.prompt,
      shortcut: r.shortcut, isBuiltin: r.is_builtin, settings: r.settings || {},
      position: r.position, kind: (r.settings || {}).kind || 'replace',
    })) });
  } catch (err) {
    console.error('[quickdot] POST error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/quickdot/:id
router.delete('/:id', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query(`DELETE FROM quickdot_prompts WHERE id = $1 AND user_id = $2`, [req.params.id, userId]);
    const result = await pool.query(
      `SELECT id, name, description, prompt, shortcut, is_builtin, settings, position
       FROM quickdot_prompts WHERE user_id = $1 ORDER BY position ASC, created_at ASC`,
      [userId]
    );
    res.json({ prompts: result.rows.map(r => ({
      id: r.id, name: r.name, description: r.description, prompt: r.prompt,
      shortcut: r.shortcut, isBuiltin: r.is_builtin, settings: r.settings || {},
      position: r.position, kind: (r.settings || {}).kind || 'replace',
    })) });
  } catch (err) {
    console.error('[quickdot] DELETE error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/quickdot/reset — restore defaults
router.post('/reset', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query(`DELETE FROM quickdot_prompts WHERE user_id = $1`, [userId]);
    for (const p of DEFAULT_PROMPTS) {
      await pool.query(
        `INSERT INTO quickdot_prompts (id, user_id, name, description, prompt, shortcut, is_builtin, settings, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [p.id, userId, p.name, p.description, p.prompt, p.shortcut, p.is_builtin, JSON.stringify(p.settings), p.position]
      );
    }
    res.json({ prompts: DEFAULT_PROMPTS.map(p => ({ ...p, isBuiltin: p.is_builtin, kind: (p.settings || {}).kind || 'replace' })) });
  } catch (err) {
    console.error('[quickdot] RESET error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
