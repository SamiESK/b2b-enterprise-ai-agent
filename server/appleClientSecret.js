'use strict';

/**
 * appleClientSecret.js — the "client secret" for Sign in with Apple (ADR 0027).
 *
 * Apple never issues one. It is a JWT the developer signs with the Sign in
 * with Apple key (the .p8, an ES256 key), naming the team, the key and the
 * Services ID, and Apple refuses one that lives longer than six months
 * (15777000 seconds). GoTrue takes it as-is (GOTRUE_EXTERNAL_APPLE_SECRET) and
 * cannot renew it, so a stored secret is an outage on a timer. The host mints
 * a fresh one from the key whenever it writes GoTrue's environment instead
 * (infra/host/stack/bin/apple-secret.sh: every deploy, and monthly).
 *
 * Pure apart from node:crypto; tested by verifying real signatures.
 */

const crypto = require('crypto');

const APPLE_AUDIENCE = 'https://appleid.apple.com';
const MAX_TTL_SEC = 15777000;   // Apple's own limit, about 182 days
const DEFAULT_TTL_DAYS = 150;   // well inside it, so a monthly refresh is never close

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

/**
 * @param {object} o
 * @param {string} o.teamId     10-character Apple Team ID (the JWT's iss)
 * @param {string} o.keyId      10-character Key ID of the .p8 (the header's kid)
 * @param {string} o.clientId   the Services ID (the JWT's sub)
 * @param {string} o.privateKey the .p8 contents (PKCS#8 PEM, P-256)
 * @returns {string} the signed client secret
 */
function mintAppleClientSecret({ teamId, keyId, clientId, privateKey, nowSec = Math.floor(Date.now() / 1000), ttlDays = DEFAULT_TTL_DAYS }) {
  const checks = [
    ['teamId', teamId, /^[A-Z0-9]{10}$/],
    ['keyId', keyId, /^[A-Z0-9]{10}$/],
    ['clientId', clientId, /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/],
  ];
  for (const [name, value, re] of checks) {
    if (typeof value !== 'string' || !re.test(value)) throw new Error(`Apple client secret: ${name} is missing or malformed`);
  }
  const ttl = Math.min(Math.round(Number(ttlDays) * 86400), MAX_TTL_SEC);
  if (!(ttl > 0)) throw new Error('Apple client secret: ttlDays must be a positive number');

  let key;
  try { key = crypto.createPrivateKey(privateKey); } catch { throw new Error('Apple client secret: the key is not a readable private key'); }
  const curve = key.asymmetricKeyDetails && key.asymmetricKeyDetails.namedCurve;
  if (key.asymmetricKeyType !== 'ec' || curve !== 'prime256v1') {
    throw new Error('Apple client secret: the key is not a P-256 EC key (a Sign in with Apple .p8 is)');
  }

  const header = { alg: 'ES256', kid: keyId };
  const payload = { iss: teamId, iat: nowSec, exp: nowSec + ttl, aud: APPLE_AUDIENCE, sub: clientId };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  // A JWS carries ECDSA as raw r||s, not the DER that sign() returns by default.
  const signature = crypto.sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${b64url(signature)}`;
}

module.exports = { mintAppleClientSecret, APPLE_AUDIENCE, MAX_TTL_SEC, DEFAULT_TTL_DAYS };

// Run directly: node server/appleClientSecret.js — what infra/host/stack/bin/
// apple-secret.sh runs inside the API image, so the host needs nothing to sign
// it. It lives here, not in server/scripts, because .dockerignore leaves
// server/scripts out of the image: run from there, it never existed (the
// first Sign in with Apple deploy).
//
//   APPLE_SIGNIN_KEY      the .p8 contents          (required)
//   APPLE_SIGNIN_KEY_ID   its 10-character Key ID   (required)
//   APPLE_TEAM_ID         the Apple Team ID         (required)
//   APPLE_SERVICES_ID     the Services ID           (required)
//   APPLE_SECRET_TTL_DAYS days it lives             (default 150, at most ~182)
//
// Prints the secret alone on stdout, or exits 1 with a reason that never
// includes the key.
if (require.main === module) {
  try {
    const env = process.env;
    const secret = mintAppleClientSecret({
      privateKey: env.APPLE_SIGNIN_KEY || '',
      keyId: env.APPLE_SIGNIN_KEY_ID,
      teamId: env.APPLE_TEAM_ID,
      clientId: env.APPLE_SERVICES_ID,
      ...(env.APPLE_SECRET_TTL_DAYS ? { ttlDays: Number(env.APPLE_SECRET_TTL_DAYS) } : {}),
    });
    process.stdout.write(`${secret}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
