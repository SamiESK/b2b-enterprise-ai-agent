// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, statSync, rmSync, existsSync } from 'fs';
import { execFileSync, spawnSync } from 'child_process';
import os from 'os';
import path from 'path';

// Company build #23 (2026-11-09) built both Windows installers and failed both
// Macs, in two ways:
//   GOFSCO: built, signed and notarized, then "Verify the meeting engine is not
//     in the package": "Info.plist still asks for NSAudioCaptureUsageDescription".
//     companyConfig drops the key from extendInfo, but Electron 43's own
//     Info.plist carries it, and electron-builder starts from that.
//   MODHS: codesign --timestamp on one locale.pak: "A timestamp was expected but
//     was not found." (Apple's timestamp server did not answer one of hundreds
//     of requests.)

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const CB = require_(path.join(D, 'scripts', 'company-build.js'));
const PKG = JSON.parse(readFileSync(path.join(D, 'package.json'), 'utf8'));
const read = (...p) => readFileSync(path.join(...p), 'utf8');

// What electron-builder leaves in a packed company app's Info.plist: Electron's
// own audio-capture sentence, beside the company's own keys.
const ELECTRONS_PLIST = () => ({
  CFBundleName: 'GOFSCO',
  NSMicrophoneUsageDescription: 'GOFSCO uses the microphone for voice commands and dictation.',
  NSAudioCaptureUsageDescription: 'This app needs access to system audio.',
});

/** A stand-in for /usr/bin/plutil over one plist held in memory. */
function fakePlutil(plist, calls) {
  return (file, args) => {
    calls.push([file, ...args]);
    if (file !== '/usr/bin/plutil') throw new Error(`not plutil: ${file}`);
    const [op, key, ...rest] = args;
    if (op === '-extract') {
      if (!(key in plist)) throw new Error(`Could not extract value, error: No value at that key path or invalid key path: ${key}`);
      return Buffer.from(String(plist[key]));
    }
    if (op === '-remove') { delete plist[key]; return Buffer.from(''); }
    throw new Error(`unexpected plutil ${op} ${rest}`);
  };
}

function packedApp({ company }) {
  const out = mkdtempSync(path.join(os.tmpdir(), 'qm-packed-'));
  const app = path.join(out, `${company ? 'GOFSCO' : 'QuickMind'}.app`);
  mkdirSync(path.join(app, 'Contents', 'Resources'), { recursive: true });
  writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<plist/>');
  if (company) writeFileSync(path.join(app, 'Contents', 'Resources', 'company.json'), '{"companyId":"x","name":"GOFSCO"}');
  return { out, app };
}

describe('a company\'s Mac app asks for nothing only meetings need, Electron\'s own key included', () => {
  it('takes Electron\'s NSAudioCaptureUsageDescription out of a company app\'s Info.plist', () => {
    const { app, out } = packedApp({ company: true });
    const plist = ELECTRONS_PLIST();
    const calls = [];
    expect(CB.stripMeetingInfo(app, { exec: fakePlutil(plist, calls) })).toEqual(['NSAudioCaptureUsageDescription']);
    expect(plist).not.toHaveProperty('NSAudioCaptureUsageDescription');
    expect(plist.NSMicrophoneUsageDescription).toMatch(/^GOFSCO uses the microphone/); // dictation keeps its own
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c[c.length - 1] === path.join(app, 'Contents', 'Info.plist'))).toBe(true);
    rmSync(out, { recursive: true, force: true });
  });

  it('QuickMind\'s own app keeps every key (meetings need them), and nothing is run', () => {
    const { app, out } = packedApp({ company: false });
    const plist = ELECTRONS_PLIST();
    const calls = [];
    expect(CB.stripMeetingInfo(app, { exec: fakePlutil(plist, calls) })).toEqual([]);
    expect(calls).toEqual([]);
    expect(plist.NSAudioCaptureUsageDescription).toBeTruthy();
    rmSync(out, { recursive: true, force: true });
  });

  describe('the real afterPack hook, with real signing configured (as on CI)', () => {
    const cp = require_('child_process');
    let saved;
    beforeEach(() => { saved = process.env.CSC_LINK; process.env.CSC_LINK = 'stand-in'; });
    afterEach(() => { if (saved === undefined) delete process.env.CSC_LINK; else process.env.CSC_LINK = saved; vi.restoreAllMocks(); });

    it('takes it out before it stands down for the real signature, so the signature covers the plist as it ships', async () => {
      const { out } = packedApp({ company: true });
      const plist = ELECTRONS_PLIST();
      const calls = [];
      vi.spyOn(cp, 'execFileSync').mockImplementation(fakePlutil(plist, calls));
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const hook = require_(path.join(D, 'scripts', 'adhoc-sign.js'));
      // A fake app with no app.asar: the integrity lock (lock-app.js,
      // app-protection.test.js) is not what this checks.
      process.env.QM_NO_FUSES = '1';
      try { await hook({ electronPlatformName: 'darwin', appOutDir: out, packager: { appInfo: { productFilename: 'GOFSCO', id: 'ent.cx' } } }); } finally { delete process.env.QM_NO_FUSES; }
      expect(plist).not.toHaveProperty('NSAudioCaptureUsageDescription');
      const said = log.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(said).toMatch(/Info\.plist no longer asks for NSAudioCaptureUsageDescription/);
      expect(said).toMatch(/Skipping — a real signing identity is configured/);
      expect(calls.some(([, op]) => op === '-remove')).toBe(true);
      rmSync(out, { recursive: true, force: true });
    });
  });

  it('electron-builder copies the company file before afterPack, and signs after it', () => {
    const pp = read(D, 'node_modules', 'app-builder-lib', 'out', 'platformPackager.js');
    const extra = pp.indexOf('copyFiles)(extraResourceMatchers');
    const after = pp.indexOf('await this.info.afterPack(packContext)');
    const sign = pp.indexOf('await this.doSignAfterPack(');
    expect(extra).toBeGreaterThan(0);
    expect(extra).toBeLessThan(after);
    expect(after).toBeLessThan(sign);
    expect(PKG.build.afterPack).toBe('scripts/adhoc-sign.js');
    // the keys it takes out are the ones companyConfig leaves out and the workflow checks
    expect(CB.MEETING_ONLY_INFO).toEqual(['NSSpeechRecognitionUsageDescription', 'NSAudioCaptureUsageDescription']);
    expect(read(D, '..', '.github', 'workflows', 'apps.yml')).toMatch(/for k in NSSpeechRecognitionUsageDescription NSAudioCaptureUsageDescription; do/);
  });
});

describe('Mac signing waits out Apple\'s timestamp server (scripts/codesign-retry/codesign)', () => {
  const SHIM = path.join(D, 'scripts', 'codesign-retry', 'codesign');
  const posix = process.platform !== 'win32';
  let work;
  beforeEach(() => { work = mkdtempSync(path.join(os.tmpdir(), 'qm-codesign-')); });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  /** A stand-in codesign: fails `fails` times with `message`, then signs. */
  function standIn(fails, message) {
    const fake = path.join(work, 'real-codesign');
    writeFileSync(fake, `#!/bin/bash
n=$(cat "${work}/count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${work}/count"
for a in "$@"; do printf '%s\\n' "$a"; done > "${work}/args.$n"
if [ "$n" -le ${fails} ]; then echo "\${@: -1}: ${message}" >&2; exit 1; fi
echo "signed"; echo "replacing existing signature" >&2; exit 0
`, { mode: 0o755 });
    return fake;
  }
  const run = (fake, args) => spawnSync('bash', [SHIM, ...args], { env: { ...process.env, QM_REAL_CODESIGN: fake, QM_CODESIGN_RETRY_WAIT: '0' }, encoding: 'utf8' });
  const count = () => Number(readFileSync(path.join(work, 'count'), 'utf8'));
  const ARGS = ['--sign', '4D9B', '--force', '--timestamp', '--options', 'runtime',
    '/Users/runner/dist/MODHS AI Agent.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/es_419_MASCULINE.lproj/locale.pak'];

  it.skipIf(!posix)('a timestamp miss is signed again, with the same arguments, until it lands', () => {
    const r = run(standIn(2, 'A timestamp was expected but was not found.'), ARGS);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('signed\n');
    expect(count()).toBe(3);
    for (const n of [1, 2, 3]) expect(readFileSync(path.join(work, `args.${n}`), 'utf8').trimEnd().split('\n')).toEqual(ARGS);
    expect(r.stderr.match(/A timestamp was expected but was not found/g)).toHaveLength(2);
    expect(r.stderr).toMatch(/\[codesign-retry\] Apple's timestamp server did not answer; signing again in 0s \(try 2 of 5\)/);
    expect(r.stderr).toMatch(/replacing existing signature/); // codesign's own stderr still reaches the caller
  });

  it.skipIf(!posix)('"the timestamp service is not available" is the same miss', () => {
    const r = run(standIn(1, 'The timestamp service is not available.'), ARGS);
    expect([r.status, count()]).toEqual([0, 2]);
  });

  it.skipIf(!posix)('any other failure is codesign\'s answer at once: no second try, its exit code', () => {
    const r = run(standIn(9, 'errSecInternalComponent'), ARGS);
    expect([r.status, count()]).toEqual([1, 1]);
    expect(r.stderr).toMatch(/errSecInternalComponent/);
    expect(r.stderr).not.toMatch(/codesign-retry/);
  });

  it.skipIf(!posix)('it gives up after 5 tries, failing as codesign did', () => {
    const r = run(standIn(99, 'A timestamp was expected but was not found.'), ARGS);
    expect([r.status, count()]).toEqual([1, 5]);
    expect(r.stderr.trimEnd().split('\n').pop()).toMatch(/A timestamp was expected but was not found/);
  });

  it('every Mac build signs through it: build:mac and build:mac:company put it first on PATH for electron-builder', () => {
    for (const k of ['build:mac', 'build:mac:company']) {
      const last = PKG.scripts[k].split('&&').pop();
      expect(last, k).toMatch(/ PATH="\$PWD\/scripts\/codesign-retry:\$PATH" electron-builder --mac --arm64$/);
    }
    expect(existsSync(SHIM)).toBe(true);
    if (posix) expect(statSync(SHIM).mode & 0o111).toBe(0o111); // executable, as git checks it out
    // the folder holds the shim alone: nothing else on PATH changes
    expect(execFileSync('ls', [path.dirname(SHIM)], { encoding: 'utf8' }).trim()).toBe('codesign');
  });
});
