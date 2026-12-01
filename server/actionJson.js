'use strict';

/**
 * actionJson.js — the JSON after the reply's ACTION_JSON: marker.
 *
 * It was read with a lazy regex, /ACTION_JSON:(\{[\s\S]*?\})/, which ends at
 * the FIRST closing brace. Any action whose values hold one was cut there and
 * failed to parse, silently: an MCP tool call with nested "arguments", and a
 * QuickMind Assistant document_edit whose text contains "}" (code, a JSON
 * snippet, a template). So the object is read by walking balanced braces,
 * string-aware, as the [FILE] block already is. Pure.
 *
 * Between the marker and the object only formatting may sit: whitespace, a
 * code fence (```json), or markdown bold. A model that fenced the object
 * otherwise lost the action without a trace.
 */

const _GAP = /^[\s`*_]*(?:json)?[\s`*_]*$/i;

/** The JSON object text after the first ACTION_JSON: marker, or null. */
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
  // Unbalanced (a truncated reply): the old reading, so nothing that parsed
  // before stops parsing now.
  const lazy = s.slice(at).match(/^ACTION_JSON:\s*(\{[\s\S]*?\})/);
  return lazy ? lazy[1] : null;
}

module.exports = { extractActionJson };
