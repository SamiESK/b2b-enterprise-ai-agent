import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * ON-PREM SELF-SIGNED CERTIFICATE PINNING (ADR 0047).
 *
 * A fully on-prem server (GOFSCO) presents a self-signed certificate baked into
 * the build as SERVER_CERT_PEM. ADDING it to Node's trust store does NOT work in
 * Electron — measured on 1.0.36 and 1.0.37, the app logged the cert as trusted
 * (https.globalAgent CA, tls.createSecureContext patch) and every request still
 * failed "unable to verify the first certificate". So apiClient does not touch
 * the CA store: it pins the cert manually (rejectUnauthorized:false + a SHA-256
 * fingerprint check), which Electron cannot override. This is a source-shape
 * test, like the other apiClient regressions (apiClient needs a live network at
 * call time); the behaviour was verified with a real self-signed handshake
 * (correct cert accepted, a different cert rejected).
 */
const SRC = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apiClient.js'),
  'utf8',
);

describe('apiClient pins the on-prem certificate manually', () => {
  it('every https request goes through _pinnedRequest — no raw lib.request escapes the pin', () => {
    // The only bare `lib.request(` left is the one inside the helper itself;
    // a doc line starting with ` *` is not code.
    const bare = SRC.split('\n').filter((l) => /\blib\.request\(/.test(l) && !l.trim().startsWith('*'));
    expect(bare.length).toBe(1);
    // Each real call site (REST, the command stream, the health check).
    expect((SRC.match(/const req = _pinnedRequest\(lib,/g) || []).length).toBe(3);
  });

  it('pins by fingerprint instead of trusting the CA store', () => {
    expect(SRC).toMatch(/rejectUnauthorized:\s*false/);
    expect(SRC).toMatch(/getPeerCertificate/);
    expect(SRC).toMatch(/fingerprint256/);
    expect(SRC).toMatch(/does not match the pinned on-prem certificate/);
    // The fingerprint comes from the baked SERVER_CERT_PEM.
    expect(SRC).toMatch(/SERVER_CERT_PEM/);
    expect(SRC).toMatch(/createHash\('sha256'\)/);
  });

  it('only the pinned host is affected — public hosts validate normally', () => {
    expect(SRC).toMatch(/lib === https && options && options\.hostname === _serverPin\.host/);
  });
});
