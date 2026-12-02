#!/usr/bin/env node

'use strict';

const sharp = require('sharp');
const path  = require('path');
const fs    = require('fs');

const ROOT      = path.join(__dirname, '..');
const ICONS_DIR = path.join(ROOT, 'icons');
const SRC_PNG   = path.join(ICONS_DIR, 'icon-black-transparent.png');

const { tileSvg } = require('./brand-tile');
const { buildIco } = require('./ico');

async function renderFrame(size) {
  const radius = Math.round(size * 0.225);
  const small  = size <= 48;
  const tray   = size <= 32;
  const scale  = tray ? 0.74 : small ? 0.80 : 0.64;
  const logoPx = Math.max(1, Math.round(size * scale));

  const bgSvg = tileSvg(size, { radius: radius / size });
  const bg = await sharp(bgSvg).png().toBuffer();

  let logo = await sharp(SRC_PNG)
    .negate({ alpha: false })
    .resize(logoPx, logoPx, { fit: 'contain', kernel: 'lanczos3',
      background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .toBuffer();

  if (tray) logo = await sharp(logo).linear(1.7, -89).toBuffer();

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

  fs.writeFileSync(path.join(ICONS_DIR, 'icon-win.png'), await renderFrame(256));
  console.log('[generate-win-icons] Written', path.join(ICONS_DIR, 'icon-win.png'));
  await writeIco([16, 24, 32, 48, 64, 128, 256], path.join(ICONS_DIR, 'icon-win.ico'));

  fs.writeFileSync(path.join(ICONS_DIR, 'tray-win-rounded.png'), await renderFrame(32));
  console.log('[generate-win-icons] Written', path.join(ICONS_DIR, 'tray-win-rounded.png'));
  await writeIco([16, 20, 24, 32, 40, 48, 64], path.join(ICONS_DIR, 'tray-win-rounded.ico'));
}

main().catch((e) => { console.error(e); process.exit(1); });
