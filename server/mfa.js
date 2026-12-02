'use strict';


const crypto = require('crypto');

function decodeJwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function sessionAal(token) {
  const p = decodeJwtPayload(token);
  return p && p.aal === 'aal2' ? 'aal2' : 'aal1';
}

function hasVerifiedFactor(user) {
  const factors = user && Array.isArray(user.factors) ? user.factors : [];
  return factors.some((f) => f && f.status === 'verified');
}

function mfaRequired({ aal, enrolled }) {
  return !!enrolled && aal !== 'aal2';
}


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
