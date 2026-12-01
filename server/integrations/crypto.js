'use strict';

/**
 * integrations/crypto.js — AES-256-GCM encryption for OAuth tokens.
 *
 * Tokens are encrypted at rest in the DB. The key is a 64-char hex string
 * stored in INTEGRATION_ENCRYPTION_KEY env var.
 *
 * Generate a key: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 *
 * Format: iv(24 hex) + ':' + authTag(32 hex) + ':' + ciphertext(hex)
 */

const crypto    = require('crypto');
const ALGORITHM = 'aes-256-gcm';
const ENV_KEY   = 'INTEGRATION_ENCRYPTION_KEY';

function getKey() {
  const hex = process.env[ENV_KEY];
  if (!hex) {
    throw new Error(
      `${ENV_KEY} is not set. Generate one with:\n` +
      `  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
    );
  }
  if (hex.length !== 64) {
    throw new Error(`${ENV_KEY} must be a 64-character hex string (got ${hex.length} chars)`);
  }
  return Buffer.from(hex, 'hex');
}

function encrypt(plaintext) {
  if (!plaintext) return null;
  const key    = getKey();
  const iv     = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const enc    = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag    = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decrypt(ciphertext) {
  if (!ciphertext) return null;
  try {
    const parts = ciphertext.split(':');
    if (parts.length !== 3) return null;
    const [ivHex, tagHex, encHex] = parts;
    const key      = getKey();
    const iv       = Buffer.from(ivHex, 'hex');
    const tag      = Buffer.from(tagHex, 'hex');
    const enc      = Buffer.from(encHex, 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    return decipher.update(enc).toString('utf8') + decipher.final('utf8');
  } catch {
    return null;
  }
}

/** Returns true if INTEGRATION_ENCRYPTION_KEY is configured. */
function isConfigured() {
  const hex = process.env[ENV_KEY];
  return typeof hex === 'string' && hex.length === 64;
}

module.exports = { encrypt, decrypt, isConfigured };
