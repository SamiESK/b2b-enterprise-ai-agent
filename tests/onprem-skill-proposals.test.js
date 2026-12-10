import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');
const FN = QM.slice(QM.indexOf('cmd_skill_proposals() {'), QM.indexOf('\n}\n', QM.indexOf('cmd_skill_proposals() {')) + 3);
const HAS_JQ = spawnSync('jq', ['--version']).status === 0;
const ID = '77777777-7777-4777-8777-777777777777';
const SKILL = '99999999-9999-4999-8999-999999999999';

function run(args, env = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-sp-'));
  const calls = path.join(dir, 'calls');
  const script = path.join(dir, 'run.sh');
  writeFileSync(script, [
    'set -euo pipefail',
    'die() { echo "qm-onprem: $*" >&2; exit 1; }',
    'say() { echo "$*"; }',
    'log() { :; }',
    'load_stack() { :; }',
    'the_company() { echo CO; }',
    `admin_call() { local b="\${3:-}"; if [ "\${b#@}" != "$b" ]; then b="$(cat "\${b#@}")"; fi; printf '%s %s %s\\n' "$1" "$2" "$b" >> ${JSON.stringify(calls)};`,
    '  case "$1 $2" in',
    `    "GET /companies/CO/skill-proposals") echo '{"pending":1,"limit":200,"days":30,"notKept":{"count":2},"proposals":[{"id":"${ID}","status":"pending","seen":3,"description":"Adds up a column.\\u001b[2J"}]}' ;;`,
    `    "GET /companies/CO/skill-proposals/${ID}") echo '{"proposal":{"status":"pending","seen":3,"people":2,"description":"d\\u202eb","inputs":["CSV"],"columns":["Amount"],"outputs":[],"reviewNote":"Read the program before approving it.","program":"print(1)\\u001b]0;x\\u0007\\nprint(2)\\tz\\u2066\\u200f"}}' ;;`,
    `    *approve) if [ -n "\${FAIL_APPROVE:-}" ]; then die "the API answered 409: taken"; fi; echo '{"skill":{"slug":"totals","publishedVersion":1}}' ;;`,
    "    *) echo '{}' ;;",
    '  esac',
    '}',
    FN,
    'cmd_skill_proposals "$@"',
  ].join('\n'));
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir, ...env } });
  let log = '';
  try { log = readFileSync(calls, 'utf8'); } catch { }
  return { ...r, log, leftovers: readdirSync(dir) };
}

describe('qm-onprem skill-proposals', () => {
  it('is a subcommand and listed in the usage line', () => {
    expect(QM).toMatch(/^ {2}skill-proposals\) shift; cmd_skill_proposals "\$@" ;;$/m);
    expect(QM).toContain('skill-proposals [list|show|approve|reject|remove]');
  });

  it('works through the local staff endpoint for the one company, and takes only ids', () => {
    for (const call of [
      'admin_call GET "/companies/${company}/skill-proposals"',
      'admin_call GET "/companies/${company}/skill-proposals/${id}"',
      'admin_call POST "/companies/${company}/skill-proposals/${id}/approve" "@${tmp}"',
      'admin_call POST "/companies/${company}/skill-proposals/${id}/reject" \'{}\'',
      'admin_call DELETE "/companies/${company}/skill-proposals/${id}"',
    ]) expect(FN, call).toContain(call);
    expect(FN).toContain('[[ "$id" =~ ^[0-9a-fA-F-]{36}$ ]] || die');
  });

  it.skipIf(!HAS_JQ)('list shows how many were not kept; show prints the program without terminal control sequences', () => {
    const l = run(['list']);
    expect(l.status).toBe(0);
    expect(l.stdout).toContain('2 not kept because they may hold data');
    expect(l.stdout).toContain(`${ID}\tpending\tseen 3\tAdds up a column.?[2J`);
    const s = run(['show', ID]);
    expect(s.stdout).toContain('seen: 3 times by 2 people');
    expect(s.stdout).toContain('print(1)?]0;x?\nprint(2)\tz??\n\nnote: Read the program before approving it.');
    expect(s.stdout).toContain('description: d?b');
    expect(l.stdout + s.stdout).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
  });

  it.skipIf(!HAS_JQ)('approve sends the name, description or skill id from a private file and removes it', () => {
    const a = run(['approve', ID, '--name', 'Monthly "totals"', '--description', 'Adds up.']);
    expect(a.status).toBe(0);
    expect(a.stdout).toContain('approved: totals published v1');
    expect(a.log).toBe(`POST /companies/CO/skill-proposals/${ID}/approve {"name":"Monthly \\"totals\\"","description":"Adds up."}\n`);
    expect(a.leftovers.sort()).toEqual(['calls', 'run.sh']);
    expect(run(['approve', ID, '--skill', SKILL, '--description', 'd']).log).toContain(`{"description":"d","skillId":"${SKILL}"}`);
    const none = run(['approve', ID, '--name', 'Totals']);
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain('--description is needed');
    expect(none.log).toBe('');
  });

  it.skipIf(!HAS_JQ)('approve removes the private file when the API refuses it', () => {
    const a = run(['approve', ID, '--name', 'Totals', '--description', 'Adds up.'], { FAIL_APPROVE: '1' });
    expect(a.status).not.toBe(0);
    expect(a.stderr).toContain('the API answered 409');
    expect(a.log).toContain('"name":"Totals"');
    expect(a.leftovers.sort()).toEqual(['calls', 'run.sh']);
  });

  it.skipIf(!HAS_JQ)('refuses a bad id, an approve with neither name nor skill, and an unknown action', () => {
    expect(run(['approve', ID]).status).not.toBe(0);
    expect(run(['approve', ID, '--skill', 'nope', '--description', 'd']).status).not.toBe(0);
    expect(run(['reject', 'nope']).status).not.toBe(0);
    expect(run(['frob']).status).not.toBe(0);
    const r = run(['reject', ID]);
    expect(r.log).toBe(`POST /companies/CO/skill-proposals/${ID}/reject {}\n`);
    expect(run(['remove', ID]).log).toBe(`DELETE /companies/CO/skill-proposals/${ID} \n`);
  });
});
