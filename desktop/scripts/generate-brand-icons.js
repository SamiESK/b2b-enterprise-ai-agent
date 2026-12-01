#!/usr/bin/env node
/**
 * Generates every QuickMind app icon that is not Windows-specific, from the
 * white brain mark (icons/1-icon.png) on the shared graphite-gradient tile
 * (scripts/brand-tile.js):
 *
 *   assets/icons/icon.icns        macOS app bundle (16–1024, @1x/@2x)
 *   assets/icons/dock-icon.png    macOS Dock, set at runtime (512)
 *   mcp/icon-{64,128}.png         the local MCP server's icon
 *   ../server/assets/connector-icon-{64,128}.png   Claude connector + its sign-in page
 *   ../mobile/assets/icon.png     iOS/Android app icon (1024, full-bleed square)
 *   ../brand/                     the website pack (PNG sizes, favicon.ico, apple-touch)
 *   ../server/assets/             the API's favicon, apple-touch icon and 512px icon
 *
 * macOS icons follow Apple's grid: the tile is 824/1024 of the canvas with a
 * transparent margin; the others are the tile edge to edge. Windows icons come
 * from scripts/generate-win-icons.js (same tile, per-size tuning for the
 * taskbar and tray). Run both after changing the tile or the mark.
 */
'use strict';

const sharp = require('sharp');
const path = require('path');
const fs = require('fs');
const { tileSvg } = require('./brand-tile');

const DESKTOP = path.join(__dirname, '..');
const REPO = path.join(DESKTOP, '..');
const MARK = path.join(DESKTOP, 'icons', '1-icon.png');   // white brain on transparent, 1080px

const MAC_INSET = 100 / 1024;     // Apple's app-icon grid
const LOGO = 0.62;                // mark width as a share of the tile

let _mark;
async function mark() {
  if (!_mark) _mark = await sharp(MARK).trim().png().toBuffer();
  return _mark;
}

/** One icon at a native pixel size. mode: 'mac' (grid margin, rounded),
 *  'tile' (edge to edge, rounded), 'square' (edge to edge, square corners). */
async function render(size, mode = 'tile') {
  const inset = mode === 'mac' ? Math.round(size * MAC_INSET) : 0;
  const radius = mode === 'square' ? 0 : 0.225;
  const tile = size - inset * 2;
  const small = size <= 48;
  const logoPx = Math.max(1, Math.round(tile * (small ? 0.70 : LOGO)));
  const logo = await sharp(await mark())
    .resize(logoPx, logoPx, { fit: 'contain', kernel: 'lanczos3', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .toBuffer();
  let img = sharp(tileSvg(size, { inset, radius })).composite([{ input: logo, gravity: 'center' }]);
  if (small) img = img.sharpen({ sigma: 0.5 });
  if (mode === 'square') img = img.flatten({ background: '#28282c' });   // no alpha for iOS
  return img.png().toBuffer();
}

async function write(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  console.log('[brand-icons]', path.relative(REPO, file));
}

/** ICNS with PNG payloads — the modern types macOS reads at every size. */
async function icns(file) {
  const types = [
    ['icp4', 16, 'mac'], ['ic11', 32, 'mac'], ['icp5', 32, 'mac'], ['ic12', 64, 'mac'],
    ['ic07', 128, 'mac'], ['ic13', 256, 'mac'], ['ic08', 256, 'mac'], ['ic14', 512, 'mac'],
    ['ic09', 512, 'mac'], ['ic10', 1024, 'mac'],
  ];
  const parts = [];
  for (const [type, size, mode] of types) {
    const png = await render(size, mode);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    parts.push(head, png);
  }
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  await write(file, Buffer.concat([head, body]));
}

function ico(frames) {
  const dir = 6 + frames.length * 16;
  const out = Buffer.alloc(dir + frames.reduce((s, f) => s + f.buf.length, 0));
  out.writeUInt16LE(0, 0); out.writeUInt16LE(1, 2); out.writeUInt16LE(frames.length, 4);
  let off = dir;
  frames.forEach((f, i) => {
    const b = 6 + i * 16, s = f.size >= 256 ? 0 : f.size;
    out.writeUInt8(s, b); out.writeUInt8(s, b + 1); out.writeUInt16LE(1, b + 4); out.writeUInt16LE(32, b + 6);
    out.writeUInt32LE(f.buf.length, b + 8); out.writeUInt32LE(off, b + 12);
    f.buf.copy(out, off); off += f.buf.length;
  });
  return out;
}

async function main() {
  // macOS
  await icns(path.join(DESKTOP, 'assets', 'icons', 'icon.icns'));
  await write(path.join(DESKTOP, 'assets', 'icons', 'dock-icon.png'), await render(512, 'mac'));
  // Claude connector (served by the API) and the dormant local MCP server
  for (const px of [64, 128]) {
    await write(path.join(REPO, 'server', 'assets', `connector-icon-${px}.png`), await render(px, 'tile'));
    await write(path.join(DESKTOP, 'mcp', `icon-${px}.png`), await render(px, 'tile'));
  }
  // Mobile: one 1024 square; iOS and Android apply their own masks
  await write(path.join(REPO, 'mobile', 'assets', 'icon.png'), await render(1024, 'square'));
  // Website pack
  const brand = path.join(REPO, 'brand');
  for (const px of [1024, 512, 256, 128]) await write(path.join(brand, `quickmind-icon-${px}.png`), await render(px, 'tile'));
  await write(path.join(brand, 'apple-touch-icon.png'), await render(180, 'square'));
  for (const px of [32, 16]) await write(path.join(brand, `favicon-${px}.png`), await render(px, 'tile'));
  const favFrames = [];
  for (const s of [16, 32, 48]) favFrames.push({ size: s, buf: await render(s, 'tile') });
  await write(path.join(brand, 'favicon.ico'), ico(favFrames));
  // The API serves these too (server/index.js): its favicon, and the PNG the
  // Claude directory listing links to.
  for (const f of ['favicon.ico', 'apple-touch-icon.png', 'quickmind-icon-512.png']) {
    await write(path.join(REPO, 'server', 'assets', f), fs.readFileSync(path.join(brand, f)));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
