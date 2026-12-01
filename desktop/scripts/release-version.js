#!/usr/bin/env node
'use strict';

/**
 * release-version.js — the version a Mac release built on this machine ships
 * as, read from the update feed installed apps compare against.
 *
 *   npm run release:mac                              (runs this first)
 *   QM_RELEASE_VERSION=1.0.1090 npm run release:mac  (picks it by hand)
 *
 * The feed is QuickMind's (package.json's publish url) unless QM_FEED_URL
 * names another: release-mac.js points a company's release at the company's
 * own folder, companies/<id>/ (ADR 0037), which has its own numbers.
 *
 * CI numbers every build 1.0.<run number> ("Set version" in auto-update.yml)
 * and never writes that back, so package.json's own version falls behind: it
 * said 1.0.1020 on 2026-11-04 while the feed carried 1.0.1078. A release built
 * here used to bump THAT by one (bump-version.js), 1.0.1021, older than every
 * installed Mac: none was offered it, and the app showed a number from weeks
 * before. So the number now comes from what is live:
 *
 *   · the Windows feed ahead of the Mac feed: the same number. It is the Mac
 *     half of a release whose Windows half is out (the CI Mac job never got a
 *     runner, 2026-11-04: Windows 1.0.1078, Mac still 1.0.1077 → 1.0.1078);
 *   · otherwise one past the live Mac version.
 *
 * Major.minor stay package.json's, as CI keeps them. Whatever the source, the
 * number must be newer than the live Mac version, or nothing is written and
 * the release stops: an installed app is only offered a newer version. A feed
 * that cannot be read stops it too, since then nothing can be checked.
 *
 * It writes package.json's version line and nothing else; release:mac then
 * builds with QM_KEEP_VERSION=1 so bump-version.js leaves it alone.
 */

const fs = require('fs');
const path = require('path');

const PKG = path.join(__dirname, '..', 'package.json');
const VERSION_LINE = /^(\s*"version":\s*")(\d+\.\d+\.\d+)(")/m;

const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const cmp = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};
const str = (v) => v.join('.');

/** The version a latest.yml / latest-mac.yml names, or null. */
function feedVersion(yml) {
  const m = /^version:\s*['"]?(\d+\.\d+\.\d+)['"]?\s*$/m.exec(String(yml || ''));
  return m ? m[1] : null;
}

/**
 * Pure: the version to release, and why. Throws an Error whose message is a
 * sentence for the person running the release when there is none to give.
 * @param {object} o
 * @param {string} o.pkgVersion       package.json's version (its major.minor is kept)
 * @param {string|null} o.mac         the live Mac version, null when none is published
 * @param {string|null} o.win         the live Windows version, null when none is published
 * @param {string} [o.requested]      QM_RELEASE_VERSION
 * @returns {{version: string, why: string}}
 */
function releaseVersion({ pkgVersion, mac = null, win = null, requested = '' }) {
  const pkg = parse(pkgVersion);
  if (!pkg) throw new Error(`package.json's version "${pkgVersion}" is not X.Y.Z.`);
  const m = mac ? parse(mac) : null;
  const w = win ? parse(win) : null;
  let v;
  let why;
  if (requested) {
    v = parse(requested);
    if (!v) throw new Error(`QM_RELEASE_VERSION "${requested}" is not X.Y.Z.`);
    why = 'set by QM_RELEASE_VERSION';
  } else if (w && (!m || cmp(w, m) > 0)) {
    v = [pkg[0], pkg[1], w[2]];
    why = `the Mac half of the release whose Windows ${str(w)} is live (the Mac has ${m ? str(m) : 'none'})`;
  } else if (m) {
    v = [pkg[0], pkg[1], m[2] + 1];
    why = `one past the live Mac ${str(m)}`;
  } else {
    throw new Error('the update feed has neither a Mac nor a Windows version. For a first release, set QM_RELEASE_VERSION.');
  }
  if (m && cmp(v, m) <= 0) {
    throw new Error(`${str(v)} is not newer than the Mac version installed apps already have (${str(m)}), so none would be offered it.`);
  }
  return { version: str(v), why };
}

/** The live version in one of the feed's manifests: null when there is no such file (404). */
async function liveVersion(base, name) {
  const url = new URL(name, base);
  url.searchParams.set('t', String(Date.now()));   // past any cached copy
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${name} answered ${res.status}`);
  const v = feedVersion(await res.text());
  if (!v) throw new Error(`${name} names no version`);
  return v;
}

async function main() {
  const raw = fs.readFileSync(PKG, 'utf8');
  const pkg = JSON.parse(raw);
  const publish = pkg.build && Array.isArray(pkg.build.publish) ? pkg.build.publish[0] : null;
  const named = process.env.QM_FEED_URL || (publish && publish.url);
  const die = (msg) => { console.error(`[release-version] ERROR: ${msg}`); process.exit(1); };
  if (!named) die('package.json names no publish url (build.publish[0].url), so there is no feed to read.');
  // A folder: without its last slash, latest-mac.yml would be read from the
  // folder ABOVE it (for a company, the company list instead of its own).
  const base = named.endsWith('/') ? named : `${named}/`;
  console.log(`[release-version] reading ${base}`);

  let mac;
  let win;
  try {
    [mac, win] = await Promise.all([liveVersion(base, 'latest-mac.yml'), liveVersion(base, 'latest.yml')]);
  } catch (e) {
    die(`could not read the update feed at ${base} (${e.message}). The version must be checked against what installed apps have; check the connection and run it again.`);
  }

  let out;
  try {
    out = releaseVersion({ pkgVersion: pkg.version, mac, win, requested: process.env.QM_RELEASE_VERSION || '' });
  } catch (e) {
    die(e.message);
  }
  const updated = raw.replace(VERSION_LINE, (_, a, _old, c) => `${a}${out.version}${c}`);
  if (updated === raw && pkg.version !== out.version) die('could not find the "version" line in package.json.');
  fs.writeFileSync(PKG, updated);
  console.log(`[release-version] ${out.version}: ${out.why}. Live now: Mac ${mac || 'none'}, Windows ${win || 'none'}.`);
}

if (require.main === module) main();

module.exports = { releaseVersion, feedVersion };
