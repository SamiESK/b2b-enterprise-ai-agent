'use strict';

/**
 * jsonRepair — tolerant parsing for model-emitted JSON.
 *
 * LLMs (especially cheap/fast tiers) routinely break strict JSON in four ways:
 *   1. raw newlines/tabs inside string values
 *   2. unescaped double-quotes inside string values ("the "big" one")
 *   3. trailing commas before } or ]
 *   4. TRUNCATED output — the stream ends mid-array/object, leaving unbalanced
 *      brackets (the "Expected ',' or ']' at position N" failure)
 *
 * repairModelJson() fixes all four, then parses. Throws only if the input is
 * beyond salvage — callers keep their own fallback behavior.
 *
 * Shared by: [FILE] spec parsing (routes/ai.js), meeting summary + live-notes
 * parsing (routes/meetings.js).
 */
function repairModelJson(src) {
  try { return JSON.parse(src); } catch { /* fall through to repair */ }
  let out = '', inStr = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!inStr) { if (ch === '"') inStr = true; out += ch; continue; }
    if (ch === '\\') {                                   // keep valid escapes
      const nx = src[i + 1];
      if (nx !== undefined && '"\\/bfnrtu'.includes(nx)) { out += ch + nx; i++; }
      else out += '\\\\';
      continue;
    }
    if (ch === '"') {                                    // closing quote iff a delimiter follows
      let j = i + 1;
      while (j < src.length && (src[j] === ' ' || src[j] === '\t')) j++;
      const nx = src[j];
      if (nx === undefined || nx === ':' || nx === ',' || nx === '}' || nx === ']' || nx === '\n' || nx === '\r') {
        inStr = false; out += ch;
      } else { out += '\\"'; }                            // stray in-string quote → escape
      continue;
    }
    if (ch === '\n') { out += '\\n'; continue; }
    if (ch === '\r') { out += '\\r'; continue; }
    if (ch === '\t') { out += '\\t'; continue; }
    if (ch.charCodeAt(0) < 0x20) { out += ' '; continue; }
    out += ch;
  }
  if (inStr) out += '"';                                  // truncated mid-string
  out = out.replace(/,(\s*[}\]])/g, '$1');                // drop trailing commas
  try { return JSON.parse(out); } catch { /* try closing unbalanced brackets */ }

  // Truncated output: walk brackets (string-aware) and close whatever's open.
  // Trim a dangling comma or half-written value first so the closers parse.
  const stack = [];
  let s = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (s) { if (ch === '\\') i++; else if (ch === '"') s = false; continue; }
    if (ch === '"') s = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') { if (stack[stack.length - 1] === ch) stack.pop(); }
  }
  if (stack.length) {
    let t = out.replace(/[,\s]+$/, '');                   // dangling comma/space
    t = t.replace(/:\s*$/, ': null');                     // "key": <cut> → null
    return JSON.parse(t + stack.reverse().join(''));      // throws if still broken
  }
  return JSON.parse(out);                                 // throws — caller's fallback
}

module.exports = { repairModelJson };
