
const _TAGS = new Set(['FILE', 'REMINDER', 'IMAGES', 'NOTE_CREATE', 'NOTE_UPDATE', 'NOTE_DELETE',
  'RULE_SUGGEST', 'RULE_CREATE', 'RULE_UPDATE', 'RULE_DELETE', 'DICT_ADD',
  'TASK', 'TASK_STOP', 'TASK_UPDATE']);
const _ESC_TAG_RE = /\\?\[\\?(\/?)([A-Z]+(?:\\?_[A-Z]+)?)\\?\]/g;
const _BLOCK_RE = /\[(FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)\]([\s\S]*?)\[\/\1\]/g;
const OPEN_RE = /\[(FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)\]/g;
const _unescapeMd = (s) => s.replace(/(\\+)([_*[\]#>~`|+.!(){}-])/g, (m, run, ch) => (run.length % 2 ? run.slice(1) : run) + ch);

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
    if (span.indexOf(`[/${tag}]`) !== -1) continue;
    const end = jsonEnd(s, after);
    if (end === -1 || (next !== -1 && end > next)) continue;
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

const COMPLETE = [
  /\[REMINDER\][\s\S]*?\[\/REMINDER\]/g,
  /\[FILE\][\s\S]*?\[\/FILE\]/g,
  /\[IMAGES\][\s\S]*?\[\/IMAGES\]/g,
  /\[NOTE_(CREATE|UPDATE|DELETE)\][\s\S]*?\[\/NOTE_\1\]/g,
  /\[RULE_(SUGGEST|CREATE|UPDATE|DELETE)\][\s\S]*?\[\/RULE_\1\]/g,
  /\[DICT_ADD\][\s\S]*?\[\/DICT_ADD\]/g,
  /\[TASK(_STOP|_UPDATE)?\][\s\S]*?\[\/TASK\1\]/g,
  /^[ \t]*ACTION_JSON:\s*\{[\s\S]*?\}[ \t]*$/gm,
];

export function stripControlBlocks(text) {
  if (!text) return text;
  let t = normalizeControlMarkers(String(text));
  for (const re of COMPLETE) t = t.replace(re, '');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

export const CONTROL_BLOCK_OPEN_RE =
  /\[\/?(?:FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)|ACTION_JSON/;
