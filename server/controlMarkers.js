'use strict';

/**
 * controlMarkers.js — the model's control blocks, as every parser expects them.
 *
 * Gemini sometimes escapes markdown in its output, so a reply arrives with
 * `\[REMINDER\]{"title":…,"remind\_at":…}\[/REMINDER\]` or `ACTION\_JSON:{…}`.
 * Rendered as markdown that looks exactly like the real block, but every
 * pattern that parses or hides blocks expects `[REMINDER]`: the reminder was
 * never created and the strip showed the raw JSON to the user.
 *
 * normalizeControlMarkers turns escaped markers back into plain ones and drops
 * markdown escapes inside a block's JSON (`\_` is not a JSON escape, so the
 * payload would not parse). A real backslash (`\\`) is left alone.
 *
 * It also puts back a closer the model forgot. Every block's payload is one
 * JSON object, and the model often emits `[NOTE_CREATE]{…}` and stops — no
 * `[/NOTE_CREATE]`. Nothing downstream matched that: the note was never
 * created, the step read "Not done", and the raw JSON stood in the reply
 * (2026-10-26: a to-do list, "this keeps happening"). The closer goes right
 * after the balanced object (string-aware), unless a closer of that tag
 * already follows before the next block of the same tag. A payload that is
 * still streaming — no complete object yet — is left alone; the display's
 * cut-from-the-opener handles that.
 *
 * Same function in desktop/src/shared/control-blocks.js and
 * mobile/src/lib/markers.ts; server/__tests__/control-markers.test.js runs all
 * three against the same cases.
 */

const TAGS = new Set(['FILE', 'REMINDER', 'IMAGES', 'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE', 'DICT_ADD',
  'TASK', 'TASK_STOP', 'TASK_UPDATE']);
const ESC_TAG_RE = /\\?\[\\?(\/?)([A-Z]+(?:\\?_[A-Z]+)?)\\?\]/g;
const BLOCK_RE = /\[(FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)\]([\s\S]*?)\[\/\1\]/g;
const OPEN_RE = /\[(FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)\]/g;
// A run of backslashes before a markdown-escapable character: an odd run ends
// in an escape (drop one backslash); an even run is literal backslashes.
const unescapeMd = (s) => s.replace(/(\\+)([_*[\]#>~`|+.!(){}-])/g, (m, run, ch) => (run.length % 2 ? run.slice(1) : run) + ch);

// The index just past the JSON object that starts (after whitespace) at
// `from`, or -1 when there is none or it is not complete yet. String-aware:
// braces and brackets inside a string ("- [ ] shower", "use } here") are text.
function jsonEnd(s, from) {
  let j = from;
  while (j < s.length && (s[j] === ' ' || s[j] === '\n' || s[j] === '\r' || s[j] === '\t')) j++;
  if (s[j] !== '{') return -1;
  let depth = 0, inStr = false, esc = false;
  for (let k = j; k < s.length; k++) {
    const ch = s[k];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return k + 1; }
  }
  return -1;
}

function closeUnclosedBlocks(text) {
  if (!text || text.indexOf('[') === -1) return text;
  const s = String(text);
  const re = new RegExp(OPEN_RE.source, 'g');
  let out = '', last = 0, m;
  while ((m = re.exec(s)) !== null) {
    const tag = m[1];
    const after = m.index + m[0].length;
    const next = s.indexOf(`[${tag}]`, after);
    const span = s.slice(after, next === -1 ? s.length : next);
    if (span.indexOf(`[/${tag}]`) !== -1) continue;          // closed, as written
    const end = jsonEnd(s, after);
    if (end === -1 || (next !== -1 && end > next)) continue; // no complete object (yet)
    out += s.slice(last, end) + `[/${tag}]`;
    last = end;
    re.lastIndex = end;
  }
  return last ? out + s.slice(last) : s;
}

function normalizeControlMarkers(text) {
  if (!text) return text;
  let t = String(text);
  const escaped = t.indexOf('\\') !== -1;
  if (escaped) {
    t = t.replace(ESC_TAG_RE, (m, slash, name) => {
      const n = name.replace(/\\/g, '');
      return TAGS.has(n) ? `[${slash}${n}]` : m;
    });
    t = t.replace(/ACTION\\_JSON/g, 'ACTION_JSON');
  }
  t = closeUnclosedBlocks(t);
  if (escaped) {
    t = t.replace(BLOCK_RE, (m, name, body) => `[${name}]${unescapeMd(body)}[/${name}]`);
    t = t.replace(/^([ \t]*ACTION_JSON:\s*)(\{.*\})[ \t]*$/gm, (m, a, b) => a + unescapeMd(b));
  }
  return t;
}

module.exports = { normalizeControlMarkers, closeUnclosedBlocks };
