import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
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
beforeAll(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'qm-web-search-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const view = (w) => JSON.stringify({ webSearch: { blocked: [], preferred: [], location: null, ...w } });

function run(args, { now = {}, after = now } = {}) {
  rmSync(path.join(dir, 'calls'), { force: true });
  const script = [
    'set -euo pipefail',
    'die() { echo "qm-onprem: $*" >&2; exit 1; }',
    'say() { echo "$*"; }',
    'load_stack() { :; }',
    `the_company() { printf '%s' "${CO}"; }`,
    'admin_call() { printf "%s %s %s\\n" "$1" "$2" "${3:-}" >> "$QM_TEST_DIR/calls"; if [ "$1" = GET ]; then printf "%s" "$QM_TEST_NOW"; else printf "%s" "$QM_TEST_AFTER"; fi; }',
    fnText('web_search_show'),
    fnText('cmd_web_search'),
    'cmd_web_search "$@"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script, 'qm', ...args], {
    env: { ...process.env, QM_TEST_DIR: dir, QM_TEST_NOW: view(now), QM_TEST_AFTER: view(after) },
    encoding: 'utf8',
  });
  const f = path.join(dir, 'calls');
  const calls = existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => {
    const [method, url, ...rest] = l.split(' ');
    const body = rest.join(' ');
    return { method, url, body: body ? JSON.parse(body) : null };
  }) : [];
  return { status: r.status, out: r.stdout, err: r.stderr, calls };
}

const URL_ = `/companies/${CO}/web-search`;

describe('qm-onprem web-search', () => {
  it('is a subcommand and in the usage line', () => {
    expect(QM).toMatch(/^ {2}web-search\) +shift; cmd_web_search "\$@" ;;$/m);
    expect(QM).toMatch(/web-search \[show\|block\|unblock\|prefer\|unprefer <site>\.\.\.\|location <country> \[city\]\|location --clear\]/);
  });

  it('goes through the local staff endpoint and picks the company like the other subcommands', () => {
    expect(fnText('cmd_web_search')).toMatch(/company="\$\(the_company\)"/);
    expect(fnText('cmd_web_search')).toMatch(/admin_call PUT "\/companies\/\$\{company\}\/web-search" "\$body"/);
  });

  describe.skipIf(!hasJq)('with jq', () => {
    it('show prints the lists and the location, and changes nothing', () => {
      let r = run([]);
      expect(r.status, r.err).toBe(0);
      expect(r.out).toBe('blocked sites:   none\npreferred sites: none\nlocation:        not set\n');
      expect(r.calls).toEqual([{ method: 'GET', url: URL_, body: null }]);
      r = run(['show'], { now: { blocked: ['a-site.com', 'b-site.org'], preferred: ['c-site.com'], location: { country: 'SA', city: 'Riyadh' } } });
      expect(r.out).toBe('blocked sites:   a-site.com, b-site.org\npreferred sites: c-site.com\nlocation:        Riyadh, SA\n');
    });

    it('block adds to the blocked list it read, without repeats', () => {
      const r = run(['block', 'B-Site.org', 'a-site.com'], { now: { blocked: ['a-site.com'], preferred: ['c-site.com'] }, after: { blocked: ['a-site.com', 'b-site.org'] } });
      expect(r.status, r.err).toBe(0);
      expect(r.calls).toEqual([{ method: 'GET', url: URL_, body: null }, { method: 'PUT', url: URL_, body: { blocked: ['a-site.com', 'b-site.org'] } }]);
      expect(r.out).toContain('blocked sites:   a-site.com, b-site.org');
      expect(r.out).toContain('the server uses it within 30 seconds');
    });

    it('unblock removes, and refuses a site that is not in the list', () => {
      let r = run(['unblock', 'a-site.com'], { now: { blocked: ['a-site.com', 'b-site.org'] } });
      expect(r.status, r.err).toBe(0);
      expect(r.calls[1]).toEqual({ method: 'PUT', url: URL_, body: { blocked: ['b-site.org'] } });
      r = run(['unblock', 'x-site.com'], { now: { blocked: ['a-site.com'] } });
      expect(r.status).toBe(1);
      expect(r.err).toContain('not in the blocked list: x-site.com');
      expect(r.calls.filter((c) => c.method === 'PUT')).toEqual([]);
    });

    it('prefer and unprefer change only the preferred list', () => {
      let r = run(['prefer', 'c-site.com'], { now: { blocked: ['a-site.com'] } });
      expect(r.calls[1].body).toEqual({ preferred: ['c-site.com'] });
      r = run(['unprefer', 'c-site.com'], { now: { preferred: ['c-site.com', 'd-site.com'] } });
      expect(r.calls[1].body).toEqual({ preferred: ['d-site.com'] });
    });

    it('a site list is needed for block, unblock, prefer and unprefer', () => {
      for (const a of ['block', 'unblock', 'prefer', 'unprefer']) {
        const r = run([a]);
        expect(r.status, a).toBe(1);
        expect(r.err).toContain(`usage: qm-onprem web-search ${a} <site>`);
        expect(r.calls).toEqual([]);
      }
    });

    it('location sets a country and optional city, built with jq, and --clear removes it', () => {
      let r = run(['location', 'sa', 'Al "Khobar"'], { after: { location: { country: 'SA', city: 'Al "Khobar"' } } });
      expect(r.status, r.err).toBe(0);
      expect(r.calls).toEqual([{ method: 'PUT', url: URL_, body: { location: { country: 'SA', city: 'Al "Khobar"' } } }]);
      r = run(['location', 'FR']);
      expect(r.calls[0].body).toEqual({ location: { country: 'FR', city: null } });
      r = run(['location', '--clear']);
      expect(r.calls[0].body).toEqual({ location: null });
      r = run(['location', 'France']);
      expect(r.status).toBe(1);
      expect(r.err).toContain('usage: qm-onprem web-search location <country code>');
    });

    it('an unknown action shows the usage', () => {
      const r = run(['allow', 'a-site.com']);
      expect(r.status).toBe(1);
      expect(r.err).toContain('usage: qm-onprem web-search [show|block');
    });
  });
});
