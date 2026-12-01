/**
 * Routing between two live auth issuers during the Supabase -> GoTrue migration
 * (ADR 0008). Pure logic, so this is a real unit test rather than the
 * source-shape assertions the DB-bound modules need.
 *
 * What each case pins is a way the cutover could log users out.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { decodeIssuer, targetsForToken, migrationActive } from '../authIssuers.js';
import { readFileSync } from 'node:fs';

const GOTRUE   = 'https://api.tryquickmind.com';
const SUPABASE = 'https://vezhsmydruayqzlgdsez.supabase.co';

/** A JWT with the given `iss`. Signature is irrelevant — routing never verifies. */
function tokenWithIssuer(iss) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss, sub: 'u1' })}.sig`;
}

let saved;
beforeEach(() => { saved = { ...process.env }; });
afterEach(() => { process.env = saved; });

function configure({ primary, legacy }) {
  process.env.AUTH_URL = primary;
  process.env.AUTH_ANON_KEY = 'anon-primary';
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  if (legacy) process.env.LEGACY_AUTH_URL = legacy;
  else delete process.env.LEGACY_AUTH_URL;
  delete process.env.LEGACY_AUTH_ANON_KEY;
}

describe('decodeIssuer', () => {
  it('reads iss without verifying the signature', () => {
    expect(decodeIssuer(tokenWithIssuer(`${SUPABASE}/auth/v1`))).toBe(`${SUPABASE}/auth/v1`);
  });

  it('returns null for a non-JWT, so opaque refresh tokens fall through to trying both', () => {
    expect(decodeIssuer('an-opaque-refresh-token')).toBeNull();
    expect(decodeIssuer('')).toBeNull();
    expect(decodeIssuer('a.b')).toBeNull();
  });

  it('survives a malformed payload rather than throwing into the auth path', () => {
    expect(decodeIssuer('aaa.!!!not-base64!!!.bbb')).toBeNull();
  });
});

describe('targetsForToken during the migration', () => {
  beforeEach(() => configure({ primary: GOTRUE, legacy: SUPABASE }));

  it('sends a legacy token ONLY to the legacy server — the case that logs out installed builds', () => {
    const t = targetsForToken(tokenWithIssuer(`${SUPABASE}/auth/v1`));
    expect(t).toHaveLength(1);
    expect(t[0].label).toBe('legacy');
    expect(t[0].hostname).toBe('vezhsmydruayqzlgdsez.supabase.co');
  });

  it('sends a new token ONLY to the primary, so a matched issuer costs no extra call', () => {
    const t = targetsForToken(tokenWithIssuer(`${GOTRUE}/auth/v1`));
    expect(t).toHaveLength(1);
    expect(t[0].label).toBe('primary');
    expect(t[0].hostname).toBe('api.tryquickmind.com');
  });

  it('tries both for an opaque token, primary first — this is the refresh path', () => {
    expect(targetsForToken('opaque-refresh-token').map((t) => t.label))
      .toEqual(['primary', 'legacy']);
  });

  it('tries both when iss names an issuer we do not run, rather than failing closed on a typo', () => {
    expect(targetsForToken(tokenWithIssuer('https://evil.example.com/auth/v1')).map((t) => t.label))
      .toEqual(['primary', 'legacy']);
  });

  it('reuses the primary anon key for legacy unless one is set — GoTrue ignores apikey', () => {
    expect(targetsForToken('opaque').find((t) => t.label === 'legacy').key).toBe('anon-primary');
    process.env.LEGACY_AUTH_ANON_KEY = 'anon-legacy';
    expect(targetsForToken('opaque').find((t) => t.label === 'legacy').key).toBe('anon-legacy');
  });
});

describe('targetsForToken after the migration', () => {
  beforeEach(() => configure({ primary: GOTRUE, legacy: null }));

  it('offers only the primary once LEGACY_AUTH_URL is removed', () => {
    expect(targetsForToken('opaque').map((t) => t.label)).toEqual(['primary']);
  });

  it('fails a retired-issuer token closed, which is the point of removing it', () => {
    const t = targetsForToken(tokenWithIssuer(`${SUPABASE}/auth/v1`));
    expect(t.map((x) => x.label)).toEqual(['primary']);   // primary will reject it
  });

  it('behaves exactly as before the migration existed when only one issuer is configured', () => {
    configure({ primary: SUPABASE, legacy: null });
    const t = targetsForToken(tokenWithIssuer(`${SUPABASE}/auth/v1`));
    expect(t).toHaveLength(1);
    expect(t[0].hostname).toBe('vezhsmydruayqzlgdsez.supabase.co');
  });
});

describe('configuration guards', () => {
  it('throws when nothing is configured rather than silently accepting everything', () => {
    for (const k of ['AUTH_URL', 'AUTH_ANON_KEY', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'LEGACY_AUTH_URL']) {
      delete process.env[k];
    }
    expect(() => targetsForToken('x')).toThrow(/AUTH_URL/);
  });

  it('ignores a malformed LEGACY_AUTH_URL instead of routing to a broken host', () => {
    configure({ primary: GOTRUE, legacy: 'not a url' });
    expect(targetsForToken('opaque').map((t) => t.label)).toEqual(['primary']);
    expect(migrationActive()).toBe(false);
  });

  it('reports whether two issuers are live', () => {
    configure({ primary: GOTRUE, legacy: SUPABASE });
    expect(migrationActive()).toBe(true);
    configure({ primary: GOTRUE, legacy: null });
    expect(migrationActive()).toBe(false);
  });
});

/**
 * THE RENAME IS FINISHED — THE OLD NAMES MUST NOT COME BACK.
 *
 * SUPABASE_* became AUTH_* when auth moved to our own GoTrue (ADR 0008). Both
 * spellings were read for exactly as long as it took the infrastructure to catch
 * up, because code and Secrets Manager cannot change in one deploy. Task
 * definition qm-production-api:5 injects AUTH_URL and the old secrets are
 * deleted, so the fallbacks are gone.
 *
 * These pin that they stay gone. A reintroduced `|| process.env.SUPABASE_URL`
 * would not fail anything — it would silently read an environment variable
 * nothing sets any more, which is how a dead name survives a rename.
 */
describe('the retired SUPABASE_* names are not read', () => {
  const setOnly = (pairs) => {
    for (const k of ['AUTH_URL', 'AUTH_ANON_KEY', 'AUTH_SERVICE_KEY', 'SUPABASE_URL',
                     'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'LEGACY_AUTH_URL']) {
      delete process.env[k];
    }
    Object.assign(process.env, pairs);
  };

  it('ignores SUPABASE_URL entirely', () => {
    setOnly({ SUPABASE_URL: SUPABASE, SUPABASE_ANON_KEY: 'old' });
    expect(() => targetsForToken('x')).toThrow(/AUTH_URL/);
  });

  it('routes on AUTH_URL alone', () => {
    setOnly({ AUTH_URL: GOTRUE });
    expect(targetsForToken('opaque').map((t) => t.hostname)).toEqual([new URL(GOTRUE).hostname]);
  });

  it('does not let a stale SUPABASE_URL override the real one', () => {
    setOnly({ AUTH_URL: GOTRUE, SUPABASE_URL: SUPABASE });
    expect(targetsForToken('opaque')[0].hostname).toBe(new URL(GOTRUE).hostname);
  });

  it('reads no SUPABASE_* name in the source at all', () => {
    // The comments explaining the rename may mention them; the code may not.
    const src = readFileSync(new URL('../authConfig.js', import.meta.url), 'utf8');
    const code = src.split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//'));
    expect(code.join('\n')).not.toMatch(/process\.env\.SUPABASE/);
  });
});

/**
 * THE ANON KEY OUTLIVED ITS REASON TO EXIST.
 *
 * `apikey` was enforced by Supabase's API GATEWAY, not by the auth server behind
 * it. Standalone GoTrue never reads the header. So once the legacy Supabase
 * issuer is retired, AUTH_ANON_KEY is an `sb_publishable_…` string nothing
 * consults — exactly the kind of leftover that makes people think they are still
 * on Supabase.
 *
 * It could not simply be deleted: `filter(t => t.hostname && t.key)` treated a
 * keyless issuer as unconfigured, so removing the key would have dropped every
 * target and 401ed the whole app — the failure would arrive as "nobody can log
 * in", one deploy after a change that looked like tidying.
 */
describe('an auth server is configured by its address, not by a key', () => {
  const setOnly = (pairs) => {
    for (const k of ['AUTH_URL', 'AUTH_ANON_KEY', 'SUPABASE_URL', 'SUPABASE_ANON_KEY',
                     'LEGACY_AUTH_URL', 'LEGACY_AUTH_ANON_KEY']) {
      delete process.env[k];
    }
    Object.assign(process.env, pairs);
  };

  it('routes to GoTrue with no anon key configured at all', () => {
    // The end state: Supabase deleted, AUTH_ANON_KEY gone.
    setOnly({ AUTH_URL: GOTRUE });
    const t = targetsForToken('opaque');
    expect(t.map((x) => x.label)).toEqual(['primary']);
    expect(t[0].hostname).toBe(new URL(GOTRUE).hostname);
  });

  it('still refuses to run with no address', () => {
    // Dropping the key requirement must not weaken the real guard.
    setOnly({ AUTH_ANON_KEY: 'anon' });
    expect(() => targetsForToken('x')).toThrow(/AUTH_URL/);
  });

  it('keeps carrying a key to a legacy issuer, which does enforce it', () => {
    setOnly({ AUTH_URL: GOTRUE, AUTH_ANON_KEY: 'anon', LEGACY_AUTH_URL: SUPABASE });
    const legacy = targetsForToken('opaque').find((t) => t.label === 'legacy');
    expect(legacy.key).toBe('anon');
  });
});

describe('apiKeyHeader', () => {
  const { apiKeyHeader, authConfig } = require('../authConfig');

  it('omits the header entirely when there is no key', () => {
    // NOT `{ apikey: undefined }` — spread into a headers object that puts the
    // literal string "undefined" on the wire.
    expect(apiKeyHeader(undefined)).toEqual({});
    expect(apiKeyHeader('')).toEqual({});
    expect(Object.keys({ Authorization: 'b', ...apiKeyHeader(null) })).toEqual(['Authorization']);
  });

  it('sends it when there is one', () => {
    expect(apiKeyHeader('k')).toEqual({ apikey: 'k' });
  });

  it('authConfig needs a URL and tolerates a missing key', () => {
    delete process.env.AUTH_ANON_KEY;
    delete process.env.SUPABASE_ANON_KEY;
    process.env.AUTH_URL = 'https://api.example.com';
    expect(authConfig()).toEqual({ url: 'https://api.example.com', anonKey: undefined });
    delete process.env.AUTH_URL;
    delete process.env.SUPABASE_URL;
    expect(() => authConfig()).toThrow(/AUTH_URL/);
  });
});
