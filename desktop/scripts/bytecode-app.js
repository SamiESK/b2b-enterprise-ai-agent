#!/usr/bin/env node
'use strict';


const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'build', 'scrambled');

const OTHER_CONTEXT_ENTRIES = [
  'lib/fnKeyWorker.js',
  'lib/speakerDrivers/axWorker.js',
  'lib/fileParseWorker.js',
  'scripts/qm-native-host.js',
];
const KEEP_SOURCE = ['lib/macDockProbe.js'];
const LOADER = 'qm-bytecode.js';

const REQ_RE = /\brequire\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g;

function requiresOf(rel, dir) {
  const src = fs.readFileSync(path.join(dir, rel), 'utf8');
  const out = [];
  for (const m of src.matchAll(REQ_RE)) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[2]));
    for (const c of [base, `${base}.js`, `${base}/index.js`]) {
      const p = path.join(dir, c);
      if (c.endsWith('.js') && fs.existsSync(p) && fs.statSync(p).isFile()) { out.push(c); break; }
    }
  }
  return out;
}

function closure(entries, dir) {
  const seen = new Set();
  const stack = entries.filter((e) => fs.existsSync(path.join(dir, e)));
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    for (const r of requiresOf(f, dir)) if (!seen.has(r)) stack.push(r);
  }
  return seen;
}

function pageScripts(root = ROOT) {
  const out = new Set();
  for (const f of fs.readdirSync(root)) {
    if (!f.endsWith('.html')) continue;
    const html = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of html.matchAll(/<script[^>]*\bsrc="([^"]+\.js)"/g)) {
      if (!/^[a-z]+:/i.test(m[1])) out.add(path.posix.normalize(m[1].replace(/^\.\//, '')));
    }
  }
  return out;
}

function pastesSource(src) {
  if (/Function\.prototype\.toString/.test(src)) return true;
  for (const m of src.matchAll(/\$\{\s*([A-Za-z_$][\w$]*)\.toString\(\)\s*\}/g)) {
    const name = m[1].replace(/\$/g, '\\$');
    const isFn = new RegExp(`(?:function\\s*\\*?\\s*${name}\\s*\\(|(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][\\w$]*\\s*=>))`);
    if (isFn.test(src)) return true;
  }
  return false;
}

function plan(dir = OUT, root = ROOT) {
  const main = closure(['main.js'], dir);
  const keep = new Set([LOADER, ...KEEP_SOURCE, ...closure(OTHER_CONTEXT_ENTRIES, dir), ...closure([...pageScripts(root)], dir)]);
  const compile = [], kept = [];
  for (const f of [...main].sort()) {
    const own = path.join(root, f);
    const src = fs.readFileSync(fs.existsSync(own) ? own : path.join(dir, f), 'utf8');
    if (keep.has(f) || pastesSource(src)) kept.push(f);
    else compile.push(f);
  }
  return { compile, kept };
}

function stubFor(rel) {
  let loader = path.posix.relative(path.posix.dirname(rel), LOADER);
  if (!loader.startsWith('.')) loader = `./${loader}`;
  return `'use strict';require(${JSON.stringify(loader)})(module,require);\n`;
}

const COMPILER = `
const { app } = require('electron');
const fs = require('fs'); const vm = require('vm'); const v8 = require('v8'); const Module = require('module');
v8.setFlagsFromString('--no-lazy'); v8.setFlagsFromString('--no-flush-bytecode');
app.disableHardwareAcceleration();
process.stdout.write('[compiler] started, waiting for app ready\\n');
app.whenReady().then(() => {
  process.stdout.write('[compiler] app ready\\n');
  try {
    const job = JSON.parse(fs.readFileSync(process.env.QM_BYTECODE_JOB, 'utf8'));
    for (const f of job.files) {
      const code = Module.wrap(fs.readFileSync(f, 'utf8'));
      const s = new vm.Script(code, { filename: f, produceCachedData: true });
      fs.writeFileSync(f.replace(/\\.js$/, '.jsc'), s.createCachedData());
    }
    fs.writeFileSync(job.done, JSON.stringify({ electron: process.versions.electron, arch: process.arch, n: job.files.length }));
    app.exit(0);
  } catch (e) { process.stderr.write(String(e && e.stack || e) + '\\n'); app.exit(1); }
});
`;

function electronBinary() {
  return require(path.join(ROOT, 'node_modules', 'electron'));
}

async function compileAll(files, dir = OUT, { timeoutMs = 180000 } = {}) {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'qm-bytecode-'));
  const appDir = path.join(tmp, 'app');
  fs.mkdirSync(appDir);
  const compiler = path.join(appDir, 'compile.js');
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'qm-bytecode-compiler', version: '1.0.0', main: 'compile.js' }));
  const job = path.join(tmp, 'job.json');
  const done = path.join(tmp, 'done.json');
  const logFile = path.join(tmp, 'electron.log');
  fs.writeFileSync(compiler, COMPILER);
  fs.writeFileSync(job, JSON.stringify({ files: files.map((f) => path.join(dir, f)), done }));
  const env = { ...process.env, QM_BYTECODE_JOB: job };
  delete env.ELECTRON_RUN_AS_NODE;
  const out = fs.openSync(logFile, 'a');
  const args = ['--no-sandbox', `--user-data-dir=${path.join(tmp, 'ud')}`, appDir];
  const child = spawn(electronBinary(), args, { env, stdio: ['ignore', out, out], detached: process.platform !== 'win32' });
  fs.closeSync(out);
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  child.on('error', (e) => { exited = { error: e }; });
  const killAll = () => {
    try { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(-child.pid, 'SIGKILL'); } catch {}
  };
  const t0 = Date.now();
  try {
    for (;;) {
      if (fs.existsSync(done)) {
        const info = JSON.parse(fs.readFileSync(done, 'utf8'));
        const t1 = Date.now();
        while (!exited && Date.now() - t1 < 5000) await new Promise((r) => setTimeout(r, 100));
        return info;
      }
      if (exited) {
        const why = exited.error ? exited.error.message : exited.signal || `exit ${exited.code}`;
        throw new Error(`the Electron compiler stopped without finishing (${why}):\n${_tail(logFile)}`);
      }
      if (Date.now() - t0 > timeoutMs) {
        throw new Error(`the Electron compiler did not finish in ${timeoutMs / 1000} s:\n${_tail(logFile)}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  } finally {
    killAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function _tail(file) {
  try { return fs.readFileSync(file, 'utf8').trim().slice(-3000) || '(it wrote nothing)'; } catch { return '(no log)'; }
}

async function main() {
  if (process.env.QM_NO_BYTECODE) { console.log('[bytecode] skipped (QM_NO_BYTECODE): the main process ships as scrambled JavaScript'); return; }
  if (!fs.existsSync(path.join(OUT, 'main.js'))) throw new Error('build/scrambled/main.js is missing: run `npm run scramble` first');
  const { compile, kept } = plan();
  const info = await compileAll(compile);
  for (const f of compile) {
    const jsc = path.join(OUT, f.replace(/\.js$/, '.jsc'));
    if (!fs.existsSync(jsc) || fs.statSync(jsc).size < 24) throw new Error(`no bytecode for ${f}`);
    fs.writeFileSync(path.join(OUT, f), stubFor(f));
  }
  console.log(`[bytecode] ${compile.length} main-process files compiled (Electron ${info.electron} ${info.arch}); ${kept.length} kept as JavaScript: ${kept.join(', ')}`);
}

if (require.main === module) {
  main().then(() => process.exit(0), (e) => { console.error(`[bytecode] ${e.message}`); process.exit(1); });
}

module.exports = { plan, closure, requiresOf, pageScripts, pastesSource, stubFor, OTHER_CONTEXT_ENTRIES, KEEP_SOURCE, LOADER };
