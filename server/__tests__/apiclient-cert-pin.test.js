import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apiClient.js'),
  'utf8',
);

describe('apiClient pins the on-prem certificate manually', () => {
  it('every https request goes through _pinnedRequest — no raw lib.request escapes the pin', () => {
    const bare = SRC.split('\n').filter((l) => /\blib\.request\(/.test(l) && !l.trim().startsWith('*'));
    expect(bare.length).toBe(1);
    expect((SRC.match(/const req = _pinnedRequest\(lib,/g) || []).length).toBe(3);
  });

  it('pins by fingerprint instead of trusting the CA store', () => {
    expect(SRC).toMatch(/rejectUnauthorized:\s*false/);
    expect(SRC).toMatch(/getPeerCertificate/);
    expect(SRC).toMatch(/fingerprint256/);
    expect(SRC).toMatch(/does not match the pinned on-prem certificate/);
    expect(SRC).toMatch(/SERVER_CERT_PEM/);
    expect(SRC).toMatch(/createHash\('sha256'\)/);
  });

  it('only the pinned host is affected — public hosts validate normally', () => {
    expect(SRC).toMatch(/lib === https && options && options\.hostname === _serverPin\.host/);
  });
});
