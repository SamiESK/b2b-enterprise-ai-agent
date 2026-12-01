#!/usr/bin/env node
'use strict';

/**
 * clients.js — every client is one folder under clients/, and this is the one
 * reader of those folders. The workflows call it; nothing else parses
 * client.json.
 *
 *   clients/<slug>/client.json
 *     name        what the client's people see (the app's name)
 *     companyId   the company's id on its server (License Manager → the company)
 *     edition     "cloud" (a company server we run, e.g. MODHS) or
 *                 "onprem" (the client's own machine, e.g. GOFSCO)
 *     api         the server its app talks to (https origin)
 *     core        which QuickMind branch, tag or commit each of this repo's
 *                 branches builds: { "dev": "staging", "prod": "main" }
 *     servers     the GitHub environment each branch deploys to, for a server
 *                 we deploy over SSH: { "dev": "modhs-staging" }. An on-prem
 *                 client has none (the client's IT runs qm-onprem).
 *   clients/<slug>/logo.png         optional: baked into the app (else read
 *                                   from the server's brand endpoint)
 *   clients/<slug>/server-cert.pem  optional: the self-signed certificate the
 *                                   on-prem app pins (public, safe to commit)
 *
 * Commands (output is for $GITHUB_OUTPUT unless said otherwise):
 *   node scripts/clients.js pick          CLIENT, BRANCH, CORE_REF → list=[…]
 *   node scripts/clients.js deploys       BRANCH, CLIENT, CORE_REF, DISPATCH_REF → list=[…]
 *   node scripts/clients.js core-ref      BRANCH, CORE_REF, CLIENT → ref=…
 *   node scripts/clients.js check         validates every client (exit 1 on a problem)
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CLIENTS = path.join(ROOT, 'clients');
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_RE = /^[\p{L}\p{N} &'.,()-]{1,60}$/u;
const API_RE = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i;
const REF_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const BRANCHES = ['dev', 'prod'];
const ALL = 'all';

function load(dir = CLIENTS) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const folder = path.join(dir, d.name);
      const file = path.join(folder, 'client.json');
      if (!fs.existsSync(file)) return { slug: d.name, problem: 'no client.json' };
      let c;
      try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { slug: d.name, problem: `client.json: ${e.message}` }; }
      return {
        slug: d.name,
        ...c,
        logo: fs.existsSync(path.join(folder, 'logo.png')) ? `clients/${d.name}/logo.png` : '',
        cert: fs.existsSync(path.join(folder, 'server-cert.pem')) ? `clients/${d.name}/server-cert.pem` : '',
      };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Everything wrong with one client, as sentences (empty = fine). */
function problems(c) {
  const out = [];
  if (c.problem) return [c.problem];
  if (!SLUG_RE.test(c.slug)) out.push(`folder name "${c.slug}": lower-case letters, digits and dashes`);
  if (!NAME_RE.test(c.name || '')) out.push('name: 1-60 letters, digits, spaces or & \' . , ( ) -');
  if (!ID_RE.test(c.companyId || '')) out.push('companyId: the company\'s id (License Manager → the company)');
  if (!['cloud', 'onprem'].includes(c.edition)) out.push('edition: "cloud" or "onprem"');
  if (!API_RE.test(c.api || '')) out.push('api: an https origin, nothing after it');
  for (const b of BRANCHES) if (!REF_RE.test((c.core || {})[b] || '')) out.push(`core.${b}: the QuickMind branch, tag or commit this repo's ${b} branch builds`);
  if (c.feed !== undefined && (!Array.isArray(c.feed) || c.feed.some((b) => !BRANCHES.includes(b)))) out.push(`feed: a list of ${BRANCHES.join(' / ')}`);
  for (const [b, env] of Object.entries(c.servers || {})) {
    if (!BRANCHES.includes(b)) out.push(`servers.${b}: only ${BRANCHES.join(' or ')}`);
    if (!/^[a-z0-9-]{1,60}$/.test(env)) out.push(`servers.${b}: a GitHub environment name`);
  }
  if (c.edition === 'onprem' && Object.keys(c.servers || {}).length) out.push('an on-prem client has no servers we deploy to (its IT runs qm-onprem)');
  if (c.edition === 'onprem' && !c.logo) out.push('an on-prem client needs logo.png: the build cannot reach its server for the brand');
  return out;
}

const branchOf = (b) => (String(b || '').replace(/^refs\/heads\//, '') === 'prod' ? 'prod' : 'dev');

function coreRef(c, branch, override) {
  const o = String(override || '').trim();
  if (o) {
    if (!REF_RE.test(o)) throw new Error(`"${o}" is not a QuickMind branch, tag or commit`);
    return o;
  }
  return c.core[branchOf(branch)];
}

/** One build matrix entry. */
const entry = (c, branch, override) => ({
  slug: c.slug, name: c.name, id: c.companyId, api: c.api, edition: c.edition,
  logo: c.logo, cert: c.cert, coreRef: coreRef(c, branch, override),
  publish: (c.feed || ['prod']).includes(branchOf(branch)),
});

function pick(all, { client, branch, coreRefOverride }) {
  const bad = all.filter((c) => problems(c).length);
  if (bad.length) throw new Error(`fix these clients first (node scripts/clients.js check): ${bad.map((c) => c.slug).join(', ')}`);
  const which = String(client || '').trim();
  if (which === ALL) return all.map((c) => entry(c, branch, coreRefOverride));
  const one = all.find((c) => c.slug === which);
  if (!one) throw new Error(`no client "${which}" (there are ${all.map((c) => c.slug).join(', ')})`);
  return [entry(one, branch, coreRefOverride)];
}

/**
 * The servers one deploy run reaches: on a push to this repo, every client with
 * a server for this branch; by hand, the one picked; when QuickMind says a
 * branch moved (DISPATCH_REF), every client whose core for this branch IS
 * that branch.
 */
function deploys(all, { branch, client, coreRefOverride, dispatchRef }) {
  const b = branchOf(branch);
  let list = all.filter((c) => !problems(c).length && (c.servers || {})[b]);
  if (client && client !== ALL) list = list.filter((c) => c.slug === client);
  if (dispatchRef) list = list.filter((c) => c.core[b] === dispatchRef);
  return list.map((c) => ({ ...entry(c, b, coreRefOverride), environment: c.servers[b] }));
}

/** The workflow dropdown must offer exactly the client folders and "all". */
function dropdownProblems(all, workflowFile) {
  const text = fs.readFileSync(workflowFile, 'utf8');
  const m = text.match(/# clients-dropdown-start[^\n]*\n([\s\S]*?)# clients-dropdown-end/);
  if (!m) return [`${path.basename(workflowFile)}: no "# clients-dropdown-start" … "# clients-dropdown-end" block`];
  const offered = [...m[1].matchAll(/^\s*-\s*"?([a-z0-9-]+)"?\s*$/gm)].map((x) => x[1]);
  const want = [...all.map((c) => c.slug), ALL];
  return JSON.stringify(offered) === JSON.stringify(want)
    ? []
    : [`${path.basename(workflowFile)} offers ${offered.join(', ')}; the clients folder has ${want.join(', ')}. Make the dropdown match.`];
}

function main() {
  const [cmd] = process.argv.slice(2);
  const all = load();
  const env = process.env;
  if (cmd === 'pick') {
    console.log(`list=${JSON.stringify(pick(all, { client: env.CLIENT, branch: env.BRANCH, coreRefOverride: env.CORE_REF }))}`);
  } else if (cmd === 'deploys') {
    const list = deploys(all, { branch: env.BRANCH, client: env.CLIENT, coreRefOverride: env.CORE_REF, dispatchRef: env.DISPATCH_REF });
    console.log(`list=${JSON.stringify(list)}`);
    console.log(`any=${list.length ? 'true' : 'false'}`);
  } else if (cmd === 'core-ref') {
    const c = all.find((x) => x.slug === env.CLIENT) || { core: { dev: 'staging', prod: 'main' } };
    console.log(`ref=${coreRef(c, env.BRANCH, env.CORE_REF)}`);
  } else if (cmd === 'check') {
    const out = [];
    for (const c of all) for (const p of problems(c)) out.push(`clients/${c.slug}: ${p}`);
    for (const wf of ['apps.yml', 'deploy.yml']) {
      const f = path.join(ROOT, '.github', 'workflows', wf);
      if (fs.existsSync(f)) out.push(...dropdownProblems(wf === 'deploy.yml' ? all.filter((c) => Object.keys(c.servers || {}).length) : all, f));
    }
    if (out.length) { for (const p of out) console.error(`✗ ${p}`); process.exit(1); }
    console.log(`✓ ${all.length} client(s): ${all.map((c) => `${c.slug} (${c.edition})`).join(', ')}`);
  } else {
    console.error('usage: node scripts/clients.js pick|deploys|core-ref|check');
    process.exit(2);
  }
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(`::error::${e.message}`); process.exit(1); }
}

module.exports = { load, problems, pick, deploys, coreRef, dropdownProblems, branchOf };
