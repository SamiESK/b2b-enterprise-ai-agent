#!/usr/bin/env node
'use strict';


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
