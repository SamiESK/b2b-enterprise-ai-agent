'use strict';


const crypto = require('crypto');

const APPLE_AUDIENCE = 'https://appleid.apple.com';
const MAX_TTL_SEC = 15777000;
const DEFAULT_TTL_DAYS = 150;

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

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
  const signature = crypto.sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${b64url(signature)}`;
}

module.exports = { mintAppleClientSecret, APPLE_AUDIENCE, MAX_TTL_SEC, DEFAULT_TTL_DAYS };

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
