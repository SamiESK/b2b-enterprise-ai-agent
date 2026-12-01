'use strict';

/**
 * companyGate.js — whether a signed-in person belongs to a company, and
 * whether that company's license lets them use the app right now (ADR 0037).
 *
 * authenticate.js asks this on every request, after the token is verified:
 *
 *   - a member of a company whose license is not active (paused, ended, not
 *     started, unreadable) gets 403 `license_inactive` everywhere except the
 *     few routes that explain it (`authenticate.allowInactiveLicense`);
 *   - a request from a company's own app carries `x-company-id`, and a person
 *     who is not a member of THAT company gets 403 `not_a_member`: someone
 *     removed by their admin cannot keep using the company's app as a plain
 *     account, and nobody can sign a personal account into it;
 *   - everyone else (the consumer app, no header, no membership) passes.
 *
 * One read per person per 30 s, like planGate. A read that fails refuses a
 * company's own app (503 `license_unverified`), never waves it through
 * (CLAUDE.md invariant 1). A request from QuickMind's own apps goes on as it
 * did before companies existed: the gate cannot tell it anything then, and
 * everything billable behind it (quota, plan) still refuses what it cannot
 * read. Changes to a company or its people clear the cache at once (bust()),
 * so a paused license or a removed member takes effect on the next request in
 * this process; other processes follow within the TTL.
 */

const { pool } = require('./db');
const logger = require('./logger');
const { licenseState } = require('./enterpriseLicense');

const TTL_MS = 30_000;
const _cache = new Map();   // sub → { at, m }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a person who cannot use the app is told. No product name in any of it. */
const LICENSE_MESSAGES = {
  license_paused: "Your organization's access is paused. Ask your admin.",
  license_ended: "Your organization's license has ended. Ask your admin.",
  license_not_started: "Your organization's license hasn't started yet.",
};
const LICENSE_FALLBACK = "Your organization's license isn't active. Ask your admin.";
// A self-hosted server's own license (ADR 0047).
const ONPREM_MESSAGES = {
  license_paused: "Your organization's access is paused. Ask your admin.",
  license_offline: "This server hasn't been able to confirm its license for 7 days. Ask your IT team to check its internet connection.",
  license_clock: "This server's clock is wrong, so its license can't be confirmed. Ask your IT team.",
};
const ONPREM_FALLBACK = "This server's license couldn't be confirmed. Ask your IT team.";

/**
 * The person's company, or null. Throws when the database cannot answer, so
 * the caller can refuse rather than guess.
 *
 * @returns {Promise<null | { companyId, role, userId, name, license: { status, seats, starts_at, ends_at } }>}
 */
async function membershipForSub(sub) {
  if (!sub) return null;
  const now = Date.now();
  const c = _cache.get(sub);
  if (c && now - c.at < TTL_MS) return c.m;
  const { rows } = await pool.query(
    `SELECT cm.company_id, cm.role, u.id AS user_id, c.name, c.status, c.seats, c.starts_at, c.ends_at
       FROM users u
       JOIN company_members cm ON cm.user_id = u.id
       JOIN companies c ON c.id = cm.company_id
      WHERE u.supabase_id = $1
      LIMIT 1`,
    [sub]
  );
  const r = rows[0];
  const m = r ? {
    companyId: r.company_id,
    role: r.role,
    userId: r.user_id,
    name: r.name,
    license: { status: r.status, seats: r.seats, starts_at: r.starts_at, ends_at: r.ends_at },
  } : null;
  if (_cache.size > 10_000) _cache.clear();
  _cache.set(sub, { at: now, m });
  return m;
}

/** Forget cached answers: one person's, or everyone's. */
function bust(sub) {
  if (sub) _cache.delete(sub); else _cache.clear();
}

/**
 * The verdict for one request, pure apart from the read. `appCompanyId` is
 * the request's `x-company-id` (a company's own app sends it), `allowInactive`
 * the route's opt-out for the screens that explain a stopped license.
 *
 * @returns {{ ok: true, member: object|null } | { ok: false, status: number, body: object }}
 */
function verdict({ member, appCompanyId, allowInactive }) {
  if (appCompanyId) {
    if (!member || member.companyId !== appCompanyId) {
      return { ok: false, status: 403, body: { error: "This account isn't part of this organization.", code: 'not_a_member' } };
    }
  }
  if (!member) return { ok: true, member: null };
  const st = licenseState(member.license);
  if (!st.ok && !allowInactive) {
    return { ok: false, status: 403, body: { error: LICENSE_MESSAGES[st.reason] || LICENSE_FALLBACK, code: 'license_inactive', reason: st.reason } };
  }
  return { ok: true, member: { ...member, licenseOk: st.ok, licenseReason: st.reason } };
}

/** The company id a request says it comes from, when it is one. */
function appCompanyIdOf(req) {
  const v = (req.get && req.get('x-company-id')) || '';
  return UUID_RE.test(v) ? v.toLowerCase() : null;
}

/**
 * Run the gate for a request whose token authenticate.js has verified. Sets
 * req.company on a member and answers the request itself when it refuses.
 * Returns true to go on.
 */
async function gate(req, res, user) {
  // A self-hosted server whose license QuickMind paused, or that has had no
  // fresh signed license for 7 days, serves nobody (ADR 0047): the kill switch.
  const onprem = require('./onpremLicense').current();
  if (onprem && !onprem.ok) {
    res.status(403).json({ error: ONPREM_MESSAGES[onprem.reason] || ONPREM_FALLBACK, code: 'license_inactive', reason: onprem.reason });
    return false;
  }
  const appCompanyId = appCompanyIdOf(req);
  let member;
  try {
    member = await membershipForSub(user.sub);
  } catch (e) {
    if (!appCompanyId) {
      logger.warn('company', `membership read failed; QuickMind's own app goes on: ${e && e.message}`);
      return true;
    }
    res.status(503).json({ error: 'Could not check your account right now. Try again.', code: 'license_unverified' });
    return false;
  }
  const v = verdict({ member, appCompanyId, allowInactive: !!req._allowInactiveLicense });
  if (!v.ok) {
    res.status(v.status).json(v.body);
    return false;
  }
  if (v.member) {
    req.company = { id: v.member.companyId, role: v.member.role, name: v.member.name, licenseOk: v.member.licenseOk, licenseReason: v.member.licenseReason };
    // Their app's version and update state, and when they were last seen, for
    // the activity console (at most every 5 minutes each; never blocks).
    try { require('./companyActivity').seen(req); } catch { /* a detail */ }
  }
  return true;
}

module.exports = { membershipForSub, bust, verdict, gate, appCompanyIdOf, LICENSE_MESSAGES, UUID_RE };
