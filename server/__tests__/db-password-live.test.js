import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '').replace(/^\s*#.*$/gm, '');

const { createResolver, isAuthFailure } = require('../dbPassword');

/**
 * RDS rotates the master password every 7 days. The boot-time copy in
 * DB_PASSWORD fixed deploys after a rotation but not a task that OUTLIVES
 * one: on 2026-09-10 01:37 UTC, 21 minutes after the scheduled rotation,
 * every new connection on five-hour-old tasks was refused. The password is
 * now read live from the RDS-managed secret on every new connection.
 */
describe('live database password', () => {
  const mk = (over = {}) => {
    let t = 0;
    const fetch = vi.fn(async () => `pw-${fetch.mock.calls.length}`);
    const r = createResolver({ secretArn: 'arn:x', staticPassword: 'boot', fetch, now: () => t, ttlMs: 1000, ...over });
    return { r, fetch, tick: (ms) => { t += ms; } };
  };

  it('without DB_SECRET_ARN it is the static boot-time password, never a network call', async () => {
    const fetch = vi.fn();
    const r = createResolver({ secretArn: '', staticPassword: 'boot', fetch });
    expect(r.live).toBe(false);
    expect(await r.get()).toBe('boot');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads the secret once and serves it from cache within the TTL', async () => {
    const { r, fetch, tick } = mk();
    expect(r.live).toBe(true);
    expect(await r.get()).toBe('pw-1');
    tick(500);
    expect(await r.get()).toBe('pw-1');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('re-reads after the TTL, and immediately after invalidate() — the 28P01 path', async () => {
    const { r, fetch, tick } = mk();
    await r.get();
    tick(1001);
    expect(await r.get()).toBe('pw-2');
    r.invalidate();
    expect(await r.get()).toBe('pw-3');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('concurrent callers share one in-flight read (a pool opening several connections at once)', async () => {
    const { r, fetch } = mk();
    const [a, b, c] = await Promise.all([r.get(), r.get(), r.get()]);
    expect([a, b, c]).toEqual(['pw-1', 'pw-1', 'pw-1']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('Secrets Manager down: keeps the last good value, else the boot-time one — never takes the pool down', async () => {
    const log = { warn: vi.fn() };
    let fail = false;
    const fetch = vi.fn(async () => { if (fail) throw new Error('timeout'); return 'fresh'; });
    let t = 0;
    const r = createResolver({ secretArn: 'arn:x', staticPassword: 'boot', fetch, now: () => t, ttlMs: 1000, log });
    fail = true;
    expect(await r.get()).toBe('boot');                 // nothing cached yet → boot-time
    fail = false;
    r.invalidate();
    expect(await r.get()).toBe('fresh');
    fail = true; t += 2000;
    expect(await r.get()).toBe('fresh');                // cached survives the outage
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('only pg’s invalid_password counts as "re-read the secret"', () => {
    expect(isAuthFailure({ code: '28P01' })).toBe(true);
    expect(isAuthFailure(new Error('password authentication failed for user "qm_admin"'))).toBe(true);
    expect(isAuthFailure(new Error('connect ECONNREFUSED'))).toBe(false);
    expect(isAuthFailure(null)).toBe(false);
  });
});

describe('wiring', () => {
  it('db.js: pg gets the password as a FUNCTION when live, and a refused connection re-reads and retries once', () => {
    const db = noComments(src('db.js'));
    expect(db).toMatch(/const \{ defaultResolver, isAuthFailure \} = require\('\.\/dbPassword'\);/);
    expect(db).toMatch(/\.\.\.\(_pw\.live \? \{ password: \(\) => _pw\.get\(\) \} : \{\}\),/);
    expect(db).toMatch(/pool\.connect = function \(cb\) \{/);
    expect(db).toMatch(/if \(!isAuthFailure\(err\)\) throw err;[\s\S]*?_pw\.invalidate\(\);\s*\n\s*return attempt\(\);/);
    // both call styles pg's own pool.query relies on
    expect(db).toMatch(/if \(typeof cb === 'function'\) \{ run\.then\(\(\{ client, release \}\) => cb\(null, client, release\), \(err\) => cb\(err\)\); return undefined; \}/);
  });

  it('the SDK is a real dependency, not a dev one', () => {
    const pkg = JSON.parse(src('../package.json'));
    expect(pkg.dependencies['@aws-sdk/client-secrets-manager']).toBeTruthy();
  });
});
