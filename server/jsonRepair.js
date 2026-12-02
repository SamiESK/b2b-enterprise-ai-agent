'use strict';

function repairModelJson(src) {
  try { return JSON.parse(src); } catch { }
  let out = '', inStr = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!inStr) { if (ch === '"') inStr = true; out += ch; continue; }
    if (ch === '\\') {
      const nx = src[i + 1];
      if (nx !== undefined && '"\\/bfnrtu'.includes(nx)) { out += ch + nx; i++; }
      else out += '\\\\';
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < src.length && (src[j] === ' ' || src[j] === '\t')) j++;
      const nx = src[j];
      if (nx === undefined || nx === ':' || nx === ',' || nx === '}' || nx === ']' || nx === '\n' || nx === '\r') {
        inStr = false; out += ch;
      } else { out += '\\"'; }
      continue;
    }
    if (ch === '\n') { out += '\\n'; continue; }
    if (ch === '\r') { out += '\\r'; continue; }
    if (ch === '\t') { out += '\\t'; continue; }
    if (ch.charCodeAt(0) < 0x20) { out += ' '; continue; }
    out += ch;
  }
  if (inStr) out += '"';
  out = out.replace(/,(\s*[}\]])/g, '$1');
  try { return JSON.parse(out); } catch { }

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
    let t = out.replace(/[,\s]+$/, '');
    t = t.replace(/:\s*$/, ': null');
    return JSON.parse(t + stack.reverse().join(''));
  }
  return JSON.parse(out);
}

module.exports = { repairModelJson };
