'use strict';


const { normalizeControlMarkers } = require('./controlMarkers');

const CONTINUE_INSTRUCTION = 'Your last answer was cut off: it reached the length limit for one answer. '
  + 'Pick it up exactly where it stopped. Begin by repeating its final few words exactly as they appear '
  + '(if the last word was cut in half, repeat that half and complete the word), then carry on to the end. '
  + 'Do not go back over anything else, and begin with nothing else: no greeting, no apology, no comment about the cut. '
  + 'Keep the same format, so an open list, table, code block or [DRAFT] block goes on as it was.';

const ACTION_TAGS = ['REMINDER', 'IMAGES', 'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE', 'DICT_ADD', 'TASK', 'TASK_STOP', 'TASK_UPDATE'];

const _open = (s, tag) => s.lastIndexOf(`[${tag}]`) > s.lastIndexOf(`[/${tag}]`);

function cutWhere(text) {
  const s = normalizeControlMarkers(String(text || ''));
  if (_open(s, 'FILE')) return 'file';
  if (ACTION_TAGS.some((t) => _open(s, t))) return 'block';
  const lastLine = s.slice(s.lastIndexOf('\n') + 1);
  if (/^\s*ACTION_JSON\s*:/.test(lastLine)) return 'block';
  return 'text';
}

function lastExchange(history) {
  const h = Array.isArray(history) ? history.filter((m) => m && (m.role === 'user' || m.role === 'assistant')) : [];
  const last = h[h.length - 1];
  if (!last || last.role !== 'assistant' || typeof last.content !== 'string' || !last.content.trim()) return null;
  let request = '';
  for (let i = h.length - 2; i >= 0; i--) {
    if (h[i].role !== 'user') continue;
    const c = h[i].content;
    request = typeof c === 'string' ? c
      : (Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : '');
    break;
  }
  return { answer: last.content, request: String(request || '') };
}

function _squash(s) {
  let out = '';
  const at = [];
  let ws = false;
  for (let i = 0; i < s.length; i++) {
    if (/\s/.test(s[i])) { if (!ws) { out += ' '; at.push(i); ws = true; } }
    else { out += s[i]; at.push(i); ws = false; }
  }
  return { out, at };
}

function _plainJoin(cut, head) {
  const h = head.replace(/^[ \t]+/, '');
  if (!h || /\s$/.test(cut) || /^\s/.test(h)) return h;
  if (/^[.,;:!?)\]}'"”’…]/.test(h)) return h;
  if (/^(?:[-*+] |\d+[.)] |#{1,6} |\||```|> )/.test(h)) return `\n${h}`;
  return ` ${h}`;
}

function joinAt(cutText, head, { maxNeedle = 80, minNeedle = 8, within = 320 } = {}) {
  const cut = String(cutText || '');
  const h = String(head || '');
  const t = _squash(cut.slice(-400).replace(/\s+$/, '')).out;
  const hs = _squash(h);
  for (let n = Math.min(maxNeedle, t.length); n >= minNeedle; n--) {
    const needle = t.slice(-n);
    const k = hs.out.indexOf(needle);
    if (k < 0 || k > within) continue;
    let rest = h.slice(hs.at[k + n - 1] + 1);
    if (/\s$/.test(cut)) rest = rest.replace(/^[ \t]+/, '');
    return rest;
  }
  return _plainJoin(cut, h);
}

function createJoiner(cutText, { holdChars = 400 } = {}) {
  let buf = '';
  let done = false;
  return {
    push(chunk) {
      if (done) return String(chunk || '');
      buf += String(chunk || '');
      if (buf.length < holdChars) return '';
      done = true;
      return joinAt(cutText, buf);
    },
    end() {
      if (done) return '';
      done = true;
      return buf ? joinAt(cutText, buf) : '';
    },
  };
}

module.exports = {
  CONTINUE_INSTRUCTION, ACTION_TAGS,
  cutWhere, lastExchange, joinAt, createJoiner,
};
