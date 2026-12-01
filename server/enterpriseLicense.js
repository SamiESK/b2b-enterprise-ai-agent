'use strict';

/**
 * enterpriseLicense.js — what a company's license allows (ADR 0037). Pure: the
 * staff License Manager, the invite and sign-in routes and the per-request
 * licence check all take their answers here, so one rule decides "may this
 * company's people use the app right now" and "is there a seat".
 *
 * A LICENSE KEY IS AN IDENTIFIER, NOT A PASS. It tells an app that was not
 * built for a company which company it belongs to (the per-company build has
 * it inside). It never lets anyone in: an invite, or the company's email
 * domain when its admin allows that, is the only way to become a member, and
 * every way in is proved by a code sent to that address.
 *
 * Keys are 20 characters from Crockford's base-32 alphabet (no I, L, O or U,
 * so nothing reads as 1 or 0), in four groups of five: about 100 bits, so a
 * plain SHA-256 is enough to store them (there is nothing to brute-force from
 * a hash of 100 random bits). The database keeps the hash and the last group,
 * which the License Manager shows so staff can tell keys apart; the whole key
 * is shown once, when it is made.
 */

const crypto = require('crypto');

const KEY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';   // Crockford base 32
const KEY_GROUPS = 4;
const KEY_GROUP_LEN = 5;

const ROLES = Object.freeze(['admin', 'member']);
const LICENSE_STATUSES = Object.freeze(['active', 'paused']);

/** A new license key, e.g. "7KQ2M-9FXZ4-M4TPA-H8C3D". */
function generateLicenseKey(randomBytes = crypto.randomBytes) {
  const n = KEY_GROUPS * KEY_GROUP_LEN;
  const bytes = randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) {
    // 256 is a multiple of 32, so taking the low five bits is unbiased.
    out += KEY_ALPHABET[bytes[i] & 31];
    if ((i + 1) % KEY_GROUP_LEN === 0 && i + 1 < n) out += '-';
  }
  return out;
}

/**
 * A key as typed, made comparable: upper case, no spaces or dashes, and the
 * letters people confuse with digits read as Crockford reads them (O → 0,
 * I and L → 1). Null when it cannot be one of our keys.
 */
function normalizeLicenseKey(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== KEY_GROUPS * KEY_GROUP_LEN) return null;
  for (const ch of s) if (!KEY_ALPHABET.includes(ch)) return null;
  return s;
}

/** The stored form of a key: hex SHA-256 of its normalized text. */
function hashLicenseKey(raw) {
  const k = normalizeLicenseKey(raw);
  if (!k) return null;
  return crypto.createHash('sha256').update(k).digest('hex');
}

/** The last group, which staff see beside a license ("…H8C3D"). */
function licenseKeyHint(raw) {
  const k = normalizeLicenseKey(raw);
  return k ? k.slice(-KEY_GROUP_LEN) : null;
}

// The on-prem verdict (onpremLicense.js), null on QuickMind's own servers.
// Required lazily: onpremLicense reaches this file through licenseToken.
function _onprem() { return require('./onpremLicense').current(); }
// The seats to enforce: on a self-hosted server, never more than the license sold.
function _seats(seats) { return Number(require('./onpremLicense').seatsFor(seats)); }

/**
 * Whether a license lets its company's people in now. `ends_at` is the first
 * moment it no longer does (the License Manager stores the end of the chosen
 * day). Anything missing or unreadable is a refusal: the gates that read this
 * fail closed (CLAUDE.md invariant 1).
 */
function licenseState(license, now = Date.now()) {
  // A self-hosted server answers to QuickMind's signed license first (ADR
  // 0047): paused there, or no fresh token, and no company on it may serve.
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

/**
 * Whether `adding` more people can be invited: members and invites still
 * waiting both hold a seat, so an admin learns about the limit when inviting,
 * not when a colleague tries to sign in.
 */
function canInvite({ seats, members, pending, adding = 1 }) {
  const s = _seats(seats), m = Number(members) || 0, p = Number(pending) || 0, a = Number(adding) || 0;
  if (!Number.isInteger(s) || s < 1) return { ok: false, reason: 'license_unreadable', left: 0 };
  const left = Math.max(0, s - m - p);
  return a <= left ? { ok: true, reason: null, left } : { ok: false, reason: 'seats_full', left };
}

/**
 * Whether one more person can become a member. An invite already holds its
 * seat, so joining from one only needs the members to fit; joining by email
 * domain holds none, so the waiting invites count too. Seats lowered below the
 * people already in stop new joins and never remove anyone.
 */
function canJoin({ seats, members, pending, fromInvite }) {
  const s = _seats(seats), m = Number(members) || 0, p = Number(pending) || 0;
  if (!Number.isInteger(s) || s < 1) return { ok: false, reason: 'license_unreadable' };
  const taken = fromInvite ? m : m + p;
  return taken < s ? { ok: true, reason: null } : { ok: false, reason: 'seats_full' };
}

/** The lower-case domain of an address, or null. */
function emailDomain(email) {
  if (typeof email !== 'string') return null;
  const at = email.lastIndexOf('@');
  if (at < 1 || at === email.length - 1) return null;
  return email.slice(at + 1).trim().toLowerCase() || null;
}

/** Whether an address belongs to one of the company's domains (exact match). */
function emailInDomains(email, domains) {
  const d = emailDomain(email);
  if (!d || !Array.isArray(domains)) return false;
  return domains.some((x) => typeof x === 'string' && x.trim().toLowerCase() === d);
}

/** A domain as staff typed it ("@Acme.com ", "acme.com"), or null. */
function normalizeDomain(raw) {
  if (typeof raw !== 'string') return null;
  const d = raw.trim().toLowerCase().replace(/^@/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : null;
}

/**
 * Whether removing or demoting `userId` would leave the company with no admin.
 * `admins` is the list of current admin user ids.
 */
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
