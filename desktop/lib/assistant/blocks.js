'use strict';

/**
 * assistant/blocks.js — new content for a document, as the editor takes it
 * (ADR 0025).
 *
 * 2026-10-12: asked to add a section "using the same format" to a Google Doc,
 * QuickMind had no way to: a document_edit change is plain text, so a heading,
 * a bold label or a checklist came out as one plain paragraph. A change can
 * now insert new blocks after a line, written in markdown by the model, and
 * pasted as rich text: real headings, paragraphs and lists, which Google
 * Docs, Pages, Word and TextEdit all take from the clipboard's HTML.
 *
 * The strip's paste converter (lib/markdownConvert.js toHtml) keeps paragraphs
 * as text with <br>s: fine inside a message, one long paragraph in a
 * document. This one writes blocks.
 *
 *   # / ## / ###        heading 1–3
 *   - item, * item, • item   a bulleted list
 *   1. item             a numbered list
 *   - [ ] item / ☐ item a checklist item: "☐ item" in a bulleted list, as the
 *                       documents QuickMind meets write them; "- [x]" is "☑"
 *   **bold**, *italic*  inline
 *   anything else       a paragraph; a blank line ends a block
 *
 * Pure.
 */

const _esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Inline markdown in one line of text, escaped first. */
function _inline(s) {
  return _esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/__(.+?)__/g, '<b>$1</b>')
    .replace(/(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])/g, '<i>$1</i>');
}

/** The same line with its inline markdown taken off. */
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

/** One line, read as a block: { kind, level?, text } (text without its mark). */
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

/** The lines as blocks, a list's items kept together. */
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
  // Blank lines only separate blocks: drop them, and any at the ends.
  return out.filter((b) => b.kind !== 'blank');
}

/** Block HTML for the clipboard: what a document editor pastes as headings, paragraphs and lists. */
function blocksHtml(md) {
  return parseBlocks(md).map((b) => {
    if (b.kind === 'heading') return `<h${b.level}>${_inline(b.text)}</h${b.level}>`;
    if (b.kind === 'bullet') return `<ul>${b.items.map((i) => `<li>${_inline(i)}</li>`).join('')}</ul>`;
    if (b.kind === 'number') return `<ol>${b.items.map((i) => `<li>${_inline(i)}</li>`).join('')}</ol>`;
    return `<p>${_inline(b.text)}</p>`;
  }).join('');
}

/** The same content as plain text, for an app that takes only that: one line a block or item. */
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
