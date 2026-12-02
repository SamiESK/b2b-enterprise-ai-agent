import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (r) => readFileSync(path.join(ROOT, r), 'utf8');
const APPS = read('.github/workflows/apps.yml');
const MAKE = read('desktop/scripts/make-client-env.js');

const buildStepEnv = (src, script) => {
  const at = src.indexOf(`run: npm run ${script}`);
  if (at === -1) return null;
  const rest = src.slice(src.lastIndexOf('\n      - name:', at));
  const end = rest.indexOf('\n      - name:', 1);
  return end === -1 ? rest : rest.slice(0, end);
};

describe('a company build carries its auth URL', () => {
  const steps = ['build:mac:company', 'build:win:company'].map((s) => [s, buildStepEnv(APPS, s)]);

  it('finds the build steps it is asserting about', () => {
    for (const [name, block] of steps) expect(block, `${name} step not found`).toBeTruthy();
  });

  it('builds every platform with an auth URL, and fails rather than shipping without one', () => {
    for (const [name, block] of steps) {
      expect(block, name).toMatch(/AUTH_URL:\s*\$\{\{\s*inputs\.api_url \|\| matrix\.client\.api\s*\}\}/);
      expect(block, name).toMatch(/QM_REQUIRE_CLIENT_ENV:\s*'1'/);
    }
  });

  it('is required BECAUSE the old name can no longer supply it', () => {
    expect(MAKE).toMatch(/'AUTH_URL',/);
    expect(MAKE).not.toMatch(/^\s*'SUPABASE_URL',/m);
  });
});

import { createRequire } from 'node:module';
const requireCjs = createRequire(import.meta.url);
const { releaseAddressProblems } = requireCjs(path.join(ROOT, 'desktop/scripts/release-address.js'));

describe('a release may only ship a production address', () => {
  it('the production addresses pass', () => {
    expect(releaseAddressProblems({
      API_BASE_URL: 'https://api.tryquickmind.com',
      AUTH_URL: 'https://api.tryquickmind.com',
      UPDATE_FEED_URL: 'https://pub-5fe1f33ffd044f149f21750c66b3f161.r2.dev/',
    })).toEqual([]);
  });

  it('a developer .env does not: plain http, this machine, a local network', () => {
    for (const val of ['http://localhost:5000', 'https://localhost:5000', 'https://127.0.0.1:5000', 'https://[::1]:5000',
      'https://192.168.1.20:5000', 'https://10.0.0.4', 'https://172.20.1.2', 'https://my-mac.local', 'http://api.tryquickmind.com']) {
      expect(releaseAddressProblems({ API_BASE_URL: val }), val).toHaveLength(1);
    }
    expect(releaseAddressProblems({ AUTH_URL: 'not a url' })[0]).toMatch(/AUTH_URL=not a url, which is not an address/);
  });

  it('an on-prem build (SERVER_CERT_PEM set) may ship its private server address', () => {
    const CERT = '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----\n';
    expect(releaseAddressProblems({
      API_BASE_URL: 'https://192.168.0.101',
      AUTH_URL: 'https://192.168.0.101',
      SERVER_CERT_PEM: CERT,
    })).toEqual([]);
    for (const val of ['https://10.20.0.5', 'https://172.16.4.9', 'https://qm.gofsco.local']) {
      expect(releaseAddressProblems({ API_BASE_URL: val, SERVER_CERT_PEM: CERT }), val).toEqual([]);
    }
    expect(releaseAddressProblems({ API_BASE_URL: 'http://192.168.0.101', SERVER_CERT_PEM: CERT })[0])
      .toMatch(/which is not https/);
    for (const val of ['https://localhost:5000', 'https://127.0.0.1', 'https://[::1]']) {
      expect(releaseAddressProblems({ API_BASE_URL: val, SERVER_CERT_PEM: CERT })[0], val)
        .toMatch(/which is this machine/);
    }
    expect(releaseAddressProblems({ API_BASE_URL: 'https://192.168.0.101' })).toHaveLength(1);
  });

  it('names each bad address, and says nothing of one that is unset', () => {
    const bad = releaseAddressProblems({ API_BASE_URL: 'http://localhost:5000', AUTH_URL: 'https://api.tryquickmind.com', UPDATE_FEED_URL: '' });
    expect(bad).toEqual(['API_BASE_URL=http://localhost:5000, which is not https']);
  });

  it('make-client-env.js refuses the build with it, only under the release flag', () => {
    expect(MAKE).toContain("const { releaseAddressProblems } = require('./release-address');");
    const gate = MAKE.slice(MAKE.indexOf("if (process.env.QM_REQUIRE_CLIENT_ENV === '1') {"));
    expect(gate).toMatch(/const bad = releaseAddressProblems\(process\.env\);\s*\n\s*if \(bad\.length\) \{[\s\S]*?process\.exit\(1\);/);
  });
});
