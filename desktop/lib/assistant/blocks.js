'use strict';


const _esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function _inline(s) {
  return _esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/__(.+?)__/g, '<b>$1</b>')
    .replace(/(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])/g, '<i>$1</i>');
}

function _plainInline(s) {
  return String(s)
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])/g, '$1');
}

const HEADING = /^(#{1,3})\s+(.+)$/;
const CHECK = /^(?:[-*•]\s+)?\[( |x|X)\]\s+(.+)$/;
const BOX = /^(?:[-*•]\s+)?([☐☑☒✅])\s*(.+)$/u;
const BULLET = /^[-*•]\s+(.+)$/;
const NUMBER = /^\d{1,3}[.)]\s+(.+)$/;

function _line(raw) {
  const l = raw.replace(/\s+$/, '');
  const t = l.trim();
  if (!t) return { kind: 'blank' };
  let m = HEADING.exec(t);
  if (m) return { kind: 'heading', level: m[1].length, text: m[2] };
  m = CHECK.exec(t);
  if (m) return { kind: 'bullet', text: `${m[1] === ' ' ? '☐' : '☑'} ${m[2]}` };
  m = BOX.exec(t);
  if (m) return { kind: 'bullet', text: `${m[1]} ${m[2]}` };
  m = BULLET.exec(t);
  if (m) return { kind: 'bullet', text: m[1] };
  m = NUMBER.exec(t);
  if (m) return { kind: 'number', text: m[1] };
  return { kind: 'para', text: t };
}

function parseBlocks(md) {
  const out = [];
  for (const raw of String(md || '').replace(/\r\n?/g, '\n').split('\n')) {
    const b = _line(raw);
    if (b.kind === 'blank') { out.push(b); continue; }
    const last = out[out.length - 1];
    if ((b.kind === 'bullet' || b.kind === 'number') && last && last.kind === b.kind) last.items.push(b.text);
    else if (b.kind === 'bullet' || b.kind === 'number') out.push({ kind: b.kind, items: [b.text] });
    else out.push(b);
  }
  return out.filter((b) => b.kind !== 'blank');
}

function blocksHtml(md) {
  return parseBlocks(md).map((b) => {
    if (b.kind === 'heading') return `<h${b.level}>${_inline(b.text)}</h${b.level}>`;
    if (b.kind === 'bullet') return `<ul>${b.items.map((i) => `<li>${_inline(i)}</li>`).join('')}</ul>`;
    if (b.kind === 'number') return `<ol>${b.items.map((i) => `<li>${_inline(i)}</li>`).join('')}</ol>`;
    return `<p>${_inline(b.text)}</p>`;
  }).join('');
}

function blocksText(md) {
  const lines = [];
  for (const b of parseBlocks(md)) {
    if (b.kind === 'bullet') for (const i of b.items) lines.push(/^[☐☑☒✅] /u.test(i) ? _plainInline(i) : `• ${_plainInline(i)}`);
    else if (b.kind === 'number') b.items.forEach((i, n) => lines.push(`${n + 1}. ${_plainInline(i)}`));
    else lines.push(_plainInline(b.text));
  }
  return lines.join('\n');
}

module.exports = { parseBlocks, blocksHtml, blocksText };
