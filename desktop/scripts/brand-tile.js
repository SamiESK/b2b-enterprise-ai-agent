'use strict';
/**
 * The QuickMind app-icon tile, in one place: a rounded square with a soft
 * vertical graphite gradient (light at the top, darker at the bottom) behind
 * the white brain mark. Chosen 2026-09-23 over the old near-black #1E1E1E /
 * charcoal #16171E tiles, which read as a harsh black square next to other
 * apps. Every generated app icon — macOS, Windows, mobile, the Claude
 * connector, the website pack — is drawn from these values.
 */

const TOP = { r: 78, g: 78, b: 84 };
const BOTTOM = { r: 40, g: 40, b: 44 };

const rgb = (c) => `rgb(${c.r},${c.g},${c.b})`;

/** SVG for the tile background at a native pixel size. `inset` leaves a
 *  transparent margin (the macOS icon grid); `radius` 0 gives a full-bleed
 *  square (iOS masks its own corners). */
function tileSvg(size, { inset = 0, radius = 0.225 } = {}) {
  const w = size - inset * 2;
  const r = Math.round(w * radius);
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">`
    + '<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">'
    + `<stop offset="0" stop-color="${rgb(TOP)}"/><stop offset="1" stop-color="${rgb(BOTTOM)}"/>`
    + '</linearGradient></defs>'
    + `<rect x="${inset}" y="${inset}" width="${w}" height="${w}" rx="${r}" ry="${r}" fill="url(#g)"/></svg>`
  );
}

module.exports = { TOP, BOTTOM, tileSvg };
