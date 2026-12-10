'use strict';


const CONTROL_BLOCKS = [
  /\[REMINDER\][\s\S]*?\[\/REMINDER\]/g,
  /\[FILE\][\s\S]*?\[\/FILE\]/g,
  /\[IMAGES\][\s\S]*?\[\/IMAGES\]/g,
  /\[NOTE_(CREATE|UPDATE|DELETE)\][\s\S]*?\[\/NOTE_\1\]/g,
  /\[RULE_(SUGGEST|CREATE|UPDATE|DELETE)\][\s\S]*?\[\/RULE_\1\]/g,
  /\[DICT_ADD\][\s\S]*?\[\/DICT_ADD\]/g,
  /\[TASK(_STOP|_UPDATE)?\][\s\S]*?\[\/TASK\1\]/g,
  /^[ \t]*ACTION_JSON:\s*\{[\s\S]*?\}[ \t]*$/gm,
];

function stripControlBlocks(text) {
  if (!text) return '';
  let t = String(text);
  for (const re of CONTROL_BLOCKS) t = t.replace(re, '');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

const CHUNK_SOURCE_MARKER = '[SOURCE_EXCERPT] ';

const EXCERPT_MAX_CHARS = 400;
const MEMORY_MAX_CHARS = 600;

function _shortUrl(u) {
  try {
    const x = new URL(u);
    const path = x.pathname && x.pathname !== '/' ? x.pathname.replace(/\/$/, '') : '';
    return x.hostname.replace(/^www\./, '') + path;
  } catch { return u; }
}

function _clip(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1);
  const at = cut.lastIndexOf(' ');
  return (at > max * 0.6 ? cut.slice(0, at) : cut.slice(0, max)).replace(/[\s,;:]+$/, '') + '…';
}

function tidyExcerpt(raw) {
  let t = String(raw || '');
  let age = '';
  t = t.replace(/^\s*\((noted [^)]*)\)\s*/, (_, a) => { age = a; return ''; });
  let tab = '', app = '';
  t = t.replace(/\[Browser tab — ([^\]]*?)(?: · (https?:\/\/[^\]\s]+))?\]/g, (_, title, url) => {
    if (!tab) tab = url ? `${title.trim()}, ${_shortUrl(url)}` : title.trim();
    return ' ';
  });
  t = t.replace(/\[Focused app: ([^\]]*)\]/g, (_, a) => { if (!app) app = a.split(' — ')[0].trim(); return ' '; });
  t = t.replace(/https?:\/\/[^\s)\]>"']+/g, (u) => _shortUrl(u));
  t = _clip(t.replace(/\s+/g, ' ').trim(), EXCERPT_MAX_CHARS);
  const source = tab ? `browser tab: ${tab}` : app ? `in ${app}` : '';
  const head = [age, source].filter(Boolean).join('; ');
  return head ? `(${head}) ${t}` : t;
}

function memoryResult(stamped) {
  const s = String(stamped || '');
  const excerpt = s.startsWith(CHUNK_SOURCE_MARKER);
  return excerpt
    ? { kind: 'excerpt', text: tidyExcerpt(s.slice(CHUNK_SOURCE_MARKER.length)) }
    : { kind: 'memory', text: _clip(s.replace(/\s+/g, ' ').trim(), MEMORY_MAX_CHARS) };
}

function orderMemoryResults(results) {
  return [...results.filter((r) => r.kind === 'memory'), ...results.filter((r) => r.kind !== 'memory')];
}

function clampLimit(raw, { dflt = 10, max = 50 } = {}) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return dflt;
  return Math.min(n, max);
}

function likePattern(query) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return null;
  return '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
}

const SEARCH_STOP = new Set(('the and for with about from that this these those what which when where who whom how '
  + 'any all some did does have has had was were are is been being can could would should will shall '
  + 'my our your their his her its me you we they them us i note notes meeting meetings').split(' '));

function searchWords(query, { arabic = false } = {}) {
  const T = arabic ? require('./textNormalize') : null;
  const q = (T ? T.normalizeSearch(query || '') : String(query || '').toLowerCase()).slice(0, 200);
  const words = (q.match(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu) || [])
    .map((w) => w.replace(/['’]s$/, ''))
    .filter((w) => !(T && T.ARABIC_STOPWORDS.has(w)))
    .map((w) => (T ? T.stripArabicPrefix(w) : w))
    .filter((w) => w.length >= 3 && !SEARCH_STOP.has(w))
    .map((w) => (w.length <= 4 || (T && T.isArabicWord(w)) ? w
      : /(?:s|x|z|ch|sh)es$/.test(w) ? w.slice(0, -2)
        : /[^s]s$/.test(w) ? w.slice(0, -1) : w));
  return [...new Set(words)].slice(0, 5);
}

function likePatterns(query, { arabic = false } = {}) {
  const words = searchWords(query, { arabic });
  if (!words.length) { const p = likePattern(arabic ? require('./textNormalize').normalizeSearch(query || '') : query); return p ? [p] : []; }
  return words.map((w) => '%' + w.replace(/[\\%_]/g, (c) => '\\' + c) + '%');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s) => typeof s === 'string' && UUID_RE.test(s);

const isConversationId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(s);

const { meetingTitle, cleanSummary } = require('./meetingTitle');

function _arr(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } }
  return [];
}

function _itemText(x) {
  if (x == null) return '';
  if (typeof x === 'string') return x;
  const t = x.text || x.task || x.item || x.decision || x.description || '';
  const who = x.owner || x.assignee || x.who;
  return who ? `${t} (${who})` : String(t);
}

function _nameMap(m) {
  const v = m && m.speaker_names;
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const p = JSON.parse(v); if (p && typeof p === 'object' && !Array.isArray(p)) return p; } catch { } }
  return {};
}

function speakers(m) {
  const names = _nameMap(m);
  const labels = [...new Set(_arr(m && m.transcript_json).map((s) => s && s.speaker).filter(Boolean))];
  const list = labels.length ? labels.map((l) => names[l] || l) : Object.entries(names).map(([l, n]) => n || l);
  return [...new Set(list.filter(Boolean))];
}

function _iso(ts) { try { return new Date(ts).toISOString(); } catch { return null; } }

function meetingListItem(m) {
  const sum = cleanSummary(m.summary);
  return {
    id: m.id,
    title: meetingTitle(m),
    started_at: _iso(m.started_at),
    duration_min: Math.max(0, Math.round((Number(m.duration_seconds) || 0) / 60)),
    app: m.app_context || null,
    participants: speakers(m),
    summary: sum.length > 300 ? sum.slice(0, 297) + '…' : sum,
  };
}

const TRANSCRIPT_MAX_CHARS = 60000;

function _clock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = String(m).padStart(2, '0'), ss = String(r).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

function meetingDocument(m, { transcript = false } = {}) {
  const out = [];
  const item = meetingListItem(m);
  out.push(`# ${item.title}`);
  const meta = [];
  if (item.started_at) meta.push(`Date: ${item.started_at}`);
  meta.push(`Duration: ${item.duration_min} min`);
  if (item.app) meta.push(`App: ${item.app}`);
  if (item.participants.length) meta.push(`Participants: ${item.participants.join(', ')}`);
  out.push(meta.join(' · '));

  const sum = cleanSummary(m.summary);
  if (sum) out.push(`## Summary\n${sum}`);

  const sections = (m.live_notes && Array.isArray(m.live_notes.sections)) ? m.live_notes.sections : [];
  const notes = sections
    .filter((s) => s && s.heading && Array.isArray(s.bullets) && s.bullets.length)
    .map((s) => `### ${s.heading}\n${s.bullets.map((b) => `- ${b}`).join('\n')}`);
  if (notes.length) out.push(`## Notes\n${notes.join('\n\n')}`);

  const decisions = _arr(m.key_decisions).map(_itemText).filter(Boolean);
  if (decisions.length) out.push(`## Decisions\n${decisions.map((d) => `- ${d}`).join('\n')}`);
  const actions = _arr(m.action_items).map(_itemText).filter(Boolean);
  if (actions.length) out.push(`## Action items\n${actions.map((a) => `- ${a}`).join('\n')}`);

  if (transcript) {
    const segs = _arr(m.transcript_json);
    const names = _nameMap(m);
    let text = segs.map((s) => {
      const label = (s && s.speaker) || 'Speaker';
      return `[${_clock(s && s.start)}] ${names[label] || label}: ${(s && s.text) || ''}`;
    }).join('\n');
    let cut = false;
    if (text.length > TRANSCRIPT_MAX_CHARS) { text = text.slice(0, TRANSCRIPT_MAX_CHARS); cut = true; }
    out.push(`## Transcript\n${text || '(no transcript saved)'}${cut ? '\n\n(transcript truncated)' : ''}`);
  }
  return out.join('\n\n');
}

function noteListItem(n) {
  const body = String(n.body || '').replace(/\s+/g, ' ').trim();
  return {
    id: n.id,
    title: n.title || 'Untitled',
    updated_at: _iso(n.updated_at),
    snippet: body.length > 200 ? body.slice(0, 197) + '…' : body,
  };
}

function noteDocument(n) {
  return `# ${n.title || 'Untitled'}\nUpdated: ${_iso(n.updated_at)}\n\n${String(n.body || '').trim()}`;
}

function commandListItem(c) {
  return {
    id: c.id,
    title: c.title || 'Untitled',
    updated_at: _iso(c.updated_at),
    messages: Number(c.message_count) || 0,
    source: c.source || 'quickmind',
  };
}

const COMMAND_MAX_CHARS = 60000;

function commandDocument(c, messages) {
  const lines = [`# ${c.title || 'Untitled'}`, `Updated: ${_iso(c.updated_at)}${c.source && c.source !== 'quickmind' ? ` · Imported from ${c.source}` : ''}`];
  let body = (messages || [])
    .map((msg) => {
      const who = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'QuickMind' : null;
      if (!who) return null;
      const text = stripControlBlocks(msg.content);
      return text ? `**${who}:** ${text}` : null;
    })
    .filter(Boolean)
    .join('\n\n');
  let cut = false;
  if (body.length > COMMAND_MAX_CHARS) { body = body.slice(0, COMMAND_MAX_CHARS); cut = true; }
  lines.push('', body || '(no messages)');
  if (cut) lines.push('', '(conversation truncated)');
  return lines.join('\n');
}

function _date(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function formatToolResult(name, data) {
  const d = data || {};
  switch (name) {
    case 'search_memory': {
      const rows = Array.isArray(d.results) ? d.results : [];
      if (!rows.length) return 'Nothing in QuickMind\u2019s memory matches that.';
      return rows.map((r) => `- ${r.kind === 'excerpt' ? '(from a past conversation or meeting) ' : ''}${r.text}`).join('\n');
    }
    case 'list_meetings': {
      const rows = Array.isArray(d.meetings) ? d.meetings : [];
      if (!rows.length) return 'No meetings found.';
      return rows.map((m) => {
        const meta = [_date(m.started_at), `${m.duration_min} min`, (m.participants || []).join(', ')].filter(Boolean).join(' \u00b7 ');
        return `- **${m.title}** \u2014 ${meta} \u00b7 id: \`${m.id}\`${m.summary ? `\n  ${m.summary}` : ''}`;
      }).join('\n');
    }
    case 'list_notes': {
      const rows = Array.isArray(d.notes) ? d.notes : [];
      if (!rows.length) return 'No notes found.';
      return rows.map((n) => `- **${n.title}** (updated ${_date(n.updated_at)}) \u00b7 id: \`${n.id}\`${n.snippet ? `\n  ${n.snippet}` : ''}`).join('\n');
    }
    case 'list_commands': {
      const rows = Array.isArray(d.commands) ? d.commands : [];
      if (!rows.length) return 'No past commands found.';
      return rows.map((c) => {
        const from = c.source && c.source !== 'quickmind' ? `, imported from ${c.source}` : '';
        return `- **${c.title}** (updated ${_date(c.updated_at)}, ${c.messages} messages${from}) \u00b7 id: \`${c.id}\``;
      }).join('\n');
    }
    case 'get_meeting':
    case 'get_note':
    case 'get_command':
      return String(d.document || '(empty)');
    default:
      return JSON.stringify(d);
  }
}

module.exports = { searchWords, likePatterns,
  formatToolResult,
  CONTROL_BLOCKS, stripControlBlocks, CHUNK_SOURCE_MARKER, memoryResult, tidyExcerpt, orderMemoryResults,
  EXCERPT_MAX_CHARS, MEMORY_MAX_CHARS,
  clampLimit, likePattern, isUuid, isConversationId,
  cleanSummary, meetingTitle, speakers, meetingListItem, meetingDocument,
  noteListItem, noteDocument, commandListItem, commandDocument,
  TRANSCRIPT_MAX_CHARS, COMMAND_MAX_CHARS,
};
