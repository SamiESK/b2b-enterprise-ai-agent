const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const BULLET_RE = /^\s*[-*+][ \t]+(.*)$/;
const NUMBER_RE = /^\s*\d+[.)][ \t]+(.*)$/;
const FENCE_RE = /^[ \t]*(```|~~~)/;
const INLINE_RE = /\*\*([\s\S]+?)\*\*|\*(?!\s)([^*]+?)(?<!\s)\*|`([^`]+)`/g;

const isTableRow = (line) => /\|/.test(line || '');
const isTableSep = (line) => /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test((line || '').trim());

function splitRow(line) {
  let s = String(line || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

export function appendInline(doc, parent, text) {
  const src = String(text == null ? '' : text);
  let last = 0;
  let m;
  const re = new RegExp(INLINE_RE.source, 'g');
  while ((m = re.exec(src))) {
    if (m.index > last) parent.appendChild(doc.createTextNode(src.slice(last, m.index)));
    let el;
    if (m[1] != null) { el = doc.createElement('strong'); appendInline(doc, el, m[1]); }
    else if (m[2] != null) { el = doc.createElement('em'); appendInline(doc, el, m[2]); }
    else { el = doc.createElement('code'); el.textContent = m[3]; }
    parent.appendChild(el);
    last = re.lastIndex;
  }
  if (last < src.length) parent.appendChild(doc.createTextNode(src.slice(last)));
  return parent;
}

function viewOnly(el, source) {
  el.setAttribute('contenteditable', 'false');
  el.dataset.md = source;
  el.className = 'qm-canvas-fixed';
  return el;
}

export function renderMarkdown(markdown, doc = document) {
  const frag = doc.createDocumentFragment();
  const lines = String(markdown == null ? '' : markdown).replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (FENCE_RE.test(line)) {
      const start = i;
      let end = i + 1;
      while (end < lines.length && !FENCE_RE.test(lines[end])) end++;
      const pre = doc.createElement('pre');
      pre.textContent = lines.slice(start + 1, end).join('\n');
      i = end < lines.length ? end + 1 : end;
      frag.appendChild(viewOnly(pre, lines.slice(start, i).join('\n')));
      continue;
    }
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const start = i;
      const table = doc.createElement('table');
      const head = doc.createElement('thead');
      const hr = doc.createElement('tr');
      for (const c of splitRow(line)) { const th = doc.createElement('th'); appendInline(doc, th, c); hr.appendChild(th); }
      head.appendChild(hr);
      table.appendChild(head);
      const body = doc.createElement('tbody');
      i += 2;
      while (i < lines.length && lines[i].trim() && isTableRow(lines[i])) {
        const tr = doc.createElement('tr');
        for (const c of splitRow(lines[i])) { const td = doc.createElement('td'); appendInline(doc, td, c); tr.appendChild(td); }
        body.appendChild(tr);
        i++;
      }
      table.appendChild(body);
      frag.appendChild(viewOnly(table, lines.slice(start, i).join('\n')));
      continue;
    }
    const h = line.match(HEADING_RE);
    if (h) {
      const el = doc.createElement(`h${h[1].length}`);
      appendInline(doc, el, h[2]);
      frag.appendChild(el);
      i++;
      continue;
    }
    if (BULLET_RE.test(line) || NUMBER_RE.test(line)) {
      const ordered = !BULLET_RE.test(line);
      const re = ordered ? NUMBER_RE : BULLET_RE;
      const list = doc.createElement(ordered ? 'ol' : 'ul');
      while (i < lines.length && re.test(lines[i])) {
        const li = doc.createElement('li');
        appendInline(doc, li, lines[i].match(re)[1]);
        list.appendChild(li);
        i++;
      }
      frag.appendChild(list);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !HEADING_RE.test(lines[i]) && !BULLET_RE.test(lines[i]) && !NUMBER_RE.test(lines[i])
      && !FENCE_RE.test(lines[i]) && !(isTableRow(lines[i]) && isTableSep(lines[i + 1]))) {
      para.push(lines[i].trim());
      i++;
    }
    const p = doc.createElement('p');
    appendInline(doc, p, para.join(' '));
    frag.appendChild(p);
  }
  return frag;
}

function inlineOf(node) {
  let out = '';
  for (const n of node.childNodes) {
    if (n.nodeType === 3) { out += n.nodeValue; continue; }
    if (n.nodeType !== 1) continue;
    const tag = n.tagName;
    if (tag === 'BR') { out += ' '; continue; }
    const inner = inlineOf(n);
    if (!inner.trim()) { out += inner; continue; }
    if (tag === 'STRONG' || tag === 'B') out += `**${inner}**`;
    else if (tag === 'EM' || tag === 'I') out += `*${inner}*`;
    else if (tag === 'CODE') out += `\`${inner}\``;
    else if (tag === 'UL' || tag === 'OL') out += ` ${inner}`;
    else out += inner;
  }
  return out.replace(/\u00a0/g, ' ').replace(/[ \t]*\n[ \t]*/g, ' ');
}

function listOf(el, ordered) {
  const items = [...el.children].filter((c) => c.tagName === 'LI');
  return items.map((li, n) => `${ordered ? `${n + 1}.` : '-'} ${inlineOf(li).trim()}`).filter((l) => !/^(-|\d+\.)\s*$/.test(l)).join('\n');
}

export function toMarkdown(root) {
  const blocks = [];
  for (const el of root.childNodes) {
    if (el.nodeType === 3) { const t = el.nodeValue.trim(); if (t) blocks.push(t); continue; }
    if (el.nodeType !== 1) continue;
    if (el.dataset && typeof el.dataset.md === 'string') { blocks.push(el.dataset.md); continue; }
    const tag = el.tagName;
    const h = tag.match(/^H([1-6])$/);
    if (h) { const t = inlineOf(el).trim(); if (t) blocks.push(`${'#'.repeat(Number(h[1]))} ${t}`); continue; }
    if (tag === 'UL' || tag === 'OL') { const l = listOf(el, tag === 'OL'); if (l) blocks.push(l); continue; }
    const t = inlineOf(el).trim();
    if (t) blocks.push(t);
  }
  return blocks.join('\n\n');
}
