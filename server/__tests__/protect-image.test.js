import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';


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
    mkdirSync(path.join(dir, 'adminPage'));
    writeFileSync(path.join(dir, 'adminPage/app.js'), 'document.title = "page";\n');
    execFileSync(process.execPath, [path.join(dir, 'scripts/protect-image.js'), dir], { env: { ...process.env, NODE_PATH: path.dirname(esbuildDir) } });
    expect(existsSync(path.join(dir, '__tests__'))).toBe(false);
    expect(existsSync(path.join(dir, 'scripts/protect-image.js'))).toBe(false);
    expect(readFileSync(path.join(dir, 'lib/add.js'), 'utf8')).not.toMatch(/secret|longName/);
    expect(readFileSync(path.join(dir, 'lib/add.jsc')).toString('latin1')).not.toMatch(/secret comment|longName/);
    expect(execFileSync(process.execPath, [path.join(dir, 'tool.js')]).toString()).toBe('sum 5\n');
    expect(readFileSync(path.join(dir, 'adminPage/app.js'), 'utf8')).toBe('document.title = "page";\n');
    expect(existsSync(path.join(dir, 'adminPage/app.jsc'))).toBe(false);
  });
});
