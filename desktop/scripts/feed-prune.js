#!/usr/bin/env node
'use strict';

/**
 * feed-prune.js — the files an update feed's folder no longer needs once a
 * version is published. One rule for every place that publishes:
 * auto-update.yml (Windows, Mac), apps.yml (a company's Windows
 * and Mac) and scripts/publish-mac.sh.
 *
 *   · the version just published keeps every file;
 *   · an older version's installer goes (.exe; .zip and .dmg for a Mac);
 *   · the update blockmaps (.exe.blockmap, .zip.blockmap) of the
 *     KEEP_BLOCKMAPS newest other versions stay. An app with no blockmap of
 *     its own version in its updater cache (the first update after an
 *     install by hand, which is how every company's people start) asks the
 *     feed for it: the new installer's address with its own version in it
 *     (electron-updater Provider.getBlockMapFiles). With it there, the update
 *     downloads only the blocks that changed; when every older blockmap was
 *     deleted it was a 404 and the whole ~375 MB installer, each time (a MODHS
 *     tester's log, 2026-11-06);
 *   · a .dmg's blockmap serves no update: an older one goes;
 *   · nothing else is ever named: latest.yml and latest-mac.yml, download/
 *     and any other sub-folder, a file without a version, and the other
 *     platform's files.
 *
 * stdin: the folder's listing, one name per line (what `aws s3 ls <folder>/ |
 * sed` leaves). stdout: the names to delete, one per line. A bad call prints
 * why and exits 1 with nothing on stdout, so the publish deletes nothing.
 *
 *   … | node scripts/feed-prune.js --platform win|mac --current 1.0.1091 [--keep-blockmaps 10]
 */

const KEEP_BLOCKMAPS = 10;

const RULES = {
  win: [
    { re: /Setup.*\.exe\.blockmap$/i, kind: 'update-blockmap' },
    { re: /Setup.*\.exe$/i, kind: 'installer' },
  ],
  mac: [
    { re: /\.zip\.blockmap$/i, kind: 'update-blockmap' },
    { re: /\.dmg\.blockmap$/i, kind: 'other' },
    { re: /\.(zip|dmg)$/i, kind: 'installer' },
  ],
};

/** The file's version: the last x.y.z in its name ("QuickMind Setup 1.0.1091.exe"). */
function versionOf(name) {
  const all = String(name).match(/\d+\.\d+\.\d+/g);
  return all ? all[all.length - 1] : null;
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/**
 * @param {string[]} names  the folder's file names
 * @param {{ platform: 'win'|'mac', current: string, keepBlockmaps?: number }} opts
 * @returns {string[]} the names to delete
 */
function toDelete(names, { platform, current, keepBlockmaps = KEEP_BLOCKMAPS } = {}) {
  const rules = RULES[platform];
  if (!rules) throw new Error(`--platform must be win or mac, not ${JSON.stringify(platform)}`);
  if (!/^\d+\.\d+\.\d+$/.test(String(current || ''))) throw new Error(`--current must be a version like 1.0.1091, not ${JSON.stringify(current)}`);
  if (!Number.isInteger(keepBlockmaps) || keepBlockmaps < 0) throw new Error(`--keep-blockmaps must be a whole number, not ${JSON.stringify(keepBlockmaps)}`);

  const files = [];
  for (const raw of names) {
    const name = String(raw).replace(/\r$/, '');
    // A sub-folder ("PRE download/") or a path: never this folder's own file.
    if (!name || name.includes('/') || name.includes('\\')) continue;
    const rule = rules.find((r) => r.re.test(name));
    const version = rule && versionOf(name);
    if (!rule || !version || version === current) continue;
    files.push({ name, kind: rule.kind, version });
  }
  const blockmapVersions = [...new Set(files.filter((f) => f.kind === 'update-blockmap').map((f) => f.version))]
    .sort(compareVersions).reverse();
  const keep = new Set(blockmapVersions.slice(0, keepBlockmaps));
  return files.filter((f) => !(f.kind === 'update-blockmap' && keep.has(f.version))).map((f) => f.name);
}

function _arg(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const keep = _arg(args, '--keep-blockmaps');
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    try {
      const names = toDelete(input.split('\n'), {
        platform: _arg(args, '--platform'),
        current: _arg(args, '--current'),
        keepBlockmaps: keep === undefined ? KEEP_BLOCKMAPS : Number(keep),
      });
      if (names.length) process.stdout.write(`${names.join('\n')}\n`);
    } catch (e) {
      console.error(`[feed-prune] ${e.message}`);
      process.exit(1);
    }
  });
}

module.exports = { toDelete, versionOf, KEEP_BLOCKMAPS };
