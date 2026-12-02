#!/usr/bin/env node
'use strict';


const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'build', 'scrambled');

function stagedServerFiles() {
  const src = fs.readFileSync(path.join(__dirname, 'stage-server.js'), 'utf8');
  const m = /const FILES\s*=\s*\[([^\]]*)\]/.exec(src);
  if (!m) throw new Error('scramble: could not read FILES from scripts/stage-server.js');
  return [...m[1].matchAll(/'([^']+\.js)'/g)].map((x) => `server/${x[1]}`);
}

const SCRAMBLED = [
  '*.js',
  'conversationMatcher/**/*.js',
  'lib/**/*.js',
  'ipc/**/*.js',
  ...stagedServerFiles(),
  'scripts/qm-native-host.js',
];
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
  charset: 'utf8',
  target: 'es2022',
};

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
