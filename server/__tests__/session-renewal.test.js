/**
 * Keeping the session alive (apiClient.js, "Keeping the session alive").
 *
 * Field report, 2026-10-27: the strip answered a question with "Invalid or
 * expired token" — an hour into a session, the command stream sent the
 * expired token and showed the API's 401 as the answer. request() renewed on
 * a 401; the stream never did. And four separate code paths renewed on their
 * own with the same refresh token, which GoTrue rotates on every use.
 *
 * Here the real client talks to a stand-in API on localhost that behaves like
 * ours: it accepts only live access tokens, and its /api/auth/refresh rotates
 * the refresh token STRICTLY (a spent one is refused, as GoTrue does outside
 * its reuse window) — so any second renewal with the same token fails a test.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
let serial = 0;
/** A JWT-shaped token expiring `inSec` from now (negative: already expired). */
const jwt = (inSec) => `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + inSec, n: ++serial })}.sig`;

// ── The stand-in API ───────────────────────────────────────────────────────
const api = {
  live: new Set(),          // access tokens the API accepts
  refresh: null,            // the one refresh token that may be used now
  mode: 'ok',               // /api/auth/refresh: ok | refuse | down
  mfa: false,               // /api/ai/command answers 401 mfa_required
  dropNextWrite: false,     // the next POST /api/thing loses its connection
  calls: { refresh: 0, thing: 0, command: 0 },
  seen: [],                 // bearer tokens seen by /api/thing and /api/ai/command
  writes: [],               // bodies accepted by POST /api/thing
};

function resetApi() {
  api.live = new Set();
  api.refresh = null;
  api.mode = 'ok';
  api.mfa = false;
  api.dropNextWrite = false;
  api.calls = { refresh: 0, thing: 0, command: 0 };
  api.seen = [];
  api.writes = [];
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

let server;
let port;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      if (req.url === '/api/auth/refresh') {
        api.calls.refresh++;
        if (api.mode === 'down') return json(res, 503, { error: 'Token refresh failed (503): upstream unavailable' });
        if (api.mode === 'refuse' || !body || body.refresh_token !== api.refresh) {
          return json(res, 401, { error: 'Token refresh failed (400): Invalid Refresh Token: Already Used' });
        }
        const access = jwt(3600);
        api.live.add(access);
        api.refresh = `rt-${++serial}`;
        return setTimeout(() => json(res, 200, { access_token: access, id_token: access, refresh_token: api.refresh }), 20);
      }
      const token = bearer(req);
      if (req.url === '/api/thing') {
        if (req.method === 'POST' && api.dropNextWrite) { api.dropNextWrite = false; req.socket.destroy(); return; }
        api.calls.thing++;
        api.seen.push(token);
        if (!api.live.has(token)) return json(res, 401, { error: 'Invalid or expired token' });
        if (req.method === 'POST') api.writes.push(body);
        return json(res, 200, { ok: true });
      }
      if (req.url === '/api/ai/command') {
        api.calls.command++;
        api.seen.push(token);
        if (api.mfa) return json(res, 401, { error: 'Two-step verification required', code: 'mfa_required' });
        if (!api.live.has(token)) return json(res, 401, { error: 'Invalid or expired token' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'chunk', text: 'hello' })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
        return;
      }
      json(res, 404, { error: 'not found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
afterAll(() => new Promise((r) => server.close(r)));

/** A fresh client (module state is per process), pointed at the stand-in. */
function client() {
  process.env.API_BASE_URL = `http://127.0.0.1:${port}`;
  const p = require.resolve('../apiClient.js');
  delete require.cache[p];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  return require(p);
}

/** Signed in with an access token in the given state and a usable refresh token. */
function signedIn(c, { expired = false, rejected = false } = {}) {
  const access = jwt(expired ? -30 : 3600);
  if (!expired && !rejected) api.live.add(access);
  api.refresh = `rt-${++serial}`;
  c.setAuthToken(access);
  c.setRefreshToken(api.refresh);
  return access;
}

async function collect(stream) {
  const out = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

beforeEach(() => { resetApi(); vi.restoreAllMocks(); });

describe('request(): an hour in, the user never sees the hour', () => {
  it('a token that has run out is renewed BEFORE the request goes, and the new pair is persisted', async () => {
    const c = client();
    const saved = vi.fn();
    c.setOnTokenRefreshed(saved);
    const old = signedIn(c, { expired: true });
    expect(await c.request('GET', '/api/thing')).toEqual({ ok: true });
    expect(api.calls.refresh).toBe(1);
    expect(api.calls.thing).toBe(1);                 // no 401 round trip first
    expect(api.seen[0]).not.toBe(old);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalledWith(c.getAuthToken(), api.refresh);
    expect(c.getRefreshToken()).toBe(api.refresh);    // the rotated one, kept
  });

  it('a 401 for a token that looked fine renews and retries once', async () => {
    const c = client();
    signedIn(c, { rejected: true });
    expect(await c.request('GET', '/api/thing')).toEqual({ ok: true });
    expect(api.calls.refresh).toBe(1);
    expect(api.calls.thing).toBe(2);
  });

  it('callers arriving together share ONE renewal (a second would spend the refresh token twice)', async () => {
    const c = client();
    signedIn(c, { expired: true });
    const all = await Promise.all(Array.from({ length: 6 }, () => c.request('GET', '/api/thing')));
    expect(all).toEqual(Array(6).fill({ ok: true }));
    expect(api.calls.refresh).toBe(1);
  });

  it('401s that arrive together, after the token was revoked, also share one renewal', async () => {
    const c = client();
    signedIn(c, { rejected: true });
    const all = await Promise.all(Array.from({ length: 5 }, () => c.request('GET', '/api/thing')));
    expect(all).toEqual(Array(5).fill({ ok: true }));
    expect(api.calls.refresh).toBe(1);
  });
});

describe('the command stream (the strip, the overlay, the pill)', () => {
  it('renews an expired token before asking: the question goes out once', async () => {
    const c = client();
    signedIn(c, { expired: true });
    const evs = await collect(c.streamAICommand({ command: 'what is this about?' }));
    expect(evs.filter((e) => e.type === 'stream_req')).toHaveLength(1);
    expect(evs.filter((e) => e.type !== 'stream_req')).toEqual([{ type: 'chunk', text: 'hello' }, { type: 'done' }]);
    expect(api.calls.command).toBe(1);
    expect(api.calls.refresh).toBe(1);
  });

  it('a 401 before the answer begins renews, asks again, and hands over the NEW request for cancelling', async () => {
    const c = client();
    signedIn(c, { rejected: true });
    const evs = await collect(c.streamAICommand({ command: 'what is this about?' }));
    const reqs = evs.filter((e) => e.type === 'stream_req').map((e) => e.req);
    expect(reqs).toHaveLength(2);
    expect(reqs[1]).not.toBe(reqs[0]);
    // The 401 is never shown: the answer is the second attempt's, and only it.
    expect(evs.filter((e) => e.type !== 'stream_req')).toEqual([{ type: 'chunk', text: 'hello' }, { type: 'done' }]);
    expect(api.calls.command).toBe(2);
    expect(api.calls.refresh).toBe(1);
  });

  it('two-step verification is not renewed past: the screen is asked for, no renewal', async () => {
    const c = client();
    const onMfa = vi.fn();
    c.setOnMfaRequired(onMfa);
    signedIn(c);
    api.mfa = true;
    const evs = await collect(c.streamAICommand({ command: 'x' }));
    expect(onMfa).toHaveBeenCalledTimes(1);
    expect(api.calls.refresh).toBe(0);
    expect(evs.find((e) => e.type === 'error')).toMatchObject({ code: 'mfa_required', status: 401 });
  });
});

describe('only the auth server REFUSING the refresh token ends a session', () => {
  it('refused: a plain "sign in again", once — the same dead token is not offered again', async () => {
    const c = client();
    signedIn(c, { expired: true });
    api.mode = 'refuse';
    const err = await c.request('GET', '/api/thing').catch((e) => e);
    expect(err).toBeInstanceOf(c.AuthExpiredError);
    expect(err.message).toMatch(/session has ended\. Sign in again/);
    const evs = await collect(c.streamAICommand({ command: 'x' }));
    expect(evs.find((e) => e.type === 'error')).toMatchObject({ code: 'auth_expired', status: 401 });
    expect(evs.find((e) => e.type === 'error').message).toMatch(/Sign in again/);
    // One refusal heard; every later ask in the next minute is answered locally.
    expect(api.calls.refresh).toBe(1);
    // Signing in again brings a new refresh token, which is tried at once.
    api.mode = 'ok';
    signedIn(c, { expired: true });
    expect(await c.request('GET', '/api/thing')).toEqual({ ok: true });
  });

  it('unreachable (503): the session is KEPT, the message says connection, and the next request renews', async () => {
    const c = client();
    const access = signedIn(c, { rejected: true });
    const rt = api.refresh;
    api.mode = 'down';
    const err = await c.request('GET', '/api/thing').catch((e) => e);
    expect(err).not.toBeInstanceOf(c.AuthExpiredError);
    expect(err.statusCode).toBe(503);
    expect(c.getAuthToken()).toBe(access);
    expect(c.getRefreshToken()).toBe(rt);
    const evs = await collect(c.streamAICommand({ command: 'x' }));
    const e = evs.find((x) => x.type === 'error');
    expect(e.code).toBe(null);
    expect(e.message).toMatch(/Couldn't reach QuickMind/);
    expect(e.message).not.toMatch(/Sign in again/);
    api.mode = 'ok';
    expect(await c.request('GET', '/api/thing')).toEqual({ ok: true });
  });
});

describe('a write made offline and replayed later', () => {
  it('is replayed with a renewed token, not dropped as a 401', async () => {
    const c = client();
    signedIn(c);
    api.dropNextWrite = true;
    expect(await c.request('POST', '/api/thing', { note: 'written offline' })).toEqual({});   // queued
    expect(c.getQueueLength()).toBe(1);
    // …and by the time the network is back, the hour has passed.
    c.setAuthToken(jwt(-30));
    await c.flushQueue();
    expect(c.getQueueLength()).toBe(0);
    expect(api.writes).toEqual([{ note: 'written offline' }]);
    expect(api.calls.refresh).toBe(1);
  });
});

describe('one renewal for the whole app (source)', () => {
  const auth = read('desktop/ipc/auth.js');

  it('desktop/ipc/auth.js renews only through apiClient', () => {
    expect(auth).not.toMatch(/refreshAccessToken\(/);
    expect(auth).toMatch(/return freshAccessToken\(60000\);/);
    // The integration / MCP / delete-account calls ride apiClient's request.
    expect(auth).toMatch(/return apiRequest\(method, pathname, body, \{ noQueue: true, timeoutMs: 15000 \}\);/);
    expect(auth).not.toMatch(/function _rawApiRequest/);
    // Rename and change-password start from a current token.
    const rename = auth.slice(auth.indexOf('ipcMain.handle("auth:update-profile"'), auth.indexOf('ipcMain.handle("auth:pick-avatar"'));
    expect(rename).toMatch(/let token = await _freshAccessToken\(\);/);
    expect(rename).toMatch(/if \(getAuthToken\(\) === token\) await refreshSession\(\);/);
    const pw = auth.slice(auth.indexOf('ipcMain.handle("auth:change-password"'), auth.indexOf('ipcMain.handle("auth:delete-account"'));
    expect(pw).toMatch(/const token = await _freshAccessToken\(\);/);
    expect(pw).not.toMatch(/secureGet\(store, 'authToken'\)/);
  });

  it('the API says 503, not 401, when the auth server did not answer', () => {
    const route = read('server/routes/authRoutes.js');
    const refresh = route.slice(route.indexOf("router.post('/refresh'"), route.indexOf("router.put('/profile'"));
    expect(refresh).toMatch(/const expected = err\.status === 400 \|\| err\.status === 401;/);
    expect(refresh).toMatch(/res\.status\(expected \? 401 : 503\)/);
  });
});
