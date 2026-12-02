'use strict';

const express      = require('express');
const authenticate = require('../middleware/authenticate');
const { withLlmAuth } = require('../llmAuth');
const { getUserMemories, deleteMemory, updateMemory, clearUserMemories, extractAndSaveMemories, getMemoryGraph } = require('../memory');
const { upsertUser } = require('../conversationSync');
const { pool } = require('../db');
const logger = require('../logger');
const { SERVER, getPlan } = require('../config');
const { getUserPlan } = require('../planGate');

const router = express.Router();
router.use(authenticate);

const activeImports = new Set();

async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}


router.get('/graph', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const graph = await getMemoryGraph(userId);
    res.json(graph);
  } catch (e) { next(e); }
});

router.get('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const memories = await getUserMemories(userId);
    res.json({ memories });
  } catch (e) { next(e); }
});

router.delete('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    await clearUserMemories(userId);
    res.json({ success: true });
  } catch (e) { next(e); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const memId = V.id(req.params.id, 'id');
    const userId = await resolveUserId(req);
    await deleteMemory(memId, userId);
    res.json({ success: true });
  } catch (e) { next(e); }
});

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

router.post('/extract-from-import', withLlmAuth, async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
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

    if (activeImports.has(userId)) {
      return res.status(409).json({ error: 'An import is already running for your account. Please wait for it to finish.' });
    }

    const batch = conversations.slice(0, SERVER.importMaxConversations);
    const dropped = conversations.length - batch.length;
    if (dropped > 0) {
      logger.warn('memory', `Import: capped at ${SERVER.importMaxConversations} conversations (dropped ${dropped})`);
    }

    res.json({
      success: true,
      queued:  batch.length,
      message: `Processing ${batch.length} conversation(s) in the background. Memories will appear shortly.${dropped > 0 ? ` (${dropped} skipped — over limit)` : ''}`,
    });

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

          for (const m of msgs) {
            const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
            await saveChunks(userId, 'imported', conv.id, text);
          }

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

          await extractAndSaveConversationSummary(userId, conv.id, msgs);

          logger.info('memory', `Import: conv "${conv.title?.slice(0, 40)}" → ${extracted.length} facts, ${preferences.length} prefs`);
        } catch (convErr) {
          totalErrors++;
          logger.error('memory', `Import: conv "${conv.id}" failed: ${convErr.message}`);
        }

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
