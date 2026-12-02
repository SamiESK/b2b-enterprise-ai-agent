#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const electronApp = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'Electron.app');

if (process.platform === 'darwin' && !fs.existsSync(electronApp)) {
  const installer = path.join(__dirname, '..', 'node_modules', 'electron', 'install.js');
  if (fs.existsSync(installer)) {
    try { execSync(`"${process.execPath}" "${installer}"`, { stdio: 'inherit' }); }
    catch (e) { console.warn('[patch-electron-icon] Electron download failed:', e.message); }
  }
}

if (!fs.existsSync(electronApp)) {
  console.log('[patch-electron-icon] Electron app not found, skipping.');
  process.exit(0);
}

const srcIcns = path.join(__dirname, '..', 'assets', 'icons', 'icon.icns');
const destIcns = path.join(electronApp, 'Contents', 'Resources', 'electron.icns');

if (!fs.existsSync(srcIcns)) {
  console.log('[patch-electron-icon] icon.icns not found, skipping.');
  process.exit(0);
}

let changed = false;

const same = fs.existsSync(destIcns) && fs.readFileSync(srcIcns).equals(fs.readFileSync(destIcns));
if (!same) {
  fs.copyFileSync(srcIcns, destIcns);
  changed = true;
  console.log('[patch-electron-icon] Copied icon.icns →', destIcns);
} else {
  console.log('[patch-electron-icon] icon already patched — leaving bundle untouched');
}

const plist = path.join(electronApp, 'Contents', 'Info.plist');
try {
  const read = (key) => {
    try { return execSync(`/usr/libexec/PlistBuddy -c "Print :${key}" "${plist}"`, { encoding: 'utf8' }).trim(); }
    catch { return null; }
  };
  for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
    if (read(key) !== 'QuickMind') {
      execSync(`/usr/libexec/PlistBuddy -c "Set :${key} QuickMind" "${plist}"`);
      changed = true;
      console.log(`[patch-electron-icon] Updated Info.plist ${key} to QuickMind`);
    }
  }

  const usage = {
    NSSpeechRecognitionUsageDescription:
      'QuickMind transcribes your meetings on-device using on-device speech recognition — no audio leaves your Mac.',
    NSMicrophoneUsageDescription:
      'QuickMind uses the microphone for meetings, voice commands and dictation.',
    NSAudioCaptureUsageDescription:
      require('../package.json').build.mac.extendInfo.NSAudioCaptureUsageDescription,
  };
  for (const [key, val] of Object.entries(usage)) {
    if (read(key) === val) continue;
    try {
      execFileSync('/usr/bin/plutil', ['-replace', key, '-string', val, plist]);
      changed = true;
      console.log(`[patch-electron-icon] Info.plist ${key} set (mac helper TCC)`);
    } catch (e) {
      console.warn(`[patch-electron-icon] Could not set ${key}:`, e.message);
    }
  }
} catch (e) {
  console.warn('[patch-electron-icon] Could not update plist:', e.message);
}

try {
  const setId = (plistPath) => {
    let cur = null;
    try { cur = execSync(`/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "${plistPath}"`, { encoding: 'utf8' }).trim(); } catch { return; }
    if (!cur || !cur.startsWith('com.github.Electron')) return;
    const next = cur.replace(/^com\.github\.Electron/, 'com.quickmind.dev');
    execSync(`/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier ${next}" "${plistPath}"`);
    changed = true;
    console.log(`[patch-electron-icon] bundle id ${cur} → ${next}`);
  };
  setId(plist);
  const fw = path.join(electronApp, 'Contents', 'Frameworks');
  for (const entry of fs.readdirSync(fw)) {
    if (entry.endsWith('.app')) setId(path.join(fw, entry, 'Contents', 'Info.plist'));
  }
} catch (e) {
  console.warn('[patch-electron-icon] bundle id patch failed:', e.message);
}

try {
  const macosDir = path.join(electronApp, 'Contents', 'MacOS');
  const electronBin = path.join(macosDir, 'Electron');
  const renamedBin = path.join(macosDir, 'QuickMind');
  if (fs.existsSync(renamedBin) && !fs.existsSync(electronBin)) {
    fs.renameSync(renamedBin, electronBin);
    changed = true;
    console.log('[patch-electron-icon] Contents/MacOS/QuickMind → Electron (restored — isPackaged is basename-based)');
  }
  try {
    const cur = execSync(`/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "${plist}"`, { encoding: 'utf8' }).trim();
    if (cur !== 'Electron') {
      execSync(`/usr/libexec/PlistBuddy -c "Set :CFBundleExecutable Electron" "${plist}"`);
      changed = true;
      console.log('[patch-electron-icon] Info.plist CFBundleExecutable → Electron (restored)');
    }
  } catch (e) { console.warn('[patch-electron-icon] CFBundleExecutable check failed:', e.message); }
  const pathTxt = path.join(__dirname, '..', 'node_modules', 'electron', 'path.txt');
  const wantPath = 'Electron.app/Contents/MacOS/Electron';
  if (fs.existsSync(pathTxt) && fs.readFileSync(pathTxt, 'utf8').trim() !== wantPath) {
    fs.writeFileSync(pathTxt, wantPath);
    console.log('[patch-electron-icon] electron/path.txt → restored');
  }
} catch (e) {
  console.warn('[patch-electron-icon] Could not restore executable name:', e.message);
}

try {
  const dockPlist = path.join(process.env.HOME || '', 'Library', 'Preferences', 'com.apple.dock.plist');
  let dockChanged = false;
  for (let i = 0; i < 64; i++) {
    let url = null;
    try {
      url = execSync(`/usr/libexec/PlistBuddy -c "Print :persistent-apps:${i}:tile-data:file-data:_CFURLString" "${dockPlist}"`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    } catch { break; }
    if (!url || !url.includes('node_modules/electron/dist/Electron.app')) continue;
    let label = null;
    try { label = execSync(`/usr/libexec/PlistBuddy -c "Print :persistent-apps:${i}:tile-data:file-label" "${dockPlist}"`, { encoding: 'utf8' }).trim(); } catch {}
    if (label !== 'QuickMind') {
      execSync(`/usr/libexec/PlistBuddy -c "${label === null ? 'Add' : 'Set'} :persistent-apps:${i}:tile-data:file-label${label === null ? ' string' : ''} QuickMind" "${dockPlist}"`);
      dockChanged = true;
      console.log(`[patch-electron-icon] Dock pinned tile ${i}: label "${label}" → "QuickMind"`);
    }
  }
  if (dockChanged) {
    try { execSync('killall cfprefsd'); } catch (_) {}
    try { execSync('killall Dock'); console.log('[patch-electron-icon] Dock restarted (pinned label applied)'); } catch (_) {}
  }
} catch (e) {
  console.warn('[patch-electron-icon] Dock tile label fix skipped:', e.message);
}

try {
  const lproj = path.join(electronApp, 'Contents', 'Resources', 'en.lproj');
  const stringsPath = path.join(lproj, 'InfoPlist.strings');
  const wantStrings = 'CFBundleDisplayName = "QuickMind";\nCFBundleName = "QuickMind";\n';
  const curStrings = fs.existsSync(stringsPath) ? fs.readFileSync(stringsPath, 'utf8') : null;
  if (curStrings !== wantStrings) {
    fs.mkdirSync(lproj, { recursive: true });
    fs.writeFileSync(stringsPath, wantStrings);
    changed = true;
    console.log('[patch-electron-icon] en.lproj/InfoPlist.strings → QuickMind (Dock name)');
  }
} catch (e) {
  console.warn('[patch-electron-icon] Could not write InfoPlist.strings:', e.message);
}

const desktopDir = fs.realpathSync(path.join(__dirname, '..'));
const shimMain = `'use strict';
// QuickMind dev shim — replaces Electron's default_app (the welcome screen).
// Generated by scripts/patch-electron-icon.js; the original is kept next to
// this archive as default_app.asar.orig.
//
// Electron decides process.defaultApp (and therefore app.isPackaged) from
// the EXECUTABLE NAME — and the dev binary is renamed to QuickMind, which
// made isPackaged read TRUE in dev: the auto-updater armed (ENOENT spam),
// the crash breaker started counting Ctrl+C as crashes, and userData moved
// off Application Support/quickmind (main.js gates its dev path on
// !isPackaged). This IS the default app; say so before anything else loads.
try { process.defaultApp = true; } catch {}
const { app, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const Module = require('module');

const QUICKMIND = ${JSON.stringify(desktopDir)};

// First plain (non-flag) argument decides, exactly like the stock
// default_app — LaunchServices flags like -psn_0_… are skipped. The arg is
// spliced out so the loaded app sees a packaged-style argv.
function takePathArg() {
  for (let i = 1; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (!a || a.startsWith('-')) continue;
    const p = path.resolve(a);
    if (fs.existsSync(p)) { process.argv.splice(i, 1); return p; }
    return null;
  }
  return null;
}

// The stock default_app's loadApplicationPackage essentials: name/version
// from package.json, app path registered, package main loaded via Module.
function loadApp(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (pkg.version) app.setVersion(pkg.version);
  if (pkg.productName) app.name = pkg.productName;
  else if (pkg.name) app.name = pkg.name;
  app.setAppPath(dir);
  Module._load(dir, Module, true);
}

const target = takePathArg() || QUICKMIND;
try {
  loadApp(target);
} catch (err) {
  const msg = 'Failed to load app from ' + target + '\\n\\n' + ((err && err.stack) || err);
  console.error('[qm-dev-shim] ' + msg);
  app.whenReady().then(() => { dialog.showErrorBox('QuickMind dev shim', msg); app.exit(1); });
}
`;

function makeAsar(files) {
  let offset = 0;
  const headerFiles = {};
  const bufs = [];
  for (const [name, buf] of Object.entries(files)) {
    headerFiles[name] = { size: buf.length, offset: String(offset) };
    offset += buf.length;
    bufs.push(buf);
  }
  const json = Buffer.from(JSON.stringify({ files: headerFiles }));
  const padded = json.length + ((4 - (json.length % 4)) % 4);
  const head = Buffer.alloc(16 + padded);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(8 + padded, 4);
  head.writeUInt32LE(4 + padded, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  return Buffer.concat([head, ...bufs]);
}

try {
  const asarPath = path.join(electronApp, 'Contents', 'Resources', 'default_app.asar');
  const want = makeAsar({
    'package.json': Buffer.from(JSON.stringify({ name: 'qm-dev-shim', version: '1.0.0', main: 'main.js' })),
    'main.js': Buffer.from(shimMain),
  });
  const cur = fs.existsSync(asarPath) ? fs.readFileSync(asarPath) : null;
  if (!cur || !cur.equals(want)) {
    if (cur && !cur.includes('qm-dev-shim')) fs.copyFileSync(asarPath, asarPath + '.orig');
    fs.writeFileSync(asarPath, want);
    changed = true;
    console.log('[patch-electron-icon] default_app.asar → QuickMind dev shim (bare launches boot QuickMind)');
  } else {
    console.log('[patch-electron-icon] dev shim already in place');
  }
} catch (e) {
  console.warn('[patch-electron-icon] Could not patch default_app:', e.message);
}


if (changed) {
  try { execSync(`touch "${electronApp}"`); } catch (_) {}
  try {
    const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
    execSync(`"${lsregister}" -f "${electronApp}"`, { timeout: 15000 });
    console.log('[patch-electron-icon] LaunchServices re-registered (Dock name cache flushed)');
  } catch (_) { }
  try { execSync('killall Dock'); console.log('[patch-electron-icon] Dock restarted (label cache flushed)'); } catch (_) {}
  console.log('[patch-electron-icon] Done — bundle updated. NOTE: macOS may require re-granting');
  console.log('[patch-electron-icon] Accessibility to this Electron.app (TCC identity changed).');
} else {
  console.log('[patch-electron-icon] Done — no changes needed.');
}
