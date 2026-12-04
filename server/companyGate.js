'use strict';


const { pool } = require('./db');
const logger = require('./logger');
const { licenseState } = require('./enterpriseLicense');

const TTL_MS = 30_000;
const _cache = new Map();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LICENSE_MESSAGES = {
  license_paused: "Your organization's access is paused. Ask your admin.",
  license_ended: "Your organization's license has ended. Ask your admin.",
  license_not_started: "Your organization's license hasn't started yet.",
};
const LICENSE_FALLBACK = "Your organization's license isn't active. Ask your admin.";
const ONPREM_MESSAGES = {
  license_paused: "Your organization's access is paused. Ask your admin.",
  license_offline: "This server hasn't been able to confirm its license for 7 days. Ask your IT team to check its internet connection.",
  license_clock: "This server's clock is wrong, so its license can't be confirmed. Ask your IT team.",
};
const ONPREM_FALLBACK = "This server's license couldn't be confirmed. Ask your IT team.";

async function membershipForSub(sub) {
  if (!sub) return null;
  const now = Date.now();
  const c = _cache.get(sub);
  if (c && now - c.at < TTL_MS) return c.m;
  const { rows } = await pool.query(
    `SELECT cm.company_id, cm.role, u.id AS user_id, c.name, c.agent_name, c.status, c.seats, c.starts_at, c.ends_at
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
    agentName: r.agent_name || null,
    license: { status: r.status, seats: r.seats, starts_at: r.starts_at, ends_at: r.ends_at },
  } : null;
  if (_cache.size > 10_000) _cache.clear();
  _cache.set(sub, { at: now, m });
  return m;
}

function bust(sub) {
  if (sub) _cache.delete(sub); else _cache.clear();
}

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

function appCompanyIdOf(req) {
  const v = (req.get && req.get('x-company-id')) || '';
  return UUID_RE.test(v) ? v.toLowerCase() : null;
}

async function gate(req, res, user) {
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
    req.company = { id: v.member.companyId, role: v.member.role, name: v.member.name, agentName: v.member.agentName || null, licenseOk: v.member.licenseOk, licenseReason: v.member.licenseReason };
    try { require('./companyActivity').seen(req); } catch { }
  }
  return true;
}

module.exports = { membershipForSub, bust, verdict, gate, appCompanyIdOf, LICENSE_MESSAGES, UUID_RE };
