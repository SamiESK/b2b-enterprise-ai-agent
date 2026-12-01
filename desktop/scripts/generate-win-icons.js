#!/usr/bin/env node
/**
 * Generates Windows app/taskbar + tray icons from the square white logo.
 *
 *   icons/icon-win.png         — 256x256 (graphite-gradient rounded bg + white logo)
 *   icons/icon-win.ico         — multi-size ICO for the exe + BrowserWindow icon
 *   icons/tray-win-rounded.png — 32x32 preview
 *   icons/tray-win-rounded.ico — multi-size ICO handed straight to new Tray(path)
 *
 * Why this looks crisp where the old one was blurry:
 *   The taskbar ("running app") icon was a single 256px PNG that Windows
 *   downscaled to ~24-32px on the fly — soft, smeared corners. Here every ICO
 *   frame is rendered NATIVELY at its target pixel size: the rounded tile
 *   background is drawn from vector at that size, the logo is downscaled with
 *   Lanczos3, and small frames get a light sharpen so the mark stays legible.
 *   Windows then picks the DPI-correct embedded frame instead of resampling.
 */

'use strict';

const sharp = require('sharp');
const path  = require('path');
const fs    = require('fs');

const ROOT      = path.join(__dirname, '..');
const ICONS_DIR = path.join(ROOT, 'icons');
// The brain mark as BLACK strokes on transparent (512x512). We invert it to
// white below (icon-white.png is a blank white square — not the logo).
const SRC_PNG   = path.join(ICONS_DIR, 'icon-black-transparent.png');

// The shared graphite-gradient tile (scripts/brand-tile.js) — the same one
// the macOS, mobile and connector icons use.
const { tileSvg } = require('./brand-tile');
// The .ico writer (one, shared with scripts/company-build.js).
const { buildIco } = require('./ico');

/**
 * Render one icon frame at a native pixel size:
 *   rounded gradient tile  +  centered white brain logo.
 *
 * It's always the real detailed brain (never a featureless blob). At small
 * sizes the brain is rendered LARGER (fills the tile, less tile padding) so
 * the strokes have more pixels and read as a bold brain instead of a smudge,
 * then a light sharpen recovers edge definition. Large frames keep the roomier
 * approved app-icon framing.
 */
async function renderFrame(size) {
  const radius = Math.round(size * 0.225);          // Windows squircle-ish corner
  const small  = size <= 48;
  const tray   = size <= 32;                          // tray / small taskbar sizes
  // Smaller logo (more tile padding) at small sizes; roomier framing at large.
  // Large frames match the macOS / connector / website framing (the mark at
  // ~62% of the tile); small ones stay bigger so the strokes survive 16–48px.
  const scale  = tray ? 0.74 : small ? 0.80 : 0.64;
  const logoPx = Math.max(1, Math.round(size * scale));

  // 1. Rounded gradient background, drawn from vector at native size (crisp edges).
  const bgSvg = tileSvg(size, { radius: radius / size });
  const bg = await sharp(bgSvg).png().toBuffer();

  // 2. Logo: invert the black-on-transparent brain to white, downscale crisply.
  let logo = await sharp(SRC_PNG)
    .negate({ alpha: false })
    .resize(logoPx, logoPx, { fit: 'contain', kernel: 'lanczos3',
      background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .toBuffer();

  // At tray sizes the thin strokes downscale to muddy grays. Boost contrast
  // (push partial pixels toward solid white / transparent) so they read crisp.
  if (tray) logo = await sharp(logo).linear(1.7, -89).toBuffer();

  // 3. Composite, then sharpen small frames to recover edge definition.
  let frame = sharp(bg).composite([{ input: logo, gravity: 'center' }]);
  if (small) frame = frame.sharpen({ sigma: tray ? 0.5 : 0.6 });
  return frame.png().toBuffer();
}

async function writeIco(sizes, outPath) {
  const frames = [];
  for (const s of sizes) frames.push({ size: s, buf: await renderFrame(s) });
  fs.writeFileSync(outPath, buildIco(frames));
  console.log('[generate-win-icons] Written', outPath, '(' + sizes.join(',') + ')');
}

async function main() {
  if (!fs.existsSync(SRC_PNG)) {
    console.error('[generate-win-icons] Source not found:', SRC_PNG);
    process.exit(1);
  }

  // App / taskbar PNG preview (256) + multi-size ICO used by the exe + window.
  fs.writeFileSync(path.join(ICONS_DIR, 'icon-win.png'), await renderFrame(256));
  console.log('[generate-win-icons] Written', path.join(ICONS_DIR, 'icon-win.png'));
  await writeIco([16, 24, 32, 48, 64, 128, 256], path.join(ICONS_DIR, 'icon-win.ico'));

  // Tray: dense small sizes for every DPI scale Windows asks for.
  fs.writeFileSync(path.join(ICONS_DIR, 'tray-win-rounded.png'), await renderFrame(32));
  console.log('[generate-win-icons] Written', path.join(ICONS_DIR, 'tray-win-rounded.png'));
  await writeIco([16, 20, 24, 32, 40, 48, 64], path.join(ICONS_DIR, 'tray-win-rounded.ico'));
}

main().catch((e) => { console.error(e); process.exit(1); });
