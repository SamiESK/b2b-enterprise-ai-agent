'use strict';


const { pool } = require('./db');
const F = require('./aiAppsFormat');

async function searchMemory(userId, { query, limit, arabic = false } = {}) {
  const q = String(query || '').trim().slice(0, 500);
  if (!q) { const e = new Error('query is required'); e.statusCode = 400; throw e; }
  const { retrieveRelevantMemories } = require('./memory');
  const rows = await retrieveRelevantMemories(userId, q, F.clampLimit(limit, { dflt: 12, max: 30 }), null, { arabic: arabic === true });
  return { results: F.orderMemoryResults(rows.map(F.memoryResult)) };
}

async function _wordSearch({ select, from, fields, userId, query, extra = [], order, limit, arabicCol = null }) {
  const pats = F.likePatterns(query, { arabic: !!arabicCol });
  if (arabicCol) fields = [arabicCol];
  const run = async (join) => {
    const params = [userId];
    let where = 'user_id = $1';
    if (pats.length) {
      const conds = pats.map((p) => {
        params.push(p);
        const i = params.length;
        return `(${fields.map((f) => `${f} ILIKE $${i} ESCAPE '\\'`).join(' OR ')})`;
      });
      where += ` AND (${conds.join(join)})`;
    }
    for (const x of extra) { params.push(x.value); where += ` AND ${x.sql.replace('$?', `$${params.length}`)}`; }
    params.push(limit);
    const { rows } = await pool.query(`SELECT ${select} FROM ${from} WHERE ${where} ORDER BY ${order} LIMIT $${params.length}`, params);
    return rows;
  };
  const rows = await run(' AND ');
  return (rows.length || pats.length < 2) ? rows : run(' OR ');
}

async function listMeetings(userId, { query, since, limit } = {}) {
  const s = since ? new Date(String(since)) : null;
  const rows = await _wordSearch({
    select: 'id, started_at, duration_seconds, app_context, summary, speaker_names, topics_discussed',
    from: 'meetings',
    fields: ['summary', 'app_context', 'live_notes::text', 'key_decisions::text', 'action_items::text',
      'topics_discussed::text', 'speaker_names::text', 'transcript_json::text'],
    userId, query,
    extra: s && !isNaN(s) ? [{ sql: 'started_at >= $?', value: s.toISOString() }] : [],
    order: 'started_at DESC',
    limit: F.clampLimit(limit, { dflt: 10, max: 50 }),
  });
  return { meetings: rows.map(F.meetingListItem) };
}

async function getMeeting(userId, id, { transcript = false } = {}) {
  if (!F.isUuid(id)) return null;
  const { rows } = await pool.query('SELECT * FROM meetings WHERE id = $1 AND user_id = $2', [id, userId]);
  if (!rows.length) return null;
  return { id: rows[0].id, document: F.meetingDocument(rows[0], { transcript: !!transcript }) };
}

async function listNotes(userId, { query, limit, arabic = false } = {}) {
  const rows = await _wordSearch({
    select: 'id, title, body, updated_at', from: 'notes', fields: ['title', 'body'],
    arabicCol: arabic === true ? require('./textNormalize').SEARCH_EXPR.notes : null,
    userId, query, order: 'updated_at DESC', limit: F.clampLimit(limit, { dflt: 15, max: 50 }),
  });
  return { notes: rows.map(F.noteListItem) };
}

async function getNote(userId, id) {
  if (!F.isUuid(id)) return null;
  const { rows } = await pool.query('SELECT id, title, body, updated_at FROM notes WHERE id = $1 AND user_id = $2', [id, userId]);
  if (!rows.length) return null;
  return { id: rows[0].id, document: F.noteDocument(rows[0]) };
}

async function listCommands(userId, { query, limit } = {}) {
  const params = [userId];
  let where = 'c.user_id = $1';
  const like = F.likePattern(query);
  if (like) {
    params.push(like);
    where += ` AND (c.title ILIKE $2 ESCAPE '\\' OR EXISTS (
                 SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content ILIKE $2 ESCAPE '\\'))`;
  }
  params.push(F.clampLimit(limit, { dflt: 15, max: 50 }));
  const { rows } = await pool.query(
    `SELECT c.id, c.title, c.updated_at, c.message_count, c.source
     FROM conversations c WHERE ${where}
     ORDER BY c.updated_at DESC LIMIT $${params.length}`,
    params
  );
  return { commands: rows.map(F.commandListItem) };
}

async function getCommand(userId, id) {
  if (!F.isConversationId(id)) return null;
  const conv = await pool.query(
    'SELECT id, title, updated_at, source FROM conversations WHERE id = $1 AND user_id = $2',
    [id, userId]
  );
  if (!conv.rows.length) return null;
  const msgs = await pool.query(
    'SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY position ASC, created_at ASC LIMIT 400',
    [id]
  );
  return { id: conv.rows[0].id, document: F.commandDocument(conv.rows[0], msgs.rows) };
}

const TOOL_CATEGORY = Object.freeze({
  search_memory: 'memory',
  list_meetings: 'meetings', get_meeting: 'meetings',
  list_notes: 'notes', get_note: 'notes',
  list_commands: 'commands', get_command: 'commands',
});

const CATEGORY_LABEL = { memory: 'Memory', meetings: 'Meeting notes', notes: 'Notes', commands: 'Commands' };

const NOT_FOUND = {
  get_meeting: 'Meeting not found — the id may be wrong, or it was deleted.',
  get_note: 'Note not found — the id may be wrong, or it was deleted.',
  get_command: 'Conversation not found — the id may be wrong, or it was deleted.',
};

async function runTool(userId, name, args, { categories }) {
  const cat = TOOL_CATEGORY[name];
  if (!cat) return { text: `Unknown tool: ${name}`, isError: true };
  if (!Array.isArray(categories) || !categories.includes(cat)) {
    return { text: `The user did not share ${CATEGORY_LABEL[cat]} with this app. They can change it by reconnecting QuickMind.`, isError: true };
  }
  const a = args && typeof args === 'object' ? args : {};
  let data;
  switch (name) {
    case 'search_memory': data = await searchMemory(userId, { query: a.query, limit: a.limit }); break;
    case 'list_meetings': data = await listMeetings(userId, { query: a.query, since: a.since, limit: a.limit }); break;
    case 'get_meeting':   data = await getMeeting(userId, String(a.id || ''), { transcript: !!a.include_transcript }); break;
    case 'list_notes':    data = await listNotes(userId, { query: a.query, limit: a.limit }); break;
    case 'get_note':      data = await getNote(userId, String(a.id || '')); break;
    case 'list_commands': data = await listCommands(userId, { query: a.query, limit: a.limit }); break;
    case 'get_command':   data = await getCommand(userId, String(a.id || '')); break;
    default: return { text: `Unknown tool: ${name}`, isError: true };
  }
  if (data === null) return { text: NOT_FOUND[name] || 'Not found.', isError: true };
  return { text: F.formatToolResult(name, data) };
}

module.exports = {
  searchMemory, listMeetings, getMeeting, listNotes, getNote, listCommands, getCommand,
  runTool, TOOL_CATEGORY,
};
