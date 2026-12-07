#!/usr/bin/env node
'use strict';


const fs = require('fs');
const path = require('path');
const edition = require('../lib/edition');
const companyFeed = require('../lib/companyFeed');
const { MEETING_ENGINE_RESOURCES } = require('../lib/companyFeatures');
const { buildIco, pngFromRgba } = require('./ico');

const ROOT = path.resolve(__dirname, '..');
const OUT_REL = 'build/company';
const DEFAULT_API = 'https://api.tryquickmind.com';

const UNBUILDABLE = /[\\/:*?"<>|`$]/;

function buildableCompany({ companyId, name }) {
  const c = edition.parseCompany({ companyId, name });
  if (!c) throw new Error(`Not a company: id ${JSON.stringify(companyId)}, name ${JSON.stringify(name)}.`);
  if (UNBUILDABLE.test(c.name)) {
    throw new Error(`"${c.name}" has a character an app name cannot carry (\\ / : * ? " < > | \` $). Rename the company in the License Manager.`);
  }
  if (!/[\p{L}\p{N}]/u.test(c.name)) throw new Error(`"${c.name}" has no letters or numbers.`);
  return c;
}

function packageName(company) {
  const slug = company.name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || `app-${company.id.slice(0, 8)}`;
}

function updateHost(build) {
  const entry = [].concat((build && build.publish) || []).find((p) => p && p.provider === 'generic' && p.url);
  if (!entry) throw new Error('package.json has no generic publish feed to put the company\'s under.');
  return entry.url;
}

function rename(s, name) {
  return String(s)
    .replace(/\bQUICK\s?MIND\b/g, name.toUpperCase())
    .replace(/Quick\s?Mind/g, name)
    .replace(/Quick\s?Dot/g, 'MagicDot');
}

function _resourceTo(r) {
  if (typeof r === 'string') return path.posix.basename(r.replace(/\\/g, '/'));
  return r && typeof r.to === 'string' ? r.to.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '') : '';
}

function withoutMeetingEngine(list) {
  return (Array.isArray(list) ? list : []).filter((r) => !MEETING_ENGINE_RESOURCES.includes(_resourceTo(r)));
}

const MEETING_ONLY_INFO = Object.freeze(['NSSpeechRecognitionUsageDescription', 'NSAudioCaptureUsageDescription']);

function stripMeetingInfo(appPath, { exec = null, exists = fs.existsSync } = {}) {
  if (!exists(path.join(appPath, 'Contents', 'Resources', 'company.json'))) return [];
  const run = exec || ((file, args) => require('child_process').execFileSync(file, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const removed = [];
  for (const key of MEETING_ONLY_INFO) {
    try { run('/usr/bin/plutil', ['-extract', key, 'raw', plist]); } catch { continue; }
    run('/usr/bin/plutil', ['-remove', key, plist]);
    removed.push(key);
  }
  return removed;
}

function companyConfig(build, { companyId, name, installName = null, dir = OUT_REL }) {
  const company = buildableCompany({ companyId, name });
  const install = installName ? buildableCompany({ companyId, name: installName }).name : company.name;
  const at = (f) => `${dir}/${f}`;
  const c = JSON.parse(JSON.stringify(build || {}));

  c.appId = edition.appIdFor(company.id);
  c.productName = install;
  c.copyright = '';
  c.extraMetadata = {
    ...(c.extraMetadata || {}),
    name: packageName({ ...company, name: install }),
    description: company.name,
    author: { name: company.name },
  };
  c.protocols = [];
  c.publish = [{ provider: 'generic', url: companyFeed.companyFeedUrl(updateHost(build), company.id), channel: 'latest' }];
  c.directories = { ...(c.directories || {}), output: 'dist-company' };
  c.extraResources = [
    ...withoutMeetingEngine(c.extraResources),
    { from: at('company.json'), to: 'company.json' },
    { from: at('company-logo.png'), to: 'company-logo.png' },
  ];

  const info = {};
  for (const [k, v] of Object.entries((c.mac && c.mac.extendInfo) || {})) {
    info[k] = typeof v === 'string' ? rename(v, company.name) : v;
  }
  if ('NSAppleEventsUsageDescription' in info) {
    info.NSAppleEventsUsageDescription = `${company.name} uses AppleScript to detect the focused app and paste results.`;
  }
  for (const k of MEETING_ONLY_INFO) delete info[k];
  info.CFBundleDisplayName = company.name;
  if ('NSScreenRecordingUsageDescription' in info) {
    info.NSScreenRecordingUsageDescription = `${company.name} captures your screen to provide context-aware AI responses about what you're looking at.`;
  }
  if ('NSMicrophoneUsageDescription' in info) {
    info.NSMicrophoneUsageDescription = `${company.name} uses the microphone for voice commands and dictation.`;
  }
  const ownIcon = (file) => ({ from: at(file), to: 'company-icon.png' });
  c.mac = {
    ...(c.mac || {}),
    icon: at('icon-mac.png'),
    target: [{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }],
    extendInfo: info,
    extraResources: [...withoutMeetingEngine(c.mac && c.mac.extraResources), ownIcon('icon-mac.png')],
  };
  c.dmg = { ...(c.dmg || {}), title: company.name, artifactName: '${productName}-${version}.${ext}' };
  delete c.dmg.icon;

  c.win = {
    ...(c.win || {}),
    icon: at('icon-win.ico'),
    target: ['nsis'],
    extraResources: [
      ...withoutMeetingEngine(c.win && c.win.extraResources),
      ownIcon('icon-win.png'),
      { from: at('icon-win.ico'), to: 'company-icon.ico' },
    ],
  };
  c.nsis = {
    ...(c.nsis || {}),
    shortcutName: company.name,
    uninstallDisplayName: company.name,
    artifactName: '${productName}-Setup-${version}.${ext}',
    installerSidebar: at('installer-sidebar.bmp'),
    uninstallerSidebar: at('installer-sidebar.bmp'),
    installerHeader: at('installer-header.bmp'),
  };
  for (const k of ['installerIcon', 'uninstallerIcon', 'installerHeaderIcon']) delete c.nsis[k];
  return c;
}


function logoStats(pixels, width, height) {
  let opaque = 0, lumSum = 0, lumW = 0;
  const edge = [0, 0, 0, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = pixels[i + 3] / 255;
      if (a >= 0.5) opaque++;
      if (a > 0) {
        const lum = (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255;
        lumSum += lum * a;
        lumW += a;
      }
      if ((x === 0 || y === 0 || x === width - 1 || y === height - 1) && a >= 0.5) {
        edge[0] += pixels[i]; edge[1] += pixels[i + 1]; edge[2] += pixels[i + 2]; edge[3]++;
      }
    }
  }
  const hex = (n) => Math.round(n).toString(16).padStart(2, '0');
  return {
    fill: opaque / (width * height || 1),
    lum: lumW ? lumSum / lumW : 0,
    edge: edge[3] ? `#${hex(edge[0] / edge[3])}${hex(edge[1] / edge[3])}${hex(edge[2] / edge[3])}` : null,
    aspect: width / (height || 1),
  };
}

function artPlan({ fill, lum, edge, aspect }) {
  if (fill >= 0.9) {
    if (Math.abs(aspect - 1) <= 0.05) return { background: edge || '#ffffff', inset: 0 };
    return { background: edge || '#ffffff', inset: 0.08 };
  }
  return { background: lum > 0.62 ? '#16181d' : '#ffffff', inset: 0.16 };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawTile(ctx, img, plan, x, y, s, { radius = s * 0.225, shadow = false } = {}) {
  ctx.save();
  if (shadow) {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.28)';
    ctx.shadowBlur = s * 0.034;
    ctx.shadowOffsetY = s * 0.012;
  }
  roundRect(ctx, x, y, s, s, radius);
  ctx.fillStyle = plan.background || '#ffffff';
  ctx.fill();
  ctx.restore();

  ctx.save();
  roundRect(ctx, x, y, s, s, radius);
  ctx.clip();
  const inner = s * (1 - 2 * plan.inset);
  const k = Math.min(inner / img.width, inner / img.height);
  const w = img.width * k;
  const h = img.height * k;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, x + (s - w) / 2, y + (s - h) / 2, w, h);
  ctx.restore();
}


const WIN_ICO_SIZES = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 128, 256];

const WIN_TASKBAR = { light: [243, 243, 243], dark: [32, 32, 32] };
const WIN_EDGE = { width: 0.03, alpha: 0.6, faint: 1.5, share: 0.6 };

const _LIN = Array.from({ length: 256 }, (_, v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const _luminance = (r, g, b) => 0.2126 * _LIN[r] + 0.7152 * _LIN[g] + 0.0722 * _LIN[b];
const _contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

function faintShare(pixels) {
  const light = _luminance(...WIN_TASKBAR.light);
  const dark = _luminance(...WIN_TASKBAR.dark);
  let all = 0, onLight = 0, onDark = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (a < 128) continue;
    const l = _luminance(pixels[i], pixels[i + 1], pixels[i + 2]);
    all += a;
    if (_contrast(l, light) < WIN_EDGE.faint) onLight += a;
    if (_contrast(l, dark) < WIN_EDGE.faint) onDark += a;
  }
  return all ? { light: onLight / all, dark: onDark / all } : { light: 0, dark: 0 };
}

function logoBounds(pixels, width, height, minAlpha = 26) {
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] < minAlpha) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

const _hexOf = (rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

function winPlan(stats, faint = { light: 0, dark: 0 }) {
  if (stats.fill >= 0.9) return { ...artPlan(stats), tile: true };
  if (faint.light >= WIN_EDGE.share) return { tile: false, edge: _hexOf(WIN_TASKBAR.dark), for: 'light' };
  if (faint.dark >= WIN_EDGE.share) return { tile: false, edge: _hexOf(WIN_TASKBAR.light), for: 'dark' };
  return { tile: false, edge: null };
}

function drawWinFrame(ctx, img, plan, bounds, s) {
  if (plan.tile) {
    const m = (s * 16) / 512;
    drawTile(ctx, img, plan, m, m, s - 2 * m, { radius: (s - 2 * m) * 0.2 });
    return;
  }
  const { createCanvas } = require('@napi-rs/canvas');
  const b = bounds || { x: 0, y: 0, w: img.width, h: img.height };
  const edge = plan.edge ? Math.max(1, s * WIN_EDGE.width) : 0;
  const room = s - 2 * (Math.max(1, s * 0.03) + edge);
  const k = Math.min(room / b.w, room / b.h);
  const w = b.w * k;
  const h = b.h * k;
  const logo = createCanvas(s, s);
  const lx = logo.getContext('2d');
  lx.imageSmoothingEnabled = true;
  lx.imageSmoothingQuality = 'high';
  lx.drawImage(img, b.x, b.y, b.w, b.h, (s - w) / 2, (s - h) / 2, w, h);
  if (edge) {
    const shape = createCanvas(s, s);
    const sx = shape.getContext('2d');
    sx.drawImage(logo, 0, 0);
    sx.globalCompositeOperation = 'source-in';
    sx.fillStyle = plan.edge;
    sx.fillRect(0, 0, s, s);
    const wide = createCanvas(s, s);
    const wx = wide.getContext('2d');
    for (let i = 0; i < 24; i++) {
      const t = (i / 24) * Math.PI * 2;
      wx.drawImage(shape, Math.cos(t) * edge, Math.sin(t) * edge);
    }
    wx.drawImage(shape, 0, 0);
    ctx.globalAlpha = WIN_EDGE.alpha;
    ctx.drawImage(wide, 0, 0);
    ctx.globalAlpha = 1;
  }
  ctx.drawImage(logo, 0, 0);
}

function bleed(pixels, width, height) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (!a) continue;
    r += pixels[i] * a; g += pixels[i + 1] * a; b += pixels[i + 2] * a; n += a;
  }
  if (!n) return pixels;
  const known = new Uint8Array(width * height);
  for (let p = 0; p < width * height; p++) {
    if (pixels[p * 4 + 3]) { known[p] = 1; continue; }
    pixels[p * 4] = Math.round(r / n);
    pixels[p * 4 + 1] = Math.round(g / n);
    pixels[p * 4 + 2] = Math.round(b / n);
  }
  for (let ring = 0; ring < 3; ring++) {
    const found = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        if (known[p]) continue;
        let rr = 0, gg = 0, bb = 0, c = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy;
            if ((!dx && !dy) || xx < 0 || yy < 0 || xx >= width || yy >= height || !known[yy * width + xx]) continue;
            const q = (yy * width + xx) * 4;
            rr += pixels[q]; gg += pixels[q + 1]; bb += pixels[q + 2]; c++;
          }
        }
        if (c) found.push(p, Math.round(rr / c), Math.round(gg / c), Math.round(bb / c));
      }
    }
    if (!found.length) break;
    for (let i = 0; i < found.length; i += 4) {
      const p = found[i];
      pixels[p * 4] = found[i + 1]; pixels[p * 4 + 1] = found[i + 2]; pixels[p * 4 + 2] = found[i + 3];
      known[p] = 1;
    }
  }
  return pixels;
}

function bmp24(pixels, width, height) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const size = 54 + row * height;
  const b = Buffer.alloc(size);
  b.write('BM', 0, 'ascii');
  b.writeUInt32LE(size, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(height, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  b.writeUInt32LE(row * height, 34);
  b.writeInt32LE(2835, 38);
  b.writeInt32LE(2835, 42);
  for (let y = 0; y < height; y++) {
    const o = 54 + (height - 1 - y) * row;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = pixels[i + 3] / 255;
      b[o + x * 3] = Math.round(pixels[i + 2] * a + 255 * (1 - a));
      b[o + x * 3 + 1] = Math.round(pixels[i + 1] * a + 255 * (1 - a));
      b[o + x * 3 + 2] = Math.round(pixels[i] * a + 255 * (1 - a));
    }
  }
  return b;
}

async function makeArt(logoPng) {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const img = await loadImage(logoPng);

  const probe = createCanvas(img.width, img.height);
  probe.getContext('2d').drawImage(img, 0, 0);
  const logoPixels = probe.getContext('2d').getImageData(0, 0, img.width, img.height).data;
  const stats = logoStats(logoPixels, img.width, img.height);
  const plan = artPlan(stats);

  const canvas = (w, h, white) => {
    const c = createCanvas(w, h);
    const ctx = c.getContext('2d');
    if (white) { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h); }
    return [c, ctx];
  };

  const [mac, macCtx] = canvas(1024, 1024, false);
  drawTile(macCtx, img, plan, 100, 100, 824, { radius: 185, shadow: true });

  const winplan = winPlan(stats, faintShare(logoPixels));
  const bounds = logoBounds(logoPixels, img.width, img.height);
  const winFrame = (s) => {
    const [, ctx] = canvas(s, s, false);
    drawWinFrame(ctx, img, winplan, bounds, s);
    return pngFromRgba(bleed(ctx.getImageData(0, 0, s, s).data, s, s), s, s);
  };

  const [side, sideCtx] = canvas(164, 314, true);
  drawTile(sideCtx, img, plan, 26, 56, 112);
  const [head, headCtx] = canvas(150, 57, true);
  drawTile(headCtx, img, plan, 52, 6, 45);

  const rgba = (c, ctx) => ctx.getImageData(0, 0, c.width, c.height).data;
  return {
    plan,
    winPlan: winplan,
    files: {
      'icon-mac.png': mac.toBuffer('image/png'),
      'icon-win.ico': buildIco(WIN_ICO_SIZES.map((size) => ({ size, buf: winFrame(size) }))),
      'icon-win.png': winFrame(512),
      'installer-sidebar.bmp': bmp24(rgba(side, sideCtx), 164, 314),
      'installer-header.bmp': bmp24(rgba(head, headCtx), 150, 57),
    },
  };
}


function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) continue;
    out[m[1]] = m[2] != null ? m[2] : argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}

async function fetchCompany(api, companyId, fetchImpl = fetch) {
  const base = String(api).replace(/\/+$/, '');
  const id = encodeURIComponent(companyId);
  const r = await fetchImpl(`${base}/api/enterprise/companies/${id}/brand`, { headers: { accept: 'application/json' } });
  if (r.status === 404) throw new Error(`No company ${companyId} at ${base}. Is it set up in the License Manager, and is this the right API?`);
  if (!r.ok) throw new Error(`${base} answered ${r.status} for the company.`);
  const brand = await r.json();
  const lr = await fetchImpl(`${base}/api/enterprise/companies/${id}/logo${brand.logoHash ? `?v=${encodeURIComponent(brand.logoHash)}` : ''}`);
  if (lr.status === 404) throw new Error(`${brand.name} has no logo yet. Add one in the License Manager first: it becomes the app icon.`);
  if (!lr.ok) throw new Error(`${base} answered ${lr.status} for the logo.`);
  return { companyId: brand.id || companyId, name: brand.name, logo: Buffer.from(await lr.arrayBuffer()) };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const companyId = String(args.company || process.env.QM_COMPANY_ID || '').trim();
  if (!companyId) throw new Error('Usage: node scripts/company-build.js --company <company id> [--api <url>]');

  let src;
  if (args.logo || args.name) {
    if (!args.logo || !args.name) throw new Error('A local try needs both --name and --logo.');
    src = { companyId, name: String(args.name), logo: fs.readFileSync(path.resolve(String(args.logo))) };
  } else {
    const api = args.api || process.env.API_BASE_URL || DEFAULT_API;
    src = await fetchCompany(api, companyId);
  }
  if (src.logo.length < 8 || src.logo.readUInt32BE(0) !== 0x89504e47) throw new Error('The logo is not a PNG.');

  const company = buildableCompany(src);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const installName = args['install-name'] ? buildableCompany({ companyId: company.id, name: String(args['install-name']) }).name : company.name;
  const config = companyConfig(pkg.build, { companyId: company.id, name: company.name, installName });
  const art = await makeArt(src.logo);

  const out = path.join(ROOT, OUT_REL);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const write = (f, data) => fs.writeFileSync(path.join(out, f), data);
  write('company.json', `${JSON.stringify({ companyId: company.id, name: company.name, dataDir: installName }, null, 2)}\n`);
  write('company-logo.png', src.logo);
  for (const [f, data] of Object.entries(art.files)) write(f, data);
  write('electron-builder.json', `${JSON.stringify(config, null, 2)}\n`);
  const feed = { folder: companyFeed.folderFor(company.id), url: config.publish[0].url };
  write('feed.json', `${JSON.stringify(feed, null, 2)}\n`);

  console.log(`[company-build] ${company.name} (${company.id})`);
  console.log(`[company-build] update feed ${feed.url}`);
  console.log(`[company-build] app id ${config.appId}; icon on ${art.plan.background || 'its own background'}${art.plan.inset ? `, inset ${Math.round(art.plan.inset * 100)}%` : ', full bleed'}`);
  const wp = art.winPlan;
  console.log(`[company-build] Windows icon: ${wp.tile ? `on its own background (${wp.background})` : `the logo alone, no tile${wp.edge ? `, with a thin ${wp.edge} edge (it would vanish on a ${wp.for} taskbar)` : ''}`}`);
  console.log(`[company-build] wrote ${OUT_REL}/: ${fs.readdirSync(out).sort().join(', ')}`);
  console.log('[company-build] next: npm run build:mac:company -- --config build/company/electron-builder.json  (or build:win:company)');
  return { company, config, out };
}

if (require.main === module) {
  main().catch((e) => { console.error(`[company-build] ${e.message}`); process.exit(1); });
}

module.exports = {
  OUT_REL, UNBUILDABLE, WIN_ICO_SIZES, WIN_TASKBAR, WIN_EDGE,
  buildableCompany, packageName, companyConfig, withoutMeetingEngine, MEETING_ONLY_INFO, stripMeetingInfo, updateHost, logoStats, artPlan,
  logoBounds, faintShare, winPlan, bleed, bmp24, makeArt, fetchCompany, parseArgs, main,
};
