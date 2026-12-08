#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { load, validate, SWITCHES } = require('../scorecard/capability/set');
const { runSet, readSwitches, HarnessError, scrub } = require('../scorecard/capability/run');
const { tally, markdown, summaryLine } = require('../scorecard/capability/report');

const TOKEN_ENV = 'CAPABILITY_TOKEN';
const SERVER_ENV = 'CAPABILITY_SERVER';

const HELP = `Capability test set: everyday requests, run against a server and scored.

  node server/scripts/capability-set.js --dry-run
  ${TOKEN_ENV}=... node server/scripts/capability-set.js --server https://agent.example.test

  --server URL       the server to test (or ${SERVER_ENV})
  --out DIR          where the result goes (default: a new folder in the temp folder)
  --release NAME     the release under test, written into the result
  --only a,b         run these case ids only
  --group NAME       run one group only
  --timeout SECONDS  time allowed for one case (default 180)
  --concurrency N    cases at the same time (default 1)
  --switches a,b     the switches that are on, instead of asking the server (none for no switch)
  --list             print the cases
  --dry-run          check the set and print what would run; nothing is sent

The test account's token is read from ${TOKEN_ENV}. It is never written to a file or printed.`;

function parseArgs(argv) {
  const o = { server: null, out: null, release: null, only: null, group: null, timeout: 180, concurrency: 1, switches: null, list: false, dry: false, help: false };
  const value = (i, name) => {
    if (i >= argv.length || String(argv[i]).startsWith('--')) throw new HarnessError(`${name} needs a value`);
    return String(argv[i]);
  };
  const number = (text, name) => {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1) throw new HarnessError(`${name} takes a whole number above 0`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--server') o.server = value(++i, a);
    else if (a === '--out') o.out = value(++i, a);
    else if (a === '--release') o.release = value(++i, a);
    else if (a === '--only') o.only = value(++i, a).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--group') o.group = value(++i, a).trim();
    else if (a === '--timeout') o.timeout = number(value(++i, a), a);
    else if (a === '--concurrency') o.concurrency = number(value(++i, a), a);
    else if (a === '--switches') o.switches = value(++i, a).split(',').map((s) => s.trim()).filter((s) => s && s !== 'none');
    else if (a === '--list') o.list = true;
    else if (a === '--dry-run') o.dry = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new HarnessError(`unknown option ${a}`);
  }
  return o;
}

function pick(set, o) {
  let cases = set.cases;
  if (o.only) {
    const unknown = o.only.filter((id) => !cases.some((c) => c.id === id));
    if (unknown.length) throw new HarnessError(`no such case: ${unknown.join(', ')}`);
    cases = cases.filter((c) => o.only.includes(c.id));
  }
  if (o.group) {
    if (!Object.hasOwn(set.groups, o.group)) throw new HarnessError(`--group takes one of: ${Object.keys(set.groups).join(', ')}`);
    cases = cases.filter((c) => c.group === o.group);
  }
  if (!cases.length) throw new HarnessError('no cases match');
  return cases;
}

function switchesFrom(list) {
  const unknown = list.filter((k) => !SWITCHES.includes(k));
  if (unknown.length) throw new HarnessError(`--switches takes: ${SWITCHES.join(', ')}, or none`);
  return Object.fromEntries(SWITCHES.map((k) => [k, list.includes(k)]));
}

function describe(c) {
  const rules = c.pass.map((r) => r.check).join(' + ');
  return `${c.group.padEnd(9)} ${c.id.padEnd(28)} ${(c.needs ? `needs ${c.needs}` : '').padEnd(19)} ${(c.idea ? `#${c.idea}` : '').padEnd(5)} ${rules}`;
}

function saveFiles(dir, c, files) {
  const folder = path.join(dir, 'files', c.id);
  fs.mkdirSync(folder, { recursive: true });
  files.forEach((f, i) => fs.writeFileSync(path.join(folder, `${i + 1}-${f.filename.replace(/[^\w.\- ]+/g, '_')}`), f.buffer));
}

async function main(argv = process.argv.slice(2), { env = process.env, log = console.log, fetchImpl, now = () => new Date() } = {}) {
  const o = parseArgs(argv);
  if (o.help) { log(HELP); return 0; }
  const set = load();
  const problems = validate(set);
  if (problems.length) throw new HarnessError(`the set is not valid:\n  ${problems.join('\n  ')}`);
  const cases = pick(set, o);
  if (o.list || o.dry) {
    for (const c of cases) log(describe(c));
    const manual = cases.filter((c) => c.pass.some((r) => r.check === 'manual')).length;
    log(`\n${cases.length} cases in ${new Set(cases.map((c) => c.group)).size} groups; ${manual} need a person; ${cases.filter((c) => c.idea).length} are known gaps with an idea issue.`);
    if (o.dry) log('The set is valid. Nothing was sent.');
    return 0;
  }
  const server = o.server || env[SERVER_ENV];
  const token = String(env[TOKEN_ENV] || '').trim();
  if (!server) throw new HarnessError(`name the server with --server or ${SERVER_ENV}`);
  if (!token) throw new HarnessError(`put the test account's token in ${TOKEN_ENV}`);
  const say = (text) => log(scrub(text, token));
  const common = { server, token, ...(fetchImpl ? { fetchImpl } : {}) };
  const switches = o.switches ? switchesFrom(o.switches) : await readSwitches(common);
  const started = now();
  const stamp = started.toISOString();
  const dir = path.resolve(o.out || path.join(os.tmpdir(), `capability-set-${stamp.replace(/[:.]/g, '-')}`));
  fs.mkdirSync(dir, { recursive: true });
  say(`${cases.length} cases, ${o.concurrency} at a time, up to ${o.timeout} seconds each.\n`);
  let done = 0;
  const results = await runSet(set, {
    ...common,
    cases,
    switches,
    concurrency: o.concurrency,
    timeoutMs: o.timeout * 1000,
    onFiles: (c, files) => saveFiles(dir, c, files),
    onResult: (r) => {
      done += 1;
      say(`[${String(done).padStart(String(cases.length).length)}/${cases.length}] ${r.id.padEnd(28)} ${r.status.padEnd(7)} ${String(r.seconds).padStart(6)}s  ${r.reasons[0] || ''}`);
    },
  });
  const meta = { when: `${stamp.slice(0, 16).replace('T', ' ')} UTC`, release: o.release, switches };
  const t = tally(set, results);
  const json = { set: { version: set.version, cases: set.cases.length }, startedAt: stamp, finishedAt: now().toISOString(), release: o.release || null, switches, groups: t.groups, total: t.total, score: t.score, results };
  fs.writeFileSync(path.join(dir, 'result.json'), scrub(JSON.stringify(json, null, 2), token));
  fs.writeFileSync(path.join(dir, 'result.md'), scrub(markdown(set, results, meta), token));
  say(`\n${summaryLine(set, results)}`);
  say(`Result: ${path.join(dir, 'result.md')} and result.json. Keep results from a client server out of the public repo.`);
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code || 0), (e) => {
    console.error(`capability-set: ${scrub(e && e.message, String(process.env[TOKEN_ENV] || '').trim())}`);
    process.exit(2);
  });
}

module.exports = { main, parseArgs, pick, switchesFrom, describe, HELP, TOKEN_ENV, SERVER_ENV };
