#!/usr/bin/env node
'use strict';

/**
 * company-build.js — get a company's own app (ADR 0037) ready for
 * electron-builder.
 *
 *   node scripts/company-build.js --company <company id> [--api <url>]
 *   node scripts/company-build.js --company <id> --name "Acme" --logo acme.png   (no API: a local try)
 *
 * QuickMind sets the company up in the License Manager, as its IT would: its
 * one name and its logo. This reads them back from the API and writes
 * build/company/:
 *
 *   company.json, company-logo.png       the app's Resources; lib/edition.js
 *                                        finds them, and the app is the company's
 *   icon-mac.png (1024), icon-win.png    the app icon, made from the logo
 *   installer-sidebar.bmp, -header.bmp   the Windows installer's pictures
 *   electron-builder.json                package.json's build, as the company's app
 *
 * and the build runs with `--config build/company/electron-builder.json`
 * (.github/workflows/apps.yml appends it to build:mac:company /
 * build:win:company, whose last command is electron-builder).
 *
 * The company's app is its own app to the OS, and nothing a person sees in it
 * or around it says QuickMind: its name and icon, its own bundle id
 * (edition.appIdFor: stable across rebuilds and renames, neutral), its name
 * as the Windows publisher, no copyright line, no quickmind:// links,
 * Info.plist's permission sentences in its name, and the installer's pictures
 * from its logo.
 *
 * Its own update feed (2026-11-02): companies/<id>/ on QuickMind's update
 * host (lib/companyFeed.js), which only this company's builds write. A new
 * build reaches its people by itself, as QuickMind's do; QuickMind's own feed
 * (the root) is never one a company's app follows.
 *
 * NO MEETING ENGINE (2026-11-08): a company's app has no meetings and no
 * MagicDot (lib/companyFeatures.js). Its package leaves out what only meetings
 * use: the whisper.cpp helper with its native libraries (onnxruntime,
 * sherpa-onnx, transformers.js), its speech models, and the Mac transcriber
 * (companyFeatures.MEETING_ENGINE_RESOURCES), and its Info.plist asks for
 * nothing meetings needed (Speech Recognition, system audio). The build
 * scripts for a company (build:mac:company / build:win:company) do not stage
 * them either; this config is what makes sure, whatever was staged before.
 */

const fs = require('fs');
const path = require('path');
const edition = require('../lib/edition');
const companyFeed = require('../lib/companyFeed');
const { MEETING_ENGINE_RESOURCES } = require('../lib/companyFeatures');
const { buildIco, pngFromRgba } = require('./ico');

const ROOT = path.resolve(__dirname, '..');
const OUT_REL = 'build/company';
const DEFAULT_API = 'https://api.tryquickmind.com';

// Characters that would break a file name on Windows or a string in the NSIS
// installer script ($ is NSIS's variable sign, ` and " its quotes).
const UNBUILDABLE = /[\\/:*?"<>|`$]/;

/** The company, checked for a build: its id and a name every platform can use. */
function buildableCompany({ companyId, name }) {
  const c = edition.parseCompany({ companyId, name });
  if (!c) throw new Error(`Not a company: id ${JSON.stringify(companyId)}, name ${JSON.stringify(name)}.`);
  if (UNBUILDABLE.test(c.name)) {
    throw new Error(`"${c.name}" has a character an app name cannot carry (\\ / : * ? " < > | \` $). Rename the company in the License Manager.`);
  }
  if (!/[\p{L}\p{N}]/u.test(c.name)) throw new Error(`"${c.name}" has no letters or numbers.`);
  return c;
}

/** A package name for the company (the Windows install folder falls back to it). */
function packageName(company) {
  const slug = company.name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || `app-${company.id.slice(0, 8)}`;
}

/** QuickMind's update host: the url of package.json's generic publish entry. */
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

/** Where an extraResources entry lands in Resources (a bare string lands under its own name). */
function _resourceTo(r) {
  if (typeof r === 'string') return path.posix.basename(r.replace(/\\/g, '/'));
  return r && typeof r.to === 'string' ? r.to.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '') : '';
}

/** An extraResources list without the meeting engine (MEETING_ENGINE_RESOURCES). Pure. */
function withoutMeetingEngine(list) {
  return (Array.isArray(list) ? list : []).filter((r) => !MEETING_ENGINE_RESOURCES.includes(_resourceTo(r)));
}

// Info.plist sentences only meetings need: Apple's speech recognition (the Mac
// transcriber) and the system audio of a call. A company's app asks for neither.
const MEETING_ONLY_INFO = Object.freeze(['NSSpeechRecognitionUsageDescription', 'NSAudioCaptureUsageDescription']);

/**
 * A company's Mac app, packed and not yet signed: take out of its Info.plist
 * what only meetings ask for. companyConfig leaves the keys out of extendInfo,
 * but since Electron 43 Electron's OWN Info.plist carries
 * NSAudioCaptureUsageDescription (scripts/patch-electron-icon.js), and
 * electron-builder starts from it, so company build #23 (2026-11-09) still asked
 * for it and failed "Verify the meeting engine is not in the package". Nothing in
 * a company's app captures system audio (its meetings answer "no meetings",
 * ipc/meetingOff.js), so nothing asks without the sentence.
 *
 * Runs from the afterPack hook (scripts/adhoc-sign.js), before anything signs,
 * in signed builds too. QuickMind's own app (no Resources/company.json) keeps
 * every key. Returns the keys it took out.
 */
function stripMeetingInfo(appPath, { exec = null, exists = fs.existsSync } = {}) {
  if (!exists(path.join(appPath, 'Contents', 'Resources', 'company.json'))) return [];
  const run = exec || ((file, args) => require('child_process').execFileSync(file, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const removed = [];
  for (const key of MEETING_ONLY_INFO) {
    // plutil reads a key it does not find as an error: then there is nothing to take out.
    try { run('/usr/bin/plutil', ['-extract', key, 'raw', plist]); } catch { continue; }
    run('/usr/bin/plutil', ['-remove', key, plist]);
    removed.push(key);
  }
  return removed;
}

/**
 * package.json's build, as the company's app. Pure: the caller writes it.
 * Paths are relative to desktop/, as electron-builder reads them.
 */
function companyConfig(build, { companyId, name, dir = OUT_REL }) {
  const company = buildableCompany({ companyId, name });
  const at = (f) => `${dir}/${f}`;
  const c = JSON.parse(JSON.stringify(build || {}));

  c.appId = edition.appIdFor(company.id);
  c.productName = company.name;
  c.copyright = '';
  c.extraMetadata = {
    ...(c.extraMetadata || {}),
    name: packageName(company),
    description: company.name,
    author: { name: company.name },
  };
  c.protocols = [];
  // ITS OWN FEED, never QuickMind's: the company's folder on the same host.
  // electron-builder writes it into the app (Resources/app-update.yml) and
  // next to the installers (latest.yml / latest-mac.yml), which
  // apps.yml uploads to that folder.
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
  // QuickMind's says what the Assistant does, which a company's app does not have.
  if ('NSAppleEventsUsageDescription' in info) {
    info.NSAppleEventsUsageDescription = `${company.name} uses AppleScript to detect the focused app and paste results.`;
  }
  // No meetings: no speech recognition or call audio to ask for, and the screen
  // is asked for only for what is on it.
  for (const k of MEETING_ONLY_INFO) delete info[k];
  if ('NSScreenRecordingUsageDescription' in info) {
    info.NSScreenRecordingUsageDescription = `${company.name} captures your screen to provide context-aware AI responses about what you're looking at.`;
  }
  if ('NSMicrophoneUsageDescription' in info) {
    info.NSMicrophoneUsageDescription = `${company.name} uses the microphone for voice commands and dictation.`;
  }
  // THE APP ICON GOES INSIDE THE APP TOO, as Resources/company-icon.png: the
  // tray, a notification and QuickMind's own row in a list show the app's icon,
  // and the company's is this square picture (a logo may be any shape; resized
  // into a 32 px tray slot it would stretch). Each platform its own. On
  // Windows also as the .ico (company-icon.ico), which the tray takes as it is
  // (lib/windowManager.js createTray), as QuickMind's own tray does.
  const ownIcon = (file) => ({ from: at(file), to: 'company-icon.png' });
  c.mac = {
    ...(c.mac || {}),
    icon: at('icon-mac.png'),
    // The dmg is for the first install; the zip is what an update downloads
    // (latest-mac.yml names it, and macOS's updater installs only a zip).
    target: [{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }],
    extendInfo: info,
    extraResources: [...withoutMeetingEngine(c.mac && c.mac.extraResources), ownIcon('icon-mac.png')],
  };
  c.dmg = { ...(c.dmg || {}), title: company.name, artifactName: '${productName}-${version}.${ext}' };
  delete c.dmg.icon; // the volume icon is then the app's

  c.win = {
    ...(c.win || {}),
    // Every size drawn at its size (see "Windows: the logo itself" below):
    // electron-builder takes an .ico as it is, for the exe, its shortcuts and
    // the installer.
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
    artifactName: '${productName}-Setup-${version}.${ext}',
    installerSidebar: at('installer-sidebar.bmp'),
    uninstallerSidebar: at('installer-sidebar.bmp'),
    installerHeader: at('installer-header.bmp'),
  };
  // QuickMind's icons; left out, the installer wears the app's.
  for (const k of ['installerIcon', 'uninstallerIcon', 'installerHeaderIcon']) delete c.nsis[k];
  return c;
}

// ── Pictures from the logo ──────────────────────────────────────────────────

/** What the logo is like: how much of it is opaque, how light, its edge colour. */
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

/**
 * How the logo sits on its tile. A square logo with its own background fills
 * the tile; one with its own background but another shape sits on that
 * background colour; a logo drawn on transparency sits on white, or on near
 * black when it is light itself (a white logo on white would vanish).
 */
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

/** The logo on its rounded tile at (x, y), s square. */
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

// ── Windows: the logo itself ────────────────────────────────────────────────
//
// macOS puts every app icon on its own rounded square, and the Mac's art above
// is one. Windows does not: the taskbar, the tray and the Start menu draw an
// icon as it is. A logo drawn on transparency got the Mac's tile on Windows
// too, near black (white for a dark logo) with 16% of it all around the logo,
// and on the taskbar and in the tray that tile read as a black border ("i do
// not want to see a black border around the app icon", 2026-11-09; MODHS's and
// GOFSCO's builds both logged "icon on #16181d, inset 16%"). So on Windows:
//
// - a logo drawn on transparency IS the icon: no tile, its empty margin
//   trimmed, as large as the frame allows;
// - a logo with its own background keeps its tile, which is that background
//   (nothing is drawn around it that is not the logo's own colour);
// - a logo that would all but vanish on one of the taskbar's two colours (a
//   white logo on Windows' light taskbar, the one the tile was there for)
//   gets a thin edge that follows its shape, in the OTHER taskbar's own
//   colour: on the taskbar that needs it, it gives the logo a grey outline; on
//   the other it is that taskbar's colour, so nothing is there to see (a black
//   edge, tried first, left a faint dark ring on the dark taskbar);
// - every size Windows asks for is drawn at that size, into one .ico. It was a
//   256 PNG that electron-builder put in an .ico alone, which Windows shrank
//   for the 16 to 48 px slots itself: QuickMind's own icon moved off that for
//   being soft (scripts/generate-win-icons.js), and an edge shrunk without its
//   transparency weighed in comes out darker, a thin black border of its own.
//   The sizes are the tray's and the taskbar's at 100 to 200% scaling.

const WIN_ICO_SIZES = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 128, 256];

// Windows 11's taskbar, in light and in dark mode (Windows 10's are within a
// few levels of these).
const WIN_TASKBAR = { light: [243, 243, 243], dark: [32, 32, 32] };
// The edge: its width a share of the frame (a pixel at 24 to 32 px), its
// strength, and the share of a logo that must be too faint (contrast under
// FAINT) on a taskbar before it gets one.
const WIN_EDGE = { width: 0.03, alpha: 0.6, faint: 1.5, share: 0.6 };

const _LIN = Array.from({ length: 256 }, (_, v) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const _luminance = (r, g, b) => 0.2126 * _LIN[r] + 0.7152 * _LIN[g] + 0.0722 * _LIN[b];
/** WCAG's contrast ratio of two relative luminances. */
const _contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/**
 * How much of the logo (by opacity, its solid half only) is too faint to see
 * on each taskbar: { light, dark }, each 0..1.
 */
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

/** Where the logo has anything to see (alpha ≥ 10%): { x, y, w, h }, or null. */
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

/**
 * How the logo sits in a Windows icon: on its own background's tile, or alone,
 * with an edge in the other taskbar's colour when it would vanish on one
 * (`for`: the taskbar the edge is there for).
 */
function winPlan(stats, faint = { light: 0, dark: 0 }) {
  if (stats.fill >= 0.9) return { ...artPlan(stats), tile: true };
  if (faint.light >= WIN_EDGE.share) return { tile: false, edge: _hexOf(WIN_TASKBAR.dark), for: 'light' };
  if (faint.dark >= WIN_EDGE.share) return { tile: false, edge: _hexOf(WIN_TASKBAR.light), for: 'dark' };
  return { tile: false, edge: null };
}

/** One Windows icon frame, s square, as the plan says. */
function drawWinFrame(ctx, img, plan, bounds, s) {
  if (plan.tile) {
    // The logo's own background: the tile as before (16 of 512 around it,
    // its corners a fifth of it).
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
    // The logo's shape in the edge's colour, widened by `edge` all round
    // (drawn at 24 points of a circle), at half strength under the logo.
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

/**
 * Give the frame's invisible pixels the logo's colour (they come out of a
 * canvas black). Anything that shrinks the icon without weighing transparency
 * mixes those pixels into the logo's edge; black ones ring a light logo in
 * grey, logo-coloured ones change nothing. First the logo's average colour
 * everywhere, then its nearest colours in the three rings around it.
 */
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

/** A 24-bit BMP (what NSIS shows on its pages) from RGBA pixels. */
function bmp24(pixels, width, height) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const size = 54 + row * height;
  const b = Buffer.alloc(size);
  b.write('BM', 0, 'ascii');
  b.writeUInt32LE(size, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(height, 22); // bottom-up
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  b.writeUInt32LE(row * height, 34);
  b.writeInt32LE(2835, 38);
  b.writeInt32LE(2835, 42);
  for (let y = 0; y < height; y++) {
    const o = 54 + (height - 1 - y) * row;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = pixels[i + 3] / 255; // onto white
      b[o + x * 3] = Math.round(pixels[i + 2] * a + 255 * (1 - a));
      b[o + x * 3 + 1] = Math.round(pixels[i + 1] * a + 255 * (1 - a));
      b[o + x * 3 + 2] = Math.round(pixels[i] * a + 255 * (1 - a));
    }
  }
  return b;
}

/**
 * Every picture the build needs, from the logo's PNG bytes. Returns
 * { 'icon-mac.png': Buffer, … } and the plan it used.
 */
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

  // macOS: Apple's grid, an 824 tile with its shadow on a 1024 canvas.
  const [mac, macCtx] = canvas(1024, 1024, false);
  drawTile(macCtx, img, plan, 100, 100, 824, { radius: 185, shadow: true });

  // Windows: the logo itself (above), every size in one .ico, and the same at
  // 512 as a PNG for what takes a picture file (a notification, a list).
  const winplan = winPlan(stats, faintShare(logoPixels));
  const bounds = logoBounds(logoPixels, img.width, img.height);
  const winFrame = (s) => {
    const [, ctx] = canvas(s, s, false);
    drawWinFrame(ctx, img, winplan, bounds, s);
    return pngFromRgba(bleed(ctx.getImageData(0, 0, s, s).data, s, s), s, s);
  };

  // The installer's pages, laid out as QuickMind's own are: white, the mark
  // in the sidebar's upper half and in the middle of the header. A page is
  // white, so the logo keeps its tile there: a light logo would vanish on it.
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

// ── The command ─────────────────────────────────────────────────────────────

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
  const config = companyConfig(pkg.build, { companyId: company.id, name: company.name });
  const art = await makeArt(src.logo);

  const out = path.join(ROOT, OUT_REL);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const write = (f, data) => fs.writeFileSync(path.join(out, f), data);
  write('company.json', `${JSON.stringify({ companyId: company.id, name: company.name }, null, 2)}\n`);
  write('company-logo.png', src.logo);
  for (const [f, data] of Object.entries(art.files)) write(f, data);
  write('electron-builder.json', `${JSON.stringify(config, null, 2)}\n`);
  // For the workflow's upload (not packaged): where this company's feed lives.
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
