'use strict';

const { pool } = require('../db');

/**
 * Fetch a conversation's messages in order: its first `limit`, or with
 * `latest` its LAST `limit` (still oldest first). What the AI reads of a chat
 * (the phone's follow-ups, a Continue from the saved thread) takes `latest`:
 * the first 200 of a long chat are not its recent exchanges (2026-11-09).
 */
async function getConversationMessages(convId, limit = 200, { latest = false } = {}) {
  const res = await pool.query(
    latest
      ? `SELECT * FROM (
           SELECT role, content, context_label, context_icon, images, sources, created_at, position FROM messages
           WHERE conversation_id = $1
           ORDER BY position DESC
           LIMIT $2
         ) recent ORDER BY position ASC`
      : `SELECT role, content, context_label, context_icon, images, sources, created_at FROM messages
         WHERE conversation_id = $1
         ORDER BY position ASC
         LIMIT $2`,
    [convId, limit]
  );
  return res.rows.map(r => {
    // context_label holds either a plain label (legacy single chip) or a JSON
    // array of chips [{label, icon?, title?}] — see routes/ai.js.
    let ctxChips = null;
    let ctxLabel = r.context_label || null;
    if (ctxLabel && ctxLabel.startsWith('[')) {
      try {
        const parsed = JSON.parse(ctxLabel);
        if (Array.isArray(parsed) && parsed.length) { ctxChips = parsed; ctxLabel = null; }
      } catch { /* treat as plain label */ }
    }
    return {
      role: r.role,
      content: r.content,
      ...(ctxChips ? { ctxChips } : {}),
      ...(ctxLabel ? { ctxLabel } : {}),
      ...(r.context_icon ? { ctxIcon: r.context_icon } : {}),
      ...(Array.isArray(r.images) && r.images.length ? { images: r.images } : {}),
      ...(Array.isArray(r.sources) && r.sources.length ? { sources: r.sources } : {}),
      // WHEN the message was sent. The column has always been populated
      // (created_at TIMESTAMPTZ DEFAULT NOW()) and was simply never SELECTed, so
      // it never reached a renderer: the strip's timestamp is generated with
      // `new Date()` at the moment a reply finishes streaming, and on the next
      // launch there was nothing to rebuild it from. Every restored message came
      // back with an empty timestamp — the data was there the whole time.
      ...(r.created_at ? { ts: r.created_at.toISOString() } : {}),
    };
  });
}

/**
 * Append one user + assistant exchange to a conversation.
 * Creates the conversation row if it doesn't exist yet.
 * `contextLabel` (optional) names what context rode with the user message —
 * stored on the user row so renderers can show a chip instead of raw context.
 * Returns the new total message count.
 */
async function appendExchange(convId, userId, userMsg, assistantMsg, contextLabel = null, contextIcon = null, assistantImages = null, assistantSources = null) {
  const title = typeof userMsg === 'string' && userMsg.length > 60
    ? userMsg.slice(0, 57) + '...'
    : (typeof userMsg === 'string' ? userMsg : 'Conversation');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Determine next position inside the transaction for consistency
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

/**
 * Add the rest of an answer to the conversation's last answer: an answer that
 * reached its length limit, continued on request (answerContinue.js), is one
 * answer in the saved conversation as it is on screen.
 *
 * Only the owner's conversation. With `expectTail` (the end of the client's
 * copy of the answer), only when the saved answer ends that way: a Continue
 * clicked before the first half was saved must not land on the answer before
 * it. Returns true when the text was added.
 */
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

module.exports = { getConversationMessages, appendExchange, appendToLastAnswer };
