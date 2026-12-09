'use strict';

const { pool } = require('../db');

async function getConversationMessages(convId, limit = 200, { latest = false } = {}) {
  const res = await pool.query(
    latest
      ? `SELECT * FROM (
           SELECT role, content, data_lookup, context_label, context_icon, images, sources, pictures, created_at, position FROM messages
           WHERE conversation_id = $1
           ORDER BY position DESC
           LIMIT $2
         ) recent ORDER BY position ASC`
      : `SELECT role, content, data_lookup, context_label, context_icon, images, sources, pictures, created_at FROM messages
         WHERE conversation_id = $1
         ORDER BY position ASC
         LIMIT $2`,
    [convId, limit]
  );
  return res.rows.map(r => {
    let ctxChips = null;
    let ctxLabel = r.context_label || null;
    if (ctxLabel && ctxLabel.startsWith('[')) {
      try {
        const parsed = JSON.parse(ctxLabel);
        if (Array.isArray(parsed) && parsed.length) { ctxChips = parsed; ctxLabel = null; }
      } catch { }
    }
    return {
      role: r.role,
      content: r.content,
      ...(ctxChips ? { ctxChips } : {}),
      ...(ctxLabel ? { ctxLabel } : {}),
      ...(r.context_icon ? { ctxIcon: r.context_icon } : {}),
      ...(Array.isArray(r.images) && r.images.length ? { images: r.images } : {}),
      ...(Array.isArray(r.sources) && r.sources.length ? { sources: r.sources } : {}),
      ...(Array.isArray(r.pictures) && r.pictures.length ? { pictures: r.pictures } : {}),
      ...(r.data_lookup ? { dataLookup: true } : {}),
      ...(r.created_at ? { ts: r.created_at.toISOString() } : {}),
    };
  });
}

async function appendExchange(convId, userId, userMsg, assistantMsg, contextLabel = null, contextIcon = null, assistantImages = null, assistantSources = null) {
  const title = typeof userMsg === 'string' && userMsg.length > 60
    ? userMsg.slice(0, 57) + '...'
    : (typeof userMsg === 'string' ? userMsg : 'Conversation');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const posRes = await client.query(
      `SELECT COALESCE(MAX(position), -1) AS max_pos, COUNT(*) AS msg_count
       FROM messages WHERE conversation_id = $1`,
      [convId]
    );
    const nextPos  = Number(posRes.rows[0].max_pos) + 1;
    const newCount = Number(posRes.rows[0].msg_count) + 2;

    await client.query(
      `INSERT INTO conversations (id, user_id, title, source, message_count, last_result, updated_at)
       VALUES ($1, $2, $3, 'quickmind', $4, $5, NOW())
       ON CONFLICT (id) DO UPDATE
         SET message_count = $4,
             last_result   = $5,
             updated_at    = NOW()`,
      [convId, userId, title, newCount, assistantMsg.slice(0, 1000)]
    );

    await client.query(
      `INSERT INTO messages (conversation_id, role, content, position, context_label, context_icon, images, sources) VALUES
       ($1, 'user',      $2, $3, $6,   $7,   NULL,     NULL),
       ($1, 'assistant', $4, $5, NULL, NULL, $8::jsonb, $9::jsonb)`,
      [convId, userMsg, nextPos, assistantMsg, nextPos + 1, contextLabel || null, contextIcon || null,
       (assistantImages && assistantImages.length) ? JSON.stringify(assistantImages) : null,
       (assistantSources && assistantSources.length) ? JSON.stringify(assistantSources) : null]
    );

    await client.query('COMMIT');
    return newCount;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function appendToLastAnswer(convId, userId, text, { expectTail = '' } = {}) {
  if (!convId || !userId || typeof text !== 'string' || !text) return false;
  const tail = String(expectTail || '').replace(/\s+$/, '').slice(-120);
  const res = await pool.query(
    `UPDATE messages m SET content = m.content || $3
       FROM (SELECT m2.id FROM messages m2 JOIN conversations c ON c.id = m2.conversation_id
              WHERE m2.conversation_id = $1 AND c.user_id = $2 AND m2.role = 'assistant'
              ORDER BY m2.position DESC LIMIT 1) last
      WHERE m.id = last.id
        AND ($4 = '' OR right(regexp_replace(m.content, '\\s+$', ''), length($4)) = $4)
      RETURNING m.id`,
    [convId, userId, text, tail]
  );
  if (!res.rows.length) return false;
  await pool.query('UPDATE conversations SET updated_at = NOW() WHERE id = $1 AND user_id = $2', [convId, userId]);
  return true;
}

async function appendAssistant(convId, userId, text, { sources = null, dataLookup = false } = {}) {
  if (!convId || !userId || typeof text !== 'string' || !text) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const conv = await client.query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2 FOR UPDATE', [convId, userId]);
    if (!conv.rows.length) { await client.query('ROLLBACK'); return null; }
    const posRes = await client.query('SELECT COALESCE(MAX(position), -1) AS max_pos FROM messages WHERE conversation_id = $1', [convId]);
    const pos = Number(posRes.rows[0].max_pos) + 1;
    await client.query(
      `INSERT INTO messages (conversation_id, role, content, position, sources, data_lookup) VALUES ($1, 'assistant', $2, $3, $4::jsonb, $5)`,
      [convId, text, pos, (sources && sources.length) ? JSON.stringify(sources) : null, dataLookup ? true : null]);
    await client.query(
      `UPDATE conversations SET message_count = COALESCE(message_count, 0) + 1, last_result = $3, updated_at = NOW() WHERE id = $1 AND user_id = $2`,
      [convId, userId, text.slice(0, 1000)]);
    await client.query('COMMIT');
    return pos;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function markLastAnswerDataLookup(convId, userId) {
  if (!convId || !userId) return false;
  const res = await pool.query(
    `UPDATE messages m SET data_lookup = true
       FROM (SELECT m2.id FROM messages m2 JOIN conversations c ON c.id = m2.conversation_id
              WHERE m2.conversation_id = $1 AND c.user_id = $2 AND m2.role = 'assistant'
              ORDER BY m2.position DESC LIMIT 1) last
      WHERE m.id = last.id
      RETURNING m.id`,
    [convId, userId]
  );
  return res.rows.length > 0;
}

async function setLastAnswerPictures(convId, userId, pictures) {
  const list = require('../answerPictures').forHistory(pictures);
  if (!convId || !userId || !list.length) return false;
  const res = await pool.query(
    `UPDATE messages m SET pictures = $3::jsonb
       FROM (SELECT m2.id FROM messages m2 JOIN conversations c ON c.id = m2.conversation_id
              WHERE m2.conversation_id = $1 AND c.user_id = $2 AND m2.role = 'assistant'
              ORDER BY m2.position DESC LIMIT 1) last
      WHERE m.id = last.id
      RETURNING m.id`,
    [convId, userId, JSON.stringify(list)]
  );
  return res.rows.length > 0;
}

module.exports = { getConversationMessages, appendExchange, appendToLastAnswer, appendAssistant, markLastAnswerDataLookup, setLastAnswerPictures };
