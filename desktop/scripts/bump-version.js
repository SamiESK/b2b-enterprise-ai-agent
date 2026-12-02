#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

const VERSION_LINE = /^(\s*"version":\s*")(\d+)\.(\d+)\.(\d+)(")/m;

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
