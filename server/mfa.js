'use strict';

/**
 * mfa.js — the pure half of two-step verification (ADR 0010).
 *
 * GoTrue owns the factor: enrolment, the TOTP secret, the challenge, the
 * verify, and the assurance level it stamps on the session (`aal` claim:
 * aal1 = password only, aal2 = password + second step). What GoTrue does NOT
 * do is refuse an aal1 session for a user who has a factor — that is the
 * application's call, and this API is where it is made (middleware/
 * authenticate.js). It also has no recovery codes; routes/mfa.js adds them,
 * hashed, and this file holds the code shapes.
 *
 * No I/O here, so every rule is unit-tested directly.
 */

const crypto = require('crypto');

/** Unsigned JWT payload read. GoTrue has already verified the signature by
 *  answering /user for this token; we only need to READ the claims it put in. */
function decodeJwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** 'aal1' | 'aal2' — anything unreadable counts as aal1 (never as more). */
function sessionAal(token) {
  const p = decodeJwtPayload(token);
  return p && p.aal === 'aal2' ? 'aal2' : 'aal1';
}

/** GoTrue's /user lists factors; only a VERIFIED one counts as enrolled. An
 *  unverified factor is an enrolment the user abandoned before the first code. */
function hasVerifiedFactor(user) {
  const factors = user && Array.isArray(user.factors) ? user.factors : [];
  return factors.some((f) => f && f.status === 'verified');
}

/**
 * The gate. Enrolled + not aal2 → the session skipped the second step.
 * FAILS CLOSED: an unreadable token is aal1, and aal1 with a factor is refused.
 */
function mfaRequired({ aal, enrolled }) {
  return !!enrolled && aal !== 'aal2';
}

// ── Recovery codes ───────────────────────────────────────────────────────────
// Eight codes of eight characters from an alphabet without look-alikes
// (no 0/O, 1/I/L), shown as xxxx-xxxx. Stored only as SHA-256; the plaintext
// exists once, in the response that shows them.

const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const RECOVERY_CODE_COUNT = 8;
const RECOVERY_CODE_LEN = 8;

function generateRecoveryCode() {
  const bytes = crypto.randomBytes(RECOVERY_CODE_LEN);
  let s = '';
  for (let i = 0; i < RECOVERY_CODE_LEN; i++) s += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

function generateRecoveryCodes(n = RECOVERY_CODE_COUNT) {
  const out = new Set();
  while (out.size < n) out.add(generateRecoveryCode());
  return [...out];
}

/** What the user typed → what was generated: case, spaces and the dash are
 *  noise. Anything that is not a code after that is an empty string. */
function normalizeRecoveryCode(input) {
  const s = String(input == null ? '' : input).toLowerCase().replace(/[^a-z0-9]/g, '');
  return s.length === RECOVERY_CODE_LEN ? s : '';
}

function hashRecoveryCode(code) {
  const n = normalizeRecoveryCode(code);
  if (!n) return null;
  return crypto.createHash('sha256').update(`qm-recovery:${n}`).digest('hex');
}

module.exports = {
  decodeJwtPayload, sessionAal, hasVerifiedFactor, mfaRequired,
  generateRecoveryCodes, normalizeRecoveryCode, hashRecoveryCode,
  RECOVERY_CODE_COUNT, RECOVERY_CODE_LEN, RECOVERY_ALPHABET,
};
