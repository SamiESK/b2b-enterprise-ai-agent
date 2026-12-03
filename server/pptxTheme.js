'use strict';

const fs = require('fs');
const path = require('path');

const THEME_FILE = 'theme.json';
const MAX_THEME_BYTES = 64 * 1024;
const MAX_LOGO_BYTES = 2 * 1024 * 1024;
const LAYOUTS = { LAYOUT_WIDE: { w: 13.333, h: 7.5 }, LAYOUT_16x9: { w: 10, h: 5.625 }, LAYOUT_4x3: { w: 10, h: 7.5 } };
const LOGO_SLIDES = ['title', 'section', 'content', 'closing'];
const LOGO_PLACES = ['top-right', 'top-left', 'bottom-right', 'bottom-left'];

const NEUTRAL = Object.freeze({
  id: 'neutral',
  layout: 'LAYOUT_WIDE',
  fonts: { heading: 'Calibri', body: 'Calibri' },
  colors: {
    background: 'FFFFFF',
    text: '1F2937',
    muted: '6B7280',
    accent: '2F5D8A',
    titleBackground: '1F2937',
    titleText: 'FFFFFF',
    sectionBackground: '2F5D8A',
    sectionText: 'FFFFFF',
    tableHeader: '2F5D8A',
    tableHeaderText: 'FFFFFF',
    tableBorder: 'D1D5DB',
    tableStripe: 'F3F4F6',
    chart: ['2F5D8A', 'E07A3F', '3C9D6B', '8B5CF6', 'C2410C', '0E7490', 'B45309', '6B7280'],
  },
  sizes: { title: 40, subtitle: 20, heading: 28, body: 18, footer: 10, notes: 12 },
  footer: { text: '', slideNumber: true },
  logo: null,
});

const _HEX = /^#?([0-9a-f]{6})$/i;
const _FONT = /^[A-Za-z0-9 .'-]{1,40}$/;
const _NAME = /^[A-Za-z0-9_-]{1,64}$/;

function _log() { try { return require('./logger'); } catch { return console; } }

function _hex(v, fallback) {
  const m = typeof v === 'string' && v.trim().match(_HEX);
  return m ? m[1].toUpperCase() : fallback;
}

function _font(v, fallback) {
  return typeof v === 'string' && _FONT.test(v.trim()) ? v.trim() : fallback;
}

function _num(v, fallback, min, max) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function _text(v, max) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '';
}

function _logo(raw, folder) {
  if (!raw || typeof raw !== 'object' || !folder) return null;
  const file = typeof raw.file === 'string' ? raw.file.trim() : '';
  if (!file || path.basename(file) !== file) return null;
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : null;
  if (!mime) return null;
  const full = path.join(folder, file);
  if (!fs.existsSync(full)) return null;
  const st = fs.statSync(full);
  if (!st.isFile() || st.size === 0 || st.size > MAX_LOGO_BYTES) return null;
  const on = Array.isArray(raw.on) ? raw.on.filter((s) => LOGO_SLIDES.includes(s)) : LOGO_SLIDES.slice();
  return {
    data: `${mime};base64,${fs.readFileSync(full).toString('base64')}`,
    w: _num(raw.w, 1.4, 0.2, 6),
    h: _num(raw.h, 0.6, 0.2, 3),
    place: LOGO_PLACES.includes(raw.place) ? raw.place : 'top-right',
    on,
  };
}

function normalize(raw, folder) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const c = r.colors && typeof r.colors === 'object' ? r.colors : {};
  const f = r.fonts && typeof r.fonts === 'object' ? r.fonts : {};
  const s = r.sizes && typeof r.sizes === 'object' ? r.sizes : {};
  const ft = r.footer && typeof r.footer === 'object' ? r.footer : {};
  const N = NEUTRAL;
  const colors = {};
  for (const k of Object.keys(N.colors)) {
    if (k === 'chart') continue;
    colors[k] = _hex(c[k], N.colors[k]);
  }
  const chart = Array.isArray(c.chart) ? c.chart.map((x) => _hex(x, null)).filter(Boolean).slice(0, 12) : [];
  colors.chart = chart.length ? chart : N.colors.chart.slice();
  const sizes = {};
  for (const k of Object.keys(N.sizes)) sizes[k] = _num(s[k], N.sizes[k], 8, 72);
  return {
    id: _NAME.test(String(r.id || '')) ? String(r.id) : N.id,
    layout: LAYOUTS[r.layout] ? r.layout : N.layout,
    fonts: { heading: _font(f.heading, N.fonts.heading), body: _font(f.body, N.fonts.body) },
    colors,
    sizes,
    footer: { text: _text(ft.text, 120), slideNumber: ft.slideNumber === undefined ? N.footer.slideNumber : !!ft.slideNumber },
    logo: _logo(r.logo, folder),
  };
}

function _readFolder(folder) {
  const file = path.join(folder, THEME_FILE);
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > MAX_THEME_BYTES) throw new Error(`${THEME_FILE} is missing or larger than ${MAX_THEME_BYTES} bytes`);
  return normalize(JSON.parse(fs.readFileSync(file, 'utf8')), folder);
}

function candidates({ companyId, dir, name } = {}) {
  if (!dir || typeof dir !== 'string') return [];
  const out = [];
  if (companyId != null && _NAME.test(String(companyId))) out.push(path.join(dir, String(companyId)));
  const n = name && _NAME.test(String(name)) ? String(name) : 'default';
  out.push(path.join(dir, n));
  return out;
}

function loadTheme({ companyId, dir = process.env.QM_PPTX_THEME_DIR, name = process.env.QM_PPTX_THEME } = {}) {
  for (const folder of candidates({ companyId, dir, name })) {
    if (!fs.existsSync(path.join(folder, THEME_FILE))) continue;
    try {
      return _readFolder(folder);
    } catch (e) {
      _log().warn('filegen', `PowerPoint theme in ${path.basename(folder)} not used: ${e.message}`);
    }
  }
  return normalize({}, null);
}

module.exports = { NEUTRAL, LAYOUTS, THEME_FILE, normalize, candidates, loadTheme };
