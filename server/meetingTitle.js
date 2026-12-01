'use strict';

/**
 * meetingTitle — the name a meeting is listed under, everywhere: the desktop
 * and mobile Meetings screens (sent as `title` by /api/meetings) and the
 * connector's list_meetings (aiAppsFormat).
 *
 * Meetings have no title column; the notes model writes a summary. The title
 * used to be that summary's first eight words, which reads as a sentence cut
 * off mid-thought — "This meeting, presented as an episode, discusses the" —
 * because summaries open by announcing themselves. So:
 *
 *   1. the summary's first clause with the "This meeting discussed …" opener
 *      removed, when that fits whole;
 *   2. else the first topic the notes model listed (a short label by design);
 *   3. else that clause, shortened at a word boundary;
 *   4. else the app the meeting ran in.
 *
 * Pure. One copy — the clients read `title` and keep their old code only as
 * the fallback for a server that predates it.
 */

const MAX = 60;

/** Summaries sometimes arrive as the model's raw JSON or with a label. */
function cleanSummary(s) {
  let t = String(s || '').trim();
  if (t.startsWith('{') && t.includes('"summary"')) {
    try { const p = JSON.parse(t); if (p && typeof p.summary === 'string') return p.summary.trim(); } catch { /* fall through */ }
    const m = t.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) return m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim();
  }
  return t.replace(/^\s*(#+\s*)?summary\s*:?\s*/i, '').trim();
}

// "This meeting, presented as an episode, primarily discusses …",
// "In this call the team reviewed …", "The conversation focused on …"
const OPENER = new RegExp(
  '^(?:in\\s+)?(?:this|the)\\s+(?:meeting|call|conversation|discussion|session|episode|recording|podcast|talk|interview)\\b'
  + '(?:\\s*,[^,]{0,80},)?'                                   // ", presented as an episode,"
  + '(?:\\s+(?:the\\s+)?(?:team|group|participants|speakers?))?'
  + '\\s+(?:primarily\\s+|mainly\\s+|mostly\\s+|largely\\s+|briefly\\s+|chiefly\\s+)?'
  + '(?:was\\s+about|is\\s+about|was\\s+focused\\s+on|focused\\s+on|focuses\\s+on|centered\\s+on|centred\\s+on|revolved\\s+around|'
  + 'discussed|discusses|covered|covers|explored|explores|reviewed|reviews|examined|examines|addressed|addresses|'
  + 'dealt\\s+with|deals\\s+with|talked\\s+about|talks\\s+about)\\s+',
  'i'
);

// "Discussed pricing tiers, …" — the same opener with the subject left off.
const BARE_VERB = /^(?:we\s+|they\s+)?(?:discussed|covered|reviewed|explored|examined|addressed|talked\s+about|went\s+over)\s+/i;

const TRAILING_FILLER = /\s+(?:of|in|on|at|to|for|from|with|by|and|or|the|a|an|both|its|their|his|her|as|about)$/i;

function _cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

/** The summary's opening clause, opener and leading article removed. */
function _clause(summary) {
  const first = cleanSummary(summary).split(/(?<=[.!?])\s|\n/)[0] || '';
  let t = first.replace(/[.!?]+$/, '').trim().replace(OPENER, '').replace(BARE_VERB, '');
  t = t.split(/\s*[:;(]\s*|\s+[—–-]\s+/)[0].trim();          // up to the first colon / dash / aside
  t = t.replace(/^(?:the|a|an)\s+/i, '');
  return _cap(t);
}

function _shorten(s) {
  if (s.length <= MAX) return s;
  let cut = s.slice(0, MAX + 1);
  cut = cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : MAX).replace(/[,\s]+$/, '');
  while (TRAILING_FILLER.test(cut)) cut = cut.replace(TRAILING_FILLER, '');
  return cut + '…';
}

function _topics(v) {
  let a = v;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = []; } }
  if (!Array.isArray(a)) return [];
  return a.map((x) => (typeof x === 'string' ? x : (x && (x.topic || x.title || x.text)) || '')).map((s) => String(s).trim());
}

function meetingTitle(m) {
  const app = (m && m.app_context) || 'Meeting';
  const clause = _clause(m && m.summary);
  if (clause && clause.length <= MAX) return clause;
  const topic = _topics(m && m.topics_discussed).find((t) => t.length >= 3 && t.length <= MAX);
  if (topic) return _cap(topic.replace(/[.!?]+$/, ''));
  if (clause) return _shorten(clause);
  return app;
}

module.exports = { meetingTitle, cleanSummary, TITLE_MAX: MAX };
