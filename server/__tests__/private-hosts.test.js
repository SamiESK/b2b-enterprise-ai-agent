import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';

// ── A SELF-HOSTED SERVER REACHES ITS OWN NETWORK, AND ONLY WHAT IS LISTED ─────
// GOFSCO's data sources are inside their network; that is why the server goes
// there (ADR 0047). safeFetch refuses private addresses (SSRF), which would
// refuse them all. QM_PRIVATE_HOSTS lists what that one server may reach.

const require_ = createRequire(import.meta.url);
const S = require_('../safeFetch');
const lookup = (host, results) => new Promise((resolve) => {
  const dns = require_('dns');
  const orig = dns.lookup;
  dns.lookup = (_h, _o, cb) => cb(null, results.map((a) => ({ address: a, family: 4 })));
  S._guardedLookup(host, { all: true }, (err, list) => { dns.lookup = orig; resolve(err ? err.message : list); });
});

afterEach(() => { delete process.env.QM_PRIVATE_HOSTS; });

describe('QuickMind\'s own servers: nothing changes', () => {
  it('private addresses, .local names and http are refused', async () => {
    expect(() => S.checkUrl('https://10.1.2.3/mcp')).toThrow();
    expect(() => S.checkUrl('https://compass.corp.local/mcp')).toThrow();
    expect(() => S.checkUrl('http://example.com/')).toThrow();
    expect(await lookup('compass.corp.com', ['10.1.2.3'])).toMatch(/may not reach/);
  });
});

describe('a self-hosted server with QM_PRIVATE_HOSTS', () => {
  it('a listed host name may resolve to a private address, and use http', async () => {
    process.env.QM_PRIVATE_HOSTS = 'compass.corp.local, 10.20.0.0/16';
    expect(S.checkUrl('https://compass.corp.local/mcp').hostname).toBe('compass.corp.local');
    expect(S.checkUrl('http://compass.corp.local:8080/mcp').protocol).toBe('http:');
    expect(await lookup('compass.corp.local', ['10.9.9.9'])).toEqual([{ address: '10.9.9.9', family: 4 }]);
  });
  it('a listed range lets any name resolving inside it through; outside it stays refused', async () => {
    process.env.QM_PRIVATE_HOSTS = '10.20.0.0/16';
    expect(await lookup('files.corp.com', ['10.20.5.6'])).toEqual([{ address: '10.20.5.6', family: 4 }]);
    expect(await lookup('files.corp.com', ['10.21.5.6'])).toMatch(/may not reach/);
    expect(S.checkUrl('http://10.20.5.6/mcp').hostname).toBe('10.20.5.6');
    expect(() => S.checkUrl('https://192.168.1.1/')).toThrow();
  });
  it('this machine and cloud metadata are never reachable, even if listed', async () => {
    process.env.QM_PRIVATE_HOSTS = 'localhost, 127.0.0.1, 169.254.169.254, 0.0.0.0/8, evil.corp.com';
    expect(() => S.checkUrl('http://127.0.0.1:5000/')).toThrow();
    expect(() => S.checkUrl('http://169.254.169.254/latest/meta-data/')).toThrow();
    expect(await lookup('evil.corp.com', ['127.0.0.1'])).toMatch(/may not reach/);
    expect(await lookup('evil.corp.com', ['169.254.169.254'])).toMatch(/may not reach/);
  });
  it('an unlisted name pointing into the network is still refused (DNS rebinding)', async () => {
    process.env.QM_PRIVATE_HOSTS = 'compass.corp.local';
    expect(await lookup('attacker.example', ['10.9.9.9'])).toMatch(/may not reach/);
  });
});
