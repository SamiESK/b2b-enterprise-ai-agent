'use strict';


const _GAP = /^[\s`*_]*(?:json)?[\s`*_]*$/i;

function extractActionJson(text) {
  const s = String(text || '');
  const at = s.indexOf('ACTION_JSON:');
  if (at === -1) return null;
  const start = s.indexOf('{', at);
  if (start === -1 || !_GAP.test(s.slice(at + 'ACTION_JSON:'.length, start))) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return s.slice(start, i + 1);
  }
  const lazy = s.slice(at).match(/^ACTION_JSON:\s*(\{[\s\S]*?\})/);
  return lazy ? lazy[1] : null;
}

module.exports = { extractActionJson };
