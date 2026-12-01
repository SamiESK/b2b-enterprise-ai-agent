'use strict';

/**
 * macAppIcon.js — tell a real macOS app icon apart from a placeholder.
 *
 * THE BUG THIS EXISTS FOR
 * -----------------------
 * `app.getFileIcon()` is NSWorkspace-backed and never reports failure. Ask it
 * for the icon of a bundle LaunchServices can't resolve and it hands back the
 * GENERIC APPLICATION ICON — a plain light-grey rounded square — as a perfectly
 * valid 32×32 image. `isEmpty()` is false. `getSize()` is right. Every guard we
 * had passed it, so a total extraction failure reached the UI looking exactly
 * like a success, and the picker rendered a row of identical white squares.
 *
 * The renderer already has the correct fallback for a MISSING icon: a coloured
 * letter tile. It never got the chance, because nothing upstream could tell
 * that the icon it was holding meant nothing.
 *
 * WHAT COUNTS AS A PLACEHOLDER
 * ----------------------------
 * Three independent tests, because macOS has more than one way to hand back
 * nothing and the next OS version may invent another:
 *
 *   1. BLANK    — effectively no opaque pixels. Renders as an invisible gap.
 *   2. FLAT     — opaque but with no internal detail: one colour, no edges. No
 *                 real app icon looks like this; every placeholder does.
 *   3. COLLIDING — byte-identical to the icon of several OTHER apps. Two apps
 *                 sharing an icon is possible (an app and its helper); four is
 *                 not, and the shared image is whatever placeholder the system
 *                 is currently handing out. This is the net that catches a
 *                 placeholder we've never seen, without having to describe it.
 *
 * Everything here is pure and works on a raw BGRA bitmap, so the interesting
 * decisions are unit-testable without a Mac or an Electron main process. The
 * Electron-facing wrapper is `resolveMacAppIcon` in macCapture.js.
 */

/** Below this alpha a pixel contributes nothing you can see. */
const OPAQUE_ALPHA = 40;

/** A real icon has at least this share of its pixels opaque. */
const MIN_OPAQUE_RATIO = 0.04;

/** Channel spread, 0–255, under which a region counts as one flat colour. */
const FLAT_TOLERANCE = 10;

/**
 * How many DIFFERENT bundles must share one fingerprint before we call it a
 * placeholder. Two apps legitimately share an icon (an app and its helper, or
 * an app aliased into two locations); by four it is the system's stand-in.
 */
const COLLISION_LIMIT = 4;

/** Fingerprint grid — 6×6 average cells. Coarse enough to be stable across
 *  scale factors, fine enough that two real icons never collide. */
const GRID = 6;

/**
 * Average the bitmap down to a GRID×GRID map of cells and return it as hex.
 *
 * Deliberately coarse: the same app resolved through two different code paths
 * (native, then AppleScript) can differ by a pixel of antialiasing, and we want
 * those to compare EQUAL so the collision counter doesn't miss them. Two
 * genuinely different app icons disagree on far more than this can hide.
 *
 * @param {Buffer|Uint8Array} bmp  raw BGRA, row-major, 4 bytes per pixel
 * @param {number} width
 * @param {number} height
 * @returns {string|null} hex fingerprint, or null if the bitmap is unusable
 */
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
      // One hex nibble per channel — quantising to 16 levels is what makes two
      // renders of the same icon land on the same string.
      const q = (v) => (Math.round(v / n / 17) & 0xf).toString(16);
      cells[cy * GRID + cx] = q(b) + q(g) + q(r) + q(a);
    }
  }
  return cells.join('');
}

/**
 * Effectively nothing there — fewer opaque pixels than any real icon has.
 */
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

/**
 * One flat colour with no internal detail.
 *
 * A real icon — even a monochrome one — has edges, and edges mean the channel
 * values spread. A placeholder square does not. Measured over OPAQUE pixels
 * only, so a normal icon's transparent margin doesn't read as detail.
 */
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
  if (opaque < 12) return false;   // too little to judge — let blank/collision decide
  return (maxB - minB) <= FLAT_TOLERANCE
      && (maxG - minG) <= FLAT_TOLERANCE
      && (maxR - minR) <= FLAT_TOLERANCE;
}

/**
 * Remembers which fingerprint each bundle resolved to, so an image handed out
 * for many unrelated apps can be recognised as the system's stand-in without
 * anyone having to describe what it looks like.
 *
 * Keyed by fingerprint → set of bundle paths. Once a fingerprint is shared by
 * COLLISION_LIMIT distinct bundles it is condemned, and every bundle already
 * holding it is reported so the caller can drop those too.
 */
function createIconLedger({ limit = COLLISION_LIMIT } = {}) {
  /** @type {Map<string, Set<string>>} */
  const byPrint = new Map();
  /** @type {Set<string>} */
  const condemned = new Set();

  return {
    /**
     * Record that `bundlePath` resolved to `print`.
     * @returns {{ generic: boolean, alsoDrop: string[] }}
     *   `generic` — this icon is a placeholder, do not use it.
     *   `alsoDrop` — bundles that were given this same icon EARLIER and are now
     *   known to be holding a placeholder. Empty unless this call is the one
     *   that tipped the fingerprint over the limit.
     */
    record(bundlePath, print) {
      if (!print || !bundlePath) return { generic: false, alsoDrop: [] };
      if (condemned.has(print)) return { generic: true, alsoDrop: [] };

      let paths = byPrint.get(print);
      if (!paths) { paths = new Set(); byPrint.set(print, paths); }
      const isNew = !paths.has(bundlePath);
      paths.add(bundlePath);

      if (paths.size < limit) return { generic: false, alsoDrop: [] };

      condemned.add(print);
      // Only the call that crossed the line owes the caller a cleanup list.
      const alsoDrop = isNew
        ? [...paths].filter(p => p !== bundlePath)
        : [];
      return { generic: true, alsoDrop };
    },

    /** Has this exact image already been condemned? */
    isCondemned(print) { return !!print && condemned.has(print); },

    /** Test seam. */
    _size() { return byPrint.size; },
  };
}

/**
 * The whole verdict for one freshly-extracted icon, minus the ledger.
 *
 * @returns {{ ok: boolean, reason: string, print: string|null }}
 */
function judgeIconBitmap(bmp, width, height) {
  const print = fingerprintBitmap(bmp, width, height);
  if (!print) return { ok: false, reason: 'undecodable', print: null };
  if (isBlankBitmap(bmp, width, height)) return { ok: false, reason: 'blank', print };
  if (isFlatBitmap(bmp, width, height)) return { ok: false, reason: 'flat', print };
  return { ok: true, reason: 'ok', print };
}

/**
 * Pull CFBundleIconFile out of a BINARY plist, without parsing one.
 *
 * We used to give up the moment Info.plist turned out to be binary and answer
 * 'AppIcon'. Xcode writes binary plists by default, so that was most of the
 * Mac: we then went looking for an AppIcon.icns that mostly isn't there
 * (Slack's is electron.icns) and fell through to the next source every time.
 *
 * A bplist stores every string length-prefixed in a flat object table, and the
 * value for a key sits immediately after the key. That's enough to answer one
 * question without becoming a plist library — decode the string object that
 * follows the key, and refuse anything that doesn't look like a filename, on
 * the grounds that it means we misread the table.
 *
 * @param {Buffer} buf  the whole Info.plist
 * @returns {string} the declared icon name, or 'AppIcon' when unreadable
 */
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

    // 0x5N = ASCII string, N = length. N of 0xF means the length is its own
    // integer object immediately after.
    if ((marker & 0xf0) !== 0x50) return FALLBACK;
    let len = marker & 0x0f;
    i += 1;
    if (len === 0xf) {
      const intMarker = buf[i];                       // 0x1N ⇒ 2^N bytes, big-endian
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
