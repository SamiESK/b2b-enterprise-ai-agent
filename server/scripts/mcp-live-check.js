#!/usr/bin/env node
'use strict';

/**
 * mcp-live-check.js — sign in to a real MCP server the way QuickMind does, then
 * look around, through the same code the API runs (integrations/mcpClient.js:
 * the MCP SDK's OAuth with self-registration and PKCE, QuickMind's User-Agent,
 * the SSRF guard). No database, no server, nothing written to disk.
 *
 *   node server/scripts/mcp-live-check.js https://compass.ewpdc.com/api/mcp \
 *     [--call describe] [--call 'count {"status":"open"}'] [--refresh] [--port 43110] [--no-open]
 *
 * It was written for Compass (ADR 0040), the first organization data source an
 * enterprise customer asked for, which the cloud sessions that built the
 * feature could not reach. Run it from any machine that can:
 *
 *   1. discovery    the server's protected-resource and authorization metadata
 *   2. register     as a client of its own, with a loopback redirect
 *                   (http://127.0.0.1:43110/oauth-callback, the desktop's port)
 *   3. sign in      the sign-in address opens in the browser (and is printed);
 *                   a person signs in there with an account on that server.
 *                   The password goes to the server's own page, never here.
 *   4. tokens       the code comes back to the loopback and is traded
 *   5. tools        listed, each with whether the server marks it read-only
 *   6. calls        each --call, in order (describe by default when the server
 *                   has one: Compass asks for it first); the first 1,500
 *                   characters of each answer are printed
 *   7. --refresh    the refresh token is traded for a new access token and
 *                   the tools are listed again on it, as the organization's
 *                   renewal does every hour
 *
 * Tokens stay in memory and are never printed. Exit code 1 if a step failed.
 */

const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const DEFAULT_PORT = 43110;
const PREVIEW = 1500;
const SIGN_IN_WAIT_MS = 5 * 60 * 1000;

function parseArgs(argv) {
  const out = { url: null, calls: [], refresh: false, port: DEFAULT_PORT, open: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--call') out.calls.push(String(argv[++i] || ''));
    else if (a === '--refresh') out.refresh = true;
    else if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--no-open') out.open = false;
    else if (!out.url && /^https?:\/\//i.test(a)) out.url = a;
  }
  return out;
}

/** 'count {"status":"open"}' → { name: 'count', args: { status: 'open' } } */
function parseCall(s) {
  const t = String(s || '').trim();
  const sp = t.search(/\s/);
  const name = sp < 0 ? t : t.slice(0, sp);
  const raw = sp < 0 ? '' : t.slice(sp + 1).trim();
  if (!name) throw new Error('a --call needs a tool name');
  let args = {};
  if (raw) {
    try { args = JSON.parse(raw); } catch { throw new Error(`the arguments for ${name} are not JSON: ${raw}`); }
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error(`the arguments for ${name} must be a JSON object`);
  }
  return { name, args };
}

/** The SDK's OAuthClientProvider, in memory: nothing outlives the run. */
class MemoryProvider {
  constructor(redirectUri) {
    this._redirect = redirectUri;
    this._state = crypto.randomBytes(16).toString('hex');
    this._client = null;
    this._tokens = null;
    this._verifier = null;
    this._discovery = null;
    this.authorizeUrl = null;
  }
  get redirectUrl() { return this._redirect; }
  get clientMetadata() {
    return {
      client_name: 'QuickMind live check',
      redirect_uris: [this._redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  state() { return this._state; }
  clientInformation() { return this._client || undefined; }
  saveClientInformation(c) { this._client = c; }
  tokens() { return this._tokens || undefined; }
  saveTokens(t) { this._tokens = t; }
  redirectToAuthorization(url) { this.authorizeUrl = url; }
  saveCodeVerifier(v) { this._verifier = v; }
  codeVerifier() { if (!this._verifier) throw new Error('no code verifier'); return this._verifier; }
  saveDiscoveryState(s) { this._discovery = s; }
  discoveryState() { return this._discovery || undefined; }
  invalidateCredentials(scope) {
    if (scope === 'all' || scope === 'tokens') this._tokens = null;
    if (scope === 'all' || scope === 'client') this._client = null;
    if (scope === 'all' || scope === 'verifier') this._verifier = null;
  }
}

/** The loopback the browser comes back to, with the code. */
function listen(port, expectState) {
  let settle;
  const code = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname !== '/oauth-callback') { res.writeHead(404); res.end(); return; }
    const page = (title, line) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px system-ui;padding:40px"><h1 style="font-size:20px">${title}</h1><p>${line}</p></body>`;
    if (u.searchParams.get('error')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Sign-in refused', 'The server said no. The terminal has the reason.'));
      settle.reject(new Error(`the server refused the sign-in: ${u.searchParams.get('error')} ${u.searchParams.get('error_description') || ''}`.trim()));
      return;
    }
    if (u.searchParams.get('state') !== expectState()) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('Not this sign-in', 'This answer was for another sign-in; it was ignored.'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page('Signed in', 'You can close this tab and go back to the terminal.'));
    settle.resolve(u.searchParams.get('code'));
  });
  return new Promise((resolve, reject) => {
    server.once('error', (e) => reject(e.code === 'EADDRINUSE'
      ? new Error(`port ${port} is in use (is a sign-in open in the app?): close it, or pass --port`)
      : e));
    server.listen(port, '127.0.0.1', () => {
      resolve({
        redirectUri: `http://127.0.0.1:${server.address().port}/oauth-callback`,
        code,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function openInBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); } catch { /* the address is printed */ }
}

function answerText(result) {
  const parts = (result && Array.isArray(result.content) ? result.content : [])
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text);
  if (!parts.length && result && result.structuredContent) return JSON.stringify(result.structuredContent);
  return parts.join('\n');
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: nothing after ${Math.round(ms / 1000)} s`)), ms).unref())]);

/**
 * The whole check. Returns { ok, steps }. `openBrowser` and `log` are here for
 * the test (mcp-live-check.test.js), which runs it against a Compass stand-in.
 */
async function run({ url, calls = [], refresh = false, port = DEFAULT_PORT, openBrowser = openInBrowser, log = console.log, signInWaitMs = SIGN_IN_WAIT_MS } = {}) {
  const mcp = require('../integrations/mcpClient');
  const steps = [];
  const step = (name, ok, detail = '') => {
    steps.push({ name, ok: !!ok });
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
    return !!ok;
  };
  const done = () => ({ ok: steps.length > 0 && steps.every((s) => s.ok), steps });
  if (!url) { step('a server address', false, 'give the MCP URL, e.g. https://compass.example.com/api/mcp'); return done(); }

  let provider = null;
  const catcher = await listen(port, () => (provider ? provider.state() : null));
  provider = new MemoryProvider(catcher.redirectUri);
  let session = null;
  try {
    // 1–3. Discovery, registration, the sign-in address.
    let first;
    try {
      first = await mcp.authorize(provider, { serverUrl: url });
    } catch (e) {
      step('discovery and registration', false, e.message);
      return done();
    }
    const d = provider._discovery || {};
    step('discovery', true, [
      d.authorizationServerUrl ? `sign-in at ${new URL(d.authorizationServerUrl).host}` : null,
      d.resourceMetadata && d.resourceMetadata.scopes_supported ? `scopes ${d.resourceMetadata.scopes_supported.join(' ')}` : null,
    ].filter(Boolean).join(', '));
    step('registered as a client of its own', !!(provider._client && provider._client.client_id), `redirect ${catcher.redirectUri}`);
    if (first !== 'AUTHORIZED') {
      if (!provider.authorizeUrl) { step('a sign-in address', false, `the server gave none (${first})`); return done(); }
      const a = provider.authorizeUrl;
      const q = a.searchParams;
      step('a sign-in address, with PKCE', q.get('code_challenge_method') === 'S256' && !!q.get('code_challenge'),
        [`scope ${q.get('scope') || '(none)'}`, q.get('resource') ? `resource ${q.get('resource')}` : 'no resource'].join(', '));
      log(`\nSign in here (it opens in your browser):\n  ${a.toString()}\n`);
      await openBrowser(a.toString());
      let code;
      try { code = await withTimeout(catcher.code, signInWaitMs, 'sign-in'); } catch (e) { step('signed in', false, e.message); return done(); }
      try {
        const r = await mcp.authorize(provider, { serverUrl: url, authorizationCode: code });
        const t = provider._tokens || {};
        step('signed in, tokens received', r === 'AUTHORIZED' && !!t.access_token,
          [t.expires_in ? `access token for ${Math.round(t.expires_in / 60)} min` : 'no expiry given', t.refresh_token ? 'with a refresh token' : 'NO refresh token'].join(', '));
      } catch (e) {
        step('signed in, tokens received', false, e.message);
        return done();
      }
    } else {
      step('signed in', true, 'the server asked for no sign-in');
    }

    // 5. Tools.
    let tools = [];
    try {
      session = await mcp.openSession(provider, url);
      const r = await session.client.listTools();
      tools = Array.isArray(r && r.tools) ? r.tools : [];
      step('tools listed', tools.length > 0, `${tools.length} tool${tools.length === 1 ? '' : 's'}`);
      for (const t of tools) {
        const ro = t.annotations && t.annotations.readOnlyHint === true;
        log(`      ${t.name}${ro ? '  [read-only: on from the start]' : '  [not marked read-only: off until an admin turns it on]'}  ${String(t.description || '').split('\n')[0].slice(0, 100)}`);
      }
    } catch (e) {
      step('tools listed', false, e.message);
      return done();
    }

    // 6. Calls.
    const wanted = calls.length ? calls : (tools.some((t) => t.name === 'describe') ? ['describe'] : []);
    for (const c of wanted) {
      let call;
      try { call = parseCall(c); } catch (e) { step(`call ${c}`, false, e.message); continue; }
      try {
        const r = await session.client.callTool({ name: call.name, arguments: call.args });
        const text = answerText(r);
        step(`call ${call.name}`, !r.isError && text.length > 0, `${text.length} characters${r.isError ? ', marked as an error' : ''}`);
        log(text.slice(0, PREVIEW).split('\n').map((l) => `      │ ${l}`).join('\n') + (text.length > PREVIEW ? `\n      │ … (${text.length - PREVIEW} more)` : ''));
      } catch (e) {
        step(`call ${call.name}`, false, e.message);
      }
    }

    // 7. Renewal.
    if (refresh) {
      const before = provider._tokens || {};
      if (!before.refresh_token) {
        step('renewed with the refresh token', false, 'the server gave no refresh token');
      } else {
        try {
          const next = await mcp.refreshWith({ discovery: provider._discovery, clientInformation: provider._client, refreshToken: before.refresh_token });
          provider.saveTokens(next);
          try { await session.transport.close(); } catch { /* a new one below */ }
          session = await mcp.openSession(provider, url);
          const r = await session.client.listTools();
          step('renewed with the refresh token, and the new token works', !!next.access_token && next.access_token !== before.access_token && Array.isArray(r.tools),
            next.refresh_token && next.refresh_token !== before.refresh_token ? 'the refresh token rotated' : 'the same refresh token kept');
        } catch (e) {
          step('renewed with the refresh token', false, e.message);
        }
      }
    }
    return done();
  } finally {
    try { if (session) await session.transport.close(); } catch { /* done anyway */ }
    await catcher.close();
  }
}

if (require.main === module) {
  const o = parseArgs(process.argv.slice(2));
  run({ url: o.url, calls: o.calls, refresh: o.refresh, port: o.port, openBrowser: o.open ? openInBrowser : () => {} })
    .then((r) => {
      const failed = r.steps.filter((s) => !s.ok).length;
      console.log(failed ? `\n${failed} step(s) failed.` : '\nAll steps passed.');
      process.exit(failed ? 1 : 0);
    })
    .catch((e) => { console.error(`FAIL  ${e.message}`); process.exit(1); });
}

module.exports = { run, parseArgs, parseCall, MemoryProvider };
