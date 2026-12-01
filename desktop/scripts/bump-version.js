#!/usr/bin/env node
// Bumps package.json's version before a packaging build, so electron-builder
// never ships two builds under the same version — which would mean
// electron-updater (comparing against latest-mac.yml on R2) never sees a
// newer build as available and silently stops auto-updating existing
// installs. The scheme here is "1.0.<build-number>" (see git history — a
// dedicated commit per bump, always +1 on the last segment), not full
// semver, so this increments the LAST numeric segment only rather than
// assuming any particular major/minor meaning.
//
// Edits package.json in place and stops there — no git commit, no tag. The
// bump is a plain filesystem change like anything else this build script
// generates (dist/, build/client.env, …); committing it is a deliberate
// choice left to whoever's running the build.
//
// QM_KEEP_VERSION=1 leaves the version alone. The workflows that stamp a
// build's version themselves (auto-update.yml, test-build.yml: 1.0.<run
// number>) set it. Bumping on top of their stamp built the Mac app one version
// past the APP_VERSION auto-update's publish step looks for, so the upload
// could not find its own dmg.

const fs = require('fs');
const path = require('path');

const VERSION_LINE = /^(\s*"version":\s*")(\d+)\.(\d+)\.(\d+)(")/m;

/** Pure: takes package.json's raw text, returns { updated, from, to } (or null if no version line found). */
function bumpVersionText(raw) {
  const match = raw.match(VERSION_LINE);
  if (!match) return null;
  const [full, prefix, major, minor, build, suffix] = match;
  const from = `${major}.${minor}.${build}`;
  const to = `${major}.${minor}.${Number(build) + 1}`;
  const nextLine = `${prefix}${to}${suffix}`;
  const updated = raw.slice(0, match.index) + nextLine + raw.slice(match.index + full.length);
  return { updated, from, to };
}

if (require.main === module) {
  const pkgPath = path.join(__dirname, '..', 'package.json');
  const raw = fs.readFileSync(pkgPath, 'utf8');
  if (process.env.QM_KEEP_VERSION === '1') {
    const kept = raw.match(VERSION_LINE);
    console.log(`[bump-version] QM_KEEP_VERSION=1 — keeping ${kept ? kept.slice(2, 5).join('.') : 'the version'} as the workflow set it`);
    process.exit(0);
  }
  const result = bumpVersionText(raw);
  if (!result) {
    console.error('[bump-version] Could not find a "version": "X.Y.Z" line in package.json — leaving it untouched.');
    process.exit(1);
  }
  fs.writeFileSync(pkgPath, result.updated);
  console.log(`[bump-version] ${result.from} -> ${result.to}`);
}

module.exports = { bumpVersionText };
