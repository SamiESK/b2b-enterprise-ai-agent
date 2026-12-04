import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';


const URL_ = process.env.QM_TEST_DATABASE_URL;
const require = createRequire(import.meta.url);
const { takeTurn, WAIT_MS } = require('./fixtures/realDbTurn');

describe.skipIf(!URL_)('companies against a real database', () => {
  let pool, C, gate, planGate, L, endTurn;
  const sub = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  let seq = 0;

  async function user(email) {
    seq += 1;
    const { rows } = await pool.query(
      'INSERT INTO users (supabase_id, email, name) VALUES ($1, $2, $3) RETURNING id',
      [sub(seq), email, email.split('@')[0]]
    );
    return { id: rows[0].id, sub: sub(seq), email };
  }

  function png(w = 512, h = 512) {
    const b = Buffer.alloc(64);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
    return { type: 'image/png', data: b.toString('base64') };
  }
  const nextYear = () => new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);

  beforeAll(async () => {
    endTurn = await takeTurn(URL_);
    process.env.DATABASE_URL = URL_;
    process.env.DB_SSL = 'false';
    delete process.env.DB_HOST;
    pool = require('../db').pool;
    await pool.query('DROP SCHEMA public CASCADE');
    await pool.query('CREATE SCHEMA public');
    const { STATEMENTS } = require('../migrations');
    const users = STATEMENTS.filter((s) => /CREATE TABLE IF NOT EXISTS users \(/.test(s) || /ALTER TABLE users ADD COLUMN IF NOT EXISTS plan /.test(s));
    const company = STATEMENTS.filter((s) => /\b(companies|company_members|company_invites)\b/.test(s) && /^(CREATE|ALTER)/.test(s.trim()));
    expect(users).toHaveLength(2);
    expect(company.length).toBeGreaterThanOrEqual(6);
    for (const s of [...users, ...company]) await pool.query(s);
    C = require('../companies');
    gate = require('../companyGate');
    planGate = require('../planGate');
    L = require('../enterpriseLicense');
  }, WAIT_MS);

  afterAll(async () => { if (pool) await pool.end(); if (endTurn) await endTurn(); });

  it('a new company: its key names it once, and a new key retires the old', async () => {
    const { company, licenseKey } = await C.createCompany({ name: 'Acme', logo: png(), emailDomains: ['@Acme.com'], seats: 3, endsOn: nextYear(), downloadUrl: 'https://drive.google.com/x' });
    expect(company).toMatchObject({ name: 'Acme', emailDomains: ['acme.com'], seats: 3, status: 'active', state: 'ok' });
    expect(company.keyHint).toBe(licenseKey.slice(-5));
    expect(await C.companyByKey(licenseKey)).toMatchObject({ id: company.id, name: 'Acme' });
    expect(await C.companyByKey(licenseKey.toLowerCase().replace(/-/g, ' '))).toMatchObject({ id: company.id });
    const { licenseKey: k2 } = await C.rotateKey(company.id);
    expect(await C.companyByKey(licenseKey)).toBe(null);
    expect(await C.companyByKey(k2)).toMatchObject({ id: company.id });
    const logo = await C.getLogo(company.id);
    expect(logo.png.length).toBe(64);
    const { rows } = await pool.query('SELECT license_key_hash FROM companies WHERE id = $1', [company.id]);
    expect(rows[0].license_key_hash).toBe(L.hashLicenseKey(k2));
    expect(JSON.stringify(await C.listCompanies())).not.toContain(k2.replace(/-/g, ''));
  });

  it('seats: invitations hold them, the last one goes once, a duplicate is skipped', async () => {
    const { company } = await C.createCompany({ name: 'Seats Co', seats: 2, endsOn: nextYear() });
    const a = await C.createInvites(company.id, ['a@seats.co', 'b@seats.co'], 'member');
    expect(a.invited.map((i) => i.email)).toEqual(['a@seats.co', 'b@seats.co']);
    await expect(C.createInvites(company.id, ['c@seats.co'], 'member')).rejects.toMatchObject({ status: 409, code: 'seats_full' });
    const again = await C.createInvites(company.id, ['A@Seats.co'], 'member');
    expect(again).toEqual({ invited: [], skipped: [{ email: 'a@seats.co', why: 'invited' }] });
  });

  it('signing in: invited, by domain, not invited, another company', async () => {
    const { company } = await C.createCompany({ name: 'Join Co', emailDomains: ['join.co'], seats: 5, endsOn: nextYear() });
    await C.createInvites(company.id, ['inv@join.co'], 'admin');
    expect(await C.signInEligibility(company.id, 'INV@join.co')).toMatchObject({ ok: true, how: 'invite', role: 'admin' });
    expect(await C.signInEligibility(company.id, 'someone@join.co')).toEqual({ ok: false, reason: 'not_invited' });
    await C.updateCompany(company.id, { domainJoin: true });
    expect(await C.signInEligibility(company.id, 'someone@join.co')).toMatchObject({ ok: true, how: 'domain', role: 'member' });
    expect(await C.signInEligibility(company.id, 'someone@elsewhere.com')).toEqual({ ok: false, reason: 'not_invited' });

    const u = await user('inv@join.co');
    expect(await C.joinOnSignIn(company.id, u.id, 'inv@join.co')).toEqual({ role: 'admin', joined: true });
    expect(await C.joinOnSignIn(company.id, u.id, 'inv@join.co')).toEqual({ role: 'admin', joined: false });
    const { invites, members } = await C.getPeople(company.id);
    expect(invites).toEqual([]);
    expect(members).toMatchObject([{ email: 'inv@join.co', role: 'admin' }]);

    const { company: other } = await C.createCompany({ name: 'Other Co', seats: 5, endsOn: nextYear() });
    await C.createInvites(other.id, ['inv@join.co'], 'member');
    expect(await C.signInEligibility(other.id, 'inv@join.co')).toEqual({ ok: false, reason: 'other_company' });
  });

  it('two people racing for the last seat by domain: one gets in', async () => {
    const { company } = await C.createCompany({ name: 'Race Co', emailDomains: ['race.co'], seats: 1, endsOn: nextYear() });
    await C.updateCompany(company.id, { domainJoin: true });
    const u1 = await user('one@race.co'), u2 = await user('two@race.co');
    const results = await Promise.allSettled([
      C.joinOnSignIn(company.id, u1.id, 'one@race.co'),
      C.joinOnSignIn(company.id, u2.id, 'two@race.co'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected').reason).toMatchObject({ code: 'seats_full' });
    expect((await C.getPeople(company.id)).members).toHaveLength(1);
  });

  it('the last admin cannot be made a member or removed', async () => {
    const { company } = await C.createCompany({ name: 'Admins Co', seats: 5, endsOn: nextYear() });
    await C.createInvites(company.id, ['boss@admins.co', 'two@admins.co'], 'admin');
    const boss = await user('boss@admins.co'), two = await user('two@admins.co');
    await C.joinOnSignIn(company.id, boss.id, 'boss@admins.co');
    await expect(C.setRole(company.id, boss.id, 'member')).rejects.toMatchObject({ code: 'last_admin' });
    await expect(C.removeMember(company.id, boss.id)).rejects.toMatchObject({ code: 'last_admin' });
    await C.joinOnSignIn(company.id, two.id, 'two@admins.co');
    await C.setRole(company.id, boss.id, 'member');
    await expect(C.removeMember(company.id, two.id)).rejects.toMatchObject({ code: 'last_admin' });
    await C.removeMember(company.id, boss.id);
    expect((await C.getPeople(company.id)).members.map((m) => m.email)).toEqual(['two@admins.co']);
  });

  it('a cancelled invitation no longer lets anyone in', async () => {
    const { company } = await C.createCompany({ name: 'Revoke Co', seats: 5, endsOn: nextYear() });
    const { invited } = await C.createInvites(company.id, ['gone@revoke.co'], 'member');
    await C.revokeInvite(company.id, invited[0].id);
    expect(await C.signInEligibility(company.id, 'gone@revoke.co')).toEqual({ ok: false, reason: 'not_invited' });
    await expect(C.revokeInvite(company.id, invited[0].id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a member is on the enterprise plan while the license is active, and refused when it is paused', async () => {
    const { company } = await C.createCompany({ name: 'Plan Co', seats: 5, endsOn: nextYear() });
    await C.createInvites(company.id, ['p@plan.co'], 'member');
    const p = await user('p@plan.co');
    await C.joinOnSignIn(company.id, p.id, 'p@plan.co');
    planGate.bustAllPlans(); gate.bust();
    expect(await planGate.getUserPlan(p.id)).toBe('enterprise');
    const m = await gate.membershipForSub(p.sub);
    expect(m).toMatchObject({ companyId: company.id, role: 'member', userId: p.id, name: 'Plan Co' });
    expect(gate.verdict({ member: m, appCompanyId: company.id }).ok).toBe(true);
    expect(gate.verdict({ member: m, appCompanyId: '11111111-1111-4111-8111-111111111111' }).body.code).toBe('not_a_member');

    await C.updateCompany(company.id, { status: 'paused' });
    expect(await planGate.getUserPlan(p.id)).toBe('free');
    const paused = await gate.membershipForSub(p.sub);
    expect(gate.verdict({ member: paused, appCompanyId: company.id }).body).toMatchObject({ code: 'license_inactive', reason: 'license_paused' });
    expect(await C.signInEligibility(company.id, 'p@plan.co')).toEqual({ ok: false, reason: 'license_paused' });
    await expect(C.createInvites(company.id, ['x@plan.co'], 'member')).rejects.toMatchObject({ code: 'license_inactive' });

    const solo = await user('solo@example.com');
    await pool.query("UPDATE users SET plan = 'pro' WHERE id = $1", [solo.id]);
    expect(await planGate.getUserPlan(solo.id)).toBe('pro');
    expect(await gate.membershipForSub(solo.sub)).toBe(null);
  });

  it('bad input is refused with a reason, not stored', async () => {
    await expect(C.createCompany({ name: '', seats: 3 })).rejects.toMatchObject({ code: 'bad_name' });
    await expect(C.createCompany({ name: 'X', seats: 0 })).rejects.toMatchObject({ code: 'bad_seats' });
    await expect(C.createCompany({ name: 'X', seats: 3, endsOn: '2020-01-01' })).rejects.toMatchObject({ code: 'bad_date' });
    await expect(C.createCompany({ name: 'X', seats: 3, logo: png(64, 64) })).rejects.toMatchObject({ code: 'bad_logo' });
    await expect(C.createCompany({ name: 'X', seats: 3, logo: { type: 'image/png', data: Buffer.from('GIF89a').toString('base64') } })).rejects.toMatchObject({ code: 'bad_logo' });
    await expect(C.createCompany({ name: 'X', seats: 3, downloadUrl: 'http://drive.google.com' })).rejects.toMatchObject({ code: 'bad_url' });
    await expect(C.createCompany({ name: 'X', seats: 3, emailDomains: ['not a domain'] })).rejects.toMatchObject({ code: 'bad_domain' });
    const { company } = await C.createCompany({ name: 'Input Co', seats: 3, endsOn: nextYear() });
    await expect(C.createInvites(company.id, ['nope'], 'member')).rejects.toMatchObject({ code: 'bad_email' });
    await expect(C.createInvites(company.id, ['a@input.co'], 'owner')).rejects.toMatchObject({ code: 'bad_role' });
    await expect(C.updateCompany(company.id, { status: 'deleted' })).rejects.toMatchObject({ code: 'bad_status' });
  });
  it('an agent name is set by staff, used by the gate, and cleared back to the company name', async () => {
    const { company } = await C.createCompany({ name: 'Agent Co', seats: 5, endsOn: nextYear() });
    expect(company.agentName).toBe(null);
    expect(await C.getBrand(company.id)).toMatchObject({ name: 'Agent Co', agentName: 'Agent Co' });
    const named = await C.updateCompany(company.id, { agentName: '  Agent Co   AI Agent ' });
    expect(named).toMatchObject({ name: 'Agent Co', agentName: 'Agent Co AI Agent' });
    expect(await C.getBrand(company.id)).toMatchObject({ name: 'Agent Co', agentName: 'Agent Co AI Agent' });
    await C.createInvites(company.id, ['a@agentco.co'], 'member');
    const a = await user('a@agentco.co');
    await C.joinOnSignIn(company.id, a.id, 'a@agentco.co');
    gate.bust();
    expect(await gate.membershipForSub(a.sub)).toMatchObject({ name: 'Agent Co', agentName: 'Agent Co AI Agent' });
    await expect(C.updateCompany(company.id, { agentName: 'x'.repeat(61) })).rejects.toMatchObject({ code: 'bad_agent_name' });
    const cleared = await C.updateCompany(company.id, { agentName: null });
    expect(cleared.agentName).toBe(null);
    expect((await C.getBrand(company.id)).agentName).toBe('Agent Co');
    expect((await C.updateCompany(company.id, { agentName: '' })).agentName).toBe(null);
  });
});
