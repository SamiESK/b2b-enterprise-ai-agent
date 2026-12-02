'use strict';


const OPAQUE_ALPHA = 40;

const MIN_OPAQUE_RATIO = 0.04;

const FLAT_TOLERANCE = 10;

const COLLISION_LIMIT = 4;

const GRID = 6;

function fingerprintBitmap(bmp, width, height) {
  if (!bmp || !width || !height) return null;
  if (bmp.length < width * height * 4) return null;

  const cells = new Array(GRID * GRID);
  for (let cy = 0; cy < GRID; cy++) {
    for (let cx = 0; cx < GRID; cx++) {
      const x0 = Math.floor((cx * width) / GRID);
      const x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * width) / GRID));
      const y0 = Math.floor((cy * height) / GRID);
      const y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * height) / GRID));

      let b = 0, g = 0, r = 0, a = 0, n = 0;
      for (let y = y0; y < y1 && y < height; y++) {
        for (let x = x0; x < x1 && x < width; x++) {
          const i = (y * width + x) * 4;
          b += bmp[i]; g += bmp[i + 1]; r += bmp[i + 2]; a += bmp[i + 3];
          n++;
        }
      }
      if (!n) { cells[cy * GRID + cx] = '0000'; continue; }
      const q = (v) => (Math.round(v / n / 17) & 0xf).toString(16);
      cells[cy * GRID + cx] = q(b) + q(g) + q(r) + q(a);
    }
  }
  return cells.join('');
}

function isBlankBitmap(bmp, width, height) {
  if (!bmp || !width || !height) return true;
  const total = width * height;
  if (bmp.length < total * 4) return true;
  let opaque = 0;
  for (let i = 3; i < total * 4; i += 4) {
    if (bmp[i] >= OPAQUE_ALPHA) opaque++;
  }
  return (opaque / total) < MIN_OPAQUE_RATIO;
}

function isFlatBitmap(bmp, width, height) {
  if (!bmp || !width || !height) return false;
  const total = width * height;
  if (bmp.length < total * 4) return false;

  let minB = 255, maxB = 0, minG = 255, maxG = 0, minR = 255, maxR = 0;
  let opaque = 0;
  for (let i = 0; i < total * 4; i += 4) {
    if (bmp[i + 3] < OPAQUE_ALPHA) continue;
    opaque++;
    const b = bmp[i], g = bmp[i + 1], r = bmp[i + 2];
    if (b < minB) minB = b; if (b > maxB) maxB = b;
    if (g < minG) minG = g; if (g > maxG) maxG = g;
    if (r < minR) minR = r; if (r > maxR) maxR = r;
  }
  if (opaque < 12) return false;
  return (maxB - minB) <= FLAT_TOLERANCE
      && (maxG - minG) <= FLAT_TOLERANCE
      && (maxR - minR) <= FLAT_TOLERANCE;
}

function createIconLedger({ limit = COLLISION_LIMIT } = {}) {
  const byPrint = new Map();
  const condemned = new Set();

  return {
    record(bundlePath, print) {
      if (!print || !bundlePath) return { generic: false, alsoDrop: [] };
      if (condemned.has(print)) return { generic: true, alsoDrop: [] };

      let paths = byPrint.get(print);
      if (!paths) { paths = new Set(); byPrint.set(print, paths); }
      const isNew = !paths.has(bundlePath);
      paths.add(bundlePath);

      if (paths.size < limit) return { generic: false, alsoDrop: [] };

      condemned.add(print);
      const alsoDrop = isNew
        ? [...paths].filter(p => p !== bundlePath)
        : [];
      return { generic: true, alsoDrop };
    },

    isCondemned(print) { return !!print && condemned.has(print); },

    _size() { return byPrint.size; },
  };
}

function judgeIconBitmap(bmp, width, height) {
  const print = fingerprintBitmap(bmp, width, height);
  if (!print) return { ok: false, reason: 'undecodable', print: null };
  if (isBlankBitmap(bmp, width, height)) return { ok: false, reason: 'blank', print };
  if (isFlatBitmap(bmp, width, height)) return { ok: false, reason: 'flat', print };
  return { ok: true, reason: 'ok', print };
}

function bplistIconName(buf) {
  const FALLBACK = 'AppIcon';
  try {
    if (!buf || typeof buf.indexOf !== 'function') return FALLBACK;
    const KEY = 'CFBundleIconFile';
    const at = buf.indexOf(KEY, 0, 'latin1');
    if (at < 0) return FALLBACK;

    let i = at + KEY.length;
    const marker = buf[i];
    if (marker === undefined) return FALLBACK;

    if ((marker & 0xf0) !== 0x50) return FALLBACK;
    let len = marker & 0x0f;
    i += 1;
    if (len === 0xf) {
      const intMarker = buf[i];
      if (intMarker === undefined || (intMarker & 0xf0) !== 0x10) return FALLBACK;
      const nbytes = 1 << (intMarker & 0x0f);
      i += 1;
      if (nbytes > 4 || i + nbytes > buf.length) return FALLBACK;
      len = 0;
      for (let k = 0; k < nbytes; k++) len = (len << 8) | buf[i + k];
      i += nbytes;
    }
    if (!len || len > 64 || i + len > buf.length) return FALLBACK;

    const name = buf.toString('latin1', i, i + len).trim();
    if (!/^[\w .-]+$/.test(name)) return FALLBACK;
    return name;
  } catch { return FALLBACK; }
}

module.exports = {
  bplistIconName,
  fingerprintBitmap,
  isBlankBitmap,
  isFlatBitmap,
  judgeIconBitmap,
  createIconLedger,
  OPAQUE_ALPHA,
  MIN_OPAQUE_RATIO,
  FLAT_TOLERANCE,
  COLLISION_LIMIT,
  GRID,
};
