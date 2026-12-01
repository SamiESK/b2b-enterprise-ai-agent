#!/usr/bin/env node
'use strict';

/**
 * protect-image.js — a self-hosted server's code, scrambled and compiled to
 * V8 bytecode (ADR 0047: "scramble the bytecode"). Run by the Dockerfile when
 * PROTECT_CODE=1, inside the image's own Node, on a copy of server/:
 *
 *   node server/scripts/protect-image.js /app/server
 *
 * A customer with root on their own server can open the image. This leaves
 * them no comments, no local names and no source: every .js becomes a
 * one-line stub that runs foo.jsc through qm-bytecode.js (the same loader the
 * desktop app ships). Strings stay readable inside the bytecode; that is V8's
 * format, not something this can change. The license check cannot be
 * forged either way (licenseToken.js): this makes patching it out slow.
 *
 * Bytecode is tied to the exact Node build that made it, so this runs in the
 * image it ships in; qm-bytecode.js refuses a mismatch with a message.
 * __tests__ is removed. QuickMind's own production image is not built with it.
 */

const fs = require('fs');
const path = require('path');
const v8 = require('v8');
const vm = require('vm');
const Module = require('module');

const LOADER = 'qm-bytecode.js';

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
  // The flags qm-bytecode.js sets when it loads: everything compiled now, never thrown away.
  v8.setFlagsFromString('--no-lazy');
  v8.setFlagsFromString('--no-flush-bytecode');
  const files = walk(root).filter((f) => f !== LOADER && f !== 'scripts/protect-image.js');
  let n = 0;
  for (const f of files) {
    const p = path.join(root, f);
    let script;
    try {
      // A script's "#!/usr/bin/env node" line is not JavaScript inside a wrapper.
      const src = scramble(fs.readFileSync(p, 'utf8').replace(/^#![^\n]*/, ''), f);
      script = new vm.Script(Module.wrap(src), { filename: p, produceCachedData: true });
    } catch (e) { throw new Error(`${f}: ${e.message.split('\n')[0]}`); }
    fs.writeFileSync(p.replace(/\.js$/, '.jsc'), script.createCachedData());
    fs.writeFileSync(p, stubFor(f));
    n++;
  }
  // The loader itself stays JavaScript, scrambled.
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

module.exports = { protect, stubFor, walk };
