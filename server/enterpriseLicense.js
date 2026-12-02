'use strict';


const crypto = require('crypto');

const KEY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const KEY_GROUPS = 4;
const KEY_GROUP_LEN = 5;

const ROLES = Object.freeze(['admin', 'member']);
const LICENSE_STATUSES = Object.freeze(['active', 'paused']);

function generateLicenseKey(randomBytes = crypto.randomBytes) {
  const n = KEY_GROUPS * KEY_GROUP_LEN;
  const bytes = randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) {
    out += KEY_ALPHABET[bytes[i] & 31];
    if ((i + 1) % KEY_GROUP_LEN === 0 && i + 1 < n) out += '-';
  }
  return out;
}

function normalizeLicenseKey(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== KEY_GROUPS * KEY_GROUP_LEN) return null;
  for (const ch of s) if (!KEY_ALPHABET.includes(ch)) return null;
  return s;
}

function hashLicenseKey(raw) {
  const k = normalizeLicenseKey(raw);
  if (!k) return null;
  return crypto.createHash('sha256').update(k).digest('hex');
}

function licenseKeyHint(raw) {
  const k = normalizeLicenseKey(raw);
  return k ? k.slice(-KEY_GROUP_LEN) : null;
}

function _onprem() { return require('./onpremLicense').current(); }
function _seats(seats) { return Number(require('./onpremLicense').seatsFor(seats)); }

function licenseState(license, now = Date.now()) {
  const onprem = _onprem();
  if (onprem && !onprem.ok) return { ok: false, reason: onprem.reason };
  if (!license || typeof license !== 'object') return { ok: false, reason: 'license_missing' };
  if (license.status === 'paused') return { ok: false, reason: 'license_paused' };
  if (license.status !== 'active') return { ok: false, reason: 'license_inactive' };
  const t = typeof now === 'number' ? now : new Date(now).getTime();
  if (license.starts_at) {
    const s = new Date(license.starts_at).getTime();
    if (!Number.isFinite(s)) return { ok: false, reason: 'license_unreadable' };
    if (t < s) return { ok: false, reason: 'license_not_started' };
  }
  if (license.ends_at) {
    const e = new Date(license.ends_at).getTime();
    if (!Number.isFinite(e)) return { ok: false, reason: 'license_unreadable' };
    if (t >= e) return { ok: false, reason: 'license_ended' };
  }
  const seats = Number(license.seats);
  if (!Number.isInteger(seats) || seats < 1) return { ok: false, reason: 'license_unreadable' };
  return { ok: true, reason: null };
}

function canInvite({ seats, members, pending, adding = 1 }) {
  const s = _seats(seats), m = Number(members) || 0, p = Number(pending) || 0, a = Number(adding) || 0;
  if (!Number.isInteger(s) || s < 1) return { ok: false, reason: 'license_unreadable', left: 0 };
  const left = Math.max(0, s - m - p);
  return a <= left ? { ok: true, reason: null, left } : { ok: false, reason: 'seats_full', left };
}

function canJoin({ seats, members, pending, fromInvite }) {
  const s = _seats(seats), m = Number(members) || 0, p = Number(pending) || 0;
  if (!Number.isInteger(s) || s < 1) return { ok: false, reason: 'license_unreadable' };
  const taken = fromInvite ? m : m + p;
  return taken < s ? { ok: true, reason: null } : { ok: false, reason: 'seats_full' };
}

function emailDomain(email) {
  if (typeof email !== 'string') return null;
  const at = email.lastIndexOf('@');
  if (at < 1 || at === email.length - 1) return null;
  return email.slice(at + 1).trim().toLowerCase() || null;
}

function emailInDomains(email, domains) {
  const d = emailDomain(email);
  if (!d || !Array.isArray(domains)) return false;
  return domains.some((x) => typeof x === 'string' && x.trim().toLowerCase() === d);
}

function normalizeDomain(raw) {
  if (typeof raw !== 'string') return null;
  const d = raw.trim().toLowerCase().replace(/^@/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : null;
}

function wouldLeaveNoAdmin(admins, userId) {
  const list = Array.isArray(admins) ? admins : [];
  return list.length <= 1 && list.includes(userId);
}

module.exports = {
  KEY_ALPHABET,
  ROLES,
  LICENSE_STATUSES,
  generateLicenseKey,
  normalizeLicenseKey,
  hashLicenseKey,
  licenseKeyHint,
  licenseState,
  canInvite,
  canJoin,
  emailDomain,
  emailInDomains,
  normalizeDomain,
  wouldLeaveNoAdmin,
};
