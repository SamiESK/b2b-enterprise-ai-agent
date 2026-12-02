
import { splitDrafts, hasDraft, emailWithoutBlock } from './drafts.js';
import { draftCardsHtml } from './draft-card.js';

const _structuredLine = (l) => {
  const t = l.trim();
  return /^([-*+]|\d+\.)\s+/.test(t) || /^#{1,6}\s/.test(t) || t.startsWith('>') || t.startsWith('|') || /^(\*{3,}|-{3,}|_{3,})$/.test(t);
};
function _draftBody(text) {
  const src = String(text || '').replace(/�+/g, '').replace(/\r\n?/g, '\n').trim();
  if (!src) return '';
  if (/^\s*```/m.test(src)) return _renderMarkdown(src);
  return src.split(/\n\s*\n/).filter((b) => b.trim()).map((block) => {
    const lines = block.split('\n');
    if (lines.some(_structuredLine)) return _renderMarkdown(block);
    return `<p>${lines.map((l) => _inline(l.trim())).join('<br>')}</p>`;
  }).join('');
}

const _HL_KW = new Set(('if else elif for while return function func def const let var class new try catch except ' +
  'finally throw raise switch case break continue import export from default async await static void typeof ' +
  'instanceof in of do yield extends implements super null undefined None nil true false True False not and or is ' +
  'with as lambda pass struct enum interface type impl fn pub use mod match go chan package range this self require module exports').split(' '));

function highlightCode(src, lang) {
  const l = (lang || '').toLowerCase();
  const hashCmt = /^(py|python|sh|bash|shell|zsh|rb|ruby|yaml|yml|toml|dockerfile|makefile|r)$/.test(l);
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const re = new RegExp(
    '(\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*' + (hashCmt ? '|#[^\\n]*' : '') + ')' +
    '|(`(?:\\\\.|[^`\\\\])*`|"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\')' +
    '|\\b(\\d[\\w.]*)\\b' +
    '|\\b([A-Za-z_$][\\w$]*)\\b', 'g');
  let out = '', last = 0, m;
  while ((m = re.exec(src))) {
    out += esc(src.slice(last, m.index));
    if (m[1]) out += `<span class="hl-cmt">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="hl-str">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="hl-num">${esc(m[3])}</span>`;
    else {
      const id = m[4];
      if (_HL_KW.has(id)) out += `<span class="hl-kw">${esc(id)}</span>`;
      else if (/^\s*\(/.test(src.slice(re.lastIndex))) out += `<span class="hl-fn">${esc(id)}</span>`;
      else if (/^[A-Z]/.test(id)) out += `<span class="hl-typ">${esc(id)}</span>`;
      else out += esc(id);
    }
    last = re.lastIndex;
  }
  return out + esc(src.slice(last));
}

export function renderMarkdown(raw) {
  if (!raw) return '';
  if (hasDraft(raw)) return draftCardsHtml(splitDrafts(raw), _renderMarkdown, _draftBody);
  return _renderMarkdown(raw);
}

export function renderReply(raw) {
  if (!raw) return '';
  const mail = hasDraft(raw) ? null : emailWithoutBlock(raw);
  if (mail) return draftCardsHtml([{ kind: 'draft', text: mail, closed: true }], _renderMarkdown, _draftBody);
  return renderMarkdown(raw);
}

function _inline(s) {
  s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const stash = [];
  const hold = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  const emph = (t) => t
    .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^\s*][^*]*[^\s*]|[^\s*])\*/g, '<em>$1</em>')
    .replace(/~~(.+?)~~/g, '<s>$1</s>')
    .replace(/\+\+(.+?)\+\+/g, '<u>$1</u>');
  s = s.replace(/`([^`]+)`/g, (_, code) => hold(`<code>${code}</code>`));
  s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, src) => {
    if (!/^https?:\/\//i.test(src)) return '';
    const href = src.replace(/"/g, '&quot;');
    const host = src.replace(/^https?:\/\/([^/?#]+).*$/i, '$1');
    const label = alt.trim() ? `Image: ${alt.trim()}` : `Image from ${host}`;
    return hold(`<a class="md-img-link" href="${href}" target="_blank" rel="noopener noreferrer" title="Open image (${host})">${label}</a>`);
  });
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text, href) => {
    if (!/^https?:\/\//i.test(href)) return text;
    return hold(`<a href="${href.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">${emph(text)}</a>`);
  });
  s = emph(s);
  while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[+i]);
  const _keepCode = (fn) => (m, code, ...rest) => (code ? code : fn(m, ...rest));
  s = s.replace(/(<code>[\s\S]*?<\/code>)|\\\(\s*|\s*\\\)|\\\[\s*|\s*\\\]/g, _keepCode(() => ''));
  s = s.replace(/(<code>[\s\S]*?<\/code>)|\\\$/g, _keepCode(() => '$'));
  s = s.replace(/(<code>[\s\S]*?<\/code>)|\s?\[NEW\](?!\()/g, (m, code) => (code ? code : '<span class="qt-new">NEW</span>'));
  s = s.replace(
    /(<code>[\s\S]*?<\/code>)|\s?\[(\d{1,3})\](?!\()|\s?\[((?:[a-z0-9-]+\.)+[a-z]{2,})\](?!\()/gi,
    (m, code, n, host) => {
      if (code) return code;
      if (n) return `<sup class="qm-cite" data-n="${n}">${n}</sup>`;
      return `<sup class="qm-cite" data-host="${host.toLowerCase()}">${host}</sup>`;
    });
  return s;
}

function _renderMarkdown(raw) {
  if (!raw) return '';
  let cleaned = raw.replace(/\uFFFD+/g, '');
  const lines = cleaned.split('\n');
  const out = [];
  const listStack = [];
  let inPre = false, preLang = '';
  const preBuf = [];

  function closeLiIfOpen() {
    if (listStack.length > 0 && listStack[listStack.length - 1].liOpen) {
      out.push('</li>');
      listStack[listStack.length - 1].liOpen = false;
    }
  }

  function flushLists(targetIndent = -1) {
    while (listStack.length > 0 && listStack[listStack.length - 1].indent > targetIndent) {
      closeLiIfOpen();
      const top = listStack.pop();
      out.push(top.type === 'ul' ? '</ul>' : '</ol>');
    }
  }

  const inline = _inline;

  function parseRow(row) {
    const parts = row.split('|');
    const start = parts[0].trim() === '' ? 1 : 0;
    const end = parts[parts.length - 1].trim() === '' ? parts.length - 1 : parts.length;
    return parts.slice(start, end).map(c => c.trim());
  }

  let inTable = false;
  const tableBuf = [];

  function flushTable() {
    if (!inTable) {
      for (const bl of tableBuf) out.push(`<p>${inline(bl)}</p>`);
      tableBuf.length = 0;
      return;
    }
    inTable = false;
    if (tableBuf.length < 2) { tableBuf.length = 0; return; }

    const aligns = parseRow(tableBuf[1]).map(c => {
      if (/^:-+:$/.test(c)) return 'center';
      if (/^:-+$/.test(c)) return 'left';
      if (/^-+:$/.test(c)) return 'right';
      return '';
    });

    const hCells = parseRow(tableBuf[0]);
    const bodyRows = tableBuf.slice(2).map(parseRow);
    let html = '<table><thead><tr>';
    hCells.forEach((c, i) => {
      const a = aligns[i] || '';
      html += `<th${a ? ` style="text-align:${a}"` : ''}>${inline(c)}</th>`;
    });
    html += '</tr></thead><tbody>';
    for (const row of bodyRows) {
      html += '<tr>';
      row.forEach((c, i) => {
        const a = aligns[i] || '';
        html += `<td${a ? ` style="text-align:${a}"` : ''}>${inline(c)}</td>`;
      });
      html += '</tr>';
    }
    html += '</tbody></table>';
    out.push(html);
    tableBuf.length = 0;
  }

  for (const rawLine of lines) {
    if (rawLine.trim().startsWith('```')) {
      flushTable(); flushLists();
      if (inPre) {
        const cls = preLang ? ` class="language-${preLang}"` : '';
        out.push(`<pre><code${cls}>${highlightCode(preBuf.join('\n'), preLang)}</code></pre>`);
        preBuf.length = 0; preLang = ''; inPre = false;
      } else {
        preLang = rawLine.trim().slice(3).trim().replace(/[^a-zA-Z0-9+#-]/g, '');
        inPre = true;
      }
      continue;
    }
    if (inPre) { preBuf.push(rawLine); continue; }

    const trimmed = rawLine.trim();

    const isBlockConstruct = /^(\s*)([-*+]|\d+\.)\s+/.test(rawLine) || /^#{1,6}\s/.test(trimmed) || trimmed.startsWith('>');
    if (!isBlockConstruct && trimmed.includes('|') && (trimmed.startsWith('|') || /^[^|]+\|/.test(trimmed))) {
      const isSep = /^[\s|:-]+$/.test(trimmed.replace(/-+/g, '-'));
      if (isSep && !inTable && tableBuf.length === 1) inTable = true;
      tableBuf.push(trimmed);
      continue;
    } else {
      flushTable();
    }

    if (/^(\*{3,}|-{3,}|_{3,})$/.test(trimmed)) {
      flushLists(); out.push('<hr>'); continue;
    }

    const hm = rawLine.match(/^(#{1,6})\s+(.+)/);
    if (hm) {
      flushLists();
      const level = Math.min(hm[1].length + 2, 6);
      out.push(`<h${level}>${inline(hm[2])}</h${level}>`);
      continue;
    }

    if (trimmed.startsWith('>')) {
      flushLists();
      out.push(`<blockquote>${inline(trimmed.slice(1).trim())}</blockquote>`);
      continue;
    }

    const ulMatch = rawLine.match(/^(\s*)[-*+]\s+(.+)/);
    const olMatch = rawLine.match(/^(\s*)\d+\.\s+(.+)/);
    if (ulMatch || olMatch) {
      flushTable();
      const indent = (ulMatch || olMatch)[1].length;
      const content = (ulMatch || olMatch)[2];
      const type = ulMatch ? 'ul' : 'ol';

      while (listStack.length > 0 && listStack[listStack.length - 1].indent > indent) {
        closeLiIfOpen();
        out.push(listStack.pop().type === 'ul' ? '</ul>' : '</ol>');
      }
      if (listStack.length > 0 &&
          listStack[listStack.length - 1].indent === indent &&
          listStack[listStack.length - 1].type !== type) {
        closeLiIfOpen();
        out.push(listStack.pop().type === 'ul' ? '</ul>' : '</ol>');
      }
      if (listStack.length === 0 || listStack[listStack.length - 1].indent < indent) {
        out.push(type === 'ul' ? '<ul>' : '<ol>');
        listStack.push({ type, indent, liOpen: false });
      }
      const top = listStack[listStack.length - 1];
      if (top.liOpen) { out.push('</li>'); top.liOpen = false; }
      out.push(`<li>${inline(content)}`);
      top.liOpen = true;
      continue;
    }

    if (trimmed === '') {
      if (listStack.length > 0) continue;
      out.push('<br>');
      continue;
    }

    flushLists();
    out.push(`<p>${inline(trimmed)}</p>`);
  }

  flushLists(); flushTable();
  if (inPre) {
    const escaped = preBuf.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const cls = preLang ? ` class="language-${preLang}"` : '';
    out.push(`<pre><code${cls}>${escaped}</code></pre>`);
  }
  return out.join('').replace(/(<br>\s*){2,}/g, '<br>');
}


export function closeDanglingBold(text) {
  if (!text) return text;
  const count = (text.match(/\*\*/g) || []).length;
  if (count % 2 === 0) return text;
  const lastIdx = text.lastIndexOf('**');
  const after = text.slice(lastIdx + 2);
  if (after.trim() === '') return text.slice(0, lastIdx) + after;
  return text + '**';
}

export function wrapNewWords(el, fromCharIdx, wordClass) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let idx = 0, wordIdx = 0;
  for (const node of nodes) {
    const text = node.textContent;
    if (idx + text.length <= fromCharIdx) { idx += text.length; continue; }
    const parts = text.split(/(\s+)/);
    const frag = document.createDocumentFragment();
    let local = idx;
    for (const part of parts) {
      if (!part) continue;
      const start = local; local += part.length;
      if (start < fromCharIdx || /^\s+$/.test(part)) {
        frag.appendChild(document.createTextNode(part));
      } else {
        const span = document.createElement('span');
        span.className = wordClass;
        span.style.animationDelay = (wordIdx++ * 20) + 'ms';
        span.textContent = part;
        frag.appendChild(span);
      }
    }
    node.parentNode.replaceChild(frag, node);
    idx += text.length;
  }
}

export function renderStreamMarkdown(node, wordClass) {
  const html = renderReply(closeDanglingBold(node._drained || ''));
  if (html === node._prevHtml) return;
  const prevLen = node._plainLen || 0;
  node.innerHTML = html;
  node._prevHtml = html;
  wrapNewWords(node, prevLen, wordClass);
  node._plainLen = node.textContent.length;
}
