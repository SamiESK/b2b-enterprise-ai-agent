
const BLOCK_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'DIV', 'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'HR', 'LI']);

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}


function inline(raw) {
  let s = esc(raw);
  const stash = [];
  const hold = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  s = s.replace(/`([^`]+)`/g, (_, code) => hold(`<code>${code}</code>`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => {
    if (!/^https?:\/\//i.test(href)) return text;
    return hold(`<a href="${href.replace(/"/g, '&quot;')}">${emphasis(text)}</a>`);
  });
  s = emphasis(s);
  while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[+i]);
  return s;
}

function emphasis(s) {
  return s
    .replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^\s*][^*]*[^\s*]|[^\s*])\*/g, '<em>$1</em>')
    .replace(/~~(.+?)~~/g, '<s>$1</s>')
    .replace(/\+\+(.+?)\+\+/g, '<u>$1</u>');
}


const RE_FENCE   = /^```([\w+-]*)\s*$/;
const RE_HEADING = /^(#{1,3})\s+(.*)$/;
const RE_HR      = /^(?:-{3,}|\*{3,}|_{3,})\s*$/;
const RE_LIST    = /^(\s*)(?:([-*])|(\d+)[.)])\s+(.*)$/;
const RE_QUOTE   = /^>\s?(.*)$/;

export function notesMdToHtml(md) {
  const src = String(md == null ? '' : md).replace(/\r\n?/g, '\n').trim();
  if (!src) return '';
  const lines = src.split('\n');
  let out = '';

  const lists = [];
  const closeLists = (toDepth = 0) => {
    while (lists.length > toDepth) { out += `</li></${lists.pop()}>`; }
  };

  let skipOneBlank = true;
  const block = () => { skipOneBlank = true; };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, '');

    const fence = line.match(RE_FENCE);
    if (fence) {
      closeLists();
      const code = [];
      let j = i + 1;
      while (j < lines.length && !RE_FENCE.test(lines[j])) code.push(lines[j++]);
      const lang = fence[1] ? ` data-lang="${esc(fence[1])}"` : '';
      out += `<pre${lang}><code>${esc(code.join('\n'))}</code></pre>`;
      i = j;
      block();
      continue;
    }

    if (!line.trim()) {
      closeLists();
      if (skipOneBlank) { skipOneBlank = false; continue; }
      out += '<p><br></p>';
      continue;
    }

    if (RE_HR.test(line)) { closeLists(); out += '<hr>'; block(); continue; }

    const h = line.match(RE_HEADING);
    if (h) { closeLists(); out += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`; block(); continue; }

    const q = line.match(RE_QUOTE);
    if (q) {
      closeLists();
      const inner = [q[1]];
      while (i + 1 < lines.length && RE_QUOTE.test(lines[i + 1])) inner.push(lines[++i].match(RE_QUOTE)[1]);
      out += `<blockquote>${notesMdToHtml(inner.join('\n')) || '<p><br></p>'}</blockquote>`;
      block();
      continue;
    }

    const li = line.match(RE_LIST);
    if (li) {
      const depth = Math.floor(li[1].replace(/\t/g, '  ').length / 2);
      const type = li[2] ? 'ul' : 'ol';
      if (depth < lists.length) closeLists(depth + 1);
      if (depth + 1 === lists.length) {
        if (lists[depth] === type) out += '</li>';
        else { out += `</li></${lists.pop()}>`; lists.push(type); out += `<${type}>`; }
      } else {
        while (lists.length < depth + 1) { lists.push(type); out += `<${type}>`; if (lists.length < depth + 1) out += '<li>'; }
      }
      out += `<li>${inline(li[4])}`;
      skipOneBlank = true;
      continue;
    }

    closeLists();
    out += `<p>${inline(line)}</p>`;
    skipOneBlank = false;
  }
  closeLists();
  return out;
}


function mark(inner, m) {
  const t = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!t[2]) return inner;
  return `${t[1]}${m}${t[2]}${m}${t[3]}`;
}

function serialize(node, depth) {
  let out = '';
  const endLine = () => { if (out && !out.endsWith('\n')) out += '\n'; };
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      out += child.textContent.replace(/\u00a0/g, ' ');
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = child.tagName;
    if (BLOCK_TAGS.has(tag)) endLine();
    const inner = () => serialize(child, depth);
    switch (tag) {
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': {
        const level = Math.min(3, Number(tag[1]));
        out += `${'#'.repeat(level)} ${inner().trim()}\n\n`;
        break;
      }
      case 'STRONG': case 'B': out += mark(inner(), '**'); break;
      case 'EM': case 'I': out += mark(inner(), '*'); break;
      case 'S': case 'STRIKE': case 'DEL': out += mark(inner(), '~~'); break;
      case 'CODE': out += `\`${child.textContent}\``; break;
      case 'A': {
        const href = child.getAttribute('href') || '';
        const text = inner();
        out += /^https?:\/\//i.test(href) ? `[${text}](${href})` : text;
        break;
      }
      case 'U': out += mark(inner(), '++'); break;
      case 'UL': case 'OL': {
        let n = 1;
        for (const li of child.children) {
          if (li.tagName !== 'LI') continue;
          const bullet = tag === 'UL' ? '-' : `${n++}.`;
          let text = '', nested = '';
          for (const part of li.childNodes) {
            if (part.nodeType === 1 && (part.tagName === 'UL' || part.tagName === 'OL')) {
              nested += serialize({ childNodes: [part] }, depth + 1);
            } else {
              text += serialize({ childNodes: [part] }, depth);
            }
          }
          out += `${'  '.repeat(depth)}${bullet} ${text.trim()}\n${nested}`;
        }
        if (depth === 0) out += '\n';
        break;
      }
      case 'BLOCKQUOTE': {
        const body = serialize(child, 0).replace(/\n{3,}/g, '\n\n').trim();
        out += body.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n') + '\n\n';
        break;
      }
      case 'PRE': {
        const lang = child.getAttribute('data-lang') || '';
        out += `\`\`\`${lang}\n${child.textContent.replace(/\n$/, '')}\n\`\`\`\n\n`;
        break;
      }
      case 'HR': out += '---\n\n'; break;
      case 'BR': out += '\n'; break;
      case 'P': case 'DIV': case 'LI': {
        const t = inner();
        out += t + (t.endsWith('\n') ? '' : '\n');
        break;
      }
      default: out += inner();
    }
  }
  return out;
}

export function notesHtmlToMd(root) {
  if (!root) return '';
  return serialize(root, 0).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}


export function notesMdToPlain(md) {
  return String(md == null ? '' : md)
    .replace(/```[\w+-]*\n?([\s\S]*?)```/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*\*(.+?)\*\*\*/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\+\+(.+?)\+\+/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/\s+/g, ' ').trim();
}
