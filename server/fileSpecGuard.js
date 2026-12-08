'use strict';

const { checkDiagram, diagramNote } = require('./diagramLayout');

const THIN_TEXT_CHARS = 200;

const _NOT_CONTENT = new Set(['type', 'filename', 'title', 'heading', 'caption', 'image', 'name', 'headers', 'level', 'toc', 'titlePage', 'pageNumbers', 'pages', 'landscape', 'widths', 'headerFill', 'theme']);

function _len(v) {
  if (v == null) return 0;
  if (typeof v === 'string') return v.trim().length;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).length;
  if (Array.isArray(v)) return v.reduce((n, x) => n + _len(x), 0);
  if (typeof v === 'object') {
    return Object.entries(v).reduce((n, [k, x]) => (_NOT_CONTENT.has(k) ? n : n + _len(x)), 0);
  }
  return 0;
}

function specWantsImages(spec) {
  if (!spec || typeof spec !== 'object') return false;
  if (spec.image != null) return true;
  return ['sections', 'slides'].some((k) => Array.isArray(spec[k]) && spec[k].some((s) => s && s.image != null));
}

function contentSize(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return 0;
  const slideTitles = Array.isArray(spec.slides) ? spec.slides.reduce((n, s) => n + (s && typeof s === 'object' ? _len(s.title) : 0), 0) : 0;
  return _len(spec) + slideTitles;
}

function emptyFileReason(spec, imageCount = 0) {
  const images = Number(imageCount) || 0;
  const size = contentSize(spec);
  if (specWantsImages(spec) && images === 0 && size < THIN_TEXT_CHARS) return 'no_images';
  if (size === 0 && images === 0) return 'no_content';
  return null;
}

const _LATER = /\b(?:i\s*(?:will|'ll|am going to|'m going to)|we\s*(?:will|'ll)|going to|about to)\b[^.?!\n]{0,40}\b(?:provide|send|share|attach|upload|give|paste|add)\b/i;
const _LATER_2 = /\b(?:images?|photos?|pictures?|files?|documents?|content|details|data|text)\b[^.?!\n]{0,30}\b(?:i\s*(?:will|'ll)|that i\s*(?:will|'ll))\b[^.?!\n]{0,20}\b(?:provide|send|share|attach|upload|give|paste)\b/i;

function contentComesLater(command) {
  const c = String(command || '');
  return _LATER.test(c) || _LATER_2.test(c);
}

const SLIDE_LAYOUTS = ['title', 'section', 'bullets', 'two-columns', 'picture', 'big-number', 'table', 'chart', 'diagram', 'closing'];
const _LAYOUT_KEYS = new Set(SLIDE_LAYOUTS.map((l) => l.replace(/[^a-z]/g, '')));
const _HEX = /^#?([0-9a-f]{6})$/i;
const _FONT = /^[A-Za-z0-9 .'-]{1,40}$/;
const _THEME_COLORS = ['background', 'text', 'muted', 'accent', 'titleBackground', 'titleText', 'sectionBackground', 'sectionText', 'tableHeader', 'tableHeaderText', 'tableBorder', 'tableStripe'];

const _isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const _str = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');
const _hex = (v) => { const m = typeof v === 'string' && v.trim().match(_HEX); return m ? m[1].toUpperCase() : null; };

function _set(out, key, value) {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) delete out[key];
  else out[key] = value;
}

function _bool(out, key) {
  if (!(key in out)) return;
  const v = out[key];
  _set(out, key, v === true || v === 'true' ? true : undefined);
}

function _items(v) {
  const list = Array.isArray(v) ? v : (typeof v === 'string' ? v.split('\n') : []);
  return list.map((b) => {
    if (_isObj(b)) {
      const text = _str(b.text, 2000);
      const level = Math.min(2, Math.max(0, Math.round(Number(b.level)) || 0));
      return text ? (level ? { text, level } : text) : null;
    }
    return _str(b, 2000) || null;
  }).filter(Boolean);
}

function _note(v, second) {
  if (_isObj(v)) {
    const text = _str(v.text, 4000);
    const extra = _str(v[second], 200);
    if (!text && !extra) return undefined;
    return extra ? { text, [second]: extra } : text;
  }
  return _str(v, 4000) || undefined;
}

function _figures(v) {
  return (Array.isArray(v) ? v : []).map((f) => {
    const value = _str(_isObj(f) ? f.value : f, 40);
    const label = _isObj(f) ? _str(f.label, 120) : '';
    return value ? { value, label } : null;
  }).filter(Boolean);
}

function _table(t) {
  if (!_isObj(t)) return t;
  const out = { ...t };
  if ('widths' in out) {
    const w = Array.isArray(out.widths) ? out.widths.map(Number) : [];
    const cols = Math.max(Array.isArray(out.headers) ? out.headers.length : 0, ...(Array.isArray(out.rows) ? out.rows : []).map((r) => (Array.isArray(r) ? r.length : 1)), 0);
    _set(out, 'widths', w.length && w.length === cols && w.every((x) => Number.isFinite(x) && x > 0) ? w : undefined);
  }
  if ('headerFill' in out) _set(out, 'headerFill', _hex(out.headerFill));
  return out;
}

function _theme(v) {
  if (!_isObj(v)) return undefined;
  const colors = {};
  const c = _isObj(v.colors) ? v.colors : {};
  for (const k of _THEME_COLORS) { const h = _hex(c[k]); if (h) colors[k] = h; }
  const chart = Array.isArray(c.chart) ? c.chart.map(_hex).filter(Boolean).slice(0, 12) : [];
  if (chart.length) colors.chart = chart;
  const fonts = {};
  const f = _isObj(v.fonts) ? v.fonts : {};
  for (const k of ['heading', 'body']) { if (typeof f[k] === 'string' && _FONT.test(f[k].trim())) fonts[k] = f[k].trim(); }
  const out = {};
  if (Object.keys(colors).length) out.colors = colors;
  if (Object.keys(fonts).length) out.fonts = fonts;
  return Object.keys(out).length ? out : undefined;
}

const _NOTES = new WeakMap();
const _DRAWN = { pptx: 'pptx', ppt: 'pptx', powerpoint: 'pptx', slides: 'pptx', deck: 'pptx', presentation: 'pptx', docx: 'docx' };

function _diagram(out, notes, where, drawn, typeName) {
  if (!('diagram' in out)) return;
  const res = checkDiagram(out.diagram);
  if (res.ok && drawn) { out.diagram = res.diagram; return; }
  delete out.diagram;
  const list = Array.isArray(out.bullets) ? out.bullets : (typeof out.bullets === 'string' && out.bullets.trim() ? out.bullets.split('\n') : []);
  if (res.labels.length) out.bullets = [...list, ...res.labels];
  const reason = res.ok ? `${typeName} files hold no editable shapes` : res.reason;
  notes.push(diagramNote(reason, where));
}

function _where(title, word) {
  const t = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  return t ? `${word} "${t.length > 60 ? `${t.slice(0, 60)}...` : t}"` : '';
}

function _section(sec, notes, drawn, typeName) {
  if (!_isObj(sec)) return sec;
  const out = { ...sec };
  _diagram(out, notes, _where(out.heading, 'in'), drawn, typeName);
  if ('level' in out) { const n = Math.round(Number(out.level)); _set(out, 'level', n >= 1 && n <= 3 ? n : undefined); }
  if ('numbered' in out) _set(out, 'numbered', _items(out.numbered));
  if ('callout' in out) _set(out, 'callout', _note(out.callout, 'title'));
  if ('quote' in out) _set(out, 'quote', _note(out.quote, 'by'));
  if ('figures' in out) _set(out, 'figures', _figures(out.figures));
  _bool(out, 'landscape');
  if ('table' in out) out.table = _table(out.table);
  return out;
}

function _slide(sl, notes, drawn, typeName) {
  if (!_isObj(sl)) return sl;
  const out = { ...sl };
  _diagram(out, notes, _where(out.title || out.heading, 'on the slide'), drawn, typeName);
  if (out.diagram && !['title', 'section', 'closing'].includes(String(out.layout || '').toLowerCase())) out.layout = 'diagram';
  if (!out.diagram && String(out.layout || '').toLowerCase() === 'diagram') delete out.layout;
  if ('layout' in out) {
    const key = String(out.layout == null ? '' : out.layout).toLowerCase().replace(/[^a-z]/g, '');
    _set(out, 'layout', _LAYOUT_KEYS.has(key) ? SLIDE_LAYOUTS.find((l) => l.replace(/[^a-z]/g, '') === key) : undefined);
  }
  for (const k of ['left', 'right']) {
    if (k in out) _set(out, k, typeof out[k] === 'string' ? _str(out[k], 2000) : _items(out[k]));
  }
  for (const k of ['leftTitle', 'rightTitle', 'label']) { if (k in out) _set(out, k, _str(out[k], 200)); }
  if ('number' in out) _set(out, 'number', _str(out.number, 40));
  if ('table' in out) out.table = _table(out.table);
  return out;
}

function cleanSpec(spec) {
  if (!_isObj(spec)) return spec;
  const out = { ...spec };
  for (const k of ['toc', 'titlePage', 'pageNumbers']) _bool(out, k);
  for (const k of ['header', 'footer']) { if (k in out) _set(out, k, typeof out[k] === 'string' ? _str(out[k], 200) : undefined); }
  if ('pages' in out) { const n = Number(out.pages); _set(out, 'pages', Number.isInteger(n) && n >= 1 && n <= 500 ? n : undefined); }
  if ('theme' in out) _set(out, 'theme', _theme(out.theme));
  const notes = [];
  const type = String(out.type || '').trim().toLowerCase().replace(/^\./, '');
  const kind = _DRAWN[type];
  const typeName = (type === 'md' || type === 'markdown' ? 'Markdown' : type.toUpperCase()) || 'These';
  if (Array.isArray(out.sections)) out.sections = out.sections.map((x) => _section(x, notes, !!kind, typeName));
  if (Array.isArray(out.slides)) out.slides = out.slides.map((x) => _slide(x, notes, kind === 'pptx', typeName));
  if (notes.length) _NOTES.set(out, notes);
  return out;
}

const _MADE = new WeakMap();

function specNotes(spec) {
  return (spec && typeof spec === 'object' && _NOTES.get(spec)) || [];
}

function recordMade(buffer, info) {
  if (buffer && typeof buffer === 'object') _MADE.set(buffer, { ...(_MADE.get(buffer) || {}), ...info });
}

function madeNote(buffer) {
  const info = buffer && typeof buffer === 'object' ? _MADE.get(buffer) : null;
  if (!info) return '';
  return [_pageNote(info), ...(info.notes || [])].filter(Boolean).join(' ');
}

function _pageNote(info) {
  if (!info.asked) return '';
  const n = (count) => `${count} page${count === 1 ? '' : 's'}`;
  if (info.type === 'docx') return `Word sets the page count when it opens the file, so the ${n(info.asked)} asked for could not be checked here.`;
  if (info.pages === info.asked) return '';
  if (info.pages > info.asked) return `The PDF has ${n(info.pages)}, not the ${info.asked} asked for: the content does not fit on ${n(info.asked)}, even with smaller text${info.titlePage ? ', and the title page takes one' : ''}.`;
  return `The PDF has ${n(info.pages)}, not the ${info.asked} asked for: the content fills only ${n(info.pages)}.`;
}

function noteFor(reason) {
  if (reason === 'no_images') {
    return 'I did not create the file: the images for it are not available in this conversation. Attach them again and I will build it.';
  }
  if (reason === 'no_content') {
    return 'I did not create the file because there is nothing to put in it yet. Send the content and I will build it.';
  }
  return '';
}

module.exports = { THIN_TEXT_CHARS, SLIDE_LAYOUTS, specWantsImages, contentSize, emptyFileReason, contentComesLater, noteFor, cleanSpec, specNotes, recordMade, madeNote };
