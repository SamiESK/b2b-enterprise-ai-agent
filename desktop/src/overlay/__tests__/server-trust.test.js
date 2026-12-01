// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── A COMPANY APP TRUSTS ITS OWN ON-PREM SERVER'S CERTIFICATE, AND ONLY IT ────
// ADR 0047 addendum. GOFSCO's server has no CA and no public IP, so its TLS
// certificate is one QuickMind makes (onprem-cert.sh); the app pins exactly it
// by its SHA-256, for exactly the API host. QuickMind's own apps pin nothing.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const T = createRequire(import.meta.url)(path.join(DESKTOP, 'lib', 'serverTrust.js'));

describe('fingerprintOfPem', () => {
  it('is the SHA-256 of the DER, the value onprem-cert.sh prints', () => {
    // Round-trip: take any DER bytes, wrap as PEM, and check the hash matches.
    const der = crypto.randomBytes(200);
    const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64')}\n-----END CERTIFICATE-----`;
    expect(T.fingerprintOfPem(pem)).toBe(crypto.createHash('sha256').update(der).digest('hex'));
    expect(T.fingerprintOfPem('')).toBe(null);
  });
});

describe('hostOf', () => {
  it('drops the default https port, keeps a custom one', () => {
    expect(T.hostOf('https://192.168.0.101')).toBe('192.168.0.101');
    expect(T.hostOf('https://192.168.0.101:443/x')).toBe('192.168.0.101');
    expect(T.hostOf('https://quickmind.gofsco.local:8443')).toBe('quickmind.gofsco.local:8443');
    expect(T.hostOf('not a url')).toBe(null);
  });
});

describe('pinned', () => {
  const der = crypto.randomBytes(120);
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64')}\n-----END CERTIFICATE-----`;
  const fp = crypto.createHash('sha256').update(der).digest('hex');

  it('nothing pinned for QuickMind (no cert, no host)', () => {
    expect(T.pinned({})).toBe(null);
    expect(T.pinned({ API_BASE_URL: 'https://api.tryquickmind.com' })).toBe(null);
  });
  it('reads a plain PEM, and base64 of a PEM, for the API host', () => {
    expect(T.pinned({ API_BASE_URL: 'https://192.168.0.101', SERVER_CERT_PEM: pem }))
      .toEqual({ host: '192.168.0.101', fingerprint: fp, pem });
    const b64 = Buffer.from(pem).toString('base64');
    expect(T.pinned({ API_BASE_URL: 'https://192.168.0.101', SERVER_CERT_PEM: b64 }).fingerprint).toBe(fp);
  });
});

describe('shouldAccept', () => {
  const der = crypto.randomBytes(120);
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64')}\n-----END CERTIFICATE-----`;
  const pin = { host: '192.168.0.101', fingerprint: crypto.createHash('sha256').update(der).digest('hex'), pem };

  it('accepts the pinned certificate on the pinned host', () => {
    expect(T.shouldAccept({ host: '192.168.0.101', certPem: pem }, pin)).toBe(true);
  });
  it('rejects the right host with a DIFFERENT certificate (an attacker in the middle)', () => {
    const other = `-----BEGIN CERTIFICATE-----\n${crypto.randomBytes(120).toString('base64')}\n-----END CERTIFICATE-----`;
    expect(T.shouldAccept({ host: '192.168.0.101', certPem: other }, pin)).toBe(false);
  });
  it('rejects the pinned certificate on a DIFFERENT host (never widen beyond the server)', () => {
    expect(T.shouldAccept({ host: 'evil.example.com', certPem: pem }, pin)).toBe(false);
  });
  it('rejects when nothing is pinned', () => {
    expect(T.shouldAccept({ host: '192.168.0.101', certPem: pem }, null)).toBe(false);
  });
});

describe('caList', () => {
  it('is the built-in roots plus the pinned cert (additive: no other host weakened)', () => {
    const roots = ['ROOT_A', 'ROOT_B'];
    const pin = { pem: 'PINNED' };
    expect(T.caList(pin, roots)).toEqual(['ROOT_A', 'ROOT_B', 'PINNED']);
    expect(T.caList(null, roots)).toBe(null);
  });
});

describe('install wires both network stacks', () => {
  const der = crypto.randomBytes(120);
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64')}\n-----END CERTIFICATE-----`;
  const env = { API_BASE_URL: 'https://192.168.0.101', SERVER_CERT_PEM: pem };

  it('does nothing when nothing is pinned', () => {
    const app = { on: vi.fn() };
    expect(T.install({ app, env: {} })).toBe(null);
    expect(app.on).not.toHaveBeenCalled();
  });

  it('accepts the pinned cert via certificate-error and sets the Node CA', () => {
    let handler;
    const app = { on: (name, fn) => { if (name === 'certificate-error') handler = fn; } };
    const setGlobalDispatcher = vi.fn();
    const Agent = vi.fn(function (opts) { this.opts = opts; });
    const httpsAgent = { options: {} };
    // tls.createSecureContext is the real fix (Electron ignores the agent CA):
    // every SecureContext built must get the pinned cert added. Fake the module
    // and prove install() patches it so addCACert runs on each context.
    const added = [];
    const fakeTls = {
      createSecureContext: () => ({ context: { addCACert: (c) => added.push(c) } }),
    };
    const r = T.install({ app, env, undici: { setGlobalDispatcher, Agent }, httpsAgent, tlsModule: fakeTls });
    expect(r.host).toBe('192.168.0.101');
    // The TLS layer: a context built after install carries the pinned cert.
    const ctx = fakeTls.createSecureContext({});
    expect(ctx).toBeTruthy();
    expect(added).toContain(pem);
    // Belt: the https global agent's CA, and undici's dispatcher CA.
    expect(httpsAgent.options.ca).toContain(pem);
    expect(setGlobalDispatcher).toHaveBeenCalledOnce();
    expect(Agent.mock.calls[0][0].connect.ca).toContain(pem);

    // Chromium: the handler accepts the pinned cert, rejects an impostor.
    const ev = { preventDefault: vi.fn() }; let accepted;
    handler(ev, null, 'https://192.168.0.101/api/x', 'err', { data: pem }, (ok) => { accepted = ok; });
    expect(ev.preventDefault).toHaveBeenCalled();
    expect(accepted).toBe(true);
    const ev2 = { preventDefault: vi.fn() }; let accepted2;
    handler(ev2, null, 'https://192.168.0.101/x', 'err', { data: 'other' }, (ok) => { accepted2 = ok; });
    expect(ev2.preventDefault).not.toHaveBeenCalled();
    expect(accepted2).toBe(false);
  });
});
