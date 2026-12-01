// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync, mkdtempSync, writeFileSync, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

// ── THE APP'S CODE IS SCRAMBLED, AND A MAC APP WON'T RUN CHANGED ─────────────
//
// "How is the code for the desktop readable? Isn't it just a runtime version
// with no source code?" (2026-11-25). `npx asar extract` gave back main.js,
// lib/ and ipc/ as written, comments and all. scramble-app.js ships a
// scrambled copy of every app-owned .js file; lock-app.js turns on the Mac
// app's integrity check. Measured on a packaged Linux app: the scrambled and
// plain builds start with the same log, line for line; every scrambled file
// parses. The Mac lock is measured by .github/workflows/mac-lock-probe.yml.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const S = req(path.join(DESKTOP, 'scripts', 'scramble-app.js'));
const L = req(path.join(DESKTOP, 'scripts', 'lock-app.js'));
const B = req(path.join(DESKTOP, 'scripts', 'bytecode-app.js'));
const PKG = JSON.parse(readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));

function walk(dir, rel = '') {
  const out = [];
  for (const e of readdirSync(path.join(DESKTOP, dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (e.name !== '__tests__' && e.name !== 'node_modules') out.push(...walk(dir, r)); }
    else if (e.name.endsWith('.js')) out.push(`${dir}/${r}`);
  }
  return out;
}

describe('the package takes the app\'s JavaScript only from the scrambled copy', () => {
  it('build.files names none of the app\'s own .js files itself, and takes them all from build/scrambled', () => {
    const own = PKG.build.files.filter((f) => typeof f === 'string' && f.endsWith('.js')
      && !f.startsWith('node_modules') && !f.startsWith('extension/') && !f.startsWith('mcp/') && !f.startsWith('native/'));
    expect(own).toEqual([]);
    expect(PKG.build.files).toContainEqual({ from: 'build/scrambled', to: '.', filter: ['**/*.js', '**/*.jsc'] });
  });

  it('every build runs the scramble after the server files are staged and before electron-builder', () => {
    for (const k of ['build:mac', 'build:win', 'build:mac:company', 'build:win:company', 'build:all', 'dist']) {
      const s = PKG.scripts[k];
      const stage = s.indexOf('npm run stage:server'), scr = s.indexOf('npm run scramble'), eb = s.indexOf('electron-builder');
      expect(stage, k).toBeGreaterThanOrEqual(0);
      expect(scr, k).toBeGreaterThan(stage);
      expect(eb, k).toBeGreaterThan(scr);
    }
    expect(PKG.scripts.scramble).toBe('node scripts/scramble-app.js');
  });

  it('the scrambled set is every app-owned file: lib, ipc, the matcher and the top-level app files', () => {
    const files = new Set(S.appFiles());
    for (const f of [...walk('lib'), ...walk('ipc'), ...walk('conversationMatcher')]) expect(files.has(f), f).toBe(true);
    for (const f of readdirSync(DESKTOP)) {
      if (f.endsWith('.js') && statSync(path.join(DESKTOP, f)).isFile() && !S.NOT_SHIPPED_TOP.has(f)) expect(files.has(f), f).toBe(true);
    }
    expect(files.has('main.js')).toBe(true);
    expect(files.has('scripts/qm-native-host.js')).toBe(true);
    expect([...files].some((f) => f.includes('__tests__') || f.startsWith('node_modules') || f === 'vite.config.js')).toBe(false);
  });
});

describe('what scrambling keeps and what it takes out', () => {
  const src = [
    "'use strict';",
    '// How the paste finds its tab: a long explanation nobody should read.',
    'const CHANNEL = "strip:paste";',
    'function nearEdge(cursor, screens, px) { const margin = px; return screens.some((s) => cursor.x - s.x < margin); }',
    'function helper(longDescriptiveName) { /* why */ return longDescriptiveName + 1; }',
    'const SCRIPT = `ObjC.import("AppKit");\\n${nearEdge.toString()}`;',
    'module.exports = { CHANNEL, helper, SCRIPT };',
  ].join('\n');
  const out = S.scramble(src, 'x.js');

  it('comments go; local names are renamed', () => {
    expect(out).not.toMatch(/long explanation|why/);
    expect(out).not.toMatch(/longDescriptiveName|margin/);
  });

  it('top-level names, exports and strings stay, so requires, IPC channels and built scripts still work', () => {
    expect(out).toMatch(/function nearEdge\(/);
    expect(out).toMatch(/function helper\(/);
    expect(out).toContain('"strip:paste"');
    expect(out).toContain('ObjC.import("AppKit")');
    const m = { exports: {} };
    new Function('module', 'exports', out)(m, m.exports);
    expect(m.exports.helper(1)).toBe(2);
    expect(m.exports.CHANNEL).toBe('strip:paste');
    // The injected function is still whole and runnable on its own.
    const injected = m.exports.SCRIPT.split('\n').slice(1).join('\n');
    expect(new Function(`${injected}; return nearEdge({ x: 5 }, [{ x: 0 }], 10);`)()).toBe(true);
  });

  it('a file that will not parse fails the build, naming it', () => {
    expect(() => S.scramble('function (', 'lib/broken.js')).toThrow(/scramble lib\/broken\.js/);
  });
});

describe('the Mac app\'s integrity lock', () => {
  // electron-builder's own Info.plist output (its Go helper, encode-plist), as measured.
  const PLIST = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleName</key><string>QuickMind</string>'
    + '<key>ElectronAsarIntegrity</key><dict><key>Resources/app.asar</key><dict><key>algorithm</key><string>SHA256</string>'
    + '<key>hash</key><string>922bcfbce545f1c46da25ca6c2a0336b4c4fdf4921604104d077f1502ffaf0ba</string></dict></dict></dict></plist>';

  it('reads the hash electron-builder writes, and nothing from a plist without one', () => {
    expect(L.integrityEntry(PLIST)).toEqual({ file: 'Resources/app.asar', hash: '922bcfbce545f1c46da25ca6c2a0336b4c4fdf4921604104d077f1502ffaf0ba' });
    expect(L.integrityEntry('<plist><dict><key>CFBundleName</key><string>x</string></dict></plist>')).toBe(null);
  });

  function app(plist) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-lock-'));
    const appPath = path.join(dir, 'QuickMind.app');
    mkdirSync(path.join(appPath, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), plist);
    return appPath;
  }
  const fakeFuses = () => {
    const calls = [];
    return { calls, FuseVersion: { V1: '1' }, FuseV1Options: { RunAsNode: 0, EnableEmbeddedAsarIntegrityValidation: 4, OnlyLoadAppFromAsar: 5 },
      flipFuses: async (bin, wire) => { calls.push({ bin, wire }); } };
  };

  it('turns on exactly the integrity check and asar-only loading, never touching RunAsNode (the meeting engine needs it)', async () => {
    const f = fakeFuses();
    const r = await L.lockMacApp(app(PLIST), 'QuickMind', { fuses: f });
    expect(r.hash).toMatch(/^922bcf/);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].bin).toMatch(/QuickMind\.app\/Contents\/MacOS\/QuickMind$/);
    const { version, resetAdHocDarwinSignature, ...switches } = f.calls[0].wire;
    expect(version).toBe('1');
    expect(switches).toEqual({ 4: true, 5: true });
  });

  it('an app with no hash fails the build instead of shipping an app that cannot start', async () => {
    const f = fakeFuses();
    await expect(L.lockMacApp(app('<plist><dict></dict></plist>'), 'QuickMind', { fuses: f })).rejects.toThrow(/no ElectronAsarIntegrity/);
    expect(f.calls).toHaveLength(0);
  });

  it('adhoc-sign locks the app before its real-signing return, so every signed build has it', () => {
    const hook = readFileSync(path.join(DESKTOP, 'scripts', 'adhoc-sign.js'), 'utf8');
    const lock = hook.indexOf("require('./lock-app').lockMacApp(appPath, appName)");
    expect(lock).toBeGreaterThan(0);
    expect(lock).toBeLessThan(hook.indexOf('if (willSignForReal)'));
    expect(PKG.devDependencies['@electron/fuses']).toBe('2.1.3');
  });
});

// ── THE MAIN PROCESS SHIPS AS V8 BYTECODE ─────────────────────────────────────
// "yes do the main process version" (2026-11-25). bytecode-app.js compiles
// main.js's require closure to .jsc inside an Electron main process; each .js
// becomes a stub that qm-bytecode.js runs. Measured on a packaged Linux app:
// the same startup log as the scrambled build, 452 calls into 11 modules gave
// the same answers (only V8's TypeError wording differs: it has no source to
// name a variable), and a .jsc from another Electron is refused with a message.
// Mac and Windows: .github/workflows/mac-lock-probe.yml.
describe('the main process ships as bytecode', () => {
  it('every build compiles right after the scramble, and the package takes the .jsc files', () => {
    for (const k of ['build:mac', 'build:win', 'build:mac:company', 'build:win:company', 'build:all', 'dist']) {
      expect(PKG.scripts[k], k).toContain('npm run scramble && npm run bytecode && ');
    }
    expect(PKG.scripts.bytecode).toBe('node scripts/bytecode-app.js');
  });

  it('compiles main.js and its main-process modules, never what runs elsewhere', () => {
    const { compile, kept } = B.plan(DESKTOP, DESKTOP);
    for (const f of ['main.js', 'lib/shortcuts.js', 'ipc/pill.js', 'ipc/strip.js']) expect(compile, f).toContain(f);
    const other = B.closure(B.OTHER_CONTEXT_ENTRIES, DESKTOP);
    for (const f of [...other, ...B.pageScripts(DESKTOP), B.LOADER, ...B.KEEP_SOURCE]) expect(compile, f).not.toContain(f);
    // Preloads and page scripts are never reached from main.js by require().
    expect(compile.some((f) => /preload/.test(f) || f === 'floating-btn.js')).toBe(false);
    expect(kept).toContain('lib/macDockProbe.js');
    for (const w of ['lib/fnKeyWorker.js', 'lib/speakerDrivers/axWorker.js', 'lib/fileParseWorker.js']) {
      expect(readdirSync(path.join(DESKTOP, path.dirname(w))), w).toContain(path.basename(w));
    }
  });

  it('a file that pastes a function as source stays JavaScript; a URL built with toString() does not', () => {
    expect(B.pastesSource('function nearEdge(a) { return a; }\nconst S = `${nearEdge.toString()}`;')).toBe(true);
    expect(B.pastesSource('const f = (a) => a;\nconst S = `${f.toString()}`;')).toBe(true);
    expect(B.pastesSource('const params = new URLSearchParams();\nconst u = `wss://x?${params.toString()}`;')).toBe(false);
  });

  it('a stub keeps the module: same path, its own require, the loader found from any depth', () => {
    expect(B.stubFor('main.js')).toBe(`'use strict';require("./qm-bytecode.js")(module,require);\n`);
    expect(B.stubFor('lib/speakerDrivers/x.js')).toContain('require("../../qm-bytecode.js")');
  });

  it('the compiler runs as an app folder, waited on by its done file with a hard limit (a Mac hung on a lone script)', () => {
    const src = readFileSync(path.join(DESKTOP, 'scripts', 'bytecode-app.js'), 'utf8');
    expect(src).toMatch(/main: 'compile\.js'/);
    expect(src).toMatch(/, appDir\];/);
    expect(src).toMatch(/fs\.existsSync\(done\)/);
    expect(src).toMatch(/timeoutMs/);
    expect(src).toMatch(/process\.kill\(-child\.pid/);
  });

  it('the loader refuses bytecode from another Electron instead of letting V8 abort, and sets the flags it was made with', () => {
    const src = readFileSync(path.join(DESKTOP, 'qm-bytecode.js'), 'utf8');
    expect(src).toMatch(/for \(const at of \[4, 16\]\)/);
    expect(src).toContain("'--no-flush-bytecode'");
    expect(src).toContain("'--no-lazy'");
    expect(src.indexOf('_check(buf, file)')).toBeLessThan(src.indexOf('new vm.Script(dummy'));
  });
});

// ── THE WINDOWS APP'S TAMPER LOCK ────────────────────────────────────────────
// "do the windows tamper lock" (2026-11-25). electron-builder 24 writes no
// Windows hash; lockWinApp writes Electron's INTEGRITY/ELECTRONASAR resource
// the way electron-builder 26 does (read from its source, app-builder-lib
// 26.18 electronWin.js), before signing. Checked on a real PE (7za.exe): the
// resource reads back, a rewrite replaces it, and the hash equals
// electron-builder's own. The running proof is mac-lock-probe.yml's Windows job.
describe('the Windows app\'s integrity lock', () => {
  function winApp() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-winlock-'));
    mkdirSync(path.join(dir, 'resources'));
    writeFileSync(path.join(dir, 'resources', 'app.asar'), 'x');
    writeFileSync(path.join(dir, 'MODHS AI Agent.exe'), 'MZ');
    return dir;
  }
  const fakeFuses = () => { const calls = []; return { calls, FuseVersion: { V1: '1' }, FuseV1Options: { EnableEmbeddedAsarIntegrityValidation: 4, OnlyLoadAppFromAsar: 5 }, flipFuses: async (bin, wire) => { calls.push({ bin, wire }); } }; };

  it('writes resources\\app.asar\'s header hash into the .exe, then the same two switches as the Mac', async () => {
    const dir = winApp(); const f = fakeFuses(); const written = [];
    const r = await L.lockWinApp(dir, 'MODHS AI Agent', { fuses: f, hash: async () => 'ab'.repeat(32), writeIntegrity: (exe, list) => written.push({ exe, list }) });
    expect(r.exe).toMatch(/MODHS AI Agent\.exe$/);
    expect(written).toEqual([{ exe: r.exe, list: [{ file: 'resources\\app.asar', alg: 'SHA256', value: 'ab'.repeat(32) }] }]);
    const { version, resetAdHocDarwinSignature, ...switches } = f.calls[0].wire;
    expect(resetAdHocDarwinSignature).toBe(false);
    expect(switches).toEqual({ 4: true, 5: true });
  });

  it('an app with no app.asar fails the build', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-winlock-'));
    await expect(L.lockWinApp(dir, 'QuickMind', { fuses: fakeFuses() })).rejects.toThrow(/app\.asar/);
  });

  it('the resource round-trips on a real Windows executable', () => {
    const exe = path.join(mkdtempSync(path.join(os.tmpdir(), 'qm-winlock-')), 't.exe');
    writeFileSync(exe, readFileSync(path.join(DESKTOP, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe')));
    L.writeWinIntegrity(exe, [{ file: 'resources\\app.asar', alg: 'SHA256', value: '1'.repeat(64) }]);
    L.writeWinIntegrity(exe, [{ file: 'resources\\app.asar', alg: 'SHA256', value: '2'.repeat(64) }]);
    expect(L.readWinIntegrity(exe)).toEqual([{ file: 'resources\\app.asar', alg: 'SHA256', value: '2'.repeat(64) }]);
  });

  it('the after-pack hook locks a Windows build, and resedit is pinned', () => {
    const hook = readFileSync(path.join(DESKTOP, 'scripts', 'adhoc-sign.js'), 'utf8');
    expect(hook).toMatch(/electronPlatformName === 'win32'[\s\S]{0,200}lockWinApp\(appOutDir, appName\)/);
    expect(PKG.devDependencies.resedit).toBe('1.7.2');
  });
});
