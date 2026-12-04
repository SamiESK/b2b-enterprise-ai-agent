#!/usr/bin/env node
'use strict';


const fs = require('fs');
const path = require('path');
const v8 = require('v8');
const vm = require('vm');
const Module = require('module');

const LOADER = 'qm-bytecode.js';
const BROWSER_DIRS = Object.freeze(['adminPage/']);

function walk(dir, rel = '', out = []) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(dir, r, out); } else if (e.name.endsWith('.js')) out.push(r);
  }
  return out;
}

function stubFor(rel) {
  let loader = path.posix.relative(path.posix.dirname(rel), LOADER);
  if (!loader.startsWith('.')) loader = `./${loader}`;
  return `'use strict';require(${JSON.stringify(loader)})(module,require);\n`;
}

function scrambler() {
  try {
    const esbuild = require('esbuild');
    return (code, file) => esbuild.transformSync(code, {
      loader: 'js', minifyIdentifiers: true, minifySyntax: true, minifyWhitespace: false,
      legalComments: 'none', charset: 'utf8', target: 'node22', sourcefile: file,
    }).code;
  } catch {
    return null;
  }
}

function protect(root, { log = console.log } = {}) {
  fs.rmSync(path.join(root, '__tests__'), { recursive: true, force: true });
  const scramble = scrambler();
  if (!scramble) throw new Error('esbuild is not installed: the image would ship unscrambled');
  v8.setFlagsFromString('--no-lazy');
  v8.setFlagsFromString('--no-flush-bytecode');
  const files = walk(root).filter((f) => f !== LOADER && f !== 'scripts/protect-image.js' && !BROWSER_DIRS.some((d) => f.startsWith(d)));
  let n = 0;
  for (const f of files) {
    const p = path.join(root, f);
    let script;
    try {
      const src = scramble(fs.readFileSync(p, 'utf8').replace(/^#![^\n]*/, ''), f);
      script = new vm.Script(Module.wrap(src), { filename: p, produceCachedData: true });
    } catch (e) { throw new Error(`${f}: ${e.message.split('\n')[0]}`); }
    fs.writeFileSync(p.replace(/\.js$/, '.jsc'), script.createCachedData());
    fs.writeFileSync(p, stubFor(f));
    n++;
  }
  const lp = path.join(root, LOADER);
  fs.writeFileSync(lp, scramble(fs.readFileSync(lp, 'utf8'), LOADER));
  fs.rmSync(path.join(root, 'scripts', 'protect-image.js'), { force: true });
  log(`[protect-image] ${n} server files compiled to bytecode (node ${process.version})`);
  return n;
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  try { protect(root); } catch (e) { console.error(`[protect-image] ${e.message}`); process.exit(1); }
}

module.exports = { protect, stubFor, walk, BROWSER_DIRS };
