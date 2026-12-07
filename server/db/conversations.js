'use strict';

const { pool } = require('../db');
const logger   = require('../logger');
const { SERVER } = require('../config');

async function saveConversation(userId, conv) {
  const createdAt = conv.timestamp ? new Date(conv.timestamp) : new Date();
  const msgs = conv.messages || [];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const upsertRes = await client.query(
      `INSERT INTO conversations (id, user_id, title, source, source_text, message_count, last_result, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (id) DO UPDATE
         SET title         = EXCLUDED.title,
             message_count = EXCLUDED.message_count,
             last_result   = EXCLUDED.last_result,
             updated_at    = NOW()
         WHERE conversations.user_id = EXCLUDED.user_id`,
      [
        conv.id, userId, conv.title || 'Untitled', conv.source || 'quickmind',
        (conv.sourceText || '').slice(0, 500) || null,
        conv.messageCount || msgs.length, conv.lastResult || null, createdAt,
      ]
    );
    if (upsertRes.rowCount === 0) {
      throw new Error(`conversation ${conv.id} belongs to another user`);
    }

    if (msgs.length > 0) {
      await client.query('DELETE FROM messages WHERE conversation_id = $1', [conv.id]);
      const values = msgs.map((_, i) => `($${i * 4 + 1}, $${i * 4 + 2}, $${i * 4 + 3}, $${i * 4 + 4})`).join(', ');
      const params = msgs.flatMap((m, i) => [conv.id, m.role, m.content, i]);
      await client.query(
        `INSERT INTO messages (conversation_id, role, content, position) VALUES ${values}`,
        params
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function deleteConversation(convId, userId) {
  await require('../memory').forgetConversation(userId, convId);
  await require('../usageLedger').unlinkUser(userId, { conversationId: convId, db: pool });
  await pool.query(
    'DELETE FROM conversations WHERE id = $1 AND user_id = $2',
    [convId, userId]
  );
}

async function clearConversations(userId, { allData = false } = {}) {
  await require('../memory').forgetAllConversations(userId);
  await require('../usageLedger').unlinkUser(userId, { person: allData === true, db: pool });
  await pool.query('DELETE FROM conversations WHERE user_id = $1', [userId]);
  if (allData === true) await require('../skillProposals').forgetPerson(userId, { db: pool });
}

async function fetchConversations(userId, { limit, offset = 0 } = {}) {
  const pageSize = Math.min(limit || SERVER.conversationPageSize, SERVER.conversationPageMax);

  const convRes = await pool.query(
    `SELECT id, title, source, source_text, message_count, last_result, created_at, updated_at
     FROM conversations
     WHERE user_id = $1
     ORDER BY updated_at DESC
     LIMIT $2 OFFSET $3`,
    [userId, pageSize, offset]
  );

  if (convRes.rows.length === 0) return [];

  const ids = convRes.rows.map(r => r.id);
  const msgRes = await pool.query(
    `SELECT conversation_id, role, content, position, created_at
     FROM messages
     WHERE conversation_id = ANY($1)
     ORDER BY conversation_id, position`,
    [ids]
  );

  const msgMap = {};
  for (const m of msgRes.rows) {
    if (!msgMap[m.conversation_id]) msgMap[m.conversation_id] = [];
    msgMap[m.conversation_id].push({
      role: m.role,
      content: m.content,
      ...(m.created_at ? { ts: m.created_at.toISOString() } : {}),
    });
  }

  return convRes.rows.map(c => ({
    id:               c.id,
    title:            c.title,
    source:           c.source,
    sourceText:       c.source_text,
    messageCount:     c.message_count,
    lastResult:       c.last_result || '',
    timestamp:        c.created_at.toISOString(),
    lastInteractedAt: c.updated_at.toISOString(),
    messages:         msgMap[c.id] || [],
  }));
}

async function syncLocalToCloud(userId, localConversations) {
  let synced = 0;
  for (const conv of localConversations) {
    try {
      await saveConversation(userId, conv);
      synced++;
    } catch (e) {
      logger.error('sync', `Failed to sync conversation ${conv.id}: ${e.message}`);
    }
  }
  logger.info('sync', `Synced ${synced}/${localConversations.length} conversations to cloud`);
}

module.exports = {
  saveConversation,
  deleteConversation,
  clearConversations,
  fetchConversations,
  syncLocalToCloud,
};
