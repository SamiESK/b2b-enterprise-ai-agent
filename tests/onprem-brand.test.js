import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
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
const KIT = { enabled: true, primary: '#1A4F8B', accent: '#B8451F', headingFont: 'Georgia', bodyFont: 'Verdana', footer: 'Northfield Supplies, internal', logoOnEverySlide: false, logo: { type: 'image/png', bytes: 512, width: 240, height: 80, hash: 'abc' }, pdfFonts: { heading: 'Times', body: 'Helvetica' } };

let dir;
beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'qm-brand-'));
  writeFileSync(path.join(dir, 'curl'), `#!/bin/bash
printf '%s\\n' "$@" > "${'$'}{QM_TEST_DIR}/curl.args"
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -H) case "$2" in @*) cp "${'$'}{2#@}" "${'$'}{QM_TEST_DIR}/curl.headers" ;; esac; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s' "${'$'}{QM_TEST_BODY}" > "$out"
printf '%s' "${'$'}{QM_TEST_CODE:-200}"
`);
  chmodSync(path.join(dir, 'curl'), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(args, { body = JSON.stringify({ brandKit: KIT }), code = '200', admin = JSON.stringify({ brandKit: KIT }) } = {}) {
  for (const f of ['admin.args', 'admin.body', 'curl.args', 'curl.headers']) rmSync(path.join(dir, f), { force: true });
  const script = [
    'set -euo pipefail',
    'die() { echo "qm-onprem: $*" >&2; exit 1; }',
    'log() { echo "$*"; }',
    'say() { echo "$*"; }',
    'load_stack() { :; }',
    'SETTINGS=/nonexistent; GENERATED=/nonexistent',
    'setting() { echo "operator-token-0123456789abcdef0123456789abcdef"; }',
    `the_company() { printf '%s' "${CO}"; }`,
    'admin_call() { echo "$1 $2" > "$QM_TEST_DIR/admin.args"; printf \'%s\' "${3:-}" > "$QM_TEST_DIR/admin.body"; printf \'%s\' "$QM_TEST_ADMIN"; }',
    fnText('brand_logo_upload'),
    fnText('brand_show'),
    fnText('cmd_brand'),
    'cmd_brand "$@"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script, 'qm', ...args], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, QM_TEST_DIR: dir, QM_TEST_BODY: body, QM_TEST_CODE: code, QM_TEST_ADMIN: admin },
    encoding: 'utf8',
  });
  const file = (n) => (existsSync(path.join(dir, n)) ? readFileSync(path.join(dir, n), 'utf8') : null);
  return { status: r.status, out: r.stdout, err: r.stderr, admin: file('admin.args'), sent: file('admin.body'), curl: file('curl.args'), headers: file('curl.headers') };
}

describe('qm-onprem brand', () => {
  it('is a subcommand and in the usage line', () => {
    expect(QM).toMatch(/^ {2}brand\) +shift; cmd_brand "\$@" ;;$/m);
    expect(QM).toMatch(/brand \[show\|set\|logo <file>\|on\|off\|remove\]/);
  });

  it('works through the local staff endpoint for the one company', () => {
    expect(QM).toMatch(/cmd_brand\(\) \{\n {2}load_stack\n {2}local company sub="\$\{1:-show\}" body='\{\}' file size given=0\n {2}company="\$\(the_company\)"/);
    expect(QM).toMatch(/admin_call GET "\/companies\/\$\{company\}\/brand-kit"/);
    expect(QM).toMatch(/admin_call PUT "\/companies\/\$\{company\}\/brand-kit" "\$body"/);
    expect(QM).toMatch(/admin_call DELETE "\/companies\/\$\{company\}\/brand-kit"/);
    expect(QM).toMatch(/http:\/\/127\.0\.0\.1:5000\/api\/admin\/companies\/\$\{company\}\/brand-kit\/logo/);
  });

  it('builds the JSON with jq, so a footer cannot break out of it', () => {
    expect(QM).toMatch(/--footer\) body="\$\(jq -c --arg v "\$2" '\.footer = \$v' <<<"\$body"\)" ;;/);
    expect(QM).toMatch(/--primary\) body="\$\(jq -c --arg v "\$2" '\.primary = \$v' <<<"\$body"\)" ;;/);
  });

  describe.skipIf(!hasJq)('with jq', () => {
    it('show prints the kit, and says when there is none', () => {
      let r = run([]);
      expect(r.status, r.err).toBe(0);
      expect(r.admin.trim()).toBe(`GET /companies/${CO}/brand-kit`);
      expect(r.out.trim().split('\n')).toEqual([
        'brand kit: on',
        'primary colour: #1A4F8B',
        'accent colour: #B8451F',
        'heading font: Georgia',
        'body font: Verdana',
        'PDF fonts: Times for headings, Helvetica for text',
        'footer line: Northfield Supplies, internal',
        'logo: image/png, 240 x 80 pixels, 512 bytes',
        'logo on every slide: no (title slide only)',
      ]);
      r = run(['show'], { admin: '{"brandKit": null}' });
      expect(r.out.trim()).toBe('brand kit: not set (files have the plain look)');
    });

    it('set sends only the fields that were given', () => {
      const r = run(['set', '--primary', '#1A4F8B', '--accent', '#B8451F', '--heading-font', 'Georgia', '--body-font', 'Trebuchet MS', '--footer', 'Northfield "Supplies", internal', '--logo-on-every-slide', 'on']);
      expect(r.status, r.err).toBe(0);
      expect(r.admin.trim()).toBe(`PUT /companies/${CO}/brand-kit`);
      expect(JSON.parse(r.sent)).toEqual({ primary: '#1A4F8B', accent: '#B8451F', headingFont: 'Georgia', bodyFont: 'Trebuchet MS', footer: 'Northfield "Supplies", internal', logoOnEverySlide: true });
      expect(r.out).toContain('brand kit: on');
      expect(r.out).toContain('the next file the agent makes uses it');
      expect(JSON.parse(run(['set', '--footer', '']).sent)).toEqual({ footer: '' });
    });

    it('set with nothing, an unknown flag or a flag with no value is refused before any call', () => {
      for (const args of [['set'], ['set', '--colour', '#1A4F8B'], ['set', '--primary'], ['set', '--logo-on-every-slide', 'maybe'], ['paint']]) {
        const r = run(args);
        expect(r.status, args.join(' ')).toBe(1);
        expect(r.admin).toBeNull();
      }
      expect(run(['set']).err).toContain("usage: qm-onprem brand set [--primary '#RRGGBB']");
    });

    it('on and off flip the kit; remove deletes it', () => {
      let r = run(['off'], { admin: JSON.stringify({ brandKit: { ...KIT, enabled: false } }) });
      expect(JSON.parse(r.sent)).toEqual({ enabled: false });
      expect(r.out).toContain('brand kit: off (files have the plain look)');
      r = run(['on']);
      expect(JSON.parse(r.sent)).toEqual({ enabled: true });
      r = run(['remove'], { admin: '{"ok": true}' });
      expect(r.status, r.err).toBe(0);
      expect(r.admin.trim()).toBe(`DELETE /companies/${CO}/brand-kit`);
      expect(r.out).toContain('removed: the brand kit');
    });

    it('logo sends the file as it is, with the token in a private header file', () => {
      const file = path.join(dir, 'northfield logo.png');
      writeFileSync(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]));
      const r = run(['logo', file]);
      expect(r.status, r.err).toBe(0);
      const args = r.curl.split('\n');
      expect(args).toContain(`http://127.0.0.1:5000/api/admin/companies/${CO}/brand-kit/logo`);
      expect(args[args.indexOf(`@${file}`) - 1]).toBe('--data-binary');
      expect(args[args.indexOf('-X') + 1]).toBe('PUT');
      expect(args.join(' ')).not.toContain('operator-token');
      expect(r.headers).toContain('x-admin-token: operator-token-0123456789abcdef0123456789abcdef');
      expect(r.headers).toContain('content-type: application/octet-stream');
      expect(r.out).toContain('logo: image/png, 240 x 80 pixels, 512 bytes');
    });

    it('logo refuses a missing file, a file over 1 MB and a web address, before any call', () => {
      const big = path.join(dir, 'big.png');
      writeFileSync(big, Buffer.alloc(1024 * 1024 + 1));
      for (const [args, message] of [[['logo'], 'usage: qm-onprem brand logo'], [['logo', path.join(dir, 'none.png')], 'no readable file at'], [['logo', big], 'the logo can be up to 1 MB; this file has 1048577 bytes'], [['logo', 'https://example.com/logo.png'], 'no readable file at']]) {
        const r = run(args);
        expect(r.status, args.join(' ')).toBe(1);
        expect(r.err).toContain(message);
        expect(r.curl).toBeNull();
        expect(r.admin).toBeNull();
      }
    });

    it('logo --remove takes the logo off and keeps the rest', () => {
      const r = run(['logo', '--remove'], { admin: JSON.stringify({ brandKit: { ...KIT, logo: null } }) });
      expect(JSON.parse(r.sent)).toEqual({ logo: null });
      expect(r.out).toContain('logo: not set');
      expect(r.out).toContain('primary colour: #1A4F8B');
    });

    it('a refusal from the server is shown as the server wrote it', () => {
      const file = path.join(dir, 'fake.png');
      writeFileSync(file, 'not a picture');
      const r = run(['logo', file], { code: '400', body: JSON.stringify({ error: 'The logo must be a PNG or JPEG image. This file is neither, whatever its name says.', code: 'bad_logo' }) });
      expect(r.status).toBe(1);
      expect(r.err).toContain('the API answered 400: The logo must be a PNG or JPEG image. This file is neither, whatever its name says.');
    });
  });
});
