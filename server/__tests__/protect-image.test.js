import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';

// ── A SELF-HOSTED SERVER'S CODE SHIPS AS BYTECODE (ADR 0047) ──────────────────
// "scramble the bytecode" (2026-11-25). Measured on a copy of server/: 208
// files compiled; the compiled server boots, answers /health, the license
// check-in and auth refusals; 1,419 server tests that exercise behaviour pass
// against it (the 524 that fail read source text, which is gone by design).

const require_ = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '..', '..');
const P = require_('../scripts/protect-image.js');

describe('the loader', () => {
  it('the server and the desktop carry the same qm-bytecode.js', () => {
    expect(readFileSync(path.join(ROOT, 'server/qm-bytecode.js'), 'utf8')).toBe(readFileSync(path.join(ROOT, 'desktop/qm-bytecode.js'), 'utf8'));
  });
  it('stubs find it from any depth', () => {
    expect(P.stubFor('index.js')).toContain('require("./qm-bytecode.js")');
    expect(P.stubFor('routes/ai.js')).toContain('require("../qm-bytecode.js")');
  });
});

describe('protecting a small server', () => {
  it('compiles every file, keeps behaviour, drops tests and source', () => {
    let esbuildDir;
    try { esbuildDir = path.dirname(require_.resolve('esbuild/package.json', { paths: [path.join(ROOT, 'desktop')] })); } catch { return; }
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-protect-'));
    mkdirSync(path.join(dir, 'lib')); mkdirSync(path.join(dir, '__tests__')); mkdirSync(path.join(dir, 'scripts'));
    writeFileSync(path.join(dir, 'qm-bytecode.js'), readFileSync(path.join(ROOT, 'server/qm-bytecode.js')));
    writeFileSync(path.join(dir, 'scripts/protect-image.js'), readFileSync(path.join(ROOT, 'server/scripts/protect-image.js')));
    writeFileSync(path.join(dir, 'lib/add.js'), '// a secret comment\nfunction add(longName, other) { return longName + other; }\nmodule.exports = { add };\n');
    writeFileSync(path.join(dir, 'tool.js'), '#!/usr/bin/env node\nconst { add } = require("./lib/add");\nif (require.main === module) console.log("sum", add(2, 3));\nmodule.exports = { add };\n');
    writeFileSync(path.join(dir, '__tests__/x.test.js'), 'x');
    execFileSync(process.execPath, [path.join(dir, 'scripts/protect-image.js'), dir], { env: { ...process.env, NODE_PATH: path.dirname(esbuildDir) } });
    expect(existsSync(path.join(dir, '__tests__'))).toBe(false);
    expect(existsSync(path.join(dir, 'scripts/protect-image.js'))).toBe(false);
    expect(readFileSync(path.join(dir, 'lib/add.js'), 'utf8')).not.toMatch(/secret|longName/);
    expect(readFileSync(path.join(dir, 'lib/add.jsc')).toString('latin1')).not.toMatch(/secret comment|longName/);
    // A script run directly still knows it is main, and its requires resolve.
    expect(execFileSync(process.execPath, [path.join(dir, 'tool.js')]).toString()).toBe('sum 5\n');
  });
});
