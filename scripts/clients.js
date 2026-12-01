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
 *     feed        the branches whose app builds go to the client's update feed
 *                 (installed apps update to them by themselves). Default
 *                 ["prod"]: a dev build of a live client's app stays on the
 *                 run's page. A test client (MODHS staging) may add "dev".
 *     servers     the GitHub environment each branch deploys to, for a server
 *                 we deploy over SSH: { "dev": "modhs-staging" }. An on-prem
 *                 client has none (the client's IT runs qm-onprem).
 *   clients/<slug>/logo.png         optional: baked into the app (else read
 *                                   from the server's brand endpoint)
 *   clients/<slug>/server-cert.pem  optional: the self-signed certificate the
 *                                   on-prem app pins (public, safe to commit)
 *
 * Commands (output is for $GITHUB_OUTPUT unless said otherwise):
 *   node scripts/clients.js pick          CLIENT, BRANCH → list=[…]
 *   node scripts/clients.js deploys       BRANCH, CLIENT → list=[…]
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

/** One build matrix entry. */
const entry = (c, branch) => ({
  slug: c.slug, name: c.name, id: c.companyId, api: c.api, edition: c.edition,
  logo: c.logo, cert: c.cert,
  publish: (c.feed || ['prod']).includes(branchOf(branch)),
});

function pick(all, { client, branch }) {
  const bad = all.filter((c) => problems(c).length);
  if (bad.length) throw new Error(`fix these clients first (node scripts/clients.js check): ${bad.map((c) => c.slug).join(', ')}`);
  const which = String(client || '').trim();
  if (which === ALL) return all.map((c) => entry(c, branch));
  const one = all.find((c) => c.slug === which);
  if (!one) throw new Error(`no client "${which}" (there are ${all.map((c) => c.slug).join(', ')})`);
  return [entry(one, branch)];
}

/**
 * The servers one deploy run reaches: on a push, every client with a server for
 * this branch; by hand, the one picked.
 */
function deploys(all, { branch, client }) {
  const b = branchOf(branch);
  let list = all.filter((c) => !problems(c).length && (c.servers || {})[b]);
  if (client && client !== ALL) list = list.filter((c) => c.slug === client);
  return list.map((c) => ({ ...entry(c, b), environment: c.servers[b] }));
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
    console.log(`list=${JSON.stringify(pick(all, { client: env.CLIENT, branch: env.BRANCH }))}`);
  } else if (cmd === 'deploys') {
    const list = deploys(all, { branch: env.BRANCH, client: env.CLIENT });
    console.log(`list=${JSON.stringify(list)}`);
    console.log(`any=${list.length ? 'true' : 'false'}`);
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
    console.error('usage: node scripts/clients.js pick|deploys|check');
    process.exit(2);
  }
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(`::error::${e.message}`); process.exit(1); }
}

module.exports = { load, problems, pick, deploys, dropdownProblems, branchOf };
