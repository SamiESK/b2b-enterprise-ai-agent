import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * "Every attempt is a full 374 MB download: the updater tries to fetch only
 * the changed parts, but the file it needs for the previous version returns
 * 404 Not Found on the update server" (a MODHS tester's log, 2026-11-06).
 * Every publish deleted every older blockmap with the older installers.
 * scripts/feed-prune.js is now the one rule for what a publish deletes.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const ROOT = path.resolve(D, '..');
const req = createRequire(import.meta.url);
const SCRIPT = path.join(D, 'scripts/feed-prune.js');
const { toDelete } = req(SCRIPT);
const { Provider } = req(path.join(path.dirname(req.resolve('electron-updater', { paths: [D] })), 'providers/Provider.js'));

/** The blockmap an app on `installed` asks the feed for, updating to `next`: electron-updater's own address. */
function oldBlockmapAsked(feed, installer, installed, next) {
  const [oldUrl] = Provider.prototype.getBlockMapFiles.call(null, new URL(encodeURI(installer), feed), installed, next);
  return decodeURIComponent(path.posix.basename(oldUrl.pathname));
}

// The MODHS folder after 1.0.14 was published.
const MODHS = [
  'MODHS-AI-Agent-Setup-1.0.13.exe', 'MODHS-AI-Agent-Setup-1.0.13.exe.blockmap',
  'MODHS-AI-Agent-Setup-1.0.14.exe', 'MODHS-AI-Agent-Setup-1.0.14.exe.blockmap',
  'MODHS-AI-Agent-1.0.14-arm64-mac.zip', 'MODHS-AI-Agent-1.0.13-arm64-mac.zip',
  'latest.yml', 'latest-mac.yml', '                           PRE download/',
];

describe('what a publish deletes', () => {
  it('the tester\'s folder: 1.0.13\'s installer goes, its blockmap stays, so 1.0.13 → 1.0.14 can download only what changed', () => {
    const gone = toDelete(MODHS, { platform: 'win', current: '1.0.14' });
    expect(gone).toEqual(['MODHS-AI-Agent-Setup-1.0.13.exe']);
    const asked = oldBlockmapAsked('https://pub.example/companies/x/', 'MODHS-AI-Agent-Setup-1.0.14.exe', '1.0.13', '1.0.14');
    expect(asked).toBe('MODHS-AI-Agent-Setup-1.0.13.exe.blockmap');
    expect(MODHS).toContain(asked);
    expect(gone).not.toContain(asked);
  });

  it('QuickMind\'s own names, with a space, are matched the same way', () => {
    const feed = ['QuickMind Setup 1.0.1090.exe', 'QuickMind Setup 1.0.1090.exe.blockmap', 'QuickMind Setup 1.0.1091.exe', 'QuickMind Setup 1.0.1091.exe.blockmap'];
    expect(toDelete(feed, { platform: 'win', current: '1.0.1091' })).toEqual(['QuickMind Setup 1.0.1090.exe']);
    expect(oldBlockmapAsked('https://pub.example/', 'QuickMind Setup 1.0.1091.exe', '1.0.1090', '1.0.1091')).toBe('QuickMind Setup 1.0.1090.exe.blockmap');
  });

  it('keeps the blockmaps of the 10 newest older versions, by version and not by text (1.0.999 is older than 1.0.1000)', () => {
    const versions = Array.from({ length: 14 }, (_, i) => `1.0.${990 + i * 3}`);   // 1.0.990 … 1.0.1029
    const feed = versions.flatMap((v) => [`QuickMind Setup ${v}.exe.blockmap`]);
    const gone = toDelete(feed, { platform: 'win', current: '1.0.1030' });
    expect(gone).toEqual(['QuickMind Setup 1.0.990.exe.blockmap', 'QuickMind Setup 1.0.993.exe.blockmap',
      'QuickMind Setup 1.0.996.exe.blockmap', 'QuickMind Setup 1.0.999.exe.blockmap']);
    expect(toDelete(feed, { platform: 'win', current: '1.0.1030', keepBlockmaps: 0 })).toHaveLength(14);
  });

  it('a Mac: older zips and dmgs go, and a dmg\'s blockmap (no update reads it); the zip\'s blockmap stays', () => {
    const feed = ['QuickMind-1.0.1090-arm64-mac.zip', 'QuickMind-1.0.1090-arm64-mac.zip.blockmap', 'QuickMind-1.0.1090-arm64.dmg', 'QuickMind-1.0.1090-arm64.dmg.blockmap',
      'QuickMind-1.0.1091-arm64-mac.zip', 'QuickMind-1.0.1091-arm64-mac.zip.blockmap', 'QuickMind-1.0.1091-arm64.dmg', 'QuickMind-1.0.1091-arm64.dmg.blockmap'];
    expect(toDelete(feed, { platform: 'mac', current: '1.0.1091' }).sort()).toEqual([
      'QuickMind-1.0.1090-arm64-mac.zip', 'QuickMind-1.0.1090-arm64.dmg', 'QuickMind-1.0.1090-arm64.dmg.blockmap']);
    expect(oldBlockmapAsked('https://pub.example/', 'QuickMind-1.0.1091-arm64-mac.zip', '1.0.1090', '1.0.1091')).toBe('QuickMind-1.0.1090-arm64-mac.zip.blockmap');
  });

  it('never names the other platform\'s files, the manifests, a sub-folder or a file without a version', () => {
    const root = [...MODHS, 'QuickMind-1.0.1.dmg', 'notes.txt', 'companies/', 'PRE companies/', 'evil/../QuickMind Setup 1.0.1.exe'];
    expect(toDelete(root, { platform: 'win', current: '1.0.14' })).toEqual(['MODHS-AI-Agent-Setup-1.0.13.exe']);
    expect(toDelete(root, { platform: 'mac', current: '1.0.14' })).toEqual(['MODHS-AI-Agent-1.0.13-arm64-mac.zip', 'QuickMind-1.0.1.dmg']);
  });

  it('the version is the whole number: publishing 1.0.1091 is not publishing 1.0.10910', () => {
    // The old Mac rule kept anything containing "-1.0.1091".
    expect(toDelete(['QuickMind-1.0.10910-arm64-mac.zip'], { platform: 'mac', current: '1.0.1091' })).toEqual(['QuickMind-1.0.10910-arm64-mac.zip']);
  });

  it('Windows line endings in the listing change nothing', () => {
    expect(toDelete(MODHS.map((n) => `${n}\r`), { platform: 'win', current: '1.0.14' })).toEqual(['MODHS-AI-Agent-Setup-1.0.13.exe']);
  });
});

describe('the command a publish runs', () => {
  const run = (args, input) => spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: 'utf8' });

  it('reads the listing on stdin and prints what to delete', () => {
    const r = run(['--platform', 'win', '--current', '1.0.14'], `${MODHS.join('\n')}\n`);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('MODHS-AI-Agent-Setup-1.0.13.exe\n');
  });

  it('a bad call prints why and names nothing, so nothing is deleted', () => {
    for (const args of [['--platform', 'win'], ['--platform', 'linux', '--current', '1.0.14'], ['--platform', 'mac', '--current', '1.0.14', '--keep-blockmaps', 'x']]) {
      const r = run(args, `${MODHS.join('\n')}\n`);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/^\[feed-prune\] /);
    }
  });
});

describe('every publish uses it', () => {
  const sites = [
    ['.github/workflows/apps.yml', 'win', '"$DEST'],
    ['.github/workflows/apps.yml', 'mac', '"$DEST'],
  ];
  for (const [file, platform] of sites) {
    it(`${file} (${platform})`, () => {
      const src = readFileSync(path.join(ROOT, file), 'utf8');
      expect(src).toContain(`| node ../scripts/feed-prune.js --platform ${platform} --current "$APP_VERSION" \\`);
    });
  }
  it('scripts/publish-mac.sh', () => {
    const sh = readFileSync(path.join(D, 'scripts/publish-mac.sh'), 'utf8');
    expect(sh).toContain('| node scripts/feed-prune.js --platform mac --current "$VER" \\');
  });
  it('no publish keeps its own case list of what to delete', () => {
    for (const file of ['.github/workflows/apps.yml', 'desktop/scripts/publish-mac.sh']) {
      const src = readFileSync(path.join(ROOT, file), 'utf8');
      expect(src, file).not.toMatch(/\*\.blockmap\)|\.exe\.blockmap\)|\.zip\.blockmap\)|\.dmg\.blockmap\)/);
    }
  });
});
