import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

// ── A SELF-HOSTED SERVER OBEYS QUICKMIND'S SIGNED LICENSE (ADR 0047) ──────────
// "Remember we need to keep the licensing control under our control and the
// kill switch for all on prem servers" (2026-11-25); then "7 days grace,
// suspend blocks everything, enforce seats".

const require_ = createRequire(import.meta.url);
const T = require_('../licenseToken');
const O = require_('../onpremLicense');
const L = require_('../enterpriseLicense');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const other = crypto.generateKeyPairSync('ed25519');

const KEY = L.generateLicenseKey();
const HASH = L.hashLicenseKey(KEY);
const NOW = Date.UTC(2026, 10, 25, 12);
const DAY = 24 * 60 * 60 * 1000;

const payload = (over = {}) => ({ v: 1, lic: 'l1', name: 'GOFSCO', keyHash: HASH, status: 'active', seats: 25, issuedAt: NOW, validUntil: NOW + T.GRACE_MS, ...over });

describe('the signed token', () => {
  it('verifies with QuickMind\'s public key only', () => {
    const tok = T.sign(payload(), privateKey);
    expect(T.verify(tok, [PUB])).toMatchObject({ status: 'active', seats: 25 });
    expect(T.verify(T.sign(payload(), other.privateKey), [PUB])).toBe(null);
  });

  it('a changed payload (more seats, active again, longer grace) no longer verifies', () => {
    const tok = T.sign(payload({ status: 'paused' }), privateKey);
    const [p, , s] = tok.split('.');
    const forged = Buffer.from(JSON.stringify(payload({ status: 'active', seats: 9999, validUntil: NOW + 365 * DAY }))).toString('base64url');
    expect(T.verify(`${p}.${forged}.${s}`, [PUB])).toBe(null);
    expect(T.verify('garbage', [PUB])).toBe(null);
  });

  it('no built-in public key yet means nothing verifies (fail closed)', () => {
    expect(T.verify(T.sign(payload(), privateKey), [])).toBe(null);
  });

  it('the grace is 7 days', () => { expect(T.GRACE_MS).toBe(7 * DAY); });
});

describe('judging a token', () => {
  const j = (p, o = {}) => T.judge(p, { keyHash: HASH, now: NOW, ...o });
  it('active, fresh, for this server: allowed, with its seats', () => { expect(j(payload())).toEqual({ ok: true, reason: null, seats: 25 }); });
  it('paused at QuickMind: refused', () => { expect(j(payload({ status: 'paused' }))).toMatchObject({ ok: false, reason: 'license_paused' }); });
  it('7 days with no newer token: refused', () => {
    expect(j(payload(), { now: NOW + 7 * DAY - 1 }).ok).toBe(true);
    expect(j(payload(), { now: NOW + 7 * DAY })).toMatchObject({ ok: false, reason: 'license_offline' });
  });
  it('another server\'s token: refused', () => { expect(j(payload({ keyHash: 'x'.repeat(64) }))).toMatchObject({ ok: false, reason: 'license_unverified' }); });
  it('a clock set back behind a time the server already saw: refused', () => {
    expect(j(payload(), { now: NOW + DAY, lastSeen: NOW + 3 * DAY })).toMatchObject({ ok: false, reason: 'license_clock' });
  });
  it('a token from the future (clock set back before it was issued): refused', () => {
    expect(j(payload({ issuedAt: NOW + DAY }))).toMatchObject({ ok: false, reason: 'license_clock' });
  });
  it('no token: refused', () => { expect(j(null)).toMatchObject({ ok: false, reason: 'license_unverified' }); });
});

describe('a self-hosted server checking in', () => {
  let now = NOW;
  let saved = null;
  const db = {
    query: vi.fn(async (sql, args) => {
      if (/SELECT token/.test(sql)) return { rows: saved ? [saved] : [] };
      if (/INSERT INTO onprem_license_state/.test(sql)) { saved = { token: args[0], last_seen_ms: args[1] }; return { rows: [] }; }
      if (/company_members/.test(sql)) return { rows: [{ n: 7 }] };
      return { rows: [] };
    }),
  };
  let reply;
  const fetch = vi.fn(async (_url, opts) => {
    fetch.lastBody = JSON.parse(opts.body);
    return reply();
  });
  const ok = (p) => () => ({ ok: true, status: 200, json: async () => ({ token: T.sign(p, privateKey) }) });

  beforeEach(() => {
    O._reset(); saved = null; now = NOW;
    process.env.QM_ONPREM_LICENSE_KEY = KEY;
    O._setDeps({ publicKeys: [PUB], fetch, db, now: () => now });
  });
  afterEach(() => { delete process.env.QM_ONPREM_LICENSE_KEY; O._reset(); });

  it('QuickMind\'s own servers are untouched: no key, no verdict', () => {
    delete process.env.QM_ONPREM_LICENSE_KEY;
    expect(O.current()).toBe(null);
    expect(L.licenseState({ status: 'active', seats: 5 }).ok).toBe(true);
    expect(L.canInvite({ seats: 5, members: 1, pending: 0 }).ok).toBe(true);
  });

  it('before any check-in it refuses everything', () => {
    expect(O.current()).toMatchObject({ ok: false, reason: 'license_unverified' });
    expect(L.licenseState({ status: 'active', seats: 5 })).toMatchObject({ ok: false, reason: 'license_unverified' });
  });

  it('reports its key, members and version, and serves on the signed answer', async () => {
    reply = ok(payload());
    expect(await O.checkIn()).toBe(true);
    expect(fetch.lastBody).toMatchObject({ licenseKey: KEY, members: 7 });
    expect(O.current()).toEqual({ ok: true, reason: null, seats: 25 });
    expect(L.licenseState({ status: 'active', seats: 100 }).ok).toBe(true);
  });

  it('seats: never more than the license sold, whatever the database says', async () => {
    reply = ok(payload({ seats: 3 }));
    await O.checkIn();
    expect(L.canInvite({ seats: 100, members: 3, pending: 0 })).toMatchObject({ ok: false, reason: 'seats_full' });
    expect(L.canJoin({ seats: 100, members: 2, pending: 0, fromInvite: false }).ok).toBe(true);
    expect(L.canJoin({ seats: 100, members: 3, pending: 0, fromInvite: false }).ok).toBe(false);
  });

  it('the kill switch: paused at QuickMind stops it at the next check-in', async () => {
    reply = ok(payload());
    await O.checkIn();
    now += 60 * 60 * 1000;
    reply = ok(payload({ status: 'paused', issuedAt: now, validUntil: now + T.GRACE_MS }));
    await O.checkIn();
    expect(O.current()).toMatchObject({ ok: false, reason: 'license_paused' });
  });

  it('offline: serves on the last token for 7 days, then stops', async () => {
    reply = ok(payload());
    await O.checkIn();
    reply = () => { throw new Error('getaddrinfo ENOTFOUND'); };
    now = NOW + 6 * DAY;
    expect(await O.checkIn()).toBe(false);
    expect(O.current().ok).toBe(true);
    now = NOW + 7 * DAY + 1;
    await O.checkIn();
    expect(O.current()).toMatchObject({ ok: false, reason: 'license_offline' });
  });

  it('a token signed by anyone else is not taken', async () => {
    reply = () => ({ ok: true, status: 200, json: async () => ({ token: T.sign(payload(), other.privateKey) }) });
    expect(await O.checkIn()).toBe(false);
    expect(O.current().ok).toBe(false);
  });

  it('a restart without the network still has the saved token', async () => {
    reply = ok(payload());
    await O.checkIn();
    O._reset();
    reply = () => { throw new Error('offline'); };
    await O.start(); O.stop();
    expect(O.current().ok).toBe(true);
  });

  it('never goes back to an older token (a replayed "active" after a pause)', async () => {
    const older = payload();
    now += 1000;
    reply = ok(payload({ status: 'paused', issuedAt: now, validUntil: now + T.GRACE_MS }));
    await O.checkIn();
    reply = ok(older);
    await O.checkIn();
    expect(O.current()).toMatchObject({ ok: false, reason: 'license_paused' });
  });
});

describe('the wiring', () => {
  const fs = require_('fs');
  const path = require_('path');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  it('every request of a self-hosted server passes the license first', () => {
    const g = read('companyGate.js');
    expect(g.indexOf("require('./onpremLicense').current()")).toBeLessThan(g.indexOf('const appCompanyId = appCompanyIdOf(req)'));
  });
  it('the server confirms its license before it listens, and /health says how it stands', () => {
    const i = read('index.js');
    expect(i.indexOf("require('./onpremLicense').start()")).toBeLessThan(i.indexOf('httpServer = app.listen('));
    expect(i).toMatch(/onpremLicense'\)\.status\(\)/);
    expect(i).toMatch(/app\.use\('\/api\/license',\s+authLimiter, licenseRouter\)/);
  });
  it('both tables are migrated', () => {
    const m = read('migrations.js');
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS onprem_licenses/);
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS onprem_license_state/);
  });
});

describe('QuickMind issuing the token (licenseAuthority)', () => {
  const A = require_('../licenseAuthority');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  afterEach(() => { delete process.env.LICENSE_SIGNING_KEY; });
  const dbWith = (row) => ({ query: vi.fn(async () => ({ rows: row ? [row] : [] })) });

  it('signs the license\'s status and seats for 7 days, bound to the key', async () => {
    process.env.LICENSE_SIGNING_KEY = Buffer.from(pem).toString('base64');
    const { token } = await A.checkIn({ licenseKey: KEY, members: 4, version: 'abc' }, { now: NOW, db: dbWith({ id: 'l1', name: 'GOFSCO', status: 'paused', seats: 10 }) });
    const p = T.verify(token, [PUB]);
    expect(p).toMatchObject({ lic: 'l1', status: 'paused', seats: 10, keyHash: HASH, issuedAt: NOW, validUntil: NOW + T.GRACE_MS });
  });
  it('an unknown key gets 401 and no token', async () => {
    process.env.LICENSE_SIGNING_KEY = pem.replace(/\n/g, '\\n');
    await expect(A.checkIn({ licenseKey: KEY }, { db: dbWith(null) })).rejects.toMatchObject({ status: 401 });
    await expect(A.checkIn({ licenseKey: 'nonsense' }, { db: dbWith(null) })).rejects.toMatchObject({ status: 401 });
  });
  it('a server with no signing key issues nothing', async () => {
    await expect(A.checkIn({ licenseKey: KEY }, { db: dbWith({ id: 'l1' }) })).rejects.toMatchObject({ status: 503 });
  });
});

describe('the built-in public key', () => {
  it('is QuickMind\'s Ed25519 key, and a token from any other key does not verify against it', () => {
    expect(T.PUBLIC_KEYS).toHaveLength(1);
    expect(crypto.createPublicKey(T.PUBLIC_KEYS[0]).asymmetricKeyType).toBe('ed25519');
    expect(T.verify(T.sign(payload(), privateKey))).toBe(null);
  });
});
