import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, chmodSync, rmSync, readdirSync, statSync, existsSync,
} from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import path from 'path';

// ── publish-mac.sh, RUN, against a stand-in bucket ──────────────────────────
//
// "yes set up the GOFSCO mac one too" (2026-11-04): GitHub had no Mac runner,
// so a company's Mac app is now published from a Mac too, by the same script as
// QuickMind's. One bucket holds QuickMind's feed (its root) and every company's
// (companies/<id>/), and a file in the wrong one replaces somebody's app: a
// company's app at the root would replace QuickMind on every Mac, QuickMind's
// in a company's folder would replace that company's app. So this runs the
// real script with aws, curl, codesign, xcrun, plutil and uname stood in for,
// and reads what changed in the bucket.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PUBLIC = 'https://pub-5fe1f33ffd044f149f21750c66b3f161.r2.dev';
const GOFSCO = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
const OTHER = '11111111-2222-4333-8444-555555555555';
const G = `companies/${GOFSCO}/`;
const O = `companies/${OTHER}/`;

const HAVE_BASH = process.platform !== 'win32' && spawnSync('bash', ['-c', 'true']).status === 0;

// The stand-ins. aws keeps the bucket in a folder and logs every call with the
// credentials it was given; curl answers the public URL from the same folder.
const STUBS = {
  aws: `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const B = process.env.FAKE_BUCKET, a = process.argv.slice(2);
const opt = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
fs.appendFileSync(process.env.FAKE_AWS_LOG, JSON.stringify({ args: a, keyId: process.env.AWS_ACCESS_KEY_ID, profile: process.env.AWS_PROFILE || null }) + '\\n');
const at = (k) => { if (!k || k.split('/').includes('..')) { console.error('bad key ' + k); process.exit(9); } return path.join(B, k); };
if (a[0] === 's3api' && a[1] === 'put-object') {
  const f = at(opt('--key')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.copyFileSync(opt('--body'), f); console.log('{"ETag":"x"}');
} else if (a[0] === 's3api' && a[1] === 'head-object') {
  const f = at(opt('--key')); if (!fs.existsSync(f)) { console.error('Not Found'); process.exit(254); } console.log(fs.statSync(f).size);
} else if (a[0] === 's3api' && a[1] === 'delete-object') {
  fs.rmSync(at(opt('--key')), { force: true });
} else if (a[0] === 's3' && a[1] === 'ls') {
  const dir = path.join(B, a[2].replace(/^s3:\\/\\/[^/]+\\/?/, ''));
  if (!fs.existsSync(dir)) process.exit(1);
  for (const n of fs.readdirSync(dir).sort()) {
    const s = fs.statSync(path.join(dir, n));
    console.log(s.isDirectory() ? '                           PRE ' + n + '/' : '2026-11-04 00:56:58 ' + String(s.size).padStart(10) + ' ' + n);
  }
} else { console.error('fake aws: ' + a.join(' ')); process.exit(2); }
`,
  curl: `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2); let out = null, fmt = '', url = '';
for (let i = 0; i < a.length; i++) { if (a[i] === '-o') out = a[++i]; else if (a[i] === '-w') fmt = a[++i]; else if (!a[i].startsWith('-')) url = a[i]; }
const P = '${PUBLIC}/'; let code = 404, body = '';
if (process.env.FAKE_CURL_FAIL && url.includes(process.env.FAKE_CURL_FAIL)) code = 500;
else if (url.startsWith(P)) { const f = path.join(process.env.FAKE_BUCKET, decodeURI(url.slice(P.length).split('?')[0])); if (fs.existsSync(f) && fs.statSync(f).isFile()) { code = 200; body = fs.readFileSync(f); } }
if (out && out !== '/dev/null') fs.writeFileSync(out, body);
process.stdout.write(fmt.replace('%{http_code}', String(code)));
`,
  plutil: `#!/usr/bin/env node
const t = require('fs').readFileSync(process.argv[process.argv.length - 1], 'utf8');
const m = /<key>CFBundleShortVersionString<\\/key>\\s*<string>([^<]*)<\\/string>/.exec(t);
if (!m) process.exit(1); process.stdout.write(m[1] + '\\n');
`,
  codesign: '#!/bin/sh\n[ -n "$FAKE_ADHOC" ] && { echo "Signature=adhoc" >&2; exit 0; }\necho "Authority=Developer ID Application: Sami Eskirjeh (TEAM123456)" >&2\n',
  xcrun: '#!/bin/sh\nexit 0\n',
  uname: '#!/bin/sh\necho Darwin\n',
};

let T;
const B = () => path.join(T, 'bucket');

function put(key, value) {
  const f = path.join(B(), key);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, value);
}

// What is live: QuickMind Mac 1.0.1077 and Windows 1.0.1078 at the root;
// GOFSCO Mac 1.0.6 and Windows 1.0.7 (run #6 and run #7); another company.
function seed() {
  put('latest-mac.yml', 'version: 1.0.1077\nfiles:\n  - url: QuickMind-1.0.1077-arm64-mac.zip\n');
  put('QuickMind-1.0.1077-arm64-mac.zip', 'zip QuickMind 1.0.1077');
  put('QuickMind-1.0.1077-arm64-mac.zip.blockmap', 'bm QuickMind 1.0.1077');
  put('QuickMind-1.0.1077.dmg', 'dmg QuickMind 1.0.1077');
  put('latest.yml', 'version: 1.0.1078\n');
  put('QuickMind-Setup-1.0.1078.exe', 'exe QuickMind 1.0.1078');
  put('download/QuickMind-Mac.dmg', 'dmg QuickMind 1.0.1077');
  put(`${G}latest-mac.yml`, 'version: 1.0.6\nfiles:\n  - url: GOFSCO-1.0.6-arm64-mac.zip\n');
  put(`${G}GOFSCO-1.0.6-arm64-mac.zip`, 'zip GOFSCO 1.0.6');
  put(`${G}GOFSCO-1.0.6-arm64-mac.zip.blockmap`, 'bm GOFSCO 1.0.6');
  put(`${G}GOFSCO-1.0.6.dmg`, 'dmg GOFSCO 1.0.6');
  put(`${G}latest.yml`, 'version: 1.0.7\n');
  put(`${G}GOFSCO-Setup-1.0.7.exe`, 'exe GOFSCO 1.0.7');
  put(`${G}GOFSCO-Setup-1.0.7.exe.blockmap`, 'bm exe GOFSCO 1.0.7');
  put(`${G}download/mac.dmg`, 'dmg GOFSCO 1.0.6');
  put(`${G}download/windows.exe`, 'exe GOFSCO 1.0.7');
  put(`${O}latest-mac.yml`, 'version: 1.0.3\n');
  put(`${O}Acme-1.0.3-arm64-mac.zip`, 'zip Acme 1.0.3');
  put(`${O}Acme-1.0.3.dmg`, 'dmg Acme 1.0.3');
}

/** A finished build as electron-builder leaves it: the app, the zip, the dmg, the manifest. */
function build({ dist, name, version, feed, companyId = null, appVersion = version }) {
  const D = path.join(T, 'desktop', dist);
  const contents = path.join(D, 'mac-arm64', `${name}.app`, 'Contents');
  mkdirSync(path.join(contents, 'Resources'), { recursive: true });
  writeFileSync(path.join(contents, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleShortVersionString</key>\n\t<string>${appVersion}</string>\n</dict>\n</plist>\n`);
  writeFileSync(path.join(contents, 'Resources', 'app-update.yml'), `provider: generic\nurl: ${feed}\nchannel: latest\nupdaterCacheDirName: app-updater\n`);
  if (companyId) writeFileSync(path.join(contents, 'Resources', 'company.json'), `${JSON.stringify({ companyId, name }, null, 2)}\n`);
  const zip = `${name}-${version}-arm64-mac.zip`;
  writeFileSync(path.join(D, zip), `zip ${name} ${version}`);
  writeFileSync(path.join(D, `${zip}.blockmap`), `bm ${name} ${version}`);
  writeFileSync(path.join(D, `${name}-${version}.dmg`), `dmg ${name} ${version}`);
  writeFileSync(path.join(D, 'latest-mac.yml'),
    `version: ${version}\nfiles:\n  - url: ${zip}\n    sha512: abc\n    size: 10\npath: ${zip}\nsha512: abc\nreleaseDate: '2026-11-04T18:00:00.000Z'\n`);
}
const gofsco = (version, more = {}) => build({ dist: 'dist-company', name: 'GOFSCO', version, feed: `${PUBLIC}/${G}`, companyId: GOFSCO, ...more });
const quickmind = (version, more = {}) => build({ dist: 'dist', name: 'QuickMind', version, feed: `${PUBLIC}/`, ...more });

function snapshot() {
  const out = {};
  const walk = (dir, rel) => {
    for (const n of readdirSync(dir)) {
      const f = path.join(dir, n);
      if (statSync(f).isDirectory()) walk(f, `${rel}${n}/`);
      else out[`${rel}${n}`] = readFileSync(f, 'utf8');
    }
  };
  walk(B(), '');
  return out;
}
function changedKeys(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
}

function publish(args, env = {}) {
  const log = path.join(T, 'aws.log');
  const r = spawnSync('bash', [path.join(T, 'desktop', 'scripts', 'publish-mac.sh'), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${path.join(T, 'bin')}:${process.env.PATH}`,
      FAKE_BUCKET: B(),
      FAKE_AWS_LOG: log,
      R2_ACCESS_KEY_ID: 'r'.repeat(32),
      R2_SECRET_ACCESS_KEY: 'r2-secret',
      AWS_PROFILE: 'the-api-profile',
      ...env,
    },
  });
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const writes = calls.filter((c) => c.args[0] === 's3api' && /^(put|delete)-object$/.test(c.args[1]));
  const keyOf = (c) => c.args[c.args.indexOf('--key') + 1];
  return { code: r.status, out: `${r.stdout}${r.stderr}`, calls, writes, puts: writes.filter((c) => c.args[1] === 'put-object').map(keyOf) };
}

describe.skipIf(!HAVE_BASH)('publish-mac.sh, run against a stand-in bucket', () => {
  beforeEach(() => {
    T = mkdtempSync(path.join(tmpdir(), 'qm-publish-'));
    mkdirSync(path.join(T, 'desktop', 'scripts'), { recursive: true });
    mkdirSync(path.join(T, 'desktop', 'lib'), { recursive: true });
    copyFileSync(path.join(DESKTOP, 'scripts', 'publish-mac.sh'), path.join(T, 'desktop', 'scripts', 'publish-mac.sh'));
    copyFileSync(path.join(DESKTOP, 'scripts', 'feed-prune.js'), path.join(T, 'desktop', 'scripts', 'feed-prune.js'));
    copyFileSync(path.join(DESKTOP, 'lib', 'companyFeed.js'), path.join(T, 'desktop', 'lib', 'companyFeed.js'));
    mkdirSync(path.join(T, 'bin'));
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(path.join(T, 'bin', name), body);
      chmodSync(path.join(T, 'bin', name), 0o755);
    }
    seed();
  });
  afterEach(() => rmSync(T, { recursive: true, force: true }));

  it('a company\'s app goes to its own folder, and nothing outside it changes', () => {
    gofsco('1.0.7');
    const before = snapshot();
    const r = publish(['--company', GOFSCO]);
    expect(r.code, r.out).toBe(0);
    const after = snapshot();
    const changed = changedKeys(before, after);
    expect(changed.filter((k) => !k.startsWith(G))).toEqual([]);
    expect(changed).toEqual([
      `${G}GOFSCO-1.0.6-arm64-mac.zip`, `${G}GOFSCO-1.0.6.dmg`,
      `${G}GOFSCO-1.0.7-arm64-mac.zip`, `${G}GOFSCO-1.0.7-arm64-mac.zip.blockmap`, `${G}GOFSCO-1.0.7.dmg`,
      `${G}download/mac.dmg`, `${G}latest-mac.yml`,
    ]);
    expect(after[`${G}latest-mac.yml`]).toMatch(/^version: 1\.0\.7\n/);
    expect(after[`${G}download/mac.dmg`]).toBe('dmg GOFSCO 1.0.7');
    expect(after[`${G}GOFSCO-1.0.6.dmg`]).toBeUndefined();         // the prune: older Mac files
    // …but not 1.0.6's blockmap: a Mac on 1.0.6 asks for it to download only what changed.
    expect(after[`${G}GOFSCO-1.0.6-arm64-mac.zip.blockmap`]).toBe('bm GOFSCO 1.0.6');
    expect(after[`${G}GOFSCO-Setup-1.0.7.exe`]).toBe('exe GOFSCO 1.0.7'); // never Windows
    expect(r.out).toMatch(/GOFSCO apps on Macs will offer 1\.0\.7/);
    expect(r.out).toContain(`download: ${PUBLIC}/${G}download/mac.dmg`);
  });

  it('uploads the company\'s manifest last, after the files it names and the first-install copy', () => {
    gofsco('1.0.7');
    const r = publish(['--company', GOFSCO]);
    expect(r.code, r.out).toBe(0);
    expect(r.puts[r.puts.length - 1]).toBe(`${G}latest-mac.yml`);
    expect(r.puts.indexOf(`${G}download/mac.dmg`)).toBeGreaterThan(r.puts.indexOf(`${G}GOFSCO-1.0.7-arm64-mac.zip`));
  });

  it('QuickMind\'s app goes to the root, and its prune never reaches a company\'s folder', () => {
    quickmind('1.0.1078');
    const before = snapshot();
    const r = publish([]);
    expect(r.code, r.out).toBe(0);
    const after = snapshot();
    const changed = changedKeys(before, after);
    expect(changed.filter((k) => k.startsWith('companies/'))).toEqual([]);
    expect(changed).toEqual([
      'QuickMind-1.0.1077-arm64-mac.zip', 'QuickMind-1.0.1077.dmg',
      'QuickMind-1.0.1078-arm64-mac.zip', 'QuickMind-1.0.1078-arm64-mac.zip.blockmap', 'QuickMind-1.0.1078.dmg',
      'download/QuickMind-Mac.dmg', 'latest-mac.yml',
    ]);
    expect(after['QuickMind-1.0.1077-arm64-mac.zip.blockmap']).toBe('bm QuickMind 1.0.1077');
    expect(r.puts[r.puts.length - 1]).toBe('latest-mac.yml');
  });

  it('refuses a company\'s app sent to QuickMind\'s root, before anything is uploaded', () => {
    build({ dist: 'dist', name: 'GOFSCO', version: '1.0.1078', feed: `${PUBLIC}/${G}`, companyId: GOFSCO });
    const before = snapshot();
    const r = publish([]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`follows ${PUBLIC}/${G}, and this would publish it to ${PUBLIC}/.`);
    expect(r.writes).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  it('refuses QuickMind\'s app sent to a company\'s folder', () => {
    build({ dist: 'dist-company', name: 'QuickMind', version: '1.0.7', feed: `${PUBLIC}/` });
    const r = publish(['--company', GOFSCO]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`follows ${PUBLIC}/, and this would publish it to ${PUBLIC}/${G}.`);
    expect(r.writes).toEqual([]);
  });

  it('refuses another company\'s app in this company\'s folder', () => {
    build({ dist: 'dist-company', name: 'Acme', version: '1.0.7', feed: `${PUBLIC}/${O}`, companyId: OTHER });
    const r = publish(['--company', GOFSCO]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/follows .*companies\/11111111-2222-4333-8444-555555555555\//);
    expect(r.writes).toEqual([]);
  });

  it('refuses an app whose company file names another company, even on the right feed', () => {
    gofsco('1.0.7', { companyId: OTHER });
    const r = publish(['--company', GOFSCO]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`is not company ${GOFSCO}'s (its company.json names ${OTHER})`);
    expect(r.writes).toEqual([]);
  });

  it('takes the company id in any case, as the License Manager may show it', () => {
    gofsco('1.0.7');
    const r = publish([`--company=${GOFSCO.toUpperCase()}`]);
    expect(r.code, r.out).toBe(0);
    expect(r.puts.every((k) => k.startsWith(G))).toBe(true);
  });

  it('refuses a version installed Macs of that company already run', () => {
    gofsco('1.0.6');
    const r = publish(['--company', GOFSCO]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/1\.0\.6 is not newer than the Mac version installed apps run \(1\.0\.6\)/);
    expect(r.out).toContain(`npm run release:mac -- --company ${GOFSCO}`);
    expect(r.writes).toEqual([]);
  });

  it('stops when the company\'s live manifest cannot be read, and lets a first Mac release (404) through', () => {
    gofsco('1.0.7');
    const failed = publish(['--company', GOFSCO], { FAKE_CURL_FAIL: `${G}latest-mac.yml` });
    expect(failed.code).toBe(1);
    expect(failed.out).toContain(`could not read the live ${PUBLIC}/${G}latest-mac.yml (HTTP 500)`);
    expect(failed.writes).toEqual([]);

    rmSync(path.join(B(), G, 'latest-mac.yml'));
    const first = publish(['--company', GOFSCO]);
    expect(first.code, first.out).toBe(0);
  });

  it('refuses a dist that mixes two builds (the manifest and the app disagree)', () => {
    gofsco('1.0.7', { appVersion: '1.0.6' });
    const r = publish(['--company', GOFSCO]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('latest-mac.yml says 1.0.7 but the app in dist-company/ is 1.0.6');
    expect(r.writes).toEqual([]);
  });

  it('does not read package.json: QuickMind\'s finished build publishes after a company\'s release rewrote it', () => {
    quickmind('1.0.1078');
    gofsco('1.0.7');
    writeFileSync(path.join(T, 'desktop', 'package.json'), '{ "name": "quickmind", "version": "1.0.7" }\n');
    const r = publish([]);
    expect(r.code, r.out).toBe(0);
    expect(snapshot()['latest-mac.yml']).toMatch(/^version: 1\.0\.1078\n/);
  });

  it('a company\'s app must be Developer ID signed, and is never sent with --dmg-only', () => {
    gofsco('1.0.7');
    const adhoc = publish(['--company', GOFSCO], { FAKE_ADHOC: '1' });
    expect(adhoc.code).toBe(1);
    expect(adhoc.out).toMatch(/not signed with a Developer ID/);
    expect(adhoc.writes).toEqual([]);

    const dmgOnly = publish(['--company', GOFSCO, '--dmg-only']);
    expect(dmgOnly.code).toBe(1);
    expect(dmgOnly.calls).toEqual([]);
  });

  it('refuses what is not a company id before touching anything', () => {
    for (const args of [['--company', 'gofsco'], ['--company'], ['--company', '--dmg-only'], ['--company=']]) {
      const r = publish(args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.calls).toEqual([]);
    }
  });

  it('every call to R2 carries the R2 token, never the AWS profile kept for the API', () => {
    gofsco('1.0.7');
    const r = publish(['--company', GOFSCO]);
    expect(r.code, r.out).toBe(0);
    expect(r.calls.length).toBeGreaterThan(5);
    for (const c of r.calls) {
      expect(c.keyId).toBe('r'.repeat(32));
      expect(c.profile).toBe(null);
    }
  });
});
