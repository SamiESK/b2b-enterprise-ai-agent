#!/usr/bin/env node
'use strict';

/**
 * scramble-app.js — the app's own JavaScript, scrambled, for the package
 * (2026-11-25: "How is the code for the desktop readable? Isn't it just a
 * runtime version with no source code?").
 *
 * An Electron app ships its JavaScript as files: `npx asar extract app.asar`
 * gave back main.js, lib/, ipc/ and the preloads almost exactly as written,
 * comments and all. The pages (strip, main window) were already minified by
 * Vite; the main process was not.
 *
 * This writes a scrambled copy of every app-owned .js file under
 * build/scrambled/, at the same path, and package.json's build.files takes
 * those files from there instead of from the project (SCRAMBLED below is
 * the one list; scramble-app.test.js holds package.json to it). The source
 * tree is never touched, so a local release build leaves the repo as it was.
 *
 * What scrambling does (esbuild, per file, no bundling):
 *   · every comment goes (they say the most about how and why);
 *   · local names are renamed (a, b, c…); TOP-LEVEL names, exports and every
 *     string stay as they are, so require() paths, IPC channel names, the
 *     AppleScript / PowerShell / page scripts built from strings, and the
 *     functions a few files inject into scripts by their source
 *     (macDockProbe's nearEdge.toString()) keep working;
 *   · the line layout is kept, so a stack trace still points at a line
 *     (rebuild the same commit with this script to read it).
 * It is not encryption: a determined reader can still follow minified code.
 * It makes copying slow and leaves nothing explained.
 *
 *   QM_NO_SCRAMBLE=1  copies the files as they are (a build to debug).
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'build', 'scrambled');

/** The server files stage-server.js copies in (its FILES), as server/<name>. */
function stagedServerFiles() {
  const src = fs.readFileSync(path.join(__dirname, 'stage-server.js'), 'utf8');
  const m = /const FILES\s*=\s*\[([^\]]*)\]/.exec(src);
  if (!m) throw new Error('scramble: could not read FILES from scripts/stage-server.js');
  return [...m[1].matchAll(/'([^']+\.js)'/g)].map((x) => `server/${x[1]}`);
}

// The app's own JavaScript in the package. package.json's build.files names
// none of these itself: it takes them from build/scrambled (one FileSet).
// NOT here, on purpose: node_modules (not ours), dist-renderer (Vite already
// minified it), extension/** (a Chrome extension, shipped as Chrome reviews
// it), mcp/** (unpacked for another runtime) and native/** (loaders).
const SCRAMBLED = [
  '*.js',                     // main.js, the preloads, the page scripts (floating-btn.js…)
  'conversationMatcher/**/*.js',
  'lib/**/*.js',
  'ipc/**/*.js',
  ...stagedServerFiles(),     // exactly what stage:server stages (its FILES), never server/*
  'scripts/qm-native-host.js',
];
// Top-level files that are tools, not part of the app.
const NOT_SHIPPED_TOP = new Set(['vite.config.js', 'vitest.config.js', 'eslint.config.js']);

function _walk(dir, rel, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue;
      _walk(path.join(dir, e.name), r, out);
    } else if (e.isFile() && e.name.endsWith('.js')) out.push(r);
  }
}

/** Every file SCRAMBLED names, project-relative, sorted. */
function appFiles(root = ROOT) {
  const out = new Set();
  for (const g of SCRAMBLED) {
    if (g === '*.js') {
      for (const f of fs.readdirSync(root)) if (f.endsWith('.js') && !NOT_SHIPPED_TOP.has(f) && fs.statSync(path.join(root, f)).isFile()) out.add(f);
    } else if (g.endsWith('/**/*.js')) {
      const base = g.slice(0, -'/**/*.js'.length);
      const found = []; _walk(path.join(root, base), base, found);
      for (const f of found) out.add(f);
    } else if (fs.existsSync(path.join(root, g))) out.add(g);
  }
  return [...out].sort();
}

const ESBUILD_OPTIONS = {
  loader: 'js',
  minifyIdentifiers: true,
  minifySyntax: true,
  minifyWhitespace: false,
  legalComments: 'none',
  charset: 'utf8',        // invisible characters in regexes stay as written
  target: 'es2022',       // nothing newer than Node, Chromium and JavaScriptCore all run
};

/** The scrambled text of one file. Throws with the file's name on a parse error. */
function scramble(code, file, esbuild = require('esbuild')) {
  try {
    return esbuild.transformSync(code, { ...ESBUILD_OPTIONS, sourcefile: file }).code;
  } catch (e) {
    throw new Error(`scramble ${file}: ${e.message.split('\n')[0]}`);
  }
}

function main() {
  const plain = !!process.env.QM_NO_SCRAMBLE;
  fs.rmSync(OUT, { recursive: true, force: true });
  const files = appFiles();
  let before = 0, after = 0;
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const out = plain ? src : scramble(src, f);
    const dst = path.join(OUT, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, out);
    try { fs.chmodSync(dst, fs.statSync(path.join(ROOT, f)).mode); } catch {}
    before += src.length; after += out.length;
  }
  console.log(`[scramble] ${files.length} files ${plain ? 'copied as they are (QM_NO_SCRAMBLE)' : 'scrambled'}: ${(before / 1024 | 0)} KB → ${(after / 1024 | 0)} KB in build/scrambled`);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(`[scramble] ${e.message}`); process.exit(1); }
}

module.exports = { SCRAMBLED, NOT_SHIPPED_TOP, stagedServerFiles, appFiles, scramble, ESBUILD_OPTIONS, OUT };
