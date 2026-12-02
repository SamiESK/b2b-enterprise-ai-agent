'use strict';


const MAX = 60;

function cleanSummary(s) {
  let t = String(s || '').trim();
  if (t.startsWith('{') && t.includes('"summary"')) {
    try { const p = JSON.parse(t); if (p && typeof p.summary === 'string') return p.summary.trim(); } catch { }
    const m = t.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) return m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim();
  }
  return t.replace(/^\s*(#+\s*)?summary\s*:?\s*/i, '').trim();
}

const OPENER = new RegExp(
  '^(?:in\\s+)?(?:this|the)\\s+(?:meeting|call|conversation|discussion|session|episode|recording|podcast|talk|interview)\\b'
  + '(?:\\s*,[^,]{0,80},)?'
  + '(?:\\s+(?:the\\s+)?(?:team|group|participants|speakers?))?'
  + '\\s+(?:primarily\\s+|mainly\\s+|mostly\\s+|largely\\s+|briefly\\s+|chiefly\\s+)?'
  + '(?:was\\s+about|is\\s+about|was\\s+focused\\s+on|focused\\s+on|focuses\\s+on|centered\\s+on|centred\\s+on|revolved\\s+around|'
  + 'discussed|discusses|covered|covers|explored|explores|reviewed|reviews|examined|examines|addressed|addresses|'
  + 'dealt\\s+with|deals\\s+with|talked\\s+about|talks\\s+about)\\s+',
  'i'
);

const BARE_VERB = /^(?:we\s+|they\s+)?(?:discussed|covered|reviewed|explored|examined|addressed|talked\s+about|went\s+over)\s+/i;

const TRAILING_FILLER = /\s+(?:of|in|on|at|to|for|from|with|by|and|or|the|a|an|both|its|their|his|her|as|about)$/i;

function _cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

function _clause(summary) {
  const first = cleanSummary(summary).split(/(?<=[.!?])\s|\n/)[0] || '';
  let t = first.replace(/[.!?]+$/, '').trim().replace(OPENER, '').replace(BARE_VERB, '');
  t = t.split(/\s*[:;(]\s*|\s+[—–-]\s+/)[0].trim();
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
