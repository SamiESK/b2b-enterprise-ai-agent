#!/usr/bin/env node
'use strict';

/**
 * Make QuickMind's license-signing key pair (ADR 0047). Run once, on your own
 * computer, never in a shared session:
 *
 *   node server/scripts/license-keygen.js ~/qm-license-signing.pem
 *
 * Writes the PRIVATE key to the file you name (mode 600) and prints only the
 * PUBLIC key. Then:
 *   1. Put the private key in QuickMind's server secrets as LICENSE_SIGNING_KEY
 *      (AWS SSM /quickmind/production/api/LICENSE_SIGNING_KEY; one line with
 *      `base64 < file`), and keep the file somewhere safe offline.
 *   2. Paste the printed public key into server/licenseToken.js PUBLIC_KEYS.
 * Nothing secret is printed.
 */

const crypto = require('crypto');
const fs = require('fs');

const out = process.argv[2];
if (!out) { console.error('Usage: node server/scripts/license-keygen.js <file for the private key>'); process.exit(1); }
if (fs.existsSync(out)) { console.error(`${out} already exists; not overwriting a signing key.`); process.exit(1); }

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
fs.writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
console.log(`Private key written to ${out} (keep it secret; it goes in LICENSE_SIGNING_KEY).\n`);
console.log('Public key, for server/licenseToken.js PUBLIC_KEYS:\n');
console.log(publicKey.export({ type: 'spki', format: 'pem' }));
