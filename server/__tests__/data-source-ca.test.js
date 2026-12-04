import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const S = require_('../safeFetch');
const { Agent, fetch: undiciFetch } = require_('undici');

let dir;
let server;
let port;
let caPem;

const ssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'ds-ca-'));
  ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Throwaway Test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  ssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=data.corp.test');
  writeFileSync(path.join(dir, 'leaf.ext'), 'subjectAltName=DNS:data.corp.test,DNS:api.provider.test,DNS:range.corp.test\nextendedKeyUsage=serverAuth\n');
  ssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'leaf.pem', '-days', '1', '-extfile', 'leaf.ext');
  caPem = readFileSync(path.join(dir, 'ca.pem'), 'utf8');
  server = https.createServer({
    key: readFileSync(path.join(dir, 'leaf.key')),
    cert: readFileSync(path.join(dir, 'leaf.pem')),
  }, (_req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const toLocal = (_host, options, cb) => (options && options.all
  ? cb(null, [{ address: '127.0.0.1', family: 4 }])
  : cb(null, '127.0.0.1', 4));

const viaConnector = (opts, host) => {
  const dispatcher = new Agent({ connect: S._makeConnector({ lookup: toLocal, ...opts }) });
  return undiciFetch(`https://${host}:${port}/`, { dispatcher })
    .then(async (r) => r.text())
    .catch((e) => `refused: ${(e.cause && e.cause.code) || e.message}`)
    .finally(() => dispatcher.close());
};

const LISTED = {
  listedName: (h) => h === 'data.corp.test',
  listedAddress: () => false,
};

describe('an added CA is trusted only for data sources listed in QM_PRIVATE_HOSTS', () => {
  it('a listed data-source host trusts the added CA', async () => {
    expect(await viaConnector({ ...LISTED, cas: caPem }, 'data.corp.test')).toBe('ok');
  });

  it('an unlisted host on the same fetch path does not', async () => {
    expect(await viaConnector({ ...LISTED, cas: caPem }, 'api.provider.test')).toMatch(/^refused: /);
  });

  it('a name that resolves inside a listed range trusts it, and the certificate is still checked against the name', async () => {
    const ranged = { listedName: () => false, listedAddress: (_h, ip) => ip === '127.0.0.1', cas: caPem };
    expect(await viaConnector(ranged, 'range.corp.test')).toBe('ok');
    expect(await viaConnector(ranged, 'other.corp.test')).toMatch(/ERR_TLS_CERT_ALTNAME_INVALID|refused/);
  });

  it('with no added CA, even a listed host keeps the standard trust store', async () => {
    expect(await viaConnector({ ...LISTED, cas: '' }, 'data.corp.test')).toMatch(/^refused: /);
  });

  it('the CA file is read from QM_DATA_SOURCE_CAS, and only the data-source guard uses it', () => {
    expect(S.DATA_SOURCE_CAS_ENV).toBe('QM_DATA_SOURCE_CAS');
    expect(S._readCas(path.join(dir, 'ca.pem'))).toBe(caPem);
    expect(S._readCas(path.join(dir, 'missing.pem'))).toBe('');
    expect(S._readCas(path.join(dir, 'leaf.ext'))).toBe('');
    const src = readFileSync(require_.resolve('../safeFetch'), 'utf8');
    expect(src).toMatch(/_makeGuard\('QM_PRIVATE_HOSTS', MAX_REDIRECTS, DATA_SOURCE_CAS_ENV\)/);
    expect(src).toMatch(/_makeGuard\(WEB_PAGE_HOSTS_ENV, WEB_PAGE_MAX_REDIRECTS\)/);
  });

  it('the API process does not get the added CAs in its default trust store', () => {
    const compose = readFileSync(path.resolve(path.dirname(require_.resolve('../safeFetch')), '../infra/onprem/stack/compose.onprem.yaml'), 'utf8');
    expect(compose).not.toMatch(/NODE_EXTRA_CA_CERTS: \/etc\/quickmind\/(ca-bundle|data-source-cas)\.pem/);
    expect(compose).toMatch(/QM_DATA_SOURCE_CAS: \/etc\/quickmind\/data-source-cas\.pem/);
  });
});

describe('a data source\'s own self-signed certificate (CA:FALSE) added as trusted', () => {
  let ssServer;
  let ssPort;
  let ssPem;
  beforeAll(async () => {
    ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', 'self.key', '-out', 'self.pem', '-days', '2', '-subj', '/CN=data.corp.test',
      '-addext', 'basicConstraints=CA:FALSE', '-addext', 'subjectAltName=DNS:data.corp.test,DNS:api.provider.test',
      '-addext', 'keyUsage=digitalSignature,keyEncipherment', '-addext', 'extendedKeyUsage=serverAuth');
    ssPem = readFileSync(path.join(dir, 'self.pem'), 'utf8');
    ssServer = https.createServer({ key: readFileSync(path.join(dir, 'self.key')), cert: ssPem }, (_req, res) => res.end('ok'));
    await new Promise((resolve) => ssServer.listen(0, '127.0.0.1', resolve));
    ssPort = ssServer.address().port;
  });
  afterAll(() => new Promise((resolve) => ssServer.close(resolve)));

  const viaSafeFetch = (host) => {
    const dispatcher = new Agent({ connect: S._makeConnector({ lookup: toLocal, ...LISTED, cas: ssPem }) });
    const safeFetch = S._makeSafeFetch((u, o) => undiciFetch(u, { ...o, dispatcher }));
    return safeFetch(`https://${host}:${ssPort}/`)
      .then((r) => r.text())
      .catch((e) => `refused: ${(e.cause && e.cause.code) || e.message}`)
      .finally(() => dispatcher.close());
  };

  it('works for a listed host through safeFetch', async () => {
    expect(await viaSafeFetch('data.corp.test')).toBe('ok');
  });

  it('is not trusted for an unlisted host', async () => {
    expect(await viaSafeFetch('api.provider.test')).toMatch(/^refused: /);
  });
});
