'use strict';


const crypto = require('crypto');

const PREFIX = 'qmlic1';
const GRACE_DAYS = 7;
const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;

const PUBLIC_KEYS = [
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA/d3O01GfHhIbSzFEN73J/eUEmyLiK3jt2J0EeSuNifE=
-----END PUBLIC KEY-----
`,
];

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function hashKey(licenseKey) {
  return require('./enterpriseLicense').hashLicenseKey(licenseKey);
}

function sign(payload, privateKey) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const key = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  const sig = crypto.sign(null, body, key);
  return `${PREFIX}.${b64u(body)}.${b64u(sig)}`;
}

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

const SKEW_MS = 10 * 60 * 1000;

function judge(payload, { keyHash, now = Date.now(), lastSeen = 0 } = {}) {
  if (!payload) return { ok: false, reason: 'license_unverified' };
  if (!keyHash || payload.keyHash !== keyHash) return { ok: false, reason: 'license_unverified' };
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
