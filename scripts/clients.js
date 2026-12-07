#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLIENTS = path.join(ROOT, 'clients');
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_RE = /^[\p{L}\p{N} &'.,()-]{1,60}$/u;
const API_RE = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i;
const VERSION_RE = /^v\d+\.\d+\.\d+(-rc\.\d+)?$/;
const FINAL_RE = /^v\d+\.\d+\.\d+$/;
const STAGES = ['test', 'live'];

const environmentOf = (slug, stage) => (stage === 'live' ? slug : `${slug}-test`);

function read(file) {
  let c;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { problem: `client.json: ${e.message}` }; }
  return c;
}

function load(dir = CLIENTS) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const folder = path.join(dir, d.name);
      const file = path.join(folder, 'client.json');
      if (!fs.existsSync(file)) return { slug: d.name, problem: 'no client.json' };
      return {
        slug: d.name,
        ...read(file),
        logo: fs.existsSync(path.join(folder, 'logo.png')) ? `clients/${d.name}/logo.png` : '',
        cert: fs.existsSync(path.join(folder, 'server-cert.pem')) ? `clients/${d.name}/server-cert.pem` : '',
      };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

function problems(c) {
  const out = [];
  if (c.problem) return [c.problem];
  if (!SLUG_RE.test(c.slug)) out.push(`folder name "${c.slug}": lower-case letters, digits and dashes`);
  if (!NAME_RE.test(c.name || '')) out.push('name: 1-60 letters, digits, spaces or & \' . , ( ) -');
  if (!ID_RE.test(c.companyId || '')) out.push('companyId: the company\'s id (License Manager → the company)');
  if (!['cloud', 'onprem'].includes(c.edition)) out.push('edition: "cloud" or "onprem"');
  if (!API_RE.test(c.api || '')) out.push('api: an https origin, nothing after it');
  if (c.installName !== undefined && !NAME_RE.test(c.installName || '')) out.push('installName: the name its first install used (its folders keep it), 1-60 letters, digits, spaces or & \' . , ( ) -');
  const v = c.versions;
  if (!v || typeof v !== 'object') out.push('versions: { "test": <version or null>, "live": <version or null> }');
  else {
    for (const k of Object.keys(v)) if (!STAGES.includes(k)) out.push(`versions.${k}: only "test" and "live"`);
    if (v.test != null && !VERSION_RE.test(v.test)) out.push('versions.test: a release tag such as v1.2.0 or v1.2.0-rc.1, or null');
    if (v.live != null && !FINAL_RE.test(v.live)) out.push('versions.live: a final release tag such as v1.2.0 (no -rc), or null');
  }
  for (const old of ['servers', 'feed']) if (c[old] !== undefined) out.push(`${old}: no longer used (versions and environments replace it)`);
  if (c.edition === 'onprem' && !c.logo) out.push('an on-prem client needs logo.png: the build cannot reach its server for the brand');
  return out;
}

function appVersion(tag) {
  if (!VERSION_RE.test(tag || '')) throw new Error(`"${tag}" is not a release tag such as v1.2.0`);
  return tag.slice(1);
}

const entry = (c) => ({
  slug: c.slug, name: c.name, install: c.installName || c.name, id: c.companyId, api: c.api, edition: c.edition, logo: c.logo, cert: c.cert,
});

function pick(all, { client }) {
  const one = all.find((c) => c.slug === String(client || '').trim());
  if (!one) throw new Error(`no client "${client}" (there are ${all.map((c) => c.slug).join(', ')})`);
  const p = problems(one);
  if (p.length) throw new Error(`clients/${one.slug}: ${p.join('; ')}`);
  return entry(one);
}

function plan(all, { before, tagExists, wasTested, only }) {
  const out = [];
  const errors = [];
  for (const c of all) {
    if (only && only.client && c.slug !== only.client) continue;
    const p = problems(c);
    if (p.length) { errors.push(`clients/${c.slug}: ${p.join('; ')}`); continue; }
    const prev = (before(c.slug) || {}).versions || {};
    for (const stage of STAGES) {
      if (only && only.stage && stage !== only.stage) continue;
      const version = c.versions[stage];
      const changed = only ? true : version !== (prev[stage] ?? null);
      if (!changed || version == null) continue;
      if (!tagExists(version)) { errors.push(`clients/${c.slug}: ${stage} names ${version}, which is not a release tag yet (tag it first)`); continue; }
      if (stage === 'live' && !wasTested(c.slug, version)) { errors.push(`clients/${c.slug}: live names ${version}, which has never been its test version (promote it to test first)`); continue; }
      out.push({ ...entry(c), stage, version, appVersion: appVersion(version), environment: environmentOf(c.slug, stage), publish: stage === 'live' });
    }
  }
  return { list: out, errors };
}

const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

function gitBefore(sha) {
  return (slug) => {
    if (!sha || /^0+$/.test(sha)) return null;
    try { return JSON.parse(git('show', `${sha}:clients/${slug}/client.json`)); } catch { return null; }
  };
}
const gitTagExists = (tag) => { try { git('rev-parse', '-q', '--verify', `refs/tags/${tag}`); return true; } catch { return false; } };
function gitWasTested(slug, version) {
  const file = `clients/${slug}/client.json`;
  let shas = [];
  try { shas = git('log', '--format=%H', '--', file).trim().split('\n').filter(Boolean); } catch { return false; }
  for (const sha of shas) {
    try { if ((JSON.parse(git('show', `${sha}:${file}`)).versions || {}).test === version) return true; } catch { /* skip */ }
  }
  return false;
}

function main() {
  const [cmd] = process.argv.slice(2);
  const all = load();
  const env = process.env;
  if (cmd === 'pick') {
    console.log(`list=${JSON.stringify([pick(all, { client: env.CLIENT })])}`);
  } else if (cmd === 'plan') {
    const only = env.CLIENT ? { client: env.CLIENT, stage: env.STAGE || '' } : null;
    const r = plan(all, { before: gitBefore(env.BEFORE), tagExists: gitTagExists, wasTested: gitWasTested, only });
    for (const e of r.errors) console.error(`::error::${e}`);
    console.log(`list=${JSON.stringify(r.list)}`);
    console.log(`cloud=${JSON.stringify(r.list.filter((x) => x.edition === 'cloud'))}`);
    console.log(`any=${r.list.length ? 'true' : 'false'}`);
    console.log(`anycloud=${r.list.some((x) => x.edition === 'cloud') ? 'true' : 'false'}`);
    if (r.errors.length) process.exit(1);
  } else if (cmd === 'app-version') {
    console.log(`version=${appVersion(env.TAG)}`);
  } else if (cmd === 'check') {
    const out = [];
    for (const c of all) for (const p of problems(c)) out.push(`clients/${c.slug}: ${p}`);
    if (out.length) { for (const p of out) console.error(`✗ ${p}`); process.exit(1); }
    console.log(`✓ ${all.length} client(s): ${all.map((c) => `${c.slug} (${c.edition}, test ${c.versions.test || '-'}, live ${c.versions.live || '-'})`).join(', ')}`);
  } else {
    console.error('usage: node scripts/clients.js check|pick|plan|app-version');
    process.exit(2);
  }
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(`::error::${e.message}`); process.exit(1); }
}

module.exports = { load, problems, pick, plan, appVersion, environmentOf, VERSION_RE, FINAL_RE };
