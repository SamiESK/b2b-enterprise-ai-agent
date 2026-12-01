'use strict';
// ── RICH TEXT IN AND OUT OF QUICKDOT ─────────────────────────────────────────
// QuickDot used to read a selection as PLAIN text and paste the answer back as
// plain text. A formatted document lost everything on the way in (a table
// arrived as one cell per line, so the model rebuilt it with the wrong columns)
// and the model's Markdown came back as literal `**`, `###` and `|` characters
// on the way out. Field report, on a Google Doc: "it isn't really good at
// cleaning documents, multi lines, adding bold/italics … and lines".
//
//   htmlToMarkdown(html)  the HTML a rich app puts on the clipboard (Google
//                         Docs, Word, Pages, Notion, mail) → Markdown the model
//                         can read: headings, bold, italic, strikethrough,
//                         links, lists (nested), checkboxes, tables, rules.
//   markdownToHtml(md)    the model's Markdown → HTML a rich editor pastes as
//                         real formatting: the same set, with real <table>s,
//                         <ul>/<ol>, and checkboxes kept as ☐ / ☑.
//
// Dependency-free and deliberately small: a tag tokenizer, not a full HTML
// parser, tuned for clipboard HTML (which is generated, regular, and noisy in
// known ways: Google Docs wraps everything in a <b style="font-weight:normal">
// and marks bold with inline font-weight on <span>s).

// ── HTML → Markdown ──────────────────────────────────────────────────────────

// Every HTML reference, named or numeric (lib/htmlEntities.js). It knew six
// names, so Word's &rsquo; &ldquo; &ndash; &hellip; reached the model as
// written and were pasted back that way: "It&rsquo;s here". A no-break space
// reads as a space, as it always did here.
const { decodeEntities: _decodeAll } = require('./htmlEntities');
function decodeEntities(s) {
  return _decodeAll(s).replace(/\u00a0/g, ' ');
}

// Word's list marker sits in a conditional section only Word reads, between
// <![if !supportLists]> and <![endif]>. Those two aren't tags, so their text
// ("![if !supportLists]>") was pasted into the selection. The marker becomes
// the list's own: a number stays, anything else (Symbol's ·, o, §) is "• ".
function _wordConditionals(src) {
  return src
    .replace(/<!\[if\s+!supportLists\]>([\s\S]*?)<!\[endif\]>/gi, (_, marker) => {
      const m = decodeEntities(marker.replace(/<[^>]*>/g, '')).replace(/\s+/g, '');
      if (!m) return '';
      return /^(\d+|[a-zA-Z]|[ivxlcdm]+)[.)]$/i.test(m) ? `${m} ` : '• ';
    })
    .replace(/<!\[(?:if\b[^\]]*|endif)\]>/gi, '');
}

function attr(attrs, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs || '');
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : null;
}

// Inline style → which emphasis this element turns ON (or explicitly OFF).
function styleEmphasis(tag, attrs) {
  const style = (attr(attrs, 'style') || '').toLowerCase();
  const fw = /font-weight\s*:\s*(\d+|bold|bolder|normal)/.exec(style);
  let bold = tag === 'b' || tag === 'strong' ? true : null;
  if (fw) bold = fw[1] === 'bold' || fw[1] === 'bolder' || (Number(fw[1]) >= 600);
  let italic = tag === 'i' || tag === 'em' ? true : null;
  if (/font-style\s*:\s*italic/.test(style)) italic = true;
  else if (/font-style\s*:\s*normal/.test(style)) italic = italic === true ? true : null;
  let strike = tag === 's' || tag === 'strike' || tag === 'del' ? true : null;
  if (/text-decoration[^;]*line-through/.test(style)) strike = true;
  return { bold, italic, strike };
}

const BLOCK = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'table', 'ul', 'ol', 'blockquote', 'pre', 'hr', 'br']);

function htmlToMarkdown(html) {
  if (!html || typeof html !== 'string') return '';
  // Drop what never carries text: comments, Word's conditional sections (its
  // list markers kept as text), declarations (<!DOCTYPE …>), XML processing
  // instructions (Word's <?xml:namespace …>), and the head.
  let src = _wordConditionals(html.replace(/<!--[\s\S]*?-->/g, ''))
    .replace(/<![^>]*>/g, '')
    .replace(/<\?[\s\S]*?>/g, '')
    .replace(/<(script|style|head|title|meta)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(meta|link)\b[^>]*>/gi, '');
  const bodyM = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(src);
  if (bodyM) src = bodyM[1];

  const out = [];          // finished block lines
  let line = '';           // the inline run being built
  let prefix = '';         // the current block's prefix ("## ", "- ", "1. ")
  const emph = [];         // stack of {tag, bold, italic, strike, href}
  const lists = [];        // stack of {ordered, n}
  let table = null;        // { rows: [[cell]], cell: string|null, row: [] | null }
  let inPre = false;

  const active = (k) => { for (let i = emph.length - 1; i >= 0; i--) if (emph[i][k] !== null && emph[i][k] !== undefined) return emph[i][k]; return false; };
  const wrapText = (t) => {
    if (!t) return '';
    if (inPre) return t;
    const lead = /^\s*/.exec(t)[0], trail = /\s*$/.exec(t)[0];
    let core = t.trim();
    if (!core) return t.replace(/\s+/g, ' ');
    core = core.replace(/\s+/g, ' ');
    if (active('strike')) core = `~~${core}~~`;
    if (active('italic')) core = `*${core}*`;
    if (active('bold')) core = `**${core}**`;
    return (lead ? ' ' : '') + core + (trail ? ' ' : '');
  };
  const emit = (t) => {
    if (table && table.cell !== null) table.cell += t;
    else line += t;
  };
  // An empty flush keeps the prefix: Google Docs wraps every list item's text
  // in a <p>, and opening that <p> must not throw away the item's "1. ".
  const flush = () => {
    const text = line.replace(/[ \t]+/g, ' ').replace(/\*\*\s*\*\*/g, '').trim();
    line = '';
    if (!text) return;
    out.push(prefix + text);
    prefix = '';
  };
  const blankLine = () => { if (out.length && out[out.length - 1] !== '') out.push(''); };

  // A "<" that opens no tag is text ("5 < 6"); it used to be dropped.
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*?)(\/?)>|([^<]+|<)/g;
  let m;
  while ((m = tokenRe.exec(src))) {
    if (m[5] !== undefined) {
      const txt = decodeEntities(m[5]);
      if (inPre) emit(txt);
      else emit(wrapText(txt.replace(/\n/g, ' ')));
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3];

    if (!closing) {
      if (tag === 'br') { if (table && table.cell !== null) table.cell += ' '; else { flush(); } continue; }
      if (tag === 'hr') { flush(); blankLine(); out.push('---'); blankLine(); continue; }
      if (/^h[1-6]$/.test(tag)) { flush(); blankLine(); prefix = '#'.repeat(Number(tag[1])) + ' '; continue; }
      if (tag === 'p' || tag === 'div') {
        if (table && table.cell !== null) continue;
        flush();
        if (!lists.length) blankLine();
        continue;
      }
      if (tag === 'ul' || tag === 'ol') { flush(); lists.push({ ordered: tag === 'ol', n: Number(attr(attrs, 'start')) || 1 }); continue; }
      if (tag === 'li') {
        flush();
        const l = lists[lists.length - 1] || { ordered: false, n: 1 };
        const indent = '  '.repeat(Math.max(0, lists.length - 1));
        const role = (attr(attrs, 'role') || '').toLowerCase();
        const checked = (attr(attrs, 'aria-checked') || '').toLowerCase();
        const box = role === 'checkbox' ? (checked === 'true' ? '☑ ' : '☐ ') : '';
        prefix = indent + (l.ordered ? `${l.n++}. ` : '- ') + box;
        continue;
      }
      if (tag === 'blockquote') { flush(); blankLine(); prefix = '> '; continue; }
      if (tag === 'pre') { flush(); blankLine(); out.push('```'); inPre = true; continue; }
      if (tag === 'table') { flush(); blankLine(); table = { rows: [], row: null, cell: null }; continue; }
      if (tag === 'tr' && table) { table.row = []; continue; }
      if ((tag === 'td' || tag === 'th') && table) { if (!table.row) table.row = []; table.cell = ''; continue; }
      if (tag === 'a') { emph.push({ tag, bold: null, italic: null, strike: null }); emit('['); emph[emph.length - 1].href = attr(attrs, 'href'); continue; }
      if (tag === 'input' && (attr(attrs, 'type') || '').toLowerCase() === 'checkbox') { emit(/\bchecked\b/i.test(attrs) ? '☑ ' : '☐ '); continue; }
      if (['b', 'strong', 'i', 'em', 's', 'strike', 'del', 'span', 'u', 'font', 'sup', 'sub', 'code'].includes(tag)) {
        if (m[4] === '/') continue;
        const e = styleEmphasis(tag, attrs);
        emph.push({ tag, ...e });
        if (tag === 'code' && !inPre) emit('`');
        continue;
      }
      continue;
    }

    // closing tags
    if (/^h[1-6]$/.test(tag)) { flush(); blankLine(); continue; }
    if (tag === 'p' || tag === 'div') { if (table && table.cell !== null) { table.cell += ' '; continue; } flush(); if (!lists.length) blankLine(); continue; }
    if (tag === 'li') { flush(); continue; }
    if (tag === 'ul' || tag === 'ol') { flush(); lists.pop(); if (!lists.length) blankLine(); continue; }
    if (tag === 'blockquote') { flush(); blankLine(); continue; }
    if (tag === 'pre') { flush(); if (line) out.push(line); out.push('```'); blankLine(); inPre = false; continue; }
    if ((tag === 'td' || tag === 'th') && table && table.cell !== null) {
      table.row.push(table.cell.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
      table.cell = null;
      continue;
    }
    if (tag === 'tr' && table && table.row) { table.rows.push(table.row); table.row = null; continue; }
    if (tag === 'table' && table) {
      const rows = table.rows.filter((r) => r.length);
      table = null;
      if (rows.length) {
        const cols = Math.max(...rows.map((r) => r.length));
        const pad = (r) => { const c = r.slice(); while (c.length < cols) c.push(''); return c; };
        out.push(`| ${pad(rows[0]).join(' | ')} |`);
        out.push(`|${' --- |'.repeat(cols)}`);
        for (const r of rows.slice(1)) out.push(`| ${pad(r).join(' | ')} |`);
        blankLine();
      }
      continue;
    }
    if (tag === 'a') {
      const e = emph.pop();
      const href = e && e.href;
      emit(href && !/^javascript:/i.test(href) ? `](${href})` : ']');
      continue;
    }
    for (let i = emph.length - 1; i >= 0; i--) {
      if (emph[i].tag === tag) {
        if (tag === 'code' && !inPre) emit('`');
        emph.splice(i, 1);
        break;
      }
    }
  }
  flush();
  return out.join('\n')
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, (all, t, h) => (t.trim() === h.trim() ? h : all))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── Markdown → HTML ──────────────────────────────────────────────────────────

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// A backslash before ASCII punctuation is that character, literally (Markdown):
// "\*" is a star, never emphasis, and the backslash is not pasted.
const BACKSLASH_ESCAPE_RE = /\\([!-/:-@[-`{-~])/g;

function inline(s) {
  // code first, so markers inside it stay literal; then backslash escapes,
  // which code spans keep as written
  const codes = [];
  let t = String(s).replace(/`([^`]+)`/g, (_, c) => { codes.push(esc(c)); return `\u0000${codes.length - 1}\u0000`; });
  const lits = [];
  t = t.replace(BACKSLASH_ESCAPE_RE, (_, ch) => { lits.push(esc(ch)); return `\u0001${lits.length - 1}\u0001`; });
  t = esc(t);
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, '<a href="$2">$1</a>');
  t = t.replace(/\*\*\*(.+?)\*\*\*/g, '<b><i>$1</i></b>');
  t = t.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  t = t.replace(/__(.+?)__/g, '<b>$1</b>');
  t = t.replace(/(?<![*\w])\*(?![*\s])(.+?)(?<![*\s])\*(?![*\w])/g, '<i>$1</i>');
  t = t.replace(/(?<![_\w])_(?![_\s])(.+?)(?<![_\s])_(?![_\w])/g, '<i>$1</i>');
  t = t.replace(/~~(.+?)~~/g, '<s>$1</s>');
  t = t.replace(/\[ \]\s/g, '☐ ').replace(/\[[xX]\]\s/g, '☑ ');
  t = t.replace(/\u0001(\d+)\u0001/g, (_, i) => lits[Number(i)]);
  t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  return t;
}

const LIST_RE = /^(\s*)([-*+•]|\d+[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const splitRow = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

function markdownToHtml(md) {
  if (!md || typeof md !== 'string') return '';
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;
  let para = [];
  const flushPara = () => {
    if (para.length) html.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };

  while (i < lines.length) {
    const raw = lines[i];
    const l = raw.trimEnd();

    if (!l.trim()) { flushPara(); i++; continue; }

    if (/^```/.test(l.trim())) {
      flushPara();
      const body = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) body.push(lines[i++]);
      i++;
      html.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { flushPara(); html.push('<hr>'); i++; continue; }

    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (h) { flushPara(); html.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }

    // A table: a pipe row followed by a separator row.
    if (l.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
      flushPara();
      const head = splitRow(l);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(splitRow(lines[i++]));
      const cols = Math.max(head.length, ...rows.map((r) => r.length));
      const cell = (tagName, c) => `<${tagName} style="border:1px solid #bbb;padding:4px 8px;text-align:left;vertical-align:top">${inline(c || '')}</${tagName}>`;
      const row = (cells, tagName) => `<tr>${Array.from({ length: cols }, (_, k) => cell(tagName, cells[k])).join('')}</tr>`;
      html.push(`<table style="border-collapse:collapse"><thead>${row(head, 'th')}</thead><tbody>${rows.map((r) => row(r, 'td')).join('')}</tbody></table>`);
      continue;
    }

    if (LIST_RE.test(l)) {
      flushPara();
      // One list block, nested by indentation.
      const stack = [];   // { indent, ordered }
      const parts = [];
      while (i < lines.length && LIST_RE.test(lines[i].trimEnd())) {
        const mm = LIST_RE.exec(lines[i].trimEnd());
        const indent = mm[1].replace(/\t/g, '  ').length;
        const ordered = /\d/.test(mm[2]);
        while (stack.length && indent < stack[stack.length - 1].indent) {
          parts.push(stack.pop().ordered ? '</li></ol>' : '</li></ul>');
        }
        const top = stack[stack.length - 1];
        if (!top || indent > top.indent) {
          stack.push({ indent, ordered });
          parts.push(ordered ? '<ol><li>' : '<ul><li>');
        } else {
          if (top.ordered !== ordered) {
            parts.push(top.ordered ? '</li></ol>' : '</li></ul>');
            stack.pop();
            stack.push({ indent, ordered });
            parts.push(ordered ? '<ol><li>' : '<ul><li>');
          } else {
            parts.push('</li><li>');
          }
        }
        parts.push(inline(mm[3]));
        i++;
      }
      while (stack.length) parts.push(stack.pop().ordered ? '</li></ol>' : '</li></ul>');
      html.push(parts.join(''));
      continue;
    }

    if (/^>\s?/.test(l)) {
      flushPara();
      const q = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) q.push(lines[i++].replace(/^>\s?/, ''));
      html.push(`<blockquote>${q.map(inline).join('<br>')}</blockquote>`);
      continue;
    }

    para.push(l.trim());
    i++;
  }
  flushPara();
  return html.join('');
}

/** Markdown → readable plain text, for the plain flavour beside the HTML. */
function markdownToPlain(md) {
  if (!md) return '';
  // Code spans first, kept as written (a backslash in one is literal); then
  // backslash escapes, so "\*" is a star and never emphasis.
  const codes = [];
  const lits = [];
  return String(md)
    .replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; })
    .replace(BACKSLASH_ESCAPE_RE, (_, ch) => { lits.push(ch); return `\u0001${lits.length - 1}\u0001`; })
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/(?<![*\w])\*(?![*\s])(.+?)(?<![*\s])\*(?![*\w])/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, '')
    .replace(/^\s*\|(.*)\|\s*$/gm, (_, r) => r.split('|').map((c) => c.trim()).join('\t'))
    .replace(/^(\s*)[-*+]\s+/gm, '$1• ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\u0001(\d+)\u0001/g, (_, i) => lits[Number(i)])
    .replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)])
    .trim();
}

/** Does this Markdown carry structure worth pasting as rich text? */
function hasStructure(md) {
  return /(^|\n)\s*(#{1,6}\s|[-*+•]\s|\d+[.)]\s|\|.*\||>\s|```|---\s*$)|\*\*[^*]+\*\*|(?<![*\w])\*[^*\s][^*]*\*(?![*\w])|~~.+?~~/.test(md || '');
}

/**
 * What the model is sent for a selection read with its HTML: the Markdown of
 * that HTML when it has structure (headings, lists, bold, tables), else the
 * plain text as it was copied.
 *
 * `html` must be markup. On a Mac, Electron's readHTML() answers with the
 * PLAIN text when the copy had no HTML (Chromium falls back to the string
 * flavour), and reading that as HTML lost every "<" and merged the lines; so
 * HTML with no tag in it, or the plain text itself, counts as none.
 * @returns {{ text: string, rich: boolean }}
 */
function selectionForModel(text, html) {
  const plain = String(text == null ? '' : text);
  const h = String(html == null ? '' : html);
  if (!h || !/<\/?[a-zA-Z!?][^>]*>/.test(h) || h.trim() === plain.trim()) return { text: plain, rich: false };
  const md = htmlToMarkdown(h);
  return md && hasStructure(md) ? { text: md, rich: true } : { text: plain, rich: false };
}

/**
 * The clipboard for pasting an answer: formatted (HTML, and a readable plain
 * form beside it) when the selection was formatted and the answer has
 * structure, else the answer exactly as written.
 * @returns {{ text: string, html?: string }}
 */
function clipboardFlavours(answer, { rich = false } = {}) {
  const t = String(answer == null ? '' : answer);
  if (rich && hasStructure(t)) return { text: markdownToPlain(t), html: '<meta charset="utf-8">' + markdownToHtml(t) };
  return { text: t };
}

module.exports = { htmlToMarkdown, markdownToHtml, markdownToPlain, hasStructure, selectionForModel, clipboardFlavours, decodeEntities };
