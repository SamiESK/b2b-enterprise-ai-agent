#!/usr/bin/env node
'use strict';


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

function feedVersion(yml) {
  const m = /^version:\s*['"]?(\d+\.\d+\.\d+)['"]?\s*$/m.exec(String(yml || ''));
  return m ? m[1] : null;
}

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

async function liveVersion(base, name) {
  const url = new URL(name, base);
  url.searchParams.set('t', String(Date.now()));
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
