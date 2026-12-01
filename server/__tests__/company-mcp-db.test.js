import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * An organization's data source (ADR 0040) end to end: a REAL Postgres, the
 * REAL MCP SDK and companyMcp.js, against a stand-in that follows the
 * connection sheet of Compass, the first one an enterprise customer asked for
 * (fixtures/fakeCompassMcp.js: discovery, self-registration with a localhost
 * redirect only, PKCE S256, resource and scope required, rotating refresh
 * tokens, a 403 for a default User-Agent).
 *
 * CI has no database, so this runs when QM_TEST_DATABASE_URL names one:
 *
 *   QM_TEST_DATABASE_URL=postgres://qm:qm@127.0.0.1:5432/qmtest npx vitest run __tests__/company-mcp-db.test.js
 *
 * It DROPS AND RECREATES the public schema of that database: never point it at
 * one that matters. The other -db tests do the same; they take turns
 * (fixtures/realDbTurn.js).
 */

const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');

describe.skipIf(!URL_)('an organization\'s MCP server against a real database', () => {
  let pool, C, M, fake, endTurn;
  let company, admin, bob, carol, outsider;
  let seq = 0;
  const saved = {};
  const env = {};
  const sub = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const nextYear = () => new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);

  async function user(email) {
    seq += 1;
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email, name, plan) VALUES ($1, $2, $3, $4) RETURNING id',
      [sub(seq), email, email.split('@')[0], 'enterprise']
    );
    return { id: rows[0].id, email };
  }
  async function member(u, role = 'member') {
    await pool.query('INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, $3)', [company.id, u.id, role]);
  }
  /** The person's browser: approve, and post the code back as the desktop does. */
  async function signIn(started, who) {
    expect(started.authorizeUrl).toBeTruthy();
    const back = await fake.approve(started.authorizeUrl);
    expect(back.state).toBe(started.state);
    expect(['127.0.0.1', 'localhost']).toContain(back.url.hostname);   // the desktop's loopback
    expect(back.url.port).toBe('43110');
    return back;
  }

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);   // the other -db tests rebuild the same schema
    for (const k of ['DATABASE_URL', 'DB_SSL', 'DB_HOST', 'INTEGRATION_ENCRYPTION_KEY']) env[k] = process.env[k];
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    process.env.INTEGRATION_ENCRYPTION_KEY = 'cd'.repeat(32);
    fake = await startFake();
    // The stand-in is on 127.0.0.1, which the SSRF guard rightly refuses.
    const p = require.resolve(path.join(SERVER, 'safeFetch'));
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports: { safeFetch: (u, i) => fetch(u, i), checkUrl: (u) => new URL(u) } };
    for (const m of ['integrations/mcpClient', 'integrations/mcpAuth', 'companyMcp']) delete require.cache[require.resolve(path.join(SERVER, m))];
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { STATEMENTS } = require('../migrations');
    const wanted = (s) => /CREATE TABLE IF NOT EXISTS users \(/.test(s)
      || /ALTER TABLE users ADD COLUMN IF NOT EXISTS plan /.test(s)
      || /\b(companies|company_members|company_invites|company_mcp_servers|company_mcp_tokens)\b/.test(s);
    for (const s of STATEMENTS.filter(wanted)) await pool.query(s);
    C = require('../companies');
    M = require(path.join(SERVER, 'companyMcp'));
    ({ company } = await C.createCompany({ name: 'MODHS', seats: 10, endsOn: nextYear() }));
    admin = await user('admin@modhs.test'); await member(admin, 'admin');
    bob = await user('bob@modhs.test'); await member(bob);
    carol = await user('carol@modhs.test'); await member(carol);
    outsider = await user('eve@elsewhere.test');
  }, WAIT_MS);

  afterAll(async () => {
    for (const [p, m] of Object.entries(saved)) { if (m) require.cache[p] = m; else delete require.cache[p]; }
    for (const m of ['integrations/mcpClient', 'companyMcp']) delete require.cache[require.resolve(path.join(SERVER, m))];
    if (pool) await pool.end();
    if (endTurn) await endTurn();
    if (fake) await fake.close();
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  async function startFake() {
    const { startFakeCompass } = require('./fixtures/fakeCompassMcp.js');
    return startFakeCompass();
  }

  it('the migrations run twice without change', async () => {
    const { STATEMENTS } = require('../migrations');
    for (const s of STATEMENTS.filter((x) => /company_mcp_/.test(x))) await pool.query(s);
    const { rows } = await pool.query("SELECT relname FROM pg_class WHERE relname IN ('company_mcp_servers','company_mcp_tokens') AND relrowsecurity");
    expect(rows.map((r) => r.relname).sort()).toEqual(['company_mcp_servers', 'company_mcp_tokens']);
  });

  describe('a sign-in that cannot start says why', () => {
    // A tester adding the real Compass, 2026-11-05: "Could not start signing in
    // to that server. Check the address and try again." for the right address.
    // The reason was stored on the row, logged nowhere and shown nowhere.
    it('a firewall answering every request with 403: the admin reads the 403, never its HTML or "check the address"; the row and the log say it too', async () => {
      const { startFakeCompass } = require('./fixtures/fakeCompassMcp.js');
      const wall = await startFakeCompass({ firewall: true });
      const logger = require(path.join(SERVER, 'logger'));
      const warned = [];
      const orig = logger.warn;
      logger.warn = (tag, m) => { warned.push(`${tag} ${m}`); };
      try {
        const err = await M.add(company.id, admin.id, { name: 'Walled', serverUrl: wall.mcpUrl, signIn: 'shared' },
          { redirectUri: 'http://127.0.0.1:43110/oauth-callback', clientName: 'MODHS' }).then(() => null, (e) => e);
        expect(err).toBeTruthy();
        expect(err.status).toBe(502);
        expect(err.message).toMatch(/\b403\b/);
        expect(err.message).toMatch(/firewall/i);
        expect(err.message).not.toMatch(/Check the address|<\/?[a-z!]/i);
        expect(err.message).not.toMatch(/QuickMind/);
        const { rows } = await pool.query('SELECT status, last_error FROM company_mcp_servers WHERE server_url = $1', [wall.mcpUrl]);
        expect(rows[0].status).toBe('error');
        expect(rows[0].last_error).toBe(err.message);
        expect(warned.some((w) => w.startsWith('company-mcp') && w.includes(wall.mcpUrl) && /\b403\b/.test(w))).toBe(true);
      } finally {
        logger.warn = orig;
        await pool.query('DELETE FROM company_mcp_servers WHERE server_url = $1', [wall.mcpUrl]);
        await wall.close();
      }
    });
  });

  describe('"Everyone uses my sign-in": the admin connects once, everyone can ask', () => {
    let id;

    it('an admin adds Compass: one client registered, in the company\'s name, for the loopback only', async () => {
      const started = await M.add(company.id, admin.id,
        { name: 'Compass', serverUrl: fake.mcpUrl, description: 'MODHS facilities: names, cities, status', signIn: 'shared' },
        { redirectUri: 'http://127.0.0.1:43110/oauth-callback', clientName: 'MODHS' });
      id = started.id;
      const reg = fake.state.lastRegistration;
      expect(reg.client_name).toBe('MODHS');   // never QuickMind's name on the company's sign-in page
      expect(reg.redirect_uris).toEqual(['http://127.0.0.1:43110/oauth-callback', 'http://localhost:43110/oauth-callback']);
      const q = new URL(started.authorizeUrl).searchParams;
      expect(q.get('resource')).toBe(fake.mcpUrl);
      expect(q.get('scope')).toBe('compass.read');
      expect(q.get('state')).toBe(started.state);

      const back = await signIn(started, admin);
      await M.complete(company.id, admin.id, id, { state: back.state, code: back.code });
      const { rows } = await pool.query('SELECT status, access_token, refresh_token, enabled_tools, connected_by FROM company_mcp_servers WHERE id = $1', [id]);
      expect(rows[0].status).toBe('connected');
      expect(rows[0].connected_by).toBe(admin.id);
      expect(rows[0].access_token).toMatch(/^[0-9a-f]{24}:[0-9a-f]{32}:/);   // encrypted
      // Compass marks its four tools read-only, so they are on at once.
      expect(rows[0].enabled_tools).toEqual(['describe', 'find', 'get', 'count']);
      // "Call describe first": read once, as the tools are listed, and kept.
      const g = await pool.query('SELECT guide, guide_at FROM company_mcp_servers WHERE id = $1', [id]);
      expect(g.rows[0].guide).toBe('Facilities: id, name, city, status. Example: find {"query":"Dubai"}');
      expect(g.rows[0].guide_at).toBeTruthy();
      expect(fake.state.counts.calls.filter((c) => c.name === 'describe')).toEqual([{ name: 'describe', args: {} }]);
    });

    it('a member who never signed in to anything can ask: their lookup runs on the shared sign-in', async () => {
      const { orgName, sources } = await M.sourcesForUser(bob.id);
      expect(orgName).toBe('MODHS');
      expect(sources).toHaveLength(1);
      expect(sources[0]).toMatchObject({ name: 'Compass', ready: true, signIn: 'shared' });
      const st = M.stepTools(sources, bob.id);
      expect(st.tools.map((t) => t.function.name)).toEqual(['compass__describe', 'compass__find', 'compass__get', 'compass__count']);
      // Every lookup has Compass's own guide without calling describe.
      expect(st.guides).toEqual([{ source: 'Compass', text: 'Facilities: id, name, city, status. Example: find {"query":"Dubai"}' }]);
      // Schemas cut to what every provider takes.
      expect(JSON.stringify(st.tools[0].function.parameters)).not.toMatch(/\$schema|additionalProperties/);
      expect(st.tools[1].function.parameters.properties.status).toEqual({ type: 'string', enum: ['open', 'closed'] });
      const r = await st.run('compass__count', {});
      expect(r).toMatchObject({ source: 'Compass', tool: 'count', text: '183 facilities', isError: false });
      expect(fake.state.counts.uaRefused).toBe(0);
    });

    it('when the hour is up, ONE renewal serves five lookups at once (a rotated refresh token is never spent twice)', async () => {
      await pool.query('UPDATE company_mcp_servers SET expires_at = NOW() - INTERVAL \'1 minute\' WHERE id = $1', [id]);
      fake.expireAll();
      const before = fake.state.counts.refresh;
      const st = M.stepTools((await M.sourcesForUser(carol.id)).sources, carol.id);
      const all = await Promise.all([1, 2, 3, 4, 5].map(() => st.run('compass__count', {})));
      expect(all.every((r) => r.text === '183 facilities')).toBe(true);
      expect(fake.state.counts.refresh - before).toBe(1);
      expect(fake.state.counts.refreshReused).toBe(0);
    });

    it('a member cannot sign in to a shared one; only an admin can', async () => {
      await expect(M.startSignIn(company.id, bob.id, id, { admin: false })).rejects.toMatchObject({ status: 403, code: 'not_admin' });
    });

    it('describe turned off takes the guide with it; listing the tools again reads it again', async () => {
      await M.setTools(company.id, id, ['find', 'get', 'count']);
      expect((await M.sourcesForUser(bob.id)).sources[0].guide).toBe(null);
      await M.setTools(company.id, id, ['describe', 'find', 'get', 'count']);
      expect((await M.sourcesForUser(bob.id)).sources[0].guide).toMatch(/^Facilities:/);
      const before = fake.state.counts.calls.filter((c) => c.name === 'describe').length;
      await M.refreshTools(company.id, id, admin.id);
      expect(fake.state.counts.calls.filter((c) => c.name === 'describe').length).toBe(before + 1);
    });

    it('an admin turns a tool off: the assistant cannot call it', async () => {
      await M.setTools(company.id, id, ['describe', 'find', 'get']);
      const st = M.stepTools((await M.sourcesForUser(bob.id)).sources, bob.id);
      expect(st.tools.map((t) => t.function.name)).not.toContain('compass__count');
      await expect(M.callTool(id, bob.id, 'count', {})).rejects.toThrow(/not allowed/);
      await M.setTools(company.id, id, ['describe', 'find', 'get', 'count', 'not-a-tool']);
      const { rows } = await pool.query('SELECT enabled_tools FROM company_mcp_servers WHERE id = $1', [id]);
      expect(rows[0].enabled_tools).toEqual(['describe', 'find', 'get', 'count']);
    });

    it('nobody outside the company reaches it', async () => {
      expect((await M.sourcesForUser(outsider.id)).sources).toEqual([]);
      await expect(M.callTool(id, outsider.id, 'count', {})).rejects.toThrow(/not a member/);
    });
  });

  describe('"Each person signs in": everyone connects their own account', () => {
    let id;

    it('the admin adds it and signs in with their own account, which lists the tools', async () => {
      const started = await M.add(company.id, admin.id,
        { name: 'Compass (own login)', serverUrl: `${fake.base}/api/mcp-b`, description: 'The same facilities, as each person', signIn: 'each' },
        { redirectUri: 'http://127.0.0.1:43110/oauth-callback', clientName: 'MODHS' });
      id = started.id;
      const back = await signIn(started, admin);
      await M.complete(company.id, admin.id, id, { state: back.state, code: back.code });
      const list = await M.list(company.id, admin.id, { admin: true });
      const row = list.find((s) => s.id === id);
      expect(row).toMatchObject({ signIn: 'each', status: 'connected', ready: true, connectedForMe: true });
      expect(row.tools.filter((t) => t.on)).toHaveLength(4);
      expect(JSON.stringify(list)).not.toMatch(/access_token|refresh_token|oauth_client_secret/);
    });

    it('a member who has not connected is told so, and the assistant does not use it for them', async () => {
      const { sources } = await M.sourcesForUser(bob.id);
      const s = sources.find((x) => x.id === id);
      expect(s).toMatchObject({ ready: false, reason: 'connect' });
      const ctx = M.sourcesContext(sources, { orgName: 'MODHS' });
      expect(ctx).toContain('Compass (own login) (not connected for this person yet: they connect it once in Settings › Connect)');
      expect(M.stepTools(sources.filter((x) => x.id === id), bob.id)).toBeNull();
    });

    it('the member connects their own account: same client, their own tokens', async () => {
      const registered = fake.state.counts.register;
      const started = await M.startSignIn(company.id, bob.id, id, { redirectUri: 'http://localhost:43110/oauth-callback' });
      expect(new URL(started.authorizeUrl).searchParams.get('redirect_uri')).toBe('http://localhost:43110/oauth-callback');
      const back = await signIn(started, bob);
      await M.complete(company.id, bob.id, id, { state: back.state, code: back.code });
      expect(fake.state.counts.register).toBe(registered);   // one client for the whole company
      const { rows } = await pool.query('SELECT user_id FROM company_mcp_tokens WHERE server_id = $1 ORDER BY user_id', [id]);
      expect(rows.map((r) => r.user_id).sort()).toEqual([admin.id, bob.id].sort());
      const st = M.stepTools((await M.sourcesForUser(bob.id)).sources.filter((x) => x.id === id), bob.id);
      expect((await st.run(st.tools[3].function.name, {})).text).toBe('183 facilities');
    });

    it('a sign-in finishes only for the person who started it, in the right company', async () => {
      const started = await M.startSignIn(company.id, carol.id, id, {});
      const back = await fake.approve(started.authorizeUrl);
      await expect(M.complete(company.id, bob.id, id, { state: back.state, code: back.code })).rejects.toMatchObject({ status: 403, code: 'not_yours' });
      // The state was spent by that attempt: a replay is refused too.
      await expect(M.complete(company.id, carol.id, id, { state: back.state, code: back.code })).rejects.toMatchObject({ status: 400 });
    });

    it('a person\'s own MCP state is never accepted here', async () => {
      const { generateMcpState } = require(path.join(SERVER, 'integrations/mcpAuth'));
      const s = generateMcpState(bob.id, id, 'http://127.0.0.1:43110/oauth-callback');   // no kind: a personal one
      await expect(M.complete(company.id, bob.id, id, { state: s, code: 'x' })).rejects.toMatchObject({ status: 400, code: 'bad_state' });
    });

    it('a member disconnects their own account; an admin removes the server and every sign-in with it', async () => {
      await M.disconnect(company.id, id, bob.id);
      const s = (await M.sourcesForUser(bob.id)).sources.find((x) => x.id === id);
      expect(s).toMatchObject({ ready: false, reason: 'connect' });
      await M.remove(company.id, id);
      const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM company_mcp_tokens WHERE server_id = $1', [id]);
      expect(rows[0].n).toBe(0);
    });
  });

  it('an address that is not a server\'s, or a name left blank, is refused before anything is stored', async () => {
    await expect(M.add(company.id, admin.id, { name: '', serverUrl: fake.mcpUrl })).rejects.toMatchObject({ code: 'name_required' });
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM company_mcp_servers WHERE company_id = $1', [company.id]);
    expect(rows[0].n).toBe(1);
  });
});
