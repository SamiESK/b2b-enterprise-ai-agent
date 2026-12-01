'use strict';

/**
 * companies.js — the companies of the enterprise edition (ADR 0037): their
 * brand (one name and a logo, shown in place of QuickMind's), their license
 * (seats, end date, active or paused, a key) and their people (admins,
 * members, invitations). Every query that touches a company is here; the
 * routes call these: routes/admin.js for QuickMind staff (the License
 * Manager), routes/enterprise.js for a company's own people and app.
 *
 * Seat checks and joins run in a transaction that locks the company's row, so
 * two invitations sent at once cannot both take the last seat.
 */

const crypto = require('crypto');
const { pool } = require('./db');
const L = require('./enterpriseLicense');
const companyGate = require('./companyGate');
const { LABELS: LLM_LABELS } = require('./llmKeyRules');

const NAME_MAX = 60;
const LOGO_MAX_BYTES = 1024 * 1024;
const LOGO_MIN_PX = 256;
const MAX_DOMAINS = 10;
const MAX_INVITES_AT_ONCE = 50;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EMAIL_RE = /^[^\s@<>()"',;:\\[\]]+@[^\s@<>()"',;:\\[\]]+\.[^\s@<>()"',;:\\[\]]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An error a route answers with its own status and code. */
function fail(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

/** The one name, as staff typed it: no markup or control characters, one line, 60 characters at most. */
function cleanName(raw) {
  const s = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  return s && s.length <= NAME_MAX ? s : null;
}

/** A logo sent as { type: 'image/png', data: base64 }: checked to be a PNG of a usable size. */
function decodeLogo(logo) {
  if (!logo || typeof logo !== 'object' || logo.type !== 'image/png' || typeof logo.data !== 'string') {
    throw fail(400, 'bad_logo', 'The logo must be a PNG file.');
  }
  const png = Buffer.from(logo.data, 'base64');
  if (!png.length || png.length > LOGO_MAX_BYTES) throw fail(400, 'bad_logo', 'The logo must be a PNG under 1 MB.');
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIG) || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw fail(400, 'bad_logo', 'The logo must be a PNG file.');
  }
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
  if (w < LOGO_MIN_PX || h < LOGO_MIN_PX) throw fail(400, 'bad_logo', `The logo must be at least ${LOGO_MIN_PX} × ${LOGO_MIN_PX} pixels.`);
  return { png, hash: crypto.createHash('sha256').update(png).digest('hex').slice(0, 16) };
}

/** 'YYYY-MM-DD' → the first moment after that day (UTC): the license works through the whole day. */
function endsAtFromDay(day) {
  if (day == null || day === '') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!m) throw fail(400, 'bad_date', 'The end date must be a date (YYYY-MM-DD).');
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1);
  if (!Number.isFinite(t)) throw fail(400, 'bad_date', 'The end date must be a date (YYYY-MM-DD).');
  return new Date(t);
}

function cleanSeats(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw fail(400, 'bad_seats', 'Seats must be a whole number from 1 to 100,000.');
  return n;
}

function cleanDomains(list) {
  const arr = Array.isArray(list) ? list : (list == null ? [] : [list]);
  const out = [];
  for (const raw of arr) {
    const d = L.normalizeDomain(raw);
    if (!d) throw fail(400, 'bad_domain', `"${String(raw).slice(0, 80)}" is not an email domain.`);
    if (!out.includes(d)) out.push(d);
  }
  if (out.length > MAX_DOMAINS) throw fail(400, 'bad_domain', `At most ${MAX_DOMAINS} domains.`);
  return out;
}

function cleanEmail(raw) {
  const e = String(raw == null ? '' : raw).trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

function cleanEmails(list) {
  const arr = Array.isArray(list) ? list : (list == null ? [] : [list]);
  const out = [];
  for (const raw of arr) {
    const e = cleanEmail(raw);
    if (!e) throw fail(400, 'bad_email', `"${String(raw).slice(0, 80)}" is not an email address.`);
    if (!out.includes(e)) out.push(e);
  }
  if (out.length > MAX_INVITES_AT_ONCE) throw fail(400, 'bad_email', `At most ${MAX_INVITES_AT_ONCE} addresses at once.`);
  return out;
}

/** Only an https link (the Google Drive folder the app is shared from). */
function cleanUrl(raw) {
  if (raw == null || raw === '') return null;
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw fail(400, 'bad_url', 'The download link must be a web address.'); }
  if (u.protocol !== 'https:') throw fail(400, 'bad_url', 'The download link must start with https://');
  return u.toString();
}

function cleanRole(raw) {
  if (!L.ROLES.includes(raw)) throw fail(400, 'bad_role', 'The role must be admin or member.');
  return raw;
}

/** A company row as the License Manager and the app read it. Never the key or its hash. */
function companyOut(r) {
  const st = L.licenseState(r);
  return {
    id: r.id,
    name: r.name,
    logoHash: r.logo_hash || null,
    emailDomains: r.email_domains || [],
    domainJoin: !!r.domain_join,
    downloadUrl: r.download_url || null,
    seats: r.seats,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    status: r.status,
    keyHint: r.license_key_hint || null,
    state: st.ok ? 'ok' : st.reason,
    createdAt: r.created_at,
  };
}

const COMPANY_COLS = `id, name, logo_hash, email_domains, domain_join, download_url, license_key_hint,
  seats, starts_at, ends_at, status, created_at`;

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

async function _counts(db, companyId) {
  const { rows } = await db.query(
    `SELECT (SELECT COUNT(*) FROM company_members WHERE company_id = $1)::int AS members,
            (SELECT COUNT(*) FROM company_invites WHERE company_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL)::int AS pending`,
    [companyId]
  );
  return rows[0] || { members: 0, pending: 0 };
}

// ── Staff: the License Manager ──────────────────────────────────────────────

/**
 * A new company and its license. Returns the whole key once; only its hash
 * and last group are kept.
 */
async function createCompany({ name, logo, emailDomains, seats, endsOn, downloadUrl }) {
  const n = cleanName(name);
  if (!n) throw fail(400, 'bad_name', `The name must be 1 to ${NAME_MAX} characters.`);
  const s = cleanSeats(seats);
  const ends = endsAtFromDay(endsOn);
  if (ends && ends.getTime() <= Date.now()) throw fail(400, 'bad_date', 'The end date has already passed.');
  const domains = cleanDomains(emailDomains);
  const url = cleanUrl(downloadUrl);
  const lg = logo ? decodeLogo(logo) : null;
  const licenseKey = L.generateLicenseKey();
  const { rows } = await pool.query(
    `INSERT INTO companies (name, logo_png, logo_hash, email_domains, download_url, license_key_hash, license_key_hint, seats, ends_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${COMPANY_COLS}`,
    [n, lg ? lg.png : null, lg ? lg.hash : null, domains, url, L.hashLicenseKey(licenseKey), L.licenseKeyHint(licenseKey), s, ends]
  );
  return { company: companyOut(rows[0]), licenseKey };
}

/** Change a company's brand or license. Only the fields given change. */
async function updateCompany(id, patch = {}) {
  if (!UUID_RE.test(String(id))) throw fail(404, 'not_found', 'No such company.');
  const sets = [], vals = [];
  const add = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (patch.name !== undefined) {
    const n = cleanName(patch.name);
    if (!n) throw fail(400, 'bad_name', `The name must be 1 to ${NAME_MAX} characters.`);
    add('name', n);
  }
  if (patch.logo !== undefined && patch.logo !== null) {
    const lg = decodeLogo(patch.logo);
    add('logo_png', lg.png); add('logo_hash', lg.hash);
  }
  if (patch.emailDomains !== undefined) add('email_domains', cleanDomains(patch.emailDomains));
  if (patch.downloadUrl !== undefined) add('download_url', cleanUrl(patch.downloadUrl));
  if (patch.seats !== undefined) add('seats', cleanSeats(patch.seats));
  if (patch.endsOn !== undefined) add('ends_at', endsAtFromDay(patch.endsOn));
  if (patch.status !== undefined) {
    if (!L.LICENSE_STATUSES.includes(patch.status)) throw fail(400, 'bad_status', 'The status must be active or paused.');
    add('status', patch.status);
  }
  if (patch.domainJoin !== undefined) add('domain_join', !!patch.domainJoin);
  if (!sets.length) return getCompany(id);
  vals.push(id);
  const { rows } = await pool.query(
    `UPDATE companies SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING ${COMPANY_COLS}`,
    vals
  );
  if (!rows.length) throw fail(404, 'not_found', 'No such company.');
  companyGate.bust();
  _bustPlans();
  return companyOut(rows[0]);
}

/** A new key; typing the old one in stops working. */
async function rotateKey(id) {
  if (!UUID_RE.test(String(id))) throw fail(404, 'not_found', 'No such company.');
  const licenseKey = L.generateLicenseKey();
  const { rowCount } = await pool.query(
    'UPDATE companies SET license_key_hash = $1, license_key_hint = $2, updated_at = NOW() WHERE id = $3',
    [L.hashLicenseKey(licenseKey), L.licenseKeyHint(licenseKey), id]
  );
  if (!rowCount) throw fail(404, 'not_found', 'No such company.');
  return { licenseKey, keyHint: L.licenseKeyHint(licenseKey) };
}

/** Every company with its counts and admins, newest first. */
async function listCompanies() {
  const { rows } = await pool.query(
    `SELECT ${COMPANY_COLS},
       (SELECT COUNT(*) FROM company_members m WHERE m.company_id = c.id)::int AS members,
       (SELECT COUNT(*) FROM company_invites i WHERE i.company_id = c.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL)::int AS pending,
       ARRAY(SELECT u.email FROM company_members m JOIN users u ON u.id = m.user_id
              WHERE m.company_id = c.id AND m.role = 'admin' ORDER BY m.joined_at) AS admin_emails,
       ARRAY(SELECT i.email FROM company_invites i
              WHERE i.company_id = c.id AND i.role = 'admin' AND i.accepted_at IS NULL AND i.revoked_at IS NULL
              ORDER BY i.created_at) AS invited_admins,
       -- one key per provider since the 2026-11-06 addendum's phase 2: the
       -- first in companyAiKey.ORDER stands for them in the list
       (SELECT k.provider FROM company_ai_keys k WHERE k.company_id = c.id
         ORDER BY array_position(ARRAY['openrouter','anthropic','openai'], k.provider) LIMIT 1) AS ai_provider,
       (SELECT k.status FROM company_ai_keys k WHERE k.company_id = c.id
         ORDER BY array_position(ARRAY['openrouter','anthropic','openai'], k.provider) LIMIT 1) AS ai_status,
       (SELECT COUNT(*) FROM company_ai_keys k WHERE k.company_id = c.id)::int AS ai_keys
     FROM companies c
     ORDER BY c.created_at DESC`
  );
  return rows.map((r) => ({
    ...companyOut(r),
    members: r.members,
    pending: r.pending,
    admins: [...(r.admin_emails || []), ...(r.invited_admins || []).map((e) => `${e} (invited)`)],
    // Whose AI its people run on (ADR 0037 addendum): null is QuickMind's.
    aiKey: r.ai_provider ? { provider: r.ai_provider, label: LLM_LABELS[r.ai_provider] || r.ai_provider, status: r.ai_status } : null,
    aiKeys: r.ai_keys || 0,
  }));
}

async function getCompany(id) {
  if (!UUID_RE.test(String(id))) return null;
  const { rows } = await pool.query(`SELECT ${COMPANY_COLS} FROM companies WHERE id = $1`, [id]);
  return rows[0] ? companyOut(rows[0]) : null;
}

/** A company with its people and open invitations (staff, and the company's admins). */
async function getPeople(companyId) {
  const [members, invites] = await Promise.all([
    pool.query(
      `SELECT u.id AS user_id, u.email, u.name, m.role, m.joined_at
         FROM company_members m JOIN users u ON u.id = m.user_id
        WHERE m.company_id = $1
        ORDER BY (m.role = 'admin') DESC, m.joined_at`,
      [companyId]
    ),
    pool.query(
      `SELECT id, email, role, created_at, sent_at
         FROM company_invites
        WHERE company_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
        ORDER BY created_at`,
      [companyId]
    ),
  ]);
  return {
    members: members.rows.map((r) => ({ userId: r.user_id, email: r.email, name: r.name, role: r.role, joinedAt: r.joined_at })),
    invites: invites.rows.map((r) => ({ id: r.id, email: r.email, role: r.role, createdAt: r.created_at, sentAt: r.sent_at })),
  };
}

// ── The public face of a company ────────────────────────────────────────────

/** What anyone may know about a company: its name and which logo to fetch. */
async function getBrand(id) {
  if (!UUID_RE.test(String(id))) return null;
  const { rows } = await pool.query('SELECT id, name, logo_hash FROM companies WHERE id = $1', [id]);
  return rows[0] ? { id: rows[0].id, name: rows[0].name, logoHash: rows[0].logo_hash || null } : null;
}

async function getLogo(id) {
  if (!UUID_RE.test(String(id))) return null;
  const { rows } = await pool.query('SELECT logo_png, logo_hash FROM companies WHERE id = $1', [id]);
  return rows[0] && rows[0].logo_png ? { png: rows[0].logo_png, hash: rows[0].logo_hash } : null;
}

/** The company a typed license key names, or null. */
async function companyByKey(key) {
  const h = L.hashLicenseKey(key);
  if (!h) return null;
  const { rows } = await pool.query('SELECT id, name, logo_hash FROM companies WHERE license_key_hash = $1', [h]);
  return rows[0] ? { id: rows[0].id, name: rows[0].name, logoHash: rows[0].logo_hash || null } : null;
}

// ── Invitations ─────────────────────────────────────────────────────────────

/**
 * Invite people. Addresses that are already members or already invited are
 * reported, not invited twice; the rest must fit in the seats left.
 *
 * @returns {Promise<{ invited: Array<{id,email,role}>, skipped: Array<{email, why}> }>}
 */
async function createInvites(companyId, emails, role, invitedBy = null) {
  const list = cleanEmails(emails);
  const r = cleanRole(role || 'member');
  if (!list.length) throw fail(400, 'bad_email', 'Add at least one email address.');
  return withTx(async (db) => {
    const { rows: comp } = await db.query('SELECT id, status, seats, starts_at, ends_at FROM companies WHERE id = $1 FOR UPDATE', [companyId]);
    if (!comp.length) throw fail(404, 'not_found', 'No such company.');
    const st = L.licenseState(comp[0]);
    if (!st.ok) throw fail(403, 'license_inactive', "This organization's license isn't active.");

    const { rows: taken } = await db.query(
      `SELECT lower(u.email) AS email, 'member' AS why
         FROM company_members m JOIN users u ON u.id = m.user_id
        WHERE m.company_id = $1 AND lower(u.email) = ANY($2)
       UNION ALL
       SELECT lower(email), 'invited'
         FROM company_invites
        WHERE company_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND lower(email) = ANY($2)`,
      [companyId, list]
    );
    const skippedBy = new Map(taken.map((t) => [t.email, t.why]));
    const fresh = list.filter((e) => !skippedBy.has(e));
    if (fresh.length) {
      const { members, pending } = await _counts(db, companyId);
      const room = L.canInvite({ seats: comp[0].seats, members, pending, adding: fresh.length });
      if (!room.ok) {
        throw fail(409, room.reason, room.left
          ? `Only ${room.left} seat${room.left === 1 ? '' : 's'} left. Remove someone or ask for more seats.`
          : 'Every seat is taken. Remove someone or ask for more seats.');
      }
    }
    const invited = [];
    for (const email of fresh) {
      const { rows } = await db.query(
        'INSERT INTO company_invites (company_id, email, role, invited_by) VALUES ($1, $2, $3, $4) RETURNING id, email, role',
        [companyId, email, r, invitedBy]
      );
      invited.push(rows[0]);
    }
    return { invited, skipped: [...skippedBy].map(([email, why]) => ({ email, why })) };
  });
}

/** An open invitation of this company, for sending again. */
async function getOpenInvite(companyId, inviteId) {
  if (!UUID_RE.test(String(inviteId))) return null;
  const { rows } = await pool.query(
    `SELECT id, email, role, invited_by FROM company_invites
      WHERE id = $1 AND company_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    [inviteId, companyId]
  );
  return rows[0] || null;
}

async function markInviteSent(inviteId) {
  await pool.query('UPDATE company_invites SET sent_at = NOW() WHERE id = $1', [inviteId]);
}

async function revokeInvite(companyId, inviteId) {
  if (!UUID_RE.test(String(inviteId))) throw fail(404, 'not_found', 'No such invitation.');
  const { rowCount } = await pool.query(
    `UPDATE company_invites SET revoked_at = NOW()
      WHERE id = $1 AND company_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    [inviteId, companyId]
  );
  if (!rowCount) throw fail(404, 'not_found', 'No such invitation.');
}

// ── Signing in and joining ──────────────────────────────────────────────────

/**
 * Whether `email` may sign in to `companyId`'s app, and how: as a member
 * already, from an open invitation, or by the company's email domain when
 * its admin allows it. A refusal says why, for the app to explain.
 */
async function signInEligibility(companyId, email, db = pool) {
  const e = cleanEmail(email);
  if (!e) return { ok: false, reason: 'bad_email' };
  if (!UUID_RE.test(String(companyId))) return { ok: false, reason: 'company_missing' };
  const { rows: comp } = await db.query(
    'SELECT id, name, status, seats, starts_at, ends_at, email_domains, domain_join FROM companies WHERE id = $1',
    [companyId]
  );
  if (!comp.length) return { ok: false, reason: 'company_missing' };
  const c = comp[0];
  const st = L.licenseState(c);
  if (!st.ok) return { ok: false, reason: st.reason };

  const { rows: mem } = await db.query(
    `SELECT m.company_id, m.role FROM company_members m JOIN users u ON u.id = m.user_id
      WHERE lower(u.email) = $1`,
    [e]
  );
  if (mem.length) {
    return mem[0].company_id === c.id
      ? { ok: true, how: 'member', role: mem[0].role }
      : { ok: false, reason: 'other_company' };
  }
  const { rows: inv } = await db.query(
    `SELECT id, role, invited_by FROM company_invites
      WHERE company_id = $1 AND lower(email) = $2 AND accepted_at IS NULL AND revoked_at IS NULL
      ORDER BY created_at LIMIT 1`,
    [c.id, e]
  );
  if (inv.length) return { ok: true, how: 'invite', role: inv[0].role, invite: inv[0] };
  if (c.domain_join && L.emailInDomains(e, c.email_domains)) {
    const { members, pending } = await _counts(db, c.id);
    const room = L.canJoin({ seats: c.seats, members, pending, fromInvite: false });
    return room.ok ? { ok: true, how: 'domain', role: 'member' } : { ok: false, reason: room.reason };
  }
  return { ok: false, reason: 'not_invited' };
}

/**
 * After the emailed code checked out: make `userId` a member (from the
 * invitation or the domain), or confirm they are one. Locks the company's row
 * so the last seat goes to one person.
 */
async function joinOnSignIn(companyId, userId, email) {
  const out = await withTx(async (db) => {
    const { rows: comp } = await db.query('SELECT id, seats FROM companies WHERE id = $1 FOR UPDATE', [companyId]);
    if (!comp.length) throw fail(404, 'company_missing', 'No such organization.');
    const el = await signInEligibility(companyId, email, db);
    if (!el.ok) throw fail(403, el.reason, 'You are not able to join this organization.');
    if (el.how === 'member') return { role: el.role, joined: false };
    const { members, pending } = await _counts(db, companyId);
    const room = L.canJoin({ seats: comp[0].seats, members, pending, fromInvite: el.how === 'invite' });
    if (!room.ok) throw fail(409, room.reason, 'Every seat is taken. Ask your admin.');
    await db.query(
      `INSERT INTO company_members (company_id, user_id, role, invited_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id, user_id) DO NOTHING`,
      [companyId, userId, el.role, el.invite ? el.invite.invited_by : null]
    );
    if (el.invite) await db.query('UPDATE company_invites SET accepted_at = NOW() WHERE id = $1', [el.invite.id]);
    return { role: el.role, joined: true };
  });
  companyGate.bust();
  _bustPlans(userId);
  return out;
}

// ── A company's admins managing their people ────────────────────────────────

async function _admins(db, companyId) {
  const { rows } = await db.query("SELECT user_id FROM company_members WHERE company_id = $1 AND role = 'admin'", [companyId]);
  return rows.map((r) => r.user_id);
}

async function setRole(companyId, targetUserId, role) {
  const r = cleanRole(role);
  if (!UUID_RE.test(String(targetUserId))) throw fail(404, 'not_found', 'No such person.');
  await withTx(async (db) => {
    await db.query('SELECT id FROM companies WHERE id = $1 FOR UPDATE', [companyId]);
    if (r === 'member' && L.wouldLeaveNoAdmin(await _admins(db, companyId), targetUserId)) {
      throw fail(409, 'last_admin', 'Make someone else an admin first.');
    }
    const { rowCount } = await db.query(
      'UPDATE company_members SET role = $1 WHERE company_id = $2 AND user_id = $3',
      [r, companyId, targetUserId]
    );
    if (!rowCount) throw fail(404, 'not_found', 'No such person.');
  });
  companyGate.bust();
}

async function removeMember(companyId, targetUserId) {
  if (!UUID_RE.test(String(targetUserId))) throw fail(404, 'not_found', 'No such person.');
  await withTx(async (db) => {
    await db.query('SELECT id FROM companies WHERE id = $1 FOR UPDATE', [companyId]);
    if (L.wouldLeaveNoAdmin(await _admins(db, companyId), targetUserId)) {
      throw fail(409, 'last_admin', 'Make someone else an admin first.');
    }
    const { rowCount } = await db.query('DELETE FROM company_members WHERE company_id = $1 AND user_id = $2', [companyId, targetUserId]);
    if (!rowCount) throw fail(404, 'not_found', 'No such person.');
  });
  companyGate.bust();
  _bustPlans(targetUserId);
}

/**
 * Delete a company for good (staff, the License Manager, 2026-11-12: "delete
 * the other companies and their licenses … delete those accounts").
 *
 * First the accounts of the people staff chose, each through
 * accountDeletion.js (billing first and fail closed, every row of theirs, the
 * sign-in identity): one billing refuses is reported and kept, never half
 * deleted. Then the company row, which takes its license, members,
 * invitations, keys, data sources and their tokens, policies, AI settings,
 * Microsoft app and activity with it (every table references it ON DELETE
 * CASCADE). Members staff did not choose stay as ordinary accounts, out of
 * the company. Nothing happens unless `confirmName` is the company's own name,
 * and only the company's own people can be deleted with it.
 */
async function deleteCompany(id, { confirmName, deleteUserIds = [] } = {}, deps = {}) {
  const company = await getCompany(id);
  if (!company) throw fail(404, 'not_found', 'No such company.');
  if (String(confirmName == null ? '' : confirmName).trim() !== company.name) {
    throw fail(400, 'confirm_mismatch', `Type the company's name, ${company.name}, to delete it.`);
  }
  if (!Array.isArray(deleteUserIds)) throw fail(400, 'bad_request', 'The accounts to delete must be a list.');
  const wanted = [...new Set(deleteUserIds.map(String))];

  const { rows: members } = await pool.query(
    `SELECT u.id, u.supabase_id, u.email
       FROM company_members m JOIN users u ON u.id = m.user_id
      WHERE m.company_id = $1`,
    [company.id]
  );
  const byId = new Map(members.map((r) => [String(r.id), r]));
  if (wanted.some((u) => !byId.has(u))) {
    throw fail(400, 'not_a_member', "Only the company's own people can be deleted with it.");
  }

  const deleteAccount = deps.deleteAccount || require('./accountDeletion').deleteAccount;
  const deleted = [];
  const refused = [];
  for (const uid of wanted) {
    const m = byId.get(uid);
    try {
      await deleteAccount({ userId: m.id, sub: m.supabase_id }, deps.accountDeps || {});
      deleted.push({ userId: m.id, email: m.email });
    } catch (e) {
      refused.push({ userId: m.id, email: m.email, code: e.code || 'failed', message: e.message });
    }
  }

  await pool.query('DELETE FROM companies WHERE id = $1', [company.id]);
  companyGate.bust();
  const gone = new Set(deleted.map((d) => String(d.userId)));
  const kept = members.filter((m) => !gone.has(String(m.id))).map((m) => ({ userId: m.id, email: m.email }));
  for (const k of kept) _bustPlans(k.userId);   // back on an ordinary plan at once
  return { company: { id: company.id, name: company.name }, deleted, kept, refused };
}

function _bustPlans(userId) {
  try {
    const pg = require('./planGate');
    if (userId) pg.bustPlan(userId);
    else if (typeof pg.bustAllPlans === 'function') pg.bustAllPlans();
  } catch {}
}

module.exports = {
  fail,
  cleanName,
  cleanEmail,
  decodeLogo,
  endsAtFromDay,
  createCompany,
  updateCompany,
  rotateKey,
  deleteCompany,
  listCompanies,
  getCompany,
  getPeople,
  getBrand,
  getLogo,
  companyByKey,
  createInvites,
  getOpenInvite,
  markInviteSent,
  revokeInvite,
  signInEligibility,
  joinOnSignIn,
  setRole,
  removeMember,
  UUID_RE,
};
