#!/usr/bin/env node
'use strict';

/**
 * release-mac.js — a Mac release built on this machine: signed, notarized,
 * numbered from the update feed installed apps compare against, and pointed at
 * the production server. scripts/publish-mac.sh uploads what it makes.
 *
 *   npm run release:mac                              QuickMind          → dist/
 *   npm run release:mac -- --company <company id>    a company's app    → dist-company/
 *
 * A company's own app (ADR 0037) is what apps.yml's Mac job makes,
 * for the days GitHub has no Mac runner: on 2026-11-04 GOFSCO's run #7 built
 * Windows 1.0.7 and its Mac job was cancelled after 15 minutes in the queue.
 * company-build.js reads the company's name and logo from the API and writes
 * build/company/ (its own app id, icon and update feed), the number comes from
 * the company's own folder of the feed (its Mac 1.0.6 and Windows 1.0.7 give
 * 1.0.7, as for QuickMind's), and electron-builder takes the company's config.
 *
 * Both pass the same gates as CI's Mac jobs (docs/MACOS-RELEASE.md). Each
 * guards something that fails invisibly: an app pointed at the user's own
 * localhost, one Gatekeeper calls damaged, one without its on-device engines
 * or its glass. They are listed once, here.
 *
 * A company's app has no meetings (2026-11-08, lib/companyFeatures.js), so it
 * is built with build:mac:company, which stages no meeting engine, and passes
 * every gate but the two that require one (COMPANY_RELEASE_GATES).
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const companyFeed = require('../lib/companyFeed');
const { updateHost } = require('./company-build');
const { releaseAddressProblems } = require('./release-address');

const DESKTOP = path.resolve(__dirname, '..');
const PRODUCTION = 'https://api.tryquickmind.com';
const COMPANY_CONFIG = 'build/company/electron-builder.json';

const RELEASE_GATES = Object.freeze({
  QM_KEEP_VERSION: '1',            // release-version.js set the number; bump-version.js leaves it
  QM_REQUIRE_CLIENT_ENV: '1',      // the API and sign-in addresses: set, https, not this machine
  QM_REQUIRE_NOTARIZATION: '1',    // the three APPLE_* values
  QM_REQUIRE_MAC_BUNDLE: '1',      // the SpeechAnalyzer transcriber (Xcode 26)
  QM_REQUIRE_WHISPER_BUNDLE: '1',  // the whisper engine and its models
  QM_REQUIRE_BACKDROP: '1',        // the glass
  QM_BACKDROP_ARCH: 'arm64',
});

// A company's app: the same, without the meeting engine's two (it has none).
const MEETING_ENGINE_GATES = Object.freeze(['QM_REQUIRE_MAC_BUNDLE', 'QM_REQUIRE_WHISPER_BUNDLE']);
const COMPANY_RELEASE_GATES = Object.freeze(Object.fromEntries(
  Object.entries(RELEASE_GATES).filter(([k]) => !MEETING_ENGINE_GATES.includes(k))));

/** `--company <id>` (or `--company=<id>`), checked; nothing else is accepted. */
function parseArgs(argv) {
  let company = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--company=(.*)$/.exec(a);
    if (m) company = m[1];
    else if (a === '--company') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error('--company needs the company\'s id (License Manager → the company → its id).');
      company = argv[++i];
    } else {
      throw new Error(`unknown option ${a}. The only one is --company <company id>.`);
    }
  }
  if (company === null) return { company: null };
  try {
    companyFeed.folderFor(company);
  } catch {
    throw new Error(`"${company}" is not a company id. It is the id in the License Manager (the company → its id), like 6725b9b7-02c1-499c-ae2c-76acb959a0d9.`);
  }
  return { company: String(company).trim().toLowerCase() };
}

/**
 * Pure: what a release runs, in order, and with what.
 * @param {{ company?: string|null, env?: object, pkg: object, npm?: string }} o
 * @returns {{ steps: {what: string, cmd: string, args: string[], env: object}[], out: string, feed: string|null, api: string, auth: string }}
 */
function releasePlan({ company = null, env = process.env, pkg, npm = 'npm' }) {
  // `||`, not `??`: an empty value means unset, as ${X:-default} did here before.
  const api = env.API_BASE_URL || PRODUCTION;
  const auth = env.AUTH_URL || PRODUCTION;
  const buildEnv = { ...env, API_BASE_URL: api, AUTH_URL: auth, ...(company ? COMPANY_RELEASE_GATES : RELEASE_GATES) };
  const steps = [];
  let feed = null;
  if (company) {
    // The feed company-build.js bakes into the app: the same function, the same host.
    feed = companyFeed.companyFeedUrl(updateHost(pkg.build), company);
    steps.push({
      what: 'the company\'s name, logo, app id and update feed',
      cmd: process.execPath,
      args: ['scripts/company-build.js', '--company', company, '--api', api],
      env,
    });
  }
  steps.push({
    what: 'the version',
    cmd: process.execPath,
    args: ['scripts/release-version.js'],
    env: feed ? { ...env, QM_FEED_URL: feed } : env,
  });
  steps.push({
    what: 'the signed, notarized build',
    cmd: npm,
    // build:mac (and build:mac:company) ends in electron-builder, so the config
    // lands on it (as in apps.yml).
    args: company ? ['run', 'build:mac:company', '--', '--config', COMPANY_CONFIG] : ['run', 'build:mac'],
    env: buildEnv,
  });
  return { steps, out: company ? 'dist-company' : 'dist', feed, api, auth };
}

function spawnStep(step) {
  const r = spawnSync(step.cmd, step.args, { cwd: DESKTOP, env: step.env, stdio: 'inherit' });
  if (r.error) {
    console.error(`[release-mac] could not start ${step.cmd}: ${r.error.message}`);
    return 1;
  }
  return r.status === null ? 1 : r.status;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Runs the plan; resolves to the exit code. `run` and `platform` are for tests. */
function main(argv = process.argv.slice(2), { run = spawnStep, env = process.env, platform = process.platform, log = console } = {}) {
  const say = (msg) => log.log(`[release-mac] ${msg}`);
  const stop = (msg) => { log.error(`[release-mac] ERROR: ${msg}`); return 1; };

  let args;
  try { args = parseArgs(argv); } catch (e) { return stop(e.message); }
  if (platform !== 'darwin') return stop('run this on a Mac: the build signs with codesign and notarizes with xcrun notarytool.');

  const pkg = readJson(path.join(DESKTOP, 'package.json'));
  if (!pkg) return stop('could not read package.json.');
  let plan;
  try { plan = releasePlan({ company: args.company, env, pkg }); } catch (e) { return stop(e.message); }

  // Before anything is fetched or built: a release talks to the production server.
  const bad = releaseAddressProblems({ API_BASE_URL: plan.api, AUTH_URL: plan.auth });
  if (bad.length) {
    return stop(`a release would ship with ${bad.join('; ')}. Unset it (the default is ${PRODUCTION}) or export the real address.`);
  }

  say(args.company
    ? `a company's app (${args.company}) → ${plan.out}/, numbered from ${plan.feed}`
    : `QuickMind → ${plan.out}/`);
  for (const step of plan.steps) {
    say(`${step.what}: ${[path.basename(step.cmd), ...step.args].join(' ')}`);
    const code = run(step);
    if (code !== 0) return stop(`${step.what} failed (exit ${code}). Nothing was published.`);
  }

  const version = (readJson(path.join(DESKTOP, 'package.json')) || {}).version;
  const company = args.company ? readJson(path.join(DESKTOP, 'build', 'company', 'company.json')) : null;
  say(`${company ? company.name : 'QuickMind'} ${version || ''} built in ${plan.out}/. Next: npm run publish:mac${args.company ? ` -- --company ${args.company}` : ''}`);
  return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { RELEASE_GATES, COMPANY_RELEASE_GATES, MEETING_ENGINE_GATES, PRODUCTION, COMPANY_CONFIG, parseArgs, releasePlan, main };
