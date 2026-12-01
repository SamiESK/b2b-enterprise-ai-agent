'use strict';

/**
 * conversations.js — Express router for conversation CRUD.
 *
 * All routes require the authenticate middleware to be applied at mount time
 * (or individually). The authenticated user is identified via req.user.sub.
 */

const express          = require('express');
const authenticate     = require('../middleware/authenticate');
const {
  getUserId,
  upsertUser,
  fetchConversations,
  saveConversation,
  deleteConversation,
  clearConversations,
  getActiveConversationId,
  setActiveConversationId,
  getConversationMessages,
} = require('../conversationSync');
const { pool } = require('../db');
const { llmAuthFor, runWithLlmAuth } = require('../llmAuth');
const logger = require('../logger');

const router = express.Router();

// All conversation routes require authentication
router.use(authenticate);

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Resolve the internal DB user UUID from the JWT sub.
 * We upsert rather than just look up so that the user row is always present.
 */
async function resolveUserId(req) {
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

// ── GET / — fetch all conversations ──────────────────────────────────────────

router.get('/', async (req, res, next) => {
  try {
    const V = require('../middleware/validate');
    const userId = await resolveUserId(req);
    const limit  = req.query.limit  ? V.int(req.query.limit, 'limit', { min: 1, max: 500 }) : undefined;
    const offset = req.query.offset ? V.int(req.query.offset, 'offset', { min: 0, max: 100000 }) : 0;
    const conversations = await fetchConversations(userId, { limit, offset });
    res.json(conversations);

    // After responding, retroactively generate titles for conversations that still have
    // the old truncated first-message title (ends with "..."). Cap at 3 per request
    // to avoid hammering the AI API when history is first loaded.
    const stale = conversations.filter(c => c.title && c.title.endsWith('...')).slice(0, 3);
    if (stale.length > 0) {
      // On the user's own AI key when they use one (ADR 0022). When that key
      // cannot be used the titles wait; they never move to QuickMind's key.
      llmAuthFor(req.user.sub)
        .then((auth) => auth && runWithLlmAuth(auth, () => _generateStaleTitles(stale)))
        .catch(() => {});
    }
  } catch (err) {
    logger.error('conversations', `GET / error: ${err.message}`);
    next(err);
  }
});

async function _generateStaleTitles(conversations) {
  const { backgroundCompletion } = require('../llmClient');
  const { getConversationMessages } = require('../db/messages');
  for (const conv of conversations) {
    try {
      const messages = conv.messages?.length ? conv.messages : await getConversationMessages(conv.id, 4);
      if (!messages.length) continue;
      const firstUser = messages.find(m => m.role === 'user')?.content || '';
      const firstAI   = messages.find(m => m.role === 'assistant')?.content || '';
      if (!firstUser) continue;
      const raw = await backgroundCompletion(
        'Generate a short conversation title of 5–8 words that captures what was discussed. Return ONLY the title — no quotes, no punctuation, no explanation.',
        `User: ${firstUser.slice(0, 400)}\nAssistant: ${firstAI.slice(0, 400)}`,
        { label: 'title', tier: 'lite', userId: conv.user_id }
      );
      const generated = raw.trim().replace(/^["'`]|["'`]$/g, '').replace(/[.!?]$/, '').trim();
      if (generated.length >= 3 && generated.length <= 100) {
        await pool.query(
          "UPDATE conversations SET title = $1 WHERE id = $2 AND title LIKE '%...'",
          [generated, conv.id]
        );
        logger.info('conversations', `Retitled ${conv.id}: "${generated}"`);
      }
    } catch (e) {
      logger.warn('conversations', `Retitle failed for ${conv.id}: ${e.message}`);
    }
  }
}

// ── POST /bulk — bulk upsert conversations ────────────────────────────────────

router.post('/bulk', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const V = require('../middleware/validate');
    const convs = V.arr(req.body?.conversations, 'conversations', { max: 500 });

    let synced  = 0;
    let failed  = 0;
    const errors = [];

    for (const conv of convs) {
      try {
        await saveConversation(userId, conv);
        synced++;
      } catch (e) {
        failed++;
        errors.push({ id: conv.id, error: e.message });
        logger.error('conversations', `bulk upsert failed for ${conv.id}: ${e.message}`);
      }
    }

    res.json({ synced, failed, errors });
  } catch (err) {
    logger.error('conversations', `POST /bulk error: ${err.message}`);
    next(err);
  }
});

// ── POST / — upsert a single conversation ────────────────────────────────────

router.post('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const V = require('../middleware/validate');
    const conv = V.obj(req.body, 'conversation');
    V.str(conv.id, 'id', { min: 1, max: 128 });

    await saveConversation(userId, conv);
    res.status(201).json({ success: true });
  } catch (err) {
    logger.error('conversations', `POST / error: ${err.message}`);
    next(err);
  }
});

// ── DELETE / — clear all conversations for this user ─────────────────────────

router.delete('/', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    await clearConversations(userId);
    // The files made in those chats go with them (generatedFiles.js).
    await require('../generatedFiles').forget(userId).catch(() => {});
    res.json({ success: true });
  } catch (err) {
    logger.error('conversations', `DELETE / error: ${err.message}`);
    next(err);
  }
});

// ── GET /active — get current active conversation id + messages ───────────────

router.get('/active', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const convId = await getActiveConversationId(userId);
    if (!convId) return res.json({ conversationId: null, messages: [] });
    // Verify ownership: only return messages if the conversation belongs to this user
    const owns = await pool.query(
      'SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2',
      [convId, userId]
    );
    if (!owns.rows.length) return res.json({ conversationId: null, messages: [] });
    const messages = await getConversationMessages(convId);
    res.json({ conversationId: convId, messages });
  } catch (err) {
    logger.error('conversations', `GET /active error: ${err.message}`);
    next(err);
  }
});

// ── POST /active — create a new conversation and set it as active ─────────────

router.post('/active', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const convId = `qm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    // Insert a bare conversation row (no messages yet)
    await pool.query(
      `INSERT INTO conversations (id, user_id, title, source, message_count)
       VALUES ($1, $2, 'New conversation', 'quickmind', 0)
       ON CONFLICT (id) DO NOTHING`,
      [convId, userId]
    );
    await setActiveConversationId(userId, convId);
    res.status(201).json({ conversationId: convId });
  } catch (err) {
    logger.error('conversations', `POST /active error: ${err.message}`);
    next(err);
  }
});

// ── PUT /active — set an existing conversation as active ─────────────────────

router.put('/active', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    const V = require('../middleware/validate');
    const conversationId = V.str(req.body?.conversationId, 'conversationId', { min: 1, max: 128 });
    // Verify the conversation belongs to this user before setting it as active
    const owns = await pool.query(
      'SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2',
      [conversationId, userId]
    );
    if (!owns.rows.length) return res.status(403).json({ error: 'Conversation not found' });
    await setActiveConversationId(userId, conversationId);
    res.json({ success: true });
  } catch (err) {
    logger.error('conversations', `PUT /active error: ${err.message}`);
    next(err);
  }
});

// ── DELETE /active — clear the active conversation ───────────────────────────

router.delete('/active', async (req, res, next) => {
  try {
    const userId = await resolveUserId(req);
    await setActiveConversationId(userId, null);
    res.json({ success: true });
  } catch (err) {
    logger.error('conversations', `DELETE /active error: ${err.message}`);
    next(err);
  }
});

// ── DELETE /:id — delete a single conversation ────────────────────────────────

router.delete('/:id', async (req, res, next) => {
  try {
    const convId = req.params.id;
    if (!convId) {
      return res.status(400).json({ error: 'Missing conversation id' });
    }
    const userId = await resolveUserId(req);
    // Only delete if this conversation belongs to the authenticated user
    await deleteConversation(convId, userId);
    res.json({ success: true });
  } catch (err) {
    logger.error('conversations', `DELETE /:id error: ${err.message}`);
    next(err);
  }
});

module.exports = router;
