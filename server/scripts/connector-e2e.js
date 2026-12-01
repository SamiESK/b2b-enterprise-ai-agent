'use strict';
/**
 * End-to-end check of the hosted Claude connector (ADR 0015): the whole flow a
 * Claude custom connector runs — 401 → RFC 9728/8414 discovery → DCR → sign-in
 * page → password / 2FA → consent → PKCE code exchange → /mcp tools → refresh
 * rotation, reuse detection, revoke — against the real routes and a REAL
 * Postgres. Stubbed: GoTrue (auth.js), the plan lookup, memory retrieval and
 * the rate limiter.
 *
 * Needs a scratch database (the migrations run into it). pgvector is optional:
 * the statements that need it are skipped, and nothing here uses them.
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres PGDATABASE=postgres node server/scripts/connector-e2e.js
 * NEVER point it at a real database — it writes and truncates.
 */
const path = require('path'), fs = require('fs'), crypto = require('crypto'), http = require('http');
const SRV = path.resolve(__dirname, '..');
const { Pool } = require(SRV + '/../node_modules/pg');
const pool = new Pool({ host: process.env.PGHOST || '/tmp', port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER || 'postgres', database: process.env.PGDATABASE || 'postgres' });
if (/rds\.amazonaws|tryquickmind/.test(String(process.env.PGHOST))) { console.error('refusing to run against a real database'); process.exit(1); }
process.env.INTEGRATION_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
const stub = (rel, exp) => { const id = require.resolve(path.join(SRV, rel)); require.cache[id] = { id, filename: id, loaded: true, exports: exp }; };
let PLAN = 'pro', MFA = false;
const USER = { id: '6f1d7a8e-1111-4222-8333-944455556666', email: 'sam@example.com', user_metadata: { full_name: 'Sam' } };
stub('db.js', { pool });
stub('planGate.js', { getUserPlan: async () => PLAN });
stub('rateLimit.js', { hit: async () => ({ ok: true }) });
stub('memory.js', { retrieveRelevantMemories: async () => ['(noted today) Prefers Friday deploys', '[SOURCE_EXCERPT] Dana said ship it'] });
const aal = (a) => 'x.' + Buffer.from(JSON.stringify({ aal: a })).toString('base64url') + '.y';
stub('auth.js', {
  loginWithEmail: async (e, p) => { if (p !== 'pw') throw new Error('bad'); return { access_token: aal('aal1') }; },
  getAuthUser: async (t) => ({ ...USER, factors: MFA ? [{ id: 'f1', status: 'verified', factor_type: 'totp' }] : [] }),
  challengeFactor: async () => ({ id: 'ch1' }),
  verifyFactor: async (t, f, c, code) => { if (code !== '123456') throw new Error('bad code'); return { access_token: aal('aal2') }; },
  exchangeCode: async () => { throw new Error('not used'); },
});
stub('conversationSync.js', { upsertUser: async (sub, email) => {
  const { rows } = await pool.query(`INSERT INTO users (supabase_id, email) VALUES ($1,$2) ON CONFLICT (supabase_id) DO UPDATE SET email=EXCLUDED.email RETURNING id`, [sub, email]);
  return rows[0].id; } });

(async () => {
  // migrations, one statement at a time (pgvector is not installed here)
  const src = fs.readFileSync(SRV + '/migrations.js', 'utf8').replace('module.exports = {', 'module.exports = { STATEMENTS,');
  const tmp = SRV + '/.migrations-e2e.js'; fs.writeFileSync(tmp, src);
  const { STATEMENTS } = require(tmp); fs.unlinkSync(tmp);
  let failed = 0;
  for (const s of STATEMENTS) { try { await pool.query(s); } catch (e) { failed++; if (/connector_/.test(s)) console.log('CONNECTOR MIGRATION FAILED:', e.message); } }
  console.log(`migrations: ${STATEMENTS.length - failed} ok, ${failed} skipped (vector-dependent)`);

  const express = require(SRV + '/../node_modules/express');
  const app = express();
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const BASE = `http://127.0.0.1:${server.address().port}`;
  process.env.API_BASE_URL = BASE;
  app.use(require(SRV + '/routes/connectorAuth').router);
  app.use(require(SRV + '/routes/connectorMcp').router);

  const uid = (await pool.query(`INSERT INTO users (supabase_id, email) VALUES ($1,$2) ON CONFLICT (supabase_id) DO UPDATE SET email=EXCLUDED.email RETURNING id`, [USER.id, USER.email])).rows[0].id;
  await pool.query(`INSERT INTO meetings (user_id, started_at, ended_at, duration_seconds, app_context, transcript_json, summary, key_decisions, speaker_names)
    VALUES ($1, NOW() - interval '1 day', NOW() - interval '1 day' + interval '30 min', 1800, 'Zoom', '[{"start":5,"speaker":"Speaker 0","text":"ship it"}]', 'We agreed to ship v2 Friday. More.', '["Ship Friday"]', '{"Speaker 0":"Dana"}')`, [uid]);
  await pool.query(`INSERT INTO notes (user_id, title, body) VALUES ($1, 'Roadmap', 'Q4: launch connector')`, [uid]);

  const req = async (method, p, { body, form, headers = {} } = {}) => {
    const h = { ...headers }; let data;
    if (form) { data = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
    else if (body !== undefined) { data = JSON.stringify(body); h['content-type'] = 'application/json'; }
    const r = await fetch(BASE + p, { method, headers: h, body: data, redirect: 'manual' });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const ok = (cond, label) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) process.exitCode = 1; };

  // 1. Claude calls /mcp cold → 401 pointing at the resource metadata
  let r = await req('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  ok(r.status === 401 && /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/.test(r.headers.get('www-authenticate')), '401 + WWW-Authenticate resource_metadata');
  r = await req('GET', '/.well-known/oauth-protected-resource/mcp');
  ok(r.json.resource === BASE + '/mcp' && r.json.authorization_servers[0] === BASE, 'protected resource metadata');
  r = await req('GET', '/.well-known/oauth-authorization-server');
  ok(r.json.code_challenge_methods_supported[0] === 'S256' && r.json.registration_endpoint === BASE + '/connector/register', 'AS metadata');

  // 2. DCR — Claude's callback accepted, a stranger's refused
  r = await req('POST', '/connector/register', { body: { client_name: 'Claude', redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' } });
  ok(r.status === 400 && r.json.error === 'invalid_redirect_uri', 'DCR refuses a foreign redirect');
  r = await req('POST', '/connector/register', { body: { client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] } });
  ok(r.status === 201 && /^qmcl_/.test(r.json.client_id), 'DCR registers Claude');
  const clientId = r.json.client_id;

  // 3. authorize → sign-in page
  const verifier = crypto.randomBytes(40).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', state: 'st8', scope: 'quickmind.read' });
  r = await req('GET', '/connector/authorize?' + q);
  ok(r.status === 200 && /Content-Security-Policy/i.test([...r.headers.keys()].join(' ')) || r.headers.get('content-security-policy'), 'sign-in page served with CSP');
  const state = JSON.parse(r.text.match(/<script type="application\/json" id="qm-state">([\s\S]*?)<\/script>/)[1]);
  ok(state.step === 'signin' && state.client === 'Claude', 'page starts at sign-in, names the app');
  r = await req('GET', '/connector/authorize?' + new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: 'https://evil.example/cb' }));
  ok(r.status === 400 && !r.headers.get('location'), 'unregistered redirect → error page, never a redirect');
  r = await req('GET', '/connector/authorize?' + new URLSearchParams({ ...Object.fromEntries(q), code_challenge_method: 'plain' }));
  ok(r.status === 302 && /error=invalid_request/.test(r.headers.get('location')), 'no S256 → error back to the client');

  // 4. password → consent → code
  r = await req('POST', '/connector/authorize/password', { body: { req: state.req, email: USER.email, password: 'nope' } });
  ok(r.status === 401, 'wrong password refused');
  r = await req('POST', '/connector/authorize/password', { body: { req: state.req, email: USER.email, password: 'pw' } });
  ok(r.json.step === 'consent' && r.json.session, 'password → consent');
  const tampered = state.req.slice(0, -2) + (state.req.endsWith('A') ? 'BB' : 'AA');
  let r2 = await req('POST', '/connector/authorize/consent', { body: { req: tampered, session: r.json.session, approve: true, categories: ['meetings'] } });
  ok(r2.status === 400, 'a tampered request is refused');
  r = await req('POST', '/connector/authorize/consent', { body: { req: state.req, session: r.json.session, approve: true, categories: ['meetings', 'notes', 'bogus'] } });
  const loc = new URL(r.json.redirect);
  ok(loc.origin + loc.pathname === 'https://claude.ai/api/mcp/auth_callback' && loc.searchParams.get('state') === 'st8' && /^qmcc_/.test(loc.searchParams.get('code')), 'consent → redirect with code + state');
  const code = loc.searchParams.get('code');

  // 5. token
  r = await req('POST', '/connector/token', { form: { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: 'x'.repeat(50) } });
  ok(r.status === 400 && r.json.error === 'invalid_grant', 'wrong PKCE verifier refused');
  r = await req('POST', '/connector/token', { form: { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: verifier } });
  ok(r.status === 400, 'a code burnt by a failed attempt cannot be retried (single use)');
  // fresh code for the happy path
  const st2 = JSON.parse((await req('GET', '/connector/authorize?' + q)).text.match(/id="qm-state">([\s\S]*?)<\/script>/)[1]);
  const sess2 = (await req('POST', '/connector/authorize/password', { body: { req: st2.req, email: USER.email, password: 'pw' } })).json.session;
  const code2 = new URL((await req('POST', '/connector/authorize/consent', { body: { req: st2.req, session: sess2, approve: true, categories: ['meetings', 'notes'] } })).json.redirect).searchParams.get('code');
  r = await req('POST', '/connector/token', { form: { grant_type: 'authorization_code', code: code2, client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: verifier } });
  ok(r.status === 200 && /^qmca_/.test(r.json.access_token) && /^qmcr_/.test(r.json.refresh_token) && r.headers.get('cache-control') === 'no-store', 'code → access + refresh tokens (no-store)');
  let { access_token: at, refresh_token: rt } = r.json;

  // 6. MCP with the token
  const mcp = (body, tok = at) => req('POST', '/mcp', { body, headers: { authorization: 'Bearer ' + tok } });
  r = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  ok(r.json.result.serverInfo.title === 'QuickMind' && r.json.result.serverInfo.icons.length === 2, 'initialize (with icon)');
  r = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
  ok(r.status === 202, 'notification → 202');
  r = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  ok(JSON.stringify(r.json.result.tools.map((t) => t.name)) === '["list_meetings","get_meeting","list_notes","get_note"]', 'tools/list shows only the shared categories');
  r = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_meetings', arguments: {} } });
  const mt = r.json.result.content[0].text; ok(/We agreed to ship v2 Friday/.test(mt) && /Dana/.test(mt), 'list_meetings returns the real meeting');
  const mid = mt.match(/id: `([0-9a-f-]{36})`/)[1];
  r = await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_meeting', arguments: { id: mid, include_transcript: true } } });
  ok(/## Decisions\n- Ship Friday/.test(r.json.result.content[0].text) && /Dana: ship it/.test(r.json.result.content[0].text), 'get_meeting returns notes + transcript');
  r = await mcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search_memory', arguments: { query: 'deploys' } } });
  ok(r.json.result.isError === true && /did not share Memory/.test(r.json.result.content[0].text), 'an unshared category is refused');
  r = await mcp({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_notes', arguments: { query: 'connector' } } });
  ok(/Roadmap/.test(r.json.result.content[0].text), 'list_notes search works');
  PLAN = 'free';
  r = await mcp({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_notes', arguments: {} } });
  ok(r.json.result.isError === true && /Pro or Max/.test(r.json.result.content[0].text), 'a lapsed plan stops the tools at once');
  r = await req('POST', '/connector/token', { form: { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId } });
  ok(r.status === 400, 'and refresh is refused on Free');
  PLAN = 'pro';
  r = await mcp({ jsonrpc: '2.0', id: 8, method: 'tools/list' }, 'qmca_bogus');
  ok(r.status === 401, 'a bogus token → 401');
  r = await req('POST', '/mcp', { body: { jsonrpc: '2.0', id: 9, method: 'ping' }, headers: { authorization: 'Bearer ' + at, origin: 'https://evil.example' } });
  ok(r.status === 403, 'a browser Origin other than Claude’s is refused');

  // 7. refresh rotation + reuse detection
  r = await req('POST', '/connector/token', { form: { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId } });
  ok(r.status === 200 && r.json.refresh_token !== rt, 'refresh rotates');
  const at2 = r.json.access_token;
  r = await req('POST', '/connector/token', { form: { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId } });
  ok(r.status === 400, 'reusing a spent refresh token is refused');
  r = await mcp({ jsonrpc: '2.0', id: 10, method: 'ping' }, at2);
  ok(r.status === 401, '…and it revoked the whole grant (the new access token is dead too)');

  // 8. MFA path + deny path
  MFA = true;
  const st3 = JSON.parse((await req('GET', '/connector/authorize?' + q)).text.match(/id="qm-state">([\s\S]*?)<\/script>/)[1]);
  r = await req('POST', '/connector/authorize/password', { body: { req: st3.req, email: USER.email, password: 'pw' } });
  ok(r.json.step === 'mfa' && r.json.ticket && !r.json.session, 'enrolled account must pass the second step');
  let r3 = await req('POST', '/connector/authorize/mfa', { body: { req: st3.req, ticket: r.json.ticket, code: '000000' } });
  ok(r3.status === 401, 'wrong code refused');
  r3 = await req('POST', '/connector/authorize/mfa', { body: { req: st3.req, ticket: r.json.ticket, code: '123 456' } });
  ok(r3.json.step === 'consent', 'right code → consent');
  r3 = await req('POST', '/connector/authorize/consent', { body: { req: st3.req, session: r3.json.session, approve: false } });
  ok(new URL(r3.json.redirect).searchParams.get('error') === 'access_denied', 'Cancel → access_denied back to Claude');

  // 9. revoke
  MFA = false;
  const st4 = JSON.parse((await req('GET', '/connector/authorize?' + q)).text.match(/id="qm-state">([\s\S]*?)<\/script>/)[1]);
  const s4 = (await req('POST', '/connector/authorize/password', { body: { req: st4.req, email: USER.email, password: 'pw' } })).json.session;
  const c4 = new URL((await req('POST', '/connector/authorize/consent', { body: { req: st4.req, session: s4, approve: true, categories: ['notes'] } })).json.redirect).searchParams.get('code');
  const t4 = (await req('POST', '/connector/token', { form: { grant_type: 'authorization_code', code: c4, client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: verifier } })).json;
  r = await req('POST', '/connector/revoke', { form: { token: t4.refresh_token } });
  ok(r.status === 200 && (await mcp({ jsonrpc: '2.0', id: 11, method: 'ping' }, t4.access_token)).status === 401, 'revoke ends the grant');

  const rows = (await pool.query('SELECT token_hash FROM connector_tokens LIMIT 1')).rows[0];
  ok(/^[0-9a-f]{64}$/.test(rows.token_hash), 'only hashes are stored');
  server.close(); await pool.end();
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(1); });
