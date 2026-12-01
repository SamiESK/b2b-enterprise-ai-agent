'use strict';

/**
 * Pull the JSON payload out of every `[TAG]{…}[/TAG]` action block in a model
 * reply. Tolerant on purpose: models routinely drop the closing tag, so this
 * walks balanced, string-aware braces from each opener's `{` instead of
 * relying on the closer (the same approach routes/ai.js takes for RULE_*).
 *
 * @param {string} text
 * @param {RegExp} openRe  global regex matching the opening tag, e.g. /\[DICT_ADD\]/g
 * @returns {{ match: string, json: string }[]}
 */
function extractBlockSpecs(text, openRe) {
  const s = String(text || '');
  const re = new RegExp(openRe.source, openRe.flags.includes('g') ? openRe.flags : openRe.flags + 'g');
  const out = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    const j = s.indexOf('{', m.index);
    if (j === -1) continue;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let k = j; k < s.length; k++) {
      const ch = s[k];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = k; break; } }
    }
    out.push({ match: m[0], json: end === -1 ? s.slice(j) : s.slice(j, end + 1) });
    if (end !== -1) re.lastIndex = end + 1;
  }
  return out;
}

module.exports = { extractBlockSpecs };
