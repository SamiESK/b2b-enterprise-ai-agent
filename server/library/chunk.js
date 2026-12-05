'use strict';

const TARGET = 1500;

function _pieces(text, max) {
  const out = [];
  let rest = String(text || '');
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf('。'), window.lastIndexOf('؟ '));
    if (cut < max * 0.5) cut = window.lastIndexOf(' ');
    if (cut < max * 0.5) cut = max - 1;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) out.push(rest.trim());
  return out.filter(Boolean);
}

function chunkParts(parts, { maxChars = 2000, target = TARGET } = {}) {
  const max = Math.max(200, maxChars);
  const goal = Math.min(target, max);
  const chunks = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    const paras = String(part.text || '').split(/\n{2,}/).flatMap((p) => (p.length > max ? _pieces(p, max) : [p.trim()])).filter(Boolean);
    let buf = '';
    const flush = () => { if (buf.trim()) chunks.push({ locator: part.locator || {}, content: buf.trim() }); buf = ''; };
    for (const p of paras) {
      if (buf && buf.length + 2 + p.length > goal) flush();
      buf = buf ? `${buf}\n\n${p}` : p;
      if (buf.length >= goal) flush();
    }
    flush();
  }
  return chunks.map((c, i) => ({ ord: i, ...c }));
}

module.exports = { chunkParts, _pieces, TARGET };
