#!/usr/bin/env node
/**
 * Patches the local Electron dev binary to use the QuickMind icon and name
 * instead of the default Electron logo. Runs automatically via postinstall.
 */
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');

const electronApp = path.join(__dirname, '..', 'node_modules', 'electron', 'dist', 'Electron.app');

// From Electron 42 the npm package no longer downloads its binary at install
// (upstream removed its postinstall); the first `electron` run does it. That
// first run would launch an UNPATCHED bundle, and patching it afterwards
// changes its identity, so macOS voids the permissions granted to it in the
// meantime. Fetch it here, before patching. Mac only: nothing is patched
// elsewhere, and the first run downloads it on Windows as before.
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

// 1. Replace electron.icns with our custom icon
const srcIcns = path.join(__dirname, '..', 'assets', 'icons', 'icon.icns');
const destIcns = path.join(electronApp, 'Contents', 'Resources', 'electron.icns');

if (!fs.existsSync(srcIcns)) {
  console.log('[patch-electron-icon] icon.icns not found, skipping.');
  process.exit(0);
}

// IDEMPOTENT: modifying the bundle changes its TCC identity, and macOS then
// silently VOIDS permissions the user granted to it (Accessibility especially —
// "uiohook Skipped" after every npm install was this script's doing). Only
// write when something actually differs, so an already-patched bundle stays
// byte-identical and keeps its grants.
let changed = false;

const same = fs.existsSync(destIcns) && fs.readFileSync(srcIcns).equals(fs.readFileSync(destIcns));
if (!same) {
  fs.copyFileSync(srcIcns, destIcns);
  changed = true;
  console.log('[patch-electron-icon] Copied icon.icns →', destIcns);
} else {
  console.log('[patch-electron-icon] icon already patched — leaving bundle untouched');
}

// 2. Update CFBundleDisplayName and CFBundleName in Info.plist (only if needed)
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

  // ── PRIVACY USAGE STRINGS FOR THE SPAWNED MAC HELPER (dev only) ────────────
  // The mac-native transcriber (native/mac-transcriber) is a spawned CLI with
  // no bundle, so TCC attributes its Speech/microphone access to the
  // RESPONSIBLE process — this Electron binary. The packaged QuickMind.app
  // carries these keys, so production is fine; the stock DEV Electron.app does
  // NOT, so the helper SIGABRTs on its first SFSpeechRecognizer call
  // ("attempted to access privacy-sensitive data without a usage description",
  // exit code=null) and every meeting silently drops to the whisper engine.
  // Mirror the app's own strings here so mac-native is testable in dev.
  const usage = {
    NSSpeechRecognitionUsageDescription:
      'QuickMind transcribes your meetings on-device using on-device speech recognition — no audio leaves your Mac.',
    NSMicrophoneUsageDescription:
      'QuickMind uses the microphone for meetings, voice commands and dictation.',
    // Electron 39+ on macOS 14.2+: desktopCapturer's system-audio loopback
    // (the other side of a meeting) needs this key, or capture fails. The
    // packaged app has it (build.mac.extendInfo); the dev bundle did not.
    NSAudioCaptureUsageDescription:
      require('../package.json').build.mac.extendInfo.NSAudioCaptureUsageDescription,
  };
  for (const [key, val] of Object.entries(usage)) {
    if (read(key) === val) continue;
    // plutil -replace adds or overwrites, and runs without a shell, so the
    // text needs no quoting. PlistBuddy parsed its own quotes inside -c and
    // failed on the apostrophe in "Mac's" once Electron's bundle (43) started
    // shipping this key, which turned Add into Set. Each key on its own, so
    // one failure cannot skip the rest.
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

// 2.4 UNIQUE BUNDLE IDENTIFIER — the Dock-name fix the bundle's own metadata
// can't deliver. Every Electron checkout on the machine registers
// com.github.Electron, and LaunchServices caches ONE display name per bundle
// id — so any OTHER project's unpatched Electron.app keeps naming ours
// "Electron" in the Dock no matter what this bundle's plists, strings, or
// executable say. A dev-unique id (com.quickmind.dev) gives QuickMind its
// own LaunchServices row — and its own TCC rows, so dev grants stop
// colliding with every other Electron app's. Helper apps are re-prefixed the
// same way electron-builder does for packaged builds.
try {
  const setId = (plistPath) => {
    let cur = null;
    try { cur = execSync(`/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "${plistPath}"`, { encoding: 'utf8' }).trim(); } catch { return; }
    if (!cur || !cur.startsWith('com.github.Electron')) return;   // already ours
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

// 2.3 The EXECUTABLE must stay named "Electron" — a rename to QuickMind was
// tried and REVERTED. app.isPackaged is computed NATIVELY from the
// executable's basename (`basename != "electron"` — electron_api_app.cc), so
// the renamed binary read as a packaged build in dev and no JS could undo
// it: the auto-updater armed (app-update.yml ENOENT spam), the backdrop
// crash breaker force-disabled the glass engine after two Ctrl+Cs, and
// userData moved off Application Support/quickmind. And it never fixed the
// Dock label anyway — that was a stale PINNED-TILE record (step 2.6). This
// step now REPAIRS a bundle left renamed by the earlier version.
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
  // path.txt lives OUTSIDE the bundle (no TCC impact); npm regenerates it on
  // every electron (re)install — restore whenever it disagrees.
  const pathTxt = path.join(__dirname, '..', 'node_modules', 'electron', 'path.txt');
  const wantPath = 'Electron.app/Contents/MacOS/Electron';
  if (fs.existsSync(pathTxt) && fs.readFileSync(pathTxt, 'utf8').trim() !== wantPath) {
    fs.writeFileSync(pathTxt, wantPath);
    console.log('[patch-electron-icon] electron/path.txt → restored');
  }
} catch (e) {
  console.warn('[patch-electron-icon] Could not restore executable name:', e.message);
}

// 2.6 The REAL Dock-label fix: the stale PINNED tile. A tile pinned to the
// Dock stores its label in com.apple.dock.plist at pin time ("Electron") and
// NEVER re-derives it — which is why every bundle-level patch (plists,
// strings, executable, bundle id, lsregister, Dock restarts) changed nothing.
// Rewrite the stored label on any pinned tile that points at THIS bundle.
// Outside the bundle: no TCC impact.
try {
  const dockPlist = path.join(process.env.HOME || '', 'Library', 'Preferences', 'com.apple.dock.plist');
  let dockChanged = false;
  for (let i = 0; i < 64; i++) {
    let url = null;
    try {
      url = execSync(`/usr/libexec/PlistBuddy -c "Print :persistent-apps:${i}:tile-data:file-data:_CFURLString" "${dockPlist}"`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    } catch { break; }   // ran off the end of persistent-apps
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
    // cfprefsd caches the dock domain and can flush its stale copy back over
    // a direct plist edit — restart it (relaunches on demand) before the Dock.
    try { execSync('killall cfprefsd'); } catch (_) {}
    try { execSync('killall Dock'); console.log('[patch-electron-icon] Dock restarted (pinned label applied)'); } catch (_) {}
  }
} catch (e) {
  console.warn('[patch-electron-icon] Dock tile label fix skipped:', e.message);
}

// 2.2 Localized name override — the DOCK label for a RUNNING app comes from
// NSRunningApplication.localizedName, which prefers InfoPlist.strings over
// Info.plist; and LaunchServices caches a name per BUNDLE ID
// (com.github.Electron — shared by every Electron checkout on the machine, so
// another project's copy can shadow ours). The localized override wins over
// both, which is why the Dock kept saying "Electron" even with a patched
// Info.plist and an lsregister.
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

// 2.5 Replace default_app.asar with the QuickMind dev shim.
//
// macOS relaunches a TCC-granted app ITSELF: the OS grant dialog's
// "Quit & Reopen" goes through LaunchServices, which launches Electron.app
// BARE — no app argument — and the stock default app shows the Electron
// welcome window instead of QuickMind (field-hit right after dragging a
// permission into System Settings). No argv or env survives that respawn,
// so the fix has to live INSIDE the bundle: swap the default app for a shim
// that boots QuickMind when no app path is given. An explicit path argument
// (`electron .`, `electron /some/app`) still wins and is loaded exactly the
// way the stock default_app loads it, so normal dev runs are unchanged —
// including process.defaultApp/app.isPackaged semantics.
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

// Minimal asar writer (format: Chromium pickles — a 4-byte-size pickle, a
// header pickle holding the JSON index, then raw file contents at offsets
// relative to the end of the header). No dependency needed for two files.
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
    // Keep the stock welcome app around once (restore = mv it back).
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

// 3. Touch the app bundle so macOS picks up the icon change — only when we
// actually changed something (touch alone nudges TCC/LaunchServices too).
// A plain touch is NOT always enough for the NAME: LaunchServices caches
// bundle display names, so the Dock kept saying "Electron" even with a
// patched Info.plist. Force a re-registration of the bundle when it changed —
// read-only from the bundle's perspective (no TCC identity impact).
// NOTE: we do NOT re-sign the Electron.app to make mac-native transcription
// work in dev. It cannot: when the app is launched from a terminal (VS Code,
// Terminal.app), macOS makes the TERMINAL'S owning app the TCC "responsible
// process" for the spawned Speech helper — not Electron and not the helper —
// so the Speech usage string has to live on VS Code, which it never will.
// Re-signing (tried) only churns Electron's code identity and forces the user
// to re-grant Accessibility etc., without fixing the crash. mac-native works in
// a PACKAGED, double-clicked build (the app is then its own responsible
// process); dev-from-terminal uses the whisper engine. The usage strings added
// above are harmless and correct for the packaged path.

if (changed) {
  try { execSync(`touch "${electronApp}"`); } catch (_) {}
  try {
    const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
    execSync(`"${lsregister}" -f "${electronApp}"`, { timeout: 15000 });
    console.log('[patch-electron-icon] LaunchServices re-registered (Dock name cache flushed)');
  } catch (_) { /* cache flush is best-effort — a reboot/Dock restart also clears it */ }
  // The Dock holds its own name/icon cache for running-app labels; a restart
  // (instant, auto-relaunches) is the only reliable flush. Only on a real
  // bundle change, never on routine starts.
  try { execSync('killall Dock'); console.log('[patch-electron-icon] Dock restarted (label cache flushed)'); } catch (_) {}
  console.log('[patch-electron-icon] Done — bundle updated. NOTE: macOS may require re-granting');
  console.log('[patch-electron-icon] Accessibility to this Electron.app (TCC identity changed).');
} else {
  console.log('[patch-electron-icon] Done — no changes needed.');
}
