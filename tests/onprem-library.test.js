import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');
const fnText = (name) => {
  const start = QM.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`no ${name} in qm-onprem`);
  return QM.slice(start, QM.indexOf('\n}\n', start) + 3);
};
const hasJq = spawnSync('jq', ['--version']).status === 0;
const CO = '3e589855-95a0-48da-bde2-e3caacd24e35';

let dir;
beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'qm-library-'));
  writeFileSync(path.join(dir, 'curl'), `#!/bin/bash
printf '%s\\n' "$@" > "${'$'}{QM_TEST_DIR}/curl.args"
out=""; hdr=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -H) case "$2" in @*) cp "${'$'}{2#@}" "${'$'}{QM_TEST_DIR}/curl.headers" ;; esac; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s' "${'$'}{QM_TEST_BODY}" > "$out"
printf '%s' "${'$'}{QM_TEST_CODE:-201}"
`);
  chmodSync(path.join(dir, 'curl'), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(args, { body = '', code = '201', admin = '{}' } = {}) {
  const script = [
    'set -euo pipefail',
    'die() { echo "qm-onprem: $*" >&2; exit 1; }',
    'log() { echo "$*"; }',
    'load_stack() { :; }',
    'SETTINGS=/nonexistent; GENERATED=/nonexistent',
    'setting() { echo "operator-token-0123456789abcdef0123456789abcdef"; }',
    `the_company() { printf '%s' "${CO}"; }`,
    `admin_call() { echo "$1 $2" > "$QM_TEST_DIR/admin.args"; printf '%s' "$QM_TEST_ADMIN"; }`,
    fnText('library_upload'),
    fnText('cmd_library'),
    'cmd_library "$@"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script, 'qm', ...args], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, QM_TEST_DIR: dir, QM_TEST_BODY: body, QM_TEST_CODE: code, QM_TEST_ADMIN: admin },
    encoding: 'utf8',
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

describe('qm-onprem library', () => {
  it('is a subcommand and in the usage line', () => {
    expect(QM).toMatch(/^ {2}library\) +shift; cmd_library "\$@" ;;$/m);
    expect(QM).toMatch(/library \[list\|add <file> \[--title <title>\]\|retry\|remove <id>\]/);
  });

  describe.skipIf(!hasJq)('with jq', () => {
    it('add sends the file as it is to the local staff endpoint, with its name and title encoded and the token in a private header file', () => {
      const file = path.join(dir, 'سياسة السفر.pdf');
      writeFileSync(file, '%PDF-1.7 test');
      const r = run(['add', file, '--title', 'Travel "policy" 2026'], { body: JSON.stringify({ duplicate: false, document: { id: 'd1', title: 'Travel "policy" 2026', statusText: 'waiting to be read' } }) });
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain('added: d1\tTravel "policy" 2026 (waiting to be read)');
      const args = readFileSync(path.join(dir, 'curl.args'), 'utf8').split('\n');
      expect(args).toContain(`http://127.0.0.1:5000/api/admin/companies/${CO}/library/documents`);
      expect(args).toContain(`@${file}`);
      expect(args[args.indexOf(`@${file}`) - 1]).toBe('--data-binary');
      expect(args.join(' ')).not.toContain('operator-token');
      const headers = readFileSync(path.join(dir, 'curl.headers'), 'utf8');
      expect(headers).toContain('x-admin-token: operator-token-0123456789abcdef0123456789abcdef');
      expect(headers).toContain(`x-file-name: ${encodeURIComponent('سياسة السفر.pdf')}`);
      expect(headers).toContain(`x-title: ${encodeURIComponent('Travel "policy" 2026')}`);
    });

    it('a file already there, an API refusal and a missing file are said plainly', () => {
      const file = path.join(dir, 'a.pdf');
      writeFileSync(file, 'x');
      expect(run(['add', file], { code: '200', body: JSON.stringify({ duplicate: true, requeued: false, document: { id: 'd1', title: 'A', statusText: 'ready' } }) }).out).toContain('already in the library: d1\tA (ready)');
      expect(run(['add', file], { code: '200', body: JSON.stringify({ duplicate: true, requeued: true, document: { id: 'd1', title: 'A', statusText: 'waiting to be read' } }) }).out).toContain('queued again: d1\tA');
      const off = run(['add', file], { code: '409', body: JSON.stringify({ error: 'The company library is off for this company.' }) });
      expect(off.status).not.toBe(0);
      expect(off.err).toContain('the API answered 409: The company library is off for this company.');
      expect(run(['add', path.join(dir, 'missing.pdf')]).err).toContain('no readable file at');
      expect(run(['add']).err).toContain('usage: qm-onprem library add <file> [--title <title>]');
    });

    it('list and remove use the staff API; remove takes only a document id', () => {
      const list = run(['list'], { admin: JSON.stringify({ on: true, count: 1, totalBytes: 5 * 1048576, documents: [{ id: 'd1', statusText: 'ready', pages: 12, title: 'Travel', error: null }] }) });
      expect(list.out).toBe('library: on, 1 document(s), 5 MB of files\nd1\tready\t12 p.\tTravel\n');
      expect(readFileSync(path.join(dir, 'admin.args'), 'utf8').trim()).toBe(`GET /companies/${CO}/library`);
      const rm = run(['remove', '0a1b2c3d-0000-4000-8000-000000000001'], { admin: JSON.stringify({ removed: { title: 'Travel' } }) });
      expect(rm.out).toBe('removed: Travel\n');
      expect(readFileSync(path.join(dir, 'admin.args'), 'utf8').trim()).toBe(`DELETE /companies/${CO}/library/documents/0a1b2c3d-0000-4000-8000-000000000001`);
      const retry = run(['retry'], { admin: JSON.stringify({ requeued: 2, ids: ['a', 'b'] }) });
      expect(retry.out).toBe('queued again: 2 document(s)\n');
      expect(readFileSync(path.join(dir, 'admin.args'), 'utf8').trim()).toBe(`POST /companies/${CO}/library/retry`);
      expect(run(['remove', '../etc']).err).toContain('usage: qm-onprem library remove <document id>');
    });
  });
});
