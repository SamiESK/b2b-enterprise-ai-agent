import { describe, it, expect, afterEach } from 'vitest';
import Module, { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const yaml = require('js-yaml');
const P = require(path.join(D, 'scripts/patch-electron-builder-keychain.js'));

/**
 * A SIGNED MAC BUILD WORKS ON macOS 26 (2026-11-05).
 *
 * Company build #11 (MODHS and GOFSCO) and Auto-update #1088 stopped while
 * signing, on three macos-26 machines, with
 *   security set-key-partition-list -S apple-tool:,apple: -s -k *** <keychain>
 *   SecKeychainUnlock: The user name or passphrase you entered is not correct.
 * electron-builder 24.13.3 makes its keychain with a random password and then
 * hands set-key-partition-list the CERTIFICATE's password (the *** is GitHub
 * masking CSC_KEY_PASSWORD). macOS 15 never checked it; macOS 26 does.
 * Upstream fixed it in app-builder-lib 26.18; scripts/patch-electron-builder-
 * keychain.js makes the same change at postinstall.
 *
 * The fixture is app-builder-lib 24.13.3's macCodeSign.js, unchanged. Its
 * createKeychain runs here for real, with `security` replaced by a recorder.
 */
const ORIGINAL = readFileSync(path.join(D, 'src/overlay/__tests__/fixtures/app-builder-lib-24.13.3-macCodeSign.js.txt'), 'utf8');
const INSTALLED = P.installedFiles(D)[0];

// app-builder-lib 26.18's lines, as published: a newer electron-builder is fixed.
const UPSTREAM_26_18 = [
  '    return await importCerts(keychainFile, certPaths, cscPasswords, keychainPassword);',
  '}',
  'async function importCerts(keychainFile, paths, keyPasswords, keychainPassword) {',
  '        await (0, builder_util_1.exec)("/usr/bin/security", ["import", paths[i], "-k", keychainFile, "-T", "/usr/bin/codesign", "-T", "/usr/bin/productbuild", "-P", password]);',
  '        await (0, builder_util_1.exec)("/usr/bin/security", ["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", keychainPassword, keychainFile]);',
].join('\n');

const cleanup = [];
afterEach(() => { while (cleanup.length) cleanup.pop()(); });
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-keychain-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/**
 * electron-builder's createKeychain, compiled from `source` as the installed
 * module (so its requires resolve as the real one's), with every `security`
 * call recorded instead of run.
 */
async function securityCalls(source, { secondCert = false } = {}) {
  const util = require(require.resolve('builder-util/out/util', { paths: [path.dirname(INSTALLED)] }));
  const realExec = util.exec;
  const env = { TRAVIS: process.env.TRAVIS, APP_BUILDER_TMP_DIR: process.env.APP_BUILDER_TMP_DIR };
  const dir = tempDir();
  const calls = [];
  util.exec = async (file, args) => { if (file === '/usr/bin/security') calls.push(args); return ''; };
  process.env.TRAVIS = 'true'; // skips adding electron-builder's bundled root certificates
  process.env.APP_BUILDER_TMP_DIR = dir;
  try {
    const mod = new Module(INSTALLED, null);
    mod.filename = INSTALLED;
    mod.paths = Module._nodeModulePaths(path.dirname(INSTALLED));
    mod._compile(source, INSTALLED);
    const cert = path.join(dir, 'developer-id.p12');
    writeFileSync(cert, 'not a real certificate');
    await mod.exports.createKeychain({
      tmpDir: null, currentDir: dir, cscLink: cert, cscKeyPassword: 'p12-password',
      ...(secondCert ? { cscILink: cert, cscIKeyPassword: 'installer-p12-password' } : {}),
    });
  } finally {
    util.exec = realExec;
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  const created = calls.find((a) => a[0] === 'create-keychain');
  const keychainPassword = created[created.indexOf('-p') + 1];
  const unlockedWith = calls.find((a) => a[0] === 'unlock-keychain');
  return {
    keychainPassword,
    unlockedWith: unlockedWith[unlockedWith.indexOf('-p') + 1],
    imports: calls.filter((a) => a[0] === 'import').map((a) => a[a.indexOf('-P') + 1]),
    partitions: calls.filter((a) => a[0] === 'set-key-partition-list').map((a) => a[a.indexOf('-k') + 1]),
  };
}

describe('the bug, on electron-builder 24.13.3 as published', () => {
  it('set-key-partition-list gets the certificate\'s password, not the keychain\'s', async () => {
    const r = await securityCalls(ORIGINAL);
    expect(r.keychainPassword).toBe(r.unlockedWith);
    expect(r.keychainPassword).not.toBe('p12-password');
    expect(r.partitions).toEqual(['p12-password']);
  });
});

describe('the patch', () => {
  it('gives set-key-partition-list the keychain\'s own password; the import keeps the certificate\'s', async () => {
    const { status, source } = P.patchMacCodeSign(ORIGINAL);
    expect(status).toBe('patched');
    const r = await securityCalls(source);
    expect(r.partitions).toEqual([r.keychainPassword]);
    expect(r.imports).toEqual(['p12-password']);
  });

  it('for the installer certificate too', async () => {
    const r = await securityCalls(P.patchMacCodeSign(ORIGINAL).source, { secondCert: true });
    expect(r.partitions).toEqual([r.keychainPassword, r.keychainPassword]);
    expect(r.imports).toEqual(['p12-password', 'installer-p12-password']);
  });

  it('changes those three lines and nothing else', () => {
    const before = ORIGINAL.split('\n');
    const after = P.patchMacCodeSign(ORIGINAL).source.split('\n');
    expect(after.length).toBe(before.length);
    const changed = before.map((l, i) => (l === after[i] ? null : i)).filter((i) => i !== null);
    expect(changed.length).toBe(3);
    expect(changed.map((i) => after[i].trim())).toEqual(P.EDITS.map(([, to]) => expect.stringContaining(to)));
  });

  it('runs again without changing anything, and leaves a newer electron-builder alone', () => {
    const once = P.patchMacCodeSign(ORIGINAL).source;
    expect(P.patchMacCodeSign(once)).toEqual({ status: 'fixed', source: once });
    expect(P.patchMacCodeSign(UPSTREAM_26_18).status).toBe('fixed');
  });

  it('a shape it does not know is left exactly as it is', () => {
    const other = ORIGINAL.replace('"-s", "-k", password, keychainFile]', '"-s", "-k", password || "", keychainFile]');
    expect(P.patchMacCodeSign(other)).toEqual({ status: 'unknown', source: other });
    expect(P.patchMacCodeSign('')).toEqual({ status: 'unknown', source: '' });
  });
});

describe('it runs wherever a Mac app is built', () => {
  it('the installed electron-builder is one the patch knows (an upgrade must not drop the fix unseen)', () => {
    expect(INSTALLED, 'app-builder-lib is installed').toBeTruthy();
    expect(['patched', 'fixed']).toContain(P.patchMacCodeSign(readFileSync(INSTALLED, 'utf8')).status);
  });

  it('postinstall runs it, after the icon patch', () => {
    const pkg = JSON.parse(readFileSync(path.join(D, 'package.json'), 'utf8'));
    expect(pkg.scripts.postinstall).toBe('node scripts/patch-electron-icon.js && node scripts/patch-electron-builder-keychain.js');
  });

  it('every Mac job installs the desktop dependencies with install scripts on', () => {
    const wf = path.join(D, '..', '.github', 'workflows');
    const seen = [];
    for (const file of ['apps.yml']) {
      const jobs = yaml.load(readFileSync(path.join(wf, file), 'utf8')).jobs;
      for (const [name, job] of Object.entries(jobs)) {
        if (!String(job['runs-on'] || '').includes('macos')) continue;
        const installs = (job.steps || []).filter((s) => s['working-directory'] === 'desktop' && /npm (install|ci)\b/.test(s.run || ''));
        expect(installs.length, `${file} ${name}`).toBeGreaterThan(0);
        for (const s of installs) expect(s.run, `${file} ${name}`).not.toContain('--ignore-scripts');
        seen.push(`${file}:${name}`);
      }
    }
    expect(seen.length).toBe(1);
  });

  it('the command patches a file once, then leaves it alone', () => {
    const file = path.join(tempDir(), 'macCodeSign.js');
    writeFileSync(file, ORIGINAL);
    const run = () => execFileSync(process.execPath, [path.join(D, 'scripts/patch-electron-builder-keychain.js'), '--file', file], { encoding: 'utf8' });
    expect(run()).toContain('applied');
    const patched = readFileSync(file, 'utf8');
    expect(P.patchMacCodeSign(patched).status).toBe('fixed');
    const mtime = statSync(file).mtimeMs;
    expect(run()).toContain('already fixed');
    expect(readFileSync(file, 'utf8')).toBe(patched);
    expect(statSync(file).mtimeMs).toBe(mtime);
  });
});
