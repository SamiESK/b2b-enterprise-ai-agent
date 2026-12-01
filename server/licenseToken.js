'use strict';

/**
 * licenseToken.js — a self-hosted server's license, signed by QuickMind
 * (ADR 0047). Pure: no network, no database.
 *
 * A token is `qmlic1.<payload>.<signature>`, both base64url. The payload is
 * JSON; the signature is Ed25519 over the exact payload bytes. Only
 * QuickMind's servers hold the private key (LICENSE_SIGNING_KEY); the public
 * keys are written in this file, so a server on a customer's own machine can
 * check a token but cannot make or extend one, and changing what it trusts
 * means changing QuickMind's code, not a setting.
 *
 * Payload: { v: 1, lic, name, keyHash, status, seats, issuedAt, validUntil }
 *   lic        the on-prem license's id at QuickMind
 *   keyHash    sha256 of the server's own license key, so one customer's
 *              token is worthless on another customer's server
 *   status     'active' | 'paused' (paused = every request refused)
 *   seats      the most members the server's organization may have
 *   validUntil issuedAt + the offline grace (7 days): after it, with no newer
 *              token, the server refuses every request
 */

const crypto = require('crypto');

const PREFIX = 'qmlic1';
const GRACE_DAYS = 7;
const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;

// QuickMind's license-signing public keys (Ed25519, SPKI PEM). The private
// half lives only in QuickMind's server secrets (LICENSE_SIGNING_KEY), made by
// `node server/scripts/license-keygen.js`. More than one is allowed so a key
// can be replaced without stranding servers on the old one. EMPTY = no token
// verifies, so a self-hosted server refuses everything (fail closed) until
// the real key is written here.
const PUBLIC_KEYS = [
  // 2026-11-25, made by the owner with license-keygen.js; private half in
  // SSM /quickmind/production/api/LICENSE_SIGNING_KEY.
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA/d3O01GfHhIbSzFEN73J/eUEmyLiK3jt2J0EeSuNifE=
-----END PUBLIC KEY-----
`,
];

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/** The key's stored form, the same as a company key's (enterpriseLicense). */
function hashKey(licenseKey) {
  return require('./enterpriseLicense').hashLicenseKey(licenseKey);
}

/** Sign a payload with an Ed25519 private key (PEM or KeyObject). */
function sign(payload, privateKey) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const key = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  const sig = crypto.sign(null, body, key);
  return `${PREFIX}.${b64u(body)}.${b64u(sig)}`;
}

/**
 * The payload of a token whose signature one of `publicKeys` vouches for, or
 * null. Never throws: anything malformed is simply not a license.
 */
function verify(token, publicKeys = PUBLIC_KEYS) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  let body, sig;
  try { body = Buffer.from(parts[1], 'base64url'); sig = Buffer.from(parts[2], 'base64url'); } catch { return null; }
  if (!body.length || sig.length !== 64) return null;
  const ok = (publicKeys || []).some((pem) => {
    try { return crypto.verify(null, body, typeof pem === 'string' ? crypto.createPublicKey(pem) : pem, sig); } catch { return false; }
  });
  if (!ok) return null;
  try {
    const p = JSON.parse(body.toString('utf8'));
    return p && p.v === 1 ? p : null;
  } catch { return null; }
}

// A server's clock may run a little behind QuickMind's.
const SKEW_MS = 10 * 60 * 1000;

/**
 * Whether a verified payload lets this server serve now.
 * @returns {{ ok: boolean, reason: string|null, seats?: number }}
 */
function judge(payload, { keyHash, now = Date.now(), lastSeen = 0 } = {}) {
  if (!payload) return { ok: false, reason: 'license_unverified' };
  if (!keyHash || payload.keyHash !== keyHash) return { ok: false, reason: 'license_unverified' };
  // A clock set back to stretch the grace: the server has already seen a later time.
  if (lastSeen && now < lastSeen - 60 * 60 * 1000) return { ok: false, reason: 'license_clock' };
  if (!(payload.issuedAt <= now + SKEW_MS)) return { ok: false, reason: 'license_clock' };
  if (payload.status === 'paused') return { ok: false, reason: 'license_paused' };
  if (payload.status !== 'active') return { ok: false, reason: 'license_inactive' };
  if (!(now < payload.validUntil)) return { ok: false, reason: 'license_offline' };
  const seats = Number(payload.seats);
  if (!Number.isInteger(seats) || seats < 1) return { ok: false, reason: 'license_unreadable' };
  return { ok: true, reason: null, seats };
}

module.exports = { sign, verify, judge, hashKey, PUBLIC_KEYS, PREFIX, GRACE_DAYS, GRACE_MS };
