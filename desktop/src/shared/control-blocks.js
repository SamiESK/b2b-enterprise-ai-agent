/* ══ CONTROL BLOCKS ══
 *
 * The model embeds machine-readable blocks in its replies — [REMINDER], [FILE],
 * [IMAGES], [NOTE_*], [RULE_*], [TASK*] and the odd one out, ACTION_JSON. Each is an
 * instruction to the app, consumed by whatever builds the matching card. None
 * of them is prose, and none may ever render as text.
 *
 * ── WHY THIS MODULE EXISTS ──────────────────────────────────────────────────
 * The stripping list had been copy-pasted into FOUR places — the strip's
 * streaming renderer, its two history paths, the overlay's equivalents, and
 * the history VIEWER — and they drifted, as duplicated lists do. ACTION_JSON
 * was added to three of them and missed in the fourth, so reopening an older
 * conversation from history showed the user a wall of raw JSON. The viewer's
 * copy was also still missing [NOTE_*] entirely.
 *
 * One list, one place. A new block type is added here and every surface gets
 * it at once.
 *
 * ACTION_JSON is deliberately not bracketed like the rest (it is a bare
 * `ACTION_JSON:{…}` line), which is exactly why the bracket-based detection
 * every caller used could never see it.
 */

/* ── Markdown-escaped markers, and a closer the model forgot ───────────────
 * Gemini sometimes escapes markdown in its output: `\[REMINDER\]{…"remind\_at"…}`
 * or `ACTION\_JSON:{…}`. Rendered, that looks exactly like the real block, but
 * nothing below matched it, so the strip showed the raw JSON. This turns
 * escaped markers back into plain ones and drops markdown escapes inside a
 * block's JSON; a real backslash (`\\`) is left alone.
 *
 * It also puts back a closer the model forgot. Every block's payload is one
 * JSON object, and the model often emits `[NOTE_CREATE]{…}` and stops — no
 * `[/NOTE_CREATE]`. Nothing matched that: the note was never created, the step
 * read "Not done", and the raw JSON stood in the reply (2026-10-26: a to-do
 * list, "this keeps happening"). The closer goes right after the balanced
 * object (string-aware), unless a closer of that tag already follows before
 * the next block of the same tag. A payload still streaming — no complete
 * object yet — is left alone; the cut-from-the-opener below handles that.
 * Same function as server/controlMarkers.js and mobile/src/lib/markers.ts. */
const _TAGS = new Set(['FILE', 'REMINDER', 'IMAGES', 'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE', 'DICT_ADD',
  'TASK', 'TASK_STOP', 'TASK_UPDATE']);
const _ESC_TAG_RE = /\\?\[\\?(\/?)([A-Z]+(?:\\?_[A-Z]+)?)\\?\]/g;
const _BLOCK_RE = /\[(FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)\]([\s\S]*?)\[\/\1\]/g;
const OPEN_RE = /\[(FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)\]/g;
const _unescapeMd = (s) => s.replace(/(\\+)([_*[\]#>~`|+.!(){}-])/g, (m, run, ch) => (run.length % 2 ? run.slice(1) : run) + ch);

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

export function closeUnclosedBlocks(text) {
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

export function normalizeControlMarkers(text) {
  if (!text) return text;
  let t = String(text);
  const escaped = t.indexOf('\\') !== -1;
  if (escaped) {
    t = t.replace(_ESC_TAG_RE, (m, slash, name) => {
      const n = name.replace(/\\/g, '');
      return _TAGS.has(n) ? `[${slash}${n}]` : m;
    });
    t = t.replace(/ACTION\\_JSON/g, 'ACTION_JSON');
  }
  t = closeUnclosedBlocks(t);
  if (escaped) {
    t = t.replace(_BLOCK_RE, (m, name, body) => `[${name}]${_unescapeMd(body)}[/${name}]`);
    t = t.replace(/^([ \t]*ACTION_JSON:\s*)(\{.*\})[ \t]*$/gm, (m, a, b) => a + _unescapeMd(b));
  }
  return t;
}

/** Complete, fully-formed blocks. Order matters only for readability. */
const COMPLETE = [
  /\[REMINDER\][\s\S]*?\[\/REMINDER\]/g,
  /\[FILE\][\s\S]*?\[\/FILE\]/g,
  /\[IMAGES\][\s\S]*?\[\/IMAGES\]/g,
  /\[NOTE_(CREATE|UPDATE|DELETE)\][\s\S]*?\[\/NOTE_\1\]/g,
  /\[RULE_(SUGGEST|CREATE|UPDATE|DELETE)\][\s\S]*?\[\/RULE_\1\]/g,
  /\[DICT_ADD\][\s\S]*?\[\/DICT_ADD\]/g,
  /\[TASK(_STOP|_UPDATE)?\][\s\S]*?\[\/TASK\1\]/g,
  // A whole line of the form  ACTION_JSON:{…}
  /^[ \t]*ACTION_JSON:\s*\{[\s\S]*?\}[ \t]*$/gm,
];

/**
 * Remove every complete control block from display text.
 *
 * Only COMPLETE blocks — a half-streamed one still needs the caller's own
 * cut-from-the-marker handling, because "keep the text up to here" is a
 * streaming concern, not a content one.
 *
 * @param {string} text
 * @returns {string} the prose, with runs of blank lines collapsed
 */
export function stripControlBlocks(text) {
  if (!text) return text;
  let t = normalizeControlMarkers(String(text));
  for (const re of COMPLETE) t = t.replace(re, '');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

/** Matches the opening of any control block, including the unbracketed one. */
export const CONTROL_BLOCK_OPEN_RE =
  /\[\/?(?:FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)|ACTION_JSON/;
