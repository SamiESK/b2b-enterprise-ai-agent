'use strict';

const express      = require('express');
const authenticate = require('../middleware/authenticate');
// Memory extraction from imported chats runs on the user's own AI key when
// they have one switched on (ADR 0022).
const { withLlmAuth } = require('../llmAuth');
const { getUserMemories, deleteMemory, updateMemory, clearUserMemories, extractAndSaveMemories, getMemoryGraph } = require('../memory');
const { upsertUser } = require('../conversationSync');
const { pool } = require('../db');
const logger = require('../logger');
const { SERVER, getPlan } = require('../config');
const { getUserPlan } = require('../planGate');

const router = express.Router();
router.use(authenticate);

// Track in-progress imports per user — prevents concurrent background job flooding
const activeImports = new Set();

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

// Debug endpoint removed for security — use direct DB queries for debugging.

// GET /api/memory/graph — 3D node-map data (UMAP positions + similarity links)
router.get('/graph', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const graph = await getMemoryGraph(userId);
    res.json(graph);
  } catch (e) { next(e); }
});

// GET /api/memory — list all memories for current user
router.get('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const memories = await getUserMemories(userId);
    res.json({ memories });
  } catch (e) { next(e); }
});

// DELETE /api/memory — clear all memories
router.delete('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    await clearUserMemories(userId);
    res.json({ success: true });
  } catch (e) { next(e); }
});

// DELETE /api/memory/:id — delete one memory
router.delete('/:id', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const memId = V.id(req.params.id, 'id');
    const userId = await resolveUserId(req);
    await deleteMemory(memId, userId);
    res.json({ success: true });
  } catch (e) { next(e); }
});

// PATCH /api/memory/:id — the person corrects a memory's text by hand (ADR 0028).
// Body { content }. 404 when it is not theirs; 503 when the new text could not
// be embedded (nothing changed then).
router.patch('/:id', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const memId = V.id(req.params.id, 'id');
    const userId = await resolveUserId(req);
    const saved = await updateMemory(memId, userId, (req.body || {}).content);
    if (!saved) return res.status(404).json({ error: 'That memory was not found.', code: 'memory_not_found' });
    res.json({ success: true, memory: saved });
  } catch (e) {
    if (e.status === 400 || e.status === 503) return res.status(e.status).json({ error: e.message, code: e.code });
    next(e);
  }
});

// POST /api/memory/extract-from-import — extract memories from imported conversations
// Runs synchronously and returns detailed per-conversation results for debugging.
router.post('/extract-from-import', withLlmAuth, async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    // Plan gate — importing chat history parses every conversation and runs memory
    // extraction + embeddings on it (the single most token-heavy action in the
    // app), so it's Pro/Max only. Free returns 403 with an upgrade prompt.
    if (!getPlan(await getUserPlan(userId)).chatImport) {
      return res.status(403).json({
        code: 'plan_locked_import',
        error: 'Importing chat history is a Pro feature. Upgrade to Pro or Max to build memory from your past conversations.',
      });
    }
    const { conversations } = req.body || {};
    if (!Array.isArray(conversations)) {
      return res.status(400).json({ error: 'conversations array required' });
    }

    // One import job at a time per user — prevents flooding with concurrent requests
    if (activeImports.has(userId)) {
      return res.status(409).json({ error: 'An import is already running for your account. Please wait for it to finish.' });
    }

    // Cap the number of conversations to avoid hammering the AI API
    const batch = conversations.slice(0, SERVER.importMaxConversations);
    const dropped = conversations.length - batch.length;
    if (dropped > 0) {
      logger.warn('memory', `Import: capped at ${SERVER.importMaxConversations} conversations (dropped ${dropped})`);
    }

    // Respond immediately — processing large imports synchronously will hit the
    // ALB's idle timeout. The actual work runs in the background after the response is sent.
    res.json({
      success: true,
      queued:  batch.length,
      message: `Processing ${batch.length} conversation(s) in the background. Memories will appear shortly.${dropped > 0 ? ` (${dropped} skipped — over limit)` : ''}`,
    });

    // ── Background processing (after response) ─────────────────────────────────
    const {
      extractMemoriesFromConversation,
      extractPreferencesFromConversation,
      extractAndSaveConversationSummary,
      saveMemories,
      saveChunks,
    } = require('../memory');

    activeImports.add(userId);
    ;(async () => {
      let totalMemories = 0;
      let totalErrors   = 0;

      for (const conv of batch) {
        try {
          const msgs = (conv.messages || []).filter(
            m => m.role === 'user' || m.role === 'assistant'
          );

          // Layer 1: save raw chunks (lossless)
          for (const m of msgs) {
            const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
            await saveChunks(userId, 'imported', conv.id, text);
          }

          // Layer 2: extract facts + preferences in parallel
          const [extracted, preferences] = await Promise.all([
            extractMemoriesFromConversation(msgs, { userId }),
            extractPreferencesFromConversation(msgs, userId),
          ]);

          if (extracted.length > 0) {
            await saveMemories(userId, conv.id, extracted, 'fact');
            totalMemories += extracted.length;
          }
          if (preferences.length > 0) {
            await saveMemories(userId, conv.id, preferences, 'preference');
          }

          // Layer 3: generate one narrative summary for the whole conversation
          await extractAndSaveConversationSummary(userId, conv.id, msgs);

          logger.info('memory', `Import: conv "${conv.title?.slice(0, 40)}" → ${extracted.length} facts, ${preferences.length} prefs`);
        } catch (convErr) {
          totalErrors++;
          logger.error('memory', `Import: conv "${conv.id}" failed: ${convErr.message}`);
        }

        // Pace requests to avoid hammering the Haiku API
        if (SERVER.importConvDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, SERVER.importConvDelayMs));
        }
      }

      logger.info('memory', `Import complete: ${totalMemories} memories from ${batch.length} conversations (${totalErrors} errors)`);
    })()
    .catch(err => logger.error('memory', `Import background task crashed: ${err.message}`))
    .finally(() => activeImports.delete(userId));

  } catch (e) { next(e); }
});

module.exports = router;
