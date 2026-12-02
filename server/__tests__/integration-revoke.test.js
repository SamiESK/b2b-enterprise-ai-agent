import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const R = require_(path.resolve(SERVER, 'integrations/revoke.js'));
const ROUTES = readFileSync(path.resolve(SERVER, 'routes/integrations.js'), 'utf8');

const fakeFetch = (status) => {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, opts }); return { ok: status >= 200 && status < 300, status }; };
  fn.calls = calls;
  return fn;
};

describe('revoking at Google', () => {
  it('sends the refresh token (it ends the whole grant) to Google\'s revoke endpoint', async () => {
    const f = fakeFetch(200);
    const r = await R.revokeGrant('google', { accessToken: 'ya29.a', refreshToken: '1//r' }, { fetchImpl: f });
    expect(r).toEqual({ ok: true, status: 200 });
    expect(f.calls[0].url).toBe('https://oauth2.googleapis.com/revoke');
    expect(f.calls[0].opts.method).toBe('POST');
    expect(f.calls[0].opts.body).toBe('token=1%2F%2Fr');
  });

  it('falls back to the access token; an already-dead token counts as revoked', async () => {
    const f = fakeFetch(400);
    expect(await R.revokeGrant('google', { accessToken: 'ya29.a', refreshToken: null }, { fetchImpl: f })).toEqual({ ok: true, status: 400 });
    expect(f.calls[0].opts.body).toBe('token=ya29.a');
  });

  it('never throws, and skips what it cannot revoke', async () => {
    const boom = async () => { throw new Error('network'); };
    expect(await R.revokeGrant('google', { refreshToken: 'x' }, { fetchImpl: boom })).toEqual({ ok: false, status: 'error' });
    expect(await R.revokeGrant('slack', { refreshToken: 'x' }, { fetchImpl: fakeFetch(200) })).toEqual({ ok: false, status: 'skipped' });
    expect(await R.revokeGrant('google', {}, { fetchImpl: fakeFetch(200) })).toEqual({ ok: false, status: 'skipped' });
    expect(R.canRevoke('google')).toBe(true);
    expect(R.canRevoke('hasOwnProperty')).toBe(false);
  });
});

describe('Disconnect', () => {
  const delStart = ROUTES.indexOf("router.delete('/:provider'");
  const delEnd = ROUTES.indexOf("router.post('/google/drive/save'", delStart);
  const del = ROUTES.slice(delStart, delEnd);
  it('finds the Disconnect route', () => {
    expect(delStart).toBeGreaterThan(-1);
    expect(delEnd).toBeGreaterThan(delStart);
  });
  it('reads the token, deletes the row FIRST, then revokes — the disconnect never waits on Google to happen', () => {
    const read = del.indexOf('SELECT access_token, refresh_token FROM user_integrations');
    const drop = del.indexOf('DELETE FROM user_integrations');
    const revoke = del.indexOf('await revokeGrant(provider, tokens)');
    expect(read).toBeGreaterThan(0);
    expect(drop).toBeGreaterThan(read);
    expect(revoke).toBeGreaterThan(drop);
    expect(del).toMatch(/res\.json\(\{ ok: true, revoked \}\)/);
  });
});
