import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import { createServer } from 'http';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);

// ── A MAC RELEASE BUILT HERE TAKES ITS NUMBER FROM THE LIVE FEED ────────────
//
// "can we just do it on my machine and then upload it? but i need it to update
// the version number correctly. its always wrong from what i am seeing."
//
// CI numbers every build 1.0.<run number> and never writes it back, so
// package.json sat at 1.0.1020 while the feed carried 1.0.1078. A local
// release bumped package.json by one, 1.0.1021: older than every installed
// Mac, so none was offered it. On 2026-11-04 the CI Mac job never got a
// runner, so Windows was live at 1.0.1078 and the Mac at 1.0.1077.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = path.join(DESKTOP, 'scripts', 'release-version.js');
const { releaseVersion, feedVersion } = require(SCRIPT);
const pkg = JSON.parse(readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));

describe('the version of a Mac release built on this machine', () => {
  it('is the Mac half of the release whose Windows half is live', () => {
    expect(releaseVersion({ pkgVersion: '1.0.1020', mac: '1.0.1077', win: '1.0.1078' }).version).toBe('1.0.1078');
  });

  it('is one past the live Mac when Windows is not ahead of it', () => {
    expect(releaseVersion({ pkgVersion: '1.0.1020', mac: '1.0.1078', win: '1.0.1078' }).version).toBe('1.0.1079');
    expect(releaseVersion({ pkgVersion: '1.0.1020', mac: '1.0.1080', win: '1.0.1078' }).version).toBe('1.0.1081');
  });

  it('never comes from package.json\'s own patch number, which CI leaves behind', () => {
    const { version } = releaseVersion({ pkgVersion: '1.0.1020', mac: '1.0.1077', win: '1.0.1078' });
    expect(version).not.toBe('1.0.1021');
  });

  it('keeps package.json\'s major.minor, as CI does', () => {
    expect(releaseVersion({ pkgVersion: '1.1.0', mac: '1.0.1077', win: '1.0.1078' }).version).toBe('1.1.1078');
  });

  it('can be set by hand, but never to a version installed Macs already have or passed', () => {
    expect(releaseVersion({ pkgVersion: '1.0.1020', mac: '1.0.1077', win: '1.0.1078', requested: '1.0.1090' }).version).toBe('1.0.1090');
    expect(() => releaseVersion({ pkgVersion: '1.0.1020', mac: '1.0.1077', requested: '1.0.1077' })).toThrow(/not newer than the Mac version installed apps already have \(1\.0\.1077\)/);
    expect(() => releaseVersion({ pkgVersion: '1.0.1020', mac: '1.0.1077', requested: '1.0.1021' })).toThrow(/not newer/);
    expect(() => releaseVersion({ pkgVersion: '1.0.1020', mac: '1.0.1077', requested: 'next' })).toThrow(/not X\.Y\.Z/);
  });

  it('a package.json behind the feed\'s major.minor cannot release', () => {
    expect(() => releaseVersion({ pkgVersion: '1.0.5', mac: '1.1.20', win: '1.1.20' })).toThrow(/not newer/);
  });

  it('a first Mac release follows Windows; with nothing live it must be named', () => {
    expect(releaseVersion({ pkgVersion: '1.0.1020', mac: null, win: '1.0.1078' }).version).toBe('1.0.1078');
    expect(() => releaseVersion({ pkgVersion: '1.0.1020', mac: null, win: null })).toThrow(/QM_RELEASE_VERSION/);
  });

  it('reads the version electron-builder writes into latest*.yml', () => {
    expect(feedVersion("version: 1.0.1077\nfiles:\n  - url: QuickMind-1.0.1077-arm64-mac.zip\n")).toBe('1.0.1077');
    expect(feedVersion("version: '1.0.1078'\npath: x.exe\n")).toBe('1.0.1078');
    expect(feedVersion('files: []\n')).toBe(null);
  });
});

// How release:mac runs this (and the company's feed it points it at):
// release-mac.test.js.
describe('the feed it reads', () => {
  it('is the one publish-mac.sh publishes to', () => {
    const sh = readFileSync(path.join(DESKTOP, 'scripts', 'publish-mac.sh'), 'utf8');
    const pub = /^PUBLIC="([^"]+)"/m.exec(sh)[1];
    expect(pkg.build.publish[0].url.replace(/\/$/, '')).toBe(pub);
  });
});

// The script as it runs: a feed served here, a copy of package.json beside a
// copy of the script, so the real one is never touched.
describe('release-version.js against a feed', () => {
  async function run(feed, env = {}, { feedPath = '' } = {}) {
    const server = createServer((req, res) => {
      const name = req.url.split('?')[0].slice(1);
      if (feed[name] === undefined) { res.writeHead(404); res.end(); return; }
      if (feed[name] === 500) { res.writeHead(500); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/yaml' });
      res.end(feed[name]);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const dir = mkdtempSync(path.join(tmpdir(), 'qm-relver-'));
    try {
      mkdirSync(path.join(dir, 'scripts'));
      copyFileSync(SCRIPT, path.join(dir, 'scripts', 'release-version.js'));
      const raw = '{\n  "name": "quickmind",\n  "version": "1.0.1020",\n  "build": { "publish": [{ "url": "https://example.invalid/" }] }\n}\n';
      writeFileSync(path.join(dir, 'package.json'), raw);
      const child = spawn(process.execPath, [path.join(dir, 'scripts', 'release-version.js')], {
        env: { ...process.env, QM_FEED_URL: `http://127.0.0.1:${server.address().port}/${feedPath}`, QM_RELEASE_VERSION: '', ...env },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      const code = await new Promise((r) => child.on('close', r));
      return { code, out, pkg: readFileSync(path.join(dir, 'package.json'), 'utf8') };
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('writes the version line and nothing else', async () => {
    const r = await run({ 'latest-mac.yml': 'version: 1.0.1077\n', 'latest.yml': 'version: 1.0.1078\n' });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/1\.0\.1078: the Mac half of the release whose Windows 1\.0\.1078 is live/);
    expect(r.pkg).toBe('{\n  "name": "quickmind",\n  "version": "1.0.1078",\n  "build": { "publish": [{ "url": "https://example.invalid/" }] }\n}\n');
  });

  it('stops, and leaves package.json alone, when the feed cannot be read', async () => {
    const r = await run({ 'latest-mac.yml': 500, 'latest.yml': 'version: 1.0.1078\n' });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/could not read the update feed/);
    expect(r.pkg).toContain('"version": "1.0.1020"');
  });

  // GOFSCO on 2026-11-04: Mac 1.0.6 (run #6), Windows 1.0.7 (run #7, whose
  // Mac job never got a runner). The folder is named without its last slash
  // here, which once would have read companies/latest-mac.yml instead.
  it('reads a company\'s own folder, numbered on its own, slash or no slash', async () => {
    const id = '6725b9b7-02c1-499c-ae2c-76acb959a0d9';
    const r = await run({
      [`companies/${id}/latest-mac.yml`]: 'version: 1.0.6\n',
      [`companies/${id}/latest.yml`]: 'version: 1.0.7\n',
      'companies/latest-mac.yml': 'version: 1.0.900\n',
      'latest-mac.yml': 'version: 1.0.1077\n',
    }, {}, { feedPath: `companies/${id}` });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(new RegExp(`reading http://127\\.0\\.0\\.1:\\d+/companies/${id}/`));
    expect(r.out).toMatch(/1\.0\.7: the Mac half of the release whose Windows 1\.0\.7 is live \(the Mac has 1\.0\.6\)/);
    expect(r.pkg).toContain('"version": "1.0.7"');
  });

  it('stops on a hand-picked version that is not newer than the live Mac', async () => {
    const r = await run({ 'latest-mac.yml': 'version: 1.0.1077\n', 'latest.yml': 'version: 1.0.1078\n' }, { QM_RELEASE_VERSION: '1.0.1050' });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/not newer than the Mac version installed apps already have/);
    expect(r.pkg).toContain('"version": "1.0.1020"');
  });
});
