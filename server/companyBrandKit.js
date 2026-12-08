'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const { pool } = require('./db');

const FOOTER_MAX = 100;
const LOGO_MAX_BYTES = 1024 * 1024;
const LOGO_MIN_PX = 32;
const LOGO_MAX_PX = 2000;
const PRIMARY_MIN_CONTRAST = 4.5;
const ACCENT_MIN_CONTRAST = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^#([0-9a-f]{6})$/i;
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const FONTS = Object.freeze({
  Calibri: 'sans',
  Arial: 'sans',
  Verdana: 'sans',
  Tahoma: 'sans',
  'Trebuchet MS': 'sans',
  Cambria: 'serif',
  Georgia: 'serif',
  Garamond: 'serif',
  'Times New Roman': 'serif',
  'Courier New': 'mono',
});
const FONT_NAMES = Object.keys(FONTS);
const PDF_FONT = { sans: 'Helvetica', serif: 'Times', mono: 'Courier' };
const FIELDS = ['primary', 'accent', 'headingFont', 'bodyFont', 'footer', 'enabled', 'logoOnEverySlide', 'logo'];

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function _company(companyId) {
  const s = String(companyId == null ? '' : companyId).trim();
  if (!UUID_RE.test(s)) throw httpError(404, 'not_found', 'No such company.');
  return s.toLowerCase();
}

function _luminance(hex) {
  const n = parseInt(hex, 16);
  const lin = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

function contrastWithWhite(hex) {
  return 1.05 / (_luminance(String(hex).replace(/^#/, '')) + 0.05);
}

function _colour(v, label, min, use) {
  if (v === null || v === '') return null;
  const m = typeof v === 'string' && v.trim().match(HEX_RE);
  if (!m) throw httpError(400, 'bad_colour', `The ${label} colour must look like #RRGGBB, for example #1A4F8B.`);
  const hex = m[1].toUpperCase();
  const ratio = contrastWithWhite(hex);
  if (ratio < min) {
    throw httpError(400, 'low_contrast', `The ${label} colour #${hex} is too light to read on a white page: ${use} need a contrast of at least ${min} to 1 and this one has ${ratio.toFixed(1)} to 1. Pick a darker colour.`);
  }
  return hex;
}

function _fontName(v, label) {
  if (v === null || v === '') return null;
  const want = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().toLowerCase() : '';
  const name = FONT_NAMES.find((f) => f.toLowerCase() === want);
  if (!name) throw httpError(400, 'bad_font', `The ${label} font must be one of: ${FONT_NAMES.join(', ')}.`);
  return name;
}

function _footer(v) {
  if (v === null || v === '') return null;
  if (typeof v !== 'string') throw httpError(400, 'bad_footer', 'The footer line must be plain text.');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) throw httpError(400, 'bad_footer', 'The footer line must be plain text on one line.');
  const t = v.replace(/\s+/g, ' ').trim();
  if (/[\r\n]/.test(v.trim())) throw httpError(400, 'bad_footer', 'The footer line must be plain text on one line.');
  if (t.length > FOOTER_MAX) throw httpError(400, 'footer_long', `The footer line can be up to ${FOOTER_MAX} characters; this one has ${t.length}.`);
  return t || null;
}

function _flag(v, name) {
  if (typeof v !== 'boolean') throw httpError(400, 'bad_flag', `Send ${name} as true or false.`);
  return v;
}

function clean(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const unknown = Object.keys(b).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw httpError(400, 'unknown_field', `A brand kit has no ${unknown.join(', ')}. It has: primary, accent, headingFont, bodyFont, footer, logoOnEverySlide, enabled.`);
  const out = {};
  if (b.primary !== undefined) out.primary_color = _colour(b.primary, 'primary', PRIMARY_MIN_CONTRAST, 'headings');
  if (b.accent !== undefined) out.accent_color = _colour(b.accent, 'accent', ACCENT_MIN_CONTRAST, 'key figures and lines');
  if (b.headingFont !== undefined) out.heading_font = _fontName(b.headingFont, 'heading');
  if (b.bodyFont !== undefined) out.body_font = _fontName(b.bodyFont, 'body');
  if (b.footer !== undefined) out.footer_text = _footer(b.footer);
  if (b.enabled !== undefined) out.enabled = _flag(b.enabled, 'enabled');
  if (b.logoOnEverySlide !== undefined) out.logo_every_slide = _flag(b.logoOnEverySlide, 'logoOnEverySlide');
  if (b.logo !== undefined) {
    if (b.logo !== null) throw httpError(400, 'bad_logo', 'Upload the logo as a file; send logo as null to take it off.');
    out.logo = null; out.logo_mime = null; out.logo_hash = null; out.logo_width = null; out.logo_height = null;
  }
  if (!Object.keys(out).length) throw httpError(400, 'nothing_to_change', 'Nothing to change.');
  return out;
}

function _pngInfo(buf) {
  if (buf.length < 33 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
  const depth = buf[24], colour = buf[25];
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colour];
  if (!channels || !width || !height) return null;
  const data = [];
  let off = 8, ended = false;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const end = off + 12 + len;
    if (end > buf.length) return null;
    const type = buf.toString('latin1', off + 4, off + 8);
    if ((zlib.crc32 ? zlib.crc32(buf.subarray(off + 4, off + 8 + len)) : buf.readUInt32BE(end - 4)) !== buf.readUInt32BE(end - 4)) return null;
    if (type === 'IDAT') data.push(buf.subarray(off + 8, off + 8 + len));
    if (type === 'IEND') { ended = true; break; }
    off = end;
  }
  if (!ended || !data.length) return null;
  return { width, height, depth, colour, channels, interlaced: buf[28] === 1, data: Buffer.concat(data) };
}

function _pngPixelsOk(info) {
  if (info.width > LOGO_MAX_PX || info.height > LOGO_MAX_PX) return true;
  const row = Math.ceil((info.width * info.channels * info.depth) / 8) + 1;
  const most = row * info.height + (info.interlaced ? info.height * 8 + 64 : 0);
  try {
    const raw = zlib.inflateSync(info.data, { maxOutputLength: most + 1 });
    return info.interlaced ? raw.length > 0 : raw.length === row * info.height;
  } catch { return false; }
}

function _jpegSize(buf) {
  let off = 2;
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) return null;
    const marker = buf[off + 1];
    if (marker === 0xff) { off++; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { off += 2; continue; }
    off += 2 + buf.readUInt16BE(off + 2);
  }
  return null;
}

function _jpegDecodes(buf) {
  try {
    const d = require('jpeg-js').decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 5, maxMemoryUsageInMB: 64 });
    return d.width > 0 && d.height > 0;
  } catch { return false; }
}

function checkLogo(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.alloc(0);
  if (!buf.length) throw httpError(400, 'bad_logo', 'Send the logo file: a PNG or JPEG image.');
  if (buf.length > LOGO_MAX_BYTES) throw httpError(413, 'logo_large', `The logo can be up to 1 MB; this file is ${(buf.length / 1048576).toFixed(1)} MB.`);
  let mime, size;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
    const info = _pngInfo(buf);
    if (!info) throw httpError(400, 'bad_logo', 'The logo file starts like a PNG but is damaged or cut short. Save it again and send it once more.');
    if (info.depth === 16) throw httpError(400, 'bad_logo', 'The logo is a 16-bit PNG. Save it as a normal 8-bit PNG and send it again.');
    if (!_pngPixelsOk(info)) throw httpError(400, 'bad_logo', 'The logo file starts like a PNG but is damaged or cut short. Save it again and send it once more.');
    mime = 'image/png'; size = info;
  } else if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    size = _jpegSize(buf);
    if (!size || !size.width || !size.height) throw httpError(400, 'bad_logo', 'The logo file starts like a JPEG but is damaged or cut short. Save it again and send it once more.');
    mime = 'image/jpeg';
  } else {
    throw httpError(400, 'bad_logo', 'The logo must be a PNG or JPEG image. This file is neither, whatever its name says.');
  }
  if (size.width < LOGO_MIN_PX || size.height < LOGO_MIN_PX) throw httpError(400, 'logo_small', `The logo must be at least ${LOGO_MIN_PX} by ${LOGO_MIN_PX} pixels; this one is ${size.width} by ${size.height}.`);
  if (size.width > LOGO_MAX_PX || size.height > LOGO_MAX_PX) throw httpError(400, 'logo_big', `The logo can be up to ${LOGO_MAX_PX} by ${LOGO_MAX_PX} pixels; this one is ${size.width} by ${size.height}.`);
  if (mime === 'image/jpeg' && !_jpegDecodes(buf)) throw httpError(400, 'bad_logo', 'The logo file starts like a JPEG but is damaged or cut short. Save it again and send it once more.');
  return { buffer: buf, mime, width: size.width, height: size.height, hash: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16) };
}

const COLS = 'company_id, enabled, primary_color, accent_color, heading_font, body_font, footer_text, logo_every_slide, logo_mime, logo_hash, logo_width, logo_height, octet_length(logo) AS logo_bytes, updated_at';

function view(r) {
  if (!r) return null;
  return {
    enabled: r.enabled !== false,
    primary: r.primary_color ? `#${r.primary_color}` : null,
    accent: r.accent_color ? `#${r.accent_color}` : null,
    headingFont: r.heading_font || null,
    bodyFont: r.body_font || null,
    footer: r.footer_text || null,
    logoOnEverySlide: r.logo_every_slide === true,
    logo: r.logo_mime ? { type: r.logo_mime, bytes: Number(r.logo_bytes) || 0, width: r.logo_width, height: r.logo_height, hash: r.logo_hash } : null,
    pdfFonts: { heading: PDF_FONT[FONTS[r.heading_font || r.body_font] || 'sans'], body: PDF_FONT[FONTS[r.body_font] || 'sans'] },
    updatedAt: r.updated_at == null ? null : new Date(r.updated_at).toISOString(),
  };
}

async function get(companyId, { db = pool } = {}) {
  const id = _company(companyId);
  const { rows } = await db.query(`SELECT ${COLS} FROM company_brand_kits WHERE company_id = $1`, [id]);
  return view(rows[0]);
}

async function _upsert(id, patch, by, db) {
  const cols = Object.keys(patch);
  const vals = cols.map((c) => patch[c]);
  const { rows } = await db.query(
    `INSERT INTO company_brand_kits (company_id, updated_by, ${cols.join(', ')})
     VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')})
     ON CONFLICT (company_id) DO UPDATE SET updated_by = EXCLUDED.updated_by, updated_at = NOW(), ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}
     RETURNING ${COLS}`,
    [id, by || null, ...vals]
  );
  return view(rows[0]);
}

async function set(companyId, body, { by = null, db = pool } = {}) {
  const id = _company(companyId);
  return _upsert(id, clean(body), by, db);
}

async function setLogo(companyId, buffer, { by = null, db = pool } = {}) {
  const id = _company(companyId);
  const lg = checkLogo(buffer);
  return _upsert(id, { logo: lg.buffer, logo_mime: lg.mime, logo_hash: lg.hash, logo_width: lg.width, logo_height: lg.height }, by, db);
}

async function remove(companyId, { db = pool } = {}) {
  const id = _company(companyId);
  const r = await db.query('DELETE FROM company_brand_kits WHERE company_id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'no_kit', 'This company has no brand kit.');
  return { removed: true };
}

async function forFiles(companyId, { db = pool } = {}) {
  const s = String(companyId == null ? '' : companyId).trim();
  if (!UUID_RE.test(s)) return null;
  const { rows } = await db.query(
    `SELECT primary_color, accent_color, heading_font, body_font, footer_text, logo_every_slide, logo, logo_mime
       FROM company_brand_kits WHERE company_id = $1 AND enabled`,
    [s.toLowerCase()]
  );
  const r = rows[0];
  if (!r) return null;
  if (!r.primary_color && !r.accent_color && !r.heading_font && !r.body_font && !r.footer_text && !r.logo) return null;
  return {
    primary: r.primary_color || null,
    accent: r.accent_color || null,
    headingFont: r.heading_font || null,
    bodyFont: r.body_font || null,
    headingFamily: r.heading_font ? FONTS[r.heading_font] || 'sans' : null,
    bodyFamily: r.body_font ? FONTS[r.body_font] || 'sans' : null,
    footer: r.footer_text || '',
    logo: r.logo ? { buffer: Buffer.from(r.logo), mime: r.logo_mime } : null,
    logoOnEverySlide: r.logo_every_slide === true,
  };
}

function summary(kit) {
  if (!kit) return 'no brand kit';
  const parts = [];
  if (kit.primary) parts.push(`primary ${kit.primary}`);
  if (kit.accent) parts.push(`accent ${kit.accent}`);
  if (kit.headingFont) parts.push(`headings in ${kit.headingFont}`);
  if (kit.bodyFont) parts.push(`text in ${kit.bodyFont}`);
  if (kit.footer) parts.push('a footer line');
  if (kit.logo) parts.push('a logo');
  return `${kit.enabled ? 'on' : 'off'}${parts.length ? `: ${parts.join(', ')}` : ''}`;
}

module.exports = {
  FONTS, FONT_NAMES, FOOTER_MAX, LOGO_MAX_BYTES, LOGO_MIN_PX, LOGO_MAX_PX, PRIMARY_MIN_CONTRAST, ACCENT_MIN_CONTRAST,
  clean, checkLogo, contrastWithWhite, view, get, set, setLogo, remove, forFiles, summary,
};
