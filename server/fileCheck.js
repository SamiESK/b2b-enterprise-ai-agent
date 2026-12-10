'use strict';

const zlib = require('zlib');
const { cleanSpec, emptyFileReason, madeNote } = require('./fileSpecGuard');
const { repairModelJson } = require('./jsonRepair');
const { PPTX_SLIDE_CONTENT, pptSlidesOf } = require('./fileGenerator');
const { TOKENS } = require('./config');

const _envInt = (name, d) => { const n = parseInt(process.env[name], 10); return Number.isInteger(n) && n >= 1 ? n : d; };

const LIMITS = Object.freeze({
  waitMs: 10_000, modelMs: 45_000, buildMs: 15_000, specChars: 24_000, outTokens: TOKENS.haiku, keep: 0.6,
  perCompany: _envInt('FILE_CHECK_PER_COMPANY', 2), overflow: 1.15, listed: 3,
});
const EMU_PT = 12700;
const TWIP_PT = 20;
const WEIGHT = { overflow: 2, table: 2, empty: 1, count: 1, image: 1, heading: 1 };

function readZip(buf) {
  const out = new Map();
  if (!Buffer.isBuffer(buf) || buf.length < 22) return out;
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) return out;
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (!/\.xml$/i.test(name) || local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    try { out.set(name, (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8')); } catch { continue; }
  }
  return out;
}

const _attr = (tag, name) => { const m = tag && tag.match(new RegExp(`\\s${name}="([^"]*)"`)); return m ? m[1] : null; };
const _num = (tag, name, d) => { const v = _attr(tag, name); return v !== null && Number.isFinite(Number(v)) ? Number(v) : d; };
const _unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
const _texts = (xml, tag) => (xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>[^<]*</${tag}>`, 'g')) || []).map((t) => _unxml(t.replace(/<[^>]+>/g, ''))).join('');
const _quote = (s) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return `"${t.length > 60 ? `${t.slice(0, 57)}...` : t}"`; };
const _in = (pt) => (pt / 72).toFixed(1);

const _FONT_WIDTH = [
  [/calibri|carlito|candara|corbel/i, 0.5],
  [/georgia|cambria|times|garamond|palatino|book|serif/i, 0.52],
  [/verdana|tahoma|trebuchet/i, 0.6],
  [/arial|helvetica|liberation|segoe|roboto|open sans|inter|lato|aptos|noto/i, 0.55],
];

function charWidth(font, bold) {
  const hit = _FONT_WIDTH.find(([re]) => re.test(font || ''));
  return (hit ? hit[1] : 0.56) * (bold ? 1.07 : 1);
}

function wrapLines(text, sizePt, widthPt, em) {
  const per = sizePt * em;
  let lines = 0;
  for (const raw of String(text).split('\n')) {
    lines++;
    let line = 0;
    for (const word of raw.split(/\s+/).filter(Boolean)) {
      let w = word.length * per;
      if (line && line + per + w <= widthPt) { line += per + w; continue; }
      if (line) { lines++; line = 0; }
      while (w > widthPt && widthPt > per) { lines++; w -= widthPt; }
      line = w;
    }
  }
  return lines;
}

const _longest = (text) => String(text).split(/\s+/).reduce((n, w) => Math.max(n, w.length), 0);

function _pptParas(xml) {
  return (xml.match(/<a:p[ >][\s\S]*?<\/a:p>/g) || []).map((p) => {
    const pPr = (p.match(/<a:pPr\b[^>]*>/) || [''])[0];
    const aft = p.match(/<a:spcAft>\s*<a:spcPts val="(\d+)"/);
    const ln = p.match(/<a:lnSpc>\s*<a:spcPct val="(\d+)"/);
    const end = (p.match(/<a:endParaRPr\b[^>]*>/) || [''])[0];
    let text = '', size = 0, bold = false, font = '';
    for (const r of p.match(/<a:r>[\s\S]*?<\/a:r>|<a:br\b[^>]*\/>/g) || []) {
      if (r.startsWith('<a:br')) { text += '\n'; continue; }
      const rPr = (r.match(/<a:rPr\b[^>]*>/) || [''])[0];
      size = Math.max(size, _num(rPr, 'sz', 0) / 100);
      bold = bold || _attr(rPr, 'b') === '1';
      font = font || ((r.match(/<a:latin typeface="([^"]*)"/) || [])[1] || '');
      text += _texts(r, 'a:t');
    }
    return { text, size: size || _num(end, 'sz', 1800) / 100, bold, font, marL: _num(pPr, 'marL', 0) / EMU_PT, after: aft ? Number(aft[1]) / 100 : 0, line: ln ? Number(ln[1]) / 100000 : 1 };
  });
}

function _parasHeight(paras, widthPt) {
  return paras.reduce((h, p, i) => {
    const lines = p.text.trim() ? wrapLines(p.text, p.size, Math.max(1, widthPt - p.marL), charWidth(p.font, p.bold)) : 1;
    return h + lines * p.size * 1.2 * p.line + (i < paras.length - 1 ? p.after : 0);
  }, 0);
}

function _xfrm(xml) {
  const x = (xml.match(/<(?:a|p):xfrm\b[^>]*>[\s\S]*?<\/(?:a|p):xfrm>/) || [''])[0];
  const off = (x.match(/<a:off\b[^>]*>/) || [''])[0];
  const ext = (x.match(/<a:ext\b[^>]*>/) || [''])[0];
  return { x: _num(off, 'x', 0) / EMU_PT, y: _num(off, 'y', 0) / EMU_PT, w: _num(ext, 'cx', 0) / EMU_PT, h: _num(ext, 'cy', 0) / EMU_PT };
}

function _pptSlideProblems(xml, n, slideH, problems) {
  let textBoxes = 0;
  const tops = [];
  for (const sp of xml.match(/<p:sp[ >][\s\S]*?<\/p:sp>/g) || []) {
    const body = (sp.match(/<p:txBody>[\s\S]*?<\/p:txBody>/) || [''])[0];
    if (!body) continue;
    const paras = _pptParas(body);
    if (!paras.some((p) => p.text.trim())) continue;
    textBoxes++;
    const box = _xfrm(sp);
    tops.push(box.y);
    const bodyPr = (body.match(/<a:bodyPr\b[^>]*>/) || [''])[0];
    if (_attr(bodyPr, 'wrap') === 'none' || !box.w || !box.h) continue;
    const w = box.w - (_num(bodyPr, 'lIns', 91440) + _num(bodyPr, 'rIns', 91440)) / EMU_PT;
    const h = box.h - (_num(bodyPr, 'tIns', 45720) + _num(bodyPr, 'bIns', 45720)) / EMU_PT;
    const ratio = _parasHeight(paras, w) / Math.max(1, h);
    if (ratio > LIMITS.overflow) {
      const name = textBoxes === 1 && box.y < 1.3 * 72 && paras.length === 1 ? 'title box' : 'text box';
      problems.push({ kind: 'overflow', where: `slide ${n}, ${name}`, detail: `the text needs about ${Math.round(ratio * 100)}% of the box height`, fix: true });
    }
  }
  for (const frame of xml.match(/<p:graphicFrame[ >][\s\S]*?<\/p:graphicFrame>/g) || []) {
    if (!frame.includes('<a:tbl>')) continue;
    const box = _xfrm(frame);
    const cols = (frame.match(/<a:gridCol\b[^>]*>/g) || []).map((g) => _num(g, 'w', 0) / EMU_PT);
    const narrow = new Set();
    let total = 0;
    for (const tr of frame.match(/<a:tr\b[^>]*>[\s\S]*?<\/a:tr>/g) || []) {
      let rowH = _num((tr.match(/<a:tr\b[^>]*>/) || [''])[0], 'h', 0) / EMU_PT;
      (tr.match(/<a:tc\b[^>]*>[\s\S]*?<\/a:tc>/g) || []).forEach((tc, i) => {
        const pr = (tc.match(/<a:tcPr\b[^>]*>/) || [''])[0];
        const w = (cols[i] || box.w / Math.max(1, cols.length)) - (_num(pr, 'marL', 91440) + _num(pr, 'marR', 91440)) / EMU_PT;
        const paras = _pptParas(tc);
        for (const p of paras) { if (_longest(p.text) * p.size * charWidth(p.font, p.bold) > w) narrow.add(i + 1); }
        rowH = Math.max(rowH, _parasHeight(paras, w) + (_num(pr, 'marT', 45720) + _num(pr, 'marB', 45720)) / EMU_PT);
      });
      total += rowH;
    }
    const where = `slide ${n}, table`;
    if (narrow.size) problems.push({ kind: 'table', where, detail: `${cols.length} columns; words in column${narrow.size > 1 ? 's' : ''} ${[...narrow].join(', ')} are wider than the column and break`, fix: true });
    const below = tops.filter((y) => y > box.y + 1);
    const room = (below.length ? Math.min(...below) : slideH) - box.y;
    if (room > 0 && total / room > LIMITS.overflow) {
      problems.push({ kind: 'overflow', where, detail: `the rows need about ${Math.round((total / room) * 100)}% of the room ${below.length ? 'above the text under the table' : 'left on the slide'}`, fix: true });
    }
  }
}

const _COVER = new Set(['title', 'section', 'closing']);
const _has = (v) => (Array.isArray(v) ? v.some(_has) : v && typeof v === 'object' ? Object.keys(v).length > 0 : String(v == null ? '' : v).trim().length > 0);
const _layoutKey = (s) => String(s.layout == null ? '' : s.layout).toLowerCase().replace(/[^a-z]/g, '');

function _slideShows(s) {
  const keys = [...PPTX_SLIDE_CONTENT.any, ...(PPTX_SLIDE_CONTENT[_layoutKey(s)] || [])];
  return keys.some((k) => _has(s[k]));
}

function checkPptx(buffer, spec, images, problems) {
  const zip = readZip(buffer);
  const pres = zip.get('ppt/presentation.xml') || '';
  const slideH = _num((pres.match(/<p:sldSz\b[^>]*>/) || [''])[0], 'cy', 6858000) / EMU_PT;
  const names = [...zip.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  let pictures = 0;
  names.forEach((name, i) => {
    const xml = zip.get(name);
    pictures += (xml.match(/<p:pic>/g) || []).length;
    _pptSlideProblems(xml, i + 1, slideH, problems);
  });
  const entries = pptSlidesOf(spec).filter((s) => s && typeof s === 'object');
  if (entries.length) {
    for (const s of entries) {
      if (!_COVER.has(_layoutKey(s)) && _has(s.title || s.heading) && !_slideShows(s)) problems.push({ kind: 'empty', where: `slide ${_quote(s.title || s.heading)}`, detail: 'only a title, nothing under it', fix: true });
    }
    const asked = Number.isInteger(spec.pages) && spec.pages > 0 ? spec.pages : 0;
    if (asked && names.length && names.length !== asked) problems.push({ kind: 'count', where: 'deck', detail: `it has ${names.length} slides, ${asked} were asked for`, fix: true });
  }
  if (images.length && !pictures && names.length) problems.push({ kind: 'image', where: 'deck', detail: `${images.length} picture${images.length > 1 ? 's were' : ' was'} given and none is on a slide`, fix: false });
}

function _docxBlocks(xml) {
  const at = xml.indexOf('<w:body>');
  const body = at < 0 ? '' : xml.slice(at);
  const blocks = [];
  const re = /<w:tbl>|<\/w:tbl>|<w:p\b[^>]*\/>|<w:p\b[^>]*>|<\/w:p>/g;
  let depth = 0, start = -1, m;
  while ((m = re.exec(body))) {
    const t = m[0];
    if (t === '<w:tbl>') { if (!depth) start = m.index; depth++; continue; }
    if (t === '</w:tbl>') { depth--; if (!depth) blocks.push({ kind: 'tbl', xml: body.slice(start, re.lastIndex), at: at + re.lastIndex }); continue; }
    if (depth) continue;
    if (t.endsWith('/>')) continue;
    if (t === '</w:p>') { if (start >= 0) blocks.push({ kind: 'p', xml: body.slice(start, re.lastIndex), at: at + re.lastIndex }); start = -1; continue; }
    start = m.index;
  }
  return blocks.map((b) => {
    if (b.kind === 'tbl') return b;
    const style = (b.xml.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || '';
    const level = (style.match(/^Heading([1-9])$/) || [])[1];
    return { ...b, style, level: level ? Number(level) : 0, text: _texts(b.xml, 'w:t'), drawing: b.xml.includes('<w:drawing'), field: /<w:fldChar|<w:instrText/.test(b.xml) };
  });
}

function _docxPageWidth(xml, from) {
  const rest = xml.slice(from);
  const sect = (rest.match(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/) || [''])[0];
  const size = (sect.match(/<w:pgSz\b[^>]*>/) || [''])[0];
  const mar = (sect.match(/<w:pgMar\b[^>]*>/) || [''])[0];
  const w = _num(size, 'w:w', 11906) - _num(mar, 'w:left', 1440) - _num(mar, 'w:right', 1440);
  return w / TWIP_PT;
}

function _tableWidth(where, cols, pagePt, problems) {
  const narrow = cols.map((c, i) => (c.longest > c.width ? i + 1 : 0)).filter(Boolean);
  if (!narrow.length) return;
  const need = cols.reduce((n, c) => n + Math.max(c.longest, c.width * 0.3) + c.pad, 0);
  const detail = need > pagePt
    ? `${cols.length} columns, wider than the page: it needs about ${_in(need)} in and the page has ${_in(pagePt)} in, so words break`
    : `words in column${narrow.length > 1 ? 's' : ''} ${narrow.join(', ')} are wider than the column and break`;
  problems.push({ kind: 'table', where, detail, fix: true });
}

function checkDocx(buffer, spec, images, problems) {
  const xml = readZip(buffer).get('word/document.xml') || '';
  const blocks = _docxBlocks(xml);
  let heading = null;
  let prev = 0;
  blocks.forEach((b, i) => {
    if (b.kind === 'p' && b.level) {
      if (b.level > prev + 1) problems.push({ kind: 'heading', where: `heading ${_quote(b.text)}`, detail: `level ${b.level} comes right after ${prev ? `level ${prev}` : 'the title'}, a level is skipped`, fix: true });
      prev = b.level;
      heading = b.text;
      let j = i + 1;
      while (j < blocks.length && !(blocks[j].kind === 'tbl' || blocks[j].level || blocks[j].drawing || (blocks[j].text || '').trim() || blocks[j].field)) j++;
      const next = blocks[j];
      if (!next || (next.level && next.level <= b.level)) problems.push({ kind: 'empty', where: `section ${_quote(b.text)}`, detail: 'the section is empty', fix: true });
      return;
    }
    if (b.kind !== 'tbl') return;
    const grid = (b.xml.match(/<w:gridCol\b[^>]*>/g) || []).map((g) => _num(g, 'w:w', 0));
    const rows = (b.xml.match(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/g) || []).map((tr) => tr.match(/<w:tc>[\s\S]*?<\/w:tc>/g) || []);
    const n = Math.max(grid.length, ...rows.map((r) => r.length), 0);
    if (!n) return;
    const page = _docxPageWidth(xml, b.at);
    const sum = grid.length === n && grid.every((g) => g > 0) ? grid.reduce((a, c) => a + c, 0) : 0;
    const cols = Array.from({ length: n }, (_, c) => ({ width: page * (sum ? grid[c] / sum : 1 / n) - 10.8, pad: 10.8, longest: 0 }));
    for (const r of rows) {
      r.forEach((tc, c) => {
        if (!cols[c]) return;
        for (const run of tc.match(/<w:r>[\s\S]*?<\/w:r>/g) || []) {
          const size = _num((run.match(/<w:sz\b[^>]*>/) || [''])[0], 'w:val', 22) / 2;
          const font = (run.match(/<w:rFonts\b[^>]*w:ascii="([^"]*)"/) || [])[1] || '';
          cols[c].longest = Math.max(cols[c].longest, _longest(_texts(run, 'w:t')) * size * charWidth(font, /<w:b\/>|<w:b /.test(run)));
        }
      });
    }
    _tableWidth(heading ? `table under ${_quote(heading)}` : 'table near the start', cols, page, problems);
  });
  const drawings = (xml.match(/<w:drawing/g) || []).length;
  if (images.length && !drawings) problems.push({ kind: 'image', where: 'document', detail: `${images.length} picture${images.length > 1 ? 's were' : ' was'} given and none is in the file`, fix: false });
}

function _sectionEmpty(s) {
  return ['body', 'bullets', 'numbered', 'callout', 'quote', 'figures', 'table', 'image', 'chart'].every((k) => !_has(s[k]));
}

function checkPdf(buffer, spec, images, problems) {
  const sections = Array.isArray(spec.sections) ? spec.sections.filter((s) => s && typeof s === 'object') : [];
  const page = 595.28 - 100;
  for (const s of sections) {
    if (_has(s.heading) && _sectionEmpty(s)) problems.push({ kind: 'empty', where: `section ${_quote(s.heading)}`, detail: 'the section is empty', fix: true });
    const t = s.table;
    if (!t || typeof t !== 'object') continue;
    const headers = Array.isArray(t.headers) ? t.headers : [];
    const rows = (Array.isArray(t.rows) ? t.rows : []).filter(Array.isArray);
    const n = Math.max(headers.length, ...rows.map((r) => r.length), 0);
    if (!n) continue;
    const shares = Array.isArray(t.widths) && t.widths.length === n ? t.widths.map(Number) : Array(n).fill(1);
    const total = shares.reduce((a, c) => a + c, 0) || n;
    const cols = shares.map((w) => ({ width: page * (w / total) - 8, pad: 8, longest: 0 }));
    [[headers, true], ...rows.map((r) => [r, false])].forEach(([r, bold]) => r.forEach((c, i) => {
      if (cols[i]) cols[i].longest = Math.max(cols[i].longest, _longest(String(c == null ? '' : c).replace(/\*\*|__/g, '')) * 9 * charWidth('Helvetica', bold));
    }));
    _tableWidth(`table in section ${_quote(s.heading || '')}`, cols, page, problems);
  }
  const count = madeNote(buffer);
  if (count) problems.push({ kind: 'count', where: 'PDF', detail: count.replace(/\.$/, ''), fix: true, noted: true });
}

function _missingPictures(spec, images, problems) {
  const list = [];
  if (spec.image != null) list.push(['the file', spec.image]);
  for (const key of ['sections', 'slides']) {
    (Array.isArray(spec[key]) ? spec[key] : []).forEach((s, i) => {
      if (s && typeof s === 'object' && s.image != null) list.push([`${key === 'slides' ? 'slide' : 'section'} ${i + 1 + (key === 'slides' && _has(spec.title) ? 1 : 0)}${_has(s.title || s.heading) ? ` (${_quote(s.title || s.heading)})` : ''}`, s.image]);
    });
  }
  for (const [where, field] of list) {
    const idx = typeof field === 'number' ? field : (field && typeof field === 'object' ? Number(field.index) || 0 : 0);
    const img = images[idx];
    if (!img || !img.buffer) problems.push({ kind: 'image', where, detail: 'a picture was asked for here and none was placed, because it is not available', fix: false });
  }
}

const _typeOf = (spec) => {
  const t = String((spec && spec.type) || '').toLowerCase();
  if (t) return { powerpoint: 'pptx', ppt: 'pptx', slides: 'pptx', deck: 'pptx', presentation: 'pptx', doc: 'docx', word: 'docx' }[t] || t;
  const ext = String((spec && spec.filename) || '').toLowerCase().match(/\.([a-z]+)$/);
  return ext ? ext[1] : 'pdf';
};

function inspect(spec, file, images = []) {
  const problems = [];
  try {
    const s = cleanSpec(spec) || {};
    const imgs = Array.isArray(images) ? images : [];
    const type = _typeOf(s);
    const buffer = file && file.buffer;
    if (type === 'pptx') checkPptx(buffer, s, imgs, problems);
    else if (type === 'docx') checkDocx(buffer, s, imgs, problems);
    else if (type === 'pdf') checkPdf(buffer, s, imgs, problems);
    else return problems;
    _missingPictures(s, imgs, problems);
  } catch { return problems; }
  return problems;
}

const score = (problems) => problems.reduce((n, p) => n + (WEIGHT[p.kind] || 1), 0);
const line = (p) => `${p.where}: ${p.detail}`;

function note(problems, fixed = false) {
  const left = problems.filter((p) => !p.noted);
  if (!left.length) return fixed ? `I checked the file before sending it and fixed ${problems.length ? 'some things' : 'what was not right'}.` : '';
  const shown = left.slice(0, LIMITS.listed).map(line);
  const more = left.length - shown.length;
  const start = fixed ? 'I checked the file before sending it and fixed some things, but some are still not right' : 'I checked the file before sending it and some things are still not right';
  return `${start}: ${shown.join('; ')}${more ? `; and ${more} more` : ''}.`;
}

const FIX_SYSTEM = `You correct a file spec. You get the JSON spec of a file and a list of problems found in the file built from it.
Reply with ONLY the corrected spec as one [FILE]...[/FILE] block, nothing else.
Keep the same type, filename and language. Keep all the content and its meaning, and change only what the problems need: shorten or split text that does not fit its box (move detail to another slide or to the speaker notes), split a table that is too wide or too long or give it fewer or shorter columns, fill an empty section from content already in the spec or remove it, fix heading levels so none is skipped, match the slide or page count asked for.
Never invent facts, names or numbers.`;

function fixMessage(spec, problems) {
  return `Problems:\n${problems.map((p) => `- ${line(p)}`).join('\n')}\n\nSpec:\n${JSON.stringify(spec)}`;
}

function parseFix(text) {
  const raw = String(text || '');
  const m = raw.match(/\[FILE\]([\s\S]*?)\[\/FILE\]/) || raw.match(/^\s*(\{[\s\S]*\})\s*$/);
  if (!m) return null;
  try {
    const spec = repairModelJson(m[1].trim());
    return spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : null;
  } catch { return null; }
}

function tokensOf(text) {
  const t = String(text == null ? '' : text);
  let wide = 0;
  for (const ch of t) { if (ch.codePointAt(0) > 0x7f) wide++; }
  return Math.ceil((t.length - wide) / 3 + wide);
}

const _NOT_CONTENT = new Set(['type', 'filename', 'layout', 'theme', 'kind', 'widths', 'headerFill', 'pages', 'level', 'index', 'landscape', 'toc', 'titlePage', 'pageNumbers', 'horizontal']);

function contentSize(v, key = '') {
  if (_NOT_CONTENT.has(key) || v == null || typeof v === 'boolean') return 0;
  if (Array.isArray(v)) return v.reduce((n, x) => n + contentSize(x), 0);
  if (typeof v === 'object') return Object.keys(v).reduce((n, k) => n + contentSize(v[k], k), 0);
  return String(v).replace(/\s+/g, ' ').trim().length;
}

function cutAnswer(text, finish, outTokens) {
  if (finish === 'length') return true;
  if (finish) return false;
  return !/\[\/FILE\]/.test(String(text || '')) && tokensOf(text) >= outTokens * 0.9;
}

const TIMEOUT = Symbol('timeout');
const STARTED = Symbol('started');
const GONE = Symbol('gone');

function _within(promise, ms, signal) {
  let timer;
  let onAbort;
  const waits = [
    Promise.resolve(promise),
    new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), Math.max(0, ms)); }),
  ];
  if (signal) waits.push(new Promise((resolve) => { onAbort = () => resolve(GONE); if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }));
  return Promise.race(waits).finally(() => { clearTimeout(timer); if (onAbort) signal.removeEventListener('abort', onAbort); });
}

const _running = new Map();

function _take(company, cap) {
  if (company == null) return () => {};
  const n = _running.get(company) || 0;
  if (n >= cap) return null;
  _running.set(company, n + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (_running.get(company) || 1) - 1;
    if (left > 0) _running.set(company, left); else _running.delete(company);
  };
}

function leftSignal(res) {
  const ctrl = new AbortController();
  const onClose = () => { if (!res.writableEnded) ctrl.abort(); };
  if (res.destroyed && !res.writableEnded) ctrl.abort(); else res.once('close', onClose);
  return { signal: ctrl.signal, done: () => res.removeListener('close', onClose) };
}

async function review({ spec, file, images = [], build, ask, onFix, company, signal, limits = {} }) {
  const L = { ...LIMITS, ...limits };
  const first = { spec, file, problems: inspect(spec, file, images) };
  const result = (best, round) => {
    const fixed = best !== first;
    return { spec: best.spec, file: best.file, problems: best.problems, round, fixed, note: note(best.problems, fixed), found: first.problems.length };
  };
  if (!first.problems.length) return result(first, 'none');
  const fixable = first.problems.filter((p) => p.fix);
  if (!fixable.length || typeof ask !== 'function' || typeof build !== 'function') return result(first, 'skipped');
  if (signal && signal.aborted) return result(first, 'gone');
  const text = JSON.stringify(spec);
  if (text.length > L.specChars || tokensOf(text) > L.outTokens * 0.8) return result(first, 'too_big');
  const release = _take(company, L.perCompany);
  if (!release) return result(first, 'busy');
  const stop = new AbortController();
  try {
    if (typeof onFix === 'function') onFix();
    let finish = null;
    let begin;
    const started = new Promise((resolve) => { begin = resolve; });
    const call = Promise.resolve(ask(FIX_SYSTEM, fixMessage(spec, fixable), { signal: stop.signal, onStart: () => begin(STARTED), onFinish: (r) => { finish = r; } }));
    let answer = await _within(Promise.race([started, call]), L.waitMs, signal);
    if (answer === STARTED) answer = await _within(call, L.modelMs, signal);
    if (answer === TIMEOUT || answer === GONE) {
      stop.abort();
      return result(first, answer === GONE ? 'gone' : 'timeout');
    }
    if (cutAnswer(answer, finish, L.outTokens)) return result(first, 'cut');
    const next = parseFix(answer);
    if (!next || _typeOf(cleanSpec(next)) !== _typeOf(cleanSpec(spec)) || emptyFileReason(next, images.length)) return result(first, 'invalid');
    if (contentSize(next) < contentSize(spec) * L.keep) return result(first, 'shrunk');
    const built = await _within(build(next), L.buildMs);
    if (built === TIMEOUT) return result(first, 'timeout');
    if (!built || !Buffer.isBuffer(built.buffer)) return result(first, 'invalid');
    const second = { spec: next, file: built, problems: inspect(next, built, images) };
    return result(score(second.problems) < score(first.problems) ? second : first, 'done');
  } catch {
    return result(first, 'failed');
  } finally {
    release();
  }
}

function savedAnswer(text, spec) {
  const t = String(text == null ? '' : text);
  if (!spec || typeof spec !== 'object') return t;
  return t.replace(/\[FILE\][\s\S]*?\[\/FILE\]/, () => `[FILE]${JSON.stringify(spec)}[/FILE]`);
}

module.exports = { LIMITS, FIX_SYSTEM, readZip, wrapLines, charWidth, inspect, review, note, parseFix, score, savedAnswer, tokensOf, contentSize, cutAnswer, leftSignal };
