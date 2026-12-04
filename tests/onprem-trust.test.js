import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawnSync, execFileSync, execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.resolve(ROOT, 'infra/onprem/qm-onprem');
const QM = readFileSync(SCRIPT, 'utf8');
const COMPOSE = readFileSync(path.resolve(ROOT, 'infra/onprem/stack/compose.onprem.yaml'), 'utf8');

let certs;
const ssl = (...args) => execFileSync('openssl', args, { cwd: certs, stdio: 'pipe' });
const pem = (name) => readFileSync(path.join(certs, name), 'utf8');
const fpr = (name) => ssl('x509', '-in', name, '-noout', '-fingerprint', '-sha256').toString().trim().split('=')[1];
const EC = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

beforeAll(() => {
  certs = mkdtempSync(path.join(os.tmpdir(), 'trust-certs-'));
  writeFileSync(path.join(certs, 'ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  writeFileSync(path.join(certs, 'leaf.ext'), 'basicConstraints=CA:FALSE\nsubjectAltName=DNS:data.corp.test,DNS:api.provider.test\nextendedKeyUsage=serverAuth\n');
  ssl('req', '-x509', ...EC, '-keyout', 'root.key', '-out', 'root.pem', '-days', '3', '-subj', '/CN=Throwaway Root CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  ssl('req', ...EC, '-keyout', 'inter.key', '-out', 'inter.csr', '-subj', '/CN=Throwaway Intermediate CA');
  ssl('x509', '-req', '-in', 'inter.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'inter.pem', '-days', '2', '-extfile', 'ca.ext');
  ssl('req', ...EC, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=data.corp.test');
  ssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '1', '-extfile', 'leaf.ext');
  ssl('req', '-x509', ...EC, '-keyout', 'self.key', '-out', 'server-cert.pem', '-days', '3', '-subj', '/CN=qm.example.test',
    '-addext', 'subjectAltName=DNS:qm.example.test', '-addext', 'basicConstraints=CA:FALSE');
  writeFileSync(path.join(certs, 'index.txt'), '');
  writeFileSync(path.join(certs, 'serial'), '01\n');
  writeFileSync(path.join(certs, 'old.cnf'), [
    '[ca]', 'default_ca = d', '[d]', 'database = index.txt', 'new_certs_dir = .', 'serial = serial',
    'default_md = sha256', 'policy = p', '[p]', 'commonName = supplied',
    '[v3]', 'basicConstraints = critical,CA:TRUE', 'keyUsage = critical,keyCertSign', '',
  ].join('\n'));
  ssl('req', ...EC, '-keyout', 'old.key', '-out', 'old.csr', '-subj', '/CN=Throwaway Expired CA');
  ssl('ca', '-batch', '-config', 'old.cnf', '-selfsign', '-keyfile', 'old.key', '-in', 'old.csr', '-notext',
    '-startdate', '20200101000000Z', '-enddate', '20200102000000Z', '-extensions', 'v3', '-out', 'expired.pem');
  writeFileSync(path.join(certs, 'chain.pem'), pem('inter.pem') + pem('root.pem'));
  ssl('req', '-x509', ...EC, '-keyout', 'appliance.key', '-out', 'appliance.pem', '-days', '3', '-subj', '/CN=data.corp.test',
    '-addext', 'basicConstraints=CA:FALSE', '-addext', 'subjectAltName=DNS:data.corp.test',
    '-addext', 'keyUsage=digitalSignature,keyEncipherment', '-addext', 'extendedKeyUsage=serverAuth');
  writeFileSync(path.join(certs, 'nobc.cnf'), '[req]\ndistinguished_name = dn\nx509_extensions = e\n[dn]\n[e]\nsubjectAltName = DNS:data.corp.test\n');
  ssl('req', '-x509', '-config', 'nobc.cnf', ...EC, '-keyout', 'nobc.key', '-out', 'nobc.pem', '-days', '3', '-subj', '/CN=data.corp.test');
  ssl('req', ...EC, '-keyout', 'fake.key', '-out', 'fake.csr', '-subj', '/CN=Throwaway Root CA');
  ssl('x509', '-req', '-in', 'fake.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'fake.pem', '-days', '1', '-extfile', 'leaf.ext');
});

afterAll(() => rmSync(certs, { recursive: true, force: true }));

let box;
let data;
const stub = (name, body) => {
  const p = path.join(box, 'bin', name);
  writeFileSync(p, `#!/bin/bash\n${body}\n`);
  chmodSync(p, 0o755);
};

beforeEach(() => {
  box = mkdtempSync(path.join(os.tmpdir(), 'trust-box-'));
  data = path.join(box, 'data');
  for (const d of ['bin', 'etc', 'stack/bin', 'data/onprem']) mkdirSync(path.join(box, d), { recursive: true });
  writeFileSync(path.join(box, 'etc/onprem.conf'), 'ADDRESSES=qm.example.test\nSANDBOX=off\n');
  writeFileSync(path.join(box, 'stack/bin/common.sh'), [
    'log() { echo "$*"; }',
    'take_lock() { :; }',
    'write_compose_env() { : > "$DATA/compose.env"; }',
  ].join('\n'));
  writeFileSync(path.join(box, 'stack/bin/onprem-cert.sh'), '#!/bin/bash\necho abc\n');
  writeFileSync(path.join(box, 'stack/bin/render-env.sh'), '#!/bin/bash\n:\n');
  chmodSync(path.join(box, 'stack/bin/onprem-cert.sh'), 0o755);
  chmodSync(path.join(box, 'stack/bin/render-env.sh'), 0o755);
  stub('id', 'echo 0');
  stub('docker', `echo "docker $*" >> "${box}/docker.log"; [ -f "${data}/onprem/data-source-cas.pem" ] && cp "${data}/onprem/data-source-cas.pem" "${box}/seen-at-compose.pem"; exit 0`);
  stub('curl', 'echo \'{"commit":"abc"}\'');
  stub('jq', 'echo abc');
  writeFileSync(path.join(data, 'onprem/cert.pem'), pem('server-cert.pem'));
});

afterEach(() => rmSync(box, { recursive: true, force: true }));

const qm = (args, input = '') => spawnSync('bash', [SCRIPT, ...args], {
  encoding: 'utf8',
  input,
  env: {
    ...process.env,
    PATH: `${path.join(box, 'bin')}:${process.env.PATH}`,
    QM_ETC: path.join(box, 'etc'),
    QM_DATA: data,
    QM_STACK: path.join(box, 'stack'),
    QM_IMAGES: path.join(box, 'images'),
  },
});
const trusted = () => readdirSync(path.join(data, 'onprem/trusted-cas')).sort();
const bundle = () => readFileSync(path.join(data, 'onprem/data-source-cas.pem'), 'utf8');
const certCount = (s) => (s.match(/-----BEGIN CERTIFICATE-----/g) || []).length;

describe('qm-onprem trust add', { timeout: 30000 }, () => {
  it('keeps every certificate of a chain file', () => {
    const r = qm(['trust', 'add', path.join(certs, 'chain.pem'), 'corp', '--yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(trusted()).toEqual(['corp.pem']);
    expect(certCount(readFileSync(path.join(data, 'onprem/trusted-cas/corp.pem'), 'utf8'))).toBe(2);
    expect(certCount(bundle())).toBe(2);
    expect(r.stdout).toContain(fpr('inter.pem'));
    expect(r.stdout).toContain(fpr('root.pem'));
  });

  it('refuses a certificate that is not a CA', () => {
    const r = qm(['trust', 'add', path.join(certs, 'leaf.pem'), 'leaf', '--yes']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not a CA or self-signed certificate/);
    expect(existsSync(path.join(data, 'onprem/trusted-cas/leaf.pem'))).toBe(false);
  });

  it('accepts a data source\'s own self-signed certificate with CA:FALSE, after showing it and asking', () => {
    const no = qm(['trust', 'add', path.join(certs, 'appliance.pem'), 'appliance'], 'n\n');
    expect(no.stdout).toContain(fpr('appliance.pem'));
    expect(no.stdout).toMatch(/kind: +self-signed server certificate/);
    expect(no.stdout).toMatch(/Trust it\? \[y\/N\]/);
    expect(no.status).not.toBe(0);
    expect(existsSync(path.join(data, 'onprem/trusted-cas/appliance.pem'))).toBe(false);
    const yes = qm(['trust', 'add', path.join(certs, 'appliance.pem'), 'appliance'], 'y\n');
    expect(yes.status, yes.stderr).toBe(0);
    expect(bundle()).toBe(pem('appliance.pem'));
  });

  it('accepts a self-signed certificate with no basicConstraints', () => {
    const r = qm(['trust', 'add', path.join(certs, 'nobc.pem'), 'nobc', '--yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(bundle()).toBe(pem('nobc.pem'));
  });

  it('refuses a certificate whose subject equals its issuer but is signed by another key', () => {
    const r = qm(['trust', 'add', path.join(certs, 'fake.pem'), 'fake', '--yes']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not a CA or self-signed certificate/);
    expect(existsSync(path.join(data, 'onprem/trusted-cas/fake.pem'))).toBe(false);
  });

  it('refuses an expired certificate', () => {
    const r = qm(['trust', 'add', path.join(certs, 'expired.pem'), 'old', '--yes']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/expired/);
    expect(existsSync(path.join(data, 'onprem/trusted-cas/old.pem'))).toBe(false);
  });

  it('refuses a file with no certificate', () => {
    const r = qm(['trust', 'add', path.join(certs, 'ca.ext'), 'junk', '--yes']);
    expect(r.status).not.toBe(0);
    expect(existsSync(path.join(data, 'onprem/trusted-cas/junk.pem'))).toBe(false);
  });

  it('shows the subject and SHA-256 fingerprint and asks before adding', () => {
    const no = qm(['trust', 'add', path.join(certs, 'root.pem'), 'corp'], 'n\n');
    expect(no.stdout).toContain(fpr('root.pem'));
    expect(no.stdout).toMatch(/subject: +CN ?= ?Throwaway Root CA/);
    expect(no.stdout).toMatch(/Trust it\? \[y\/N\]/);
    expect(no.status).not.toBe(0);
    expect(no.stderr).toMatch(/not added/);
    expect(existsSync(path.join(data, 'onprem/trusted-cas/corp.pem'))).toBe(false);

    const silent = qm(['trust', 'add', path.join(certs, 'root.pem'), 'corp']);
    expect(silent.status).not.toBe(0);
    expect(existsSync(path.join(data, 'onprem/trusted-cas/corp.pem'))).toBe(false);

    const yes = qm(['trust', 'add', path.join(certs, 'root.pem'), 'corp'], 'y\n');
    expect(yes.status, yes.stderr).toBe(0);
    expect(trusted()).toEqual(['corp.pem']);
    expect(readFileSync(path.join(box, 'docker.log'), 'utf8')).toMatch(/up -d --force-recreate api/);
  });

  it('list shows each certificate of a file with its fingerprint', () => {
    qm(['trust', 'add', path.join(certs, 'chain.pem'), 'corp', '--yes']);
    const r = qm(['trust', 'list']);
    expect(r.stdout.trim().split('\n')).toHaveLength(2);
    expect(r.stdout).toContain(fpr('root.pem'));
  });
});

describe('existing installs: the old ca-bundle.pem is migrated on update', { timeout: 30000 }, () => {
  it('a CA that was added the old way keeps working, and the old bundle is gone', () => {
    mkdirSync(path.join(data, 'onprem/trusted-cas'), { recursive: true });
    writeFileSync(path.join(data, 'onprem/trusted-cas/datasource.pem'), pem('root.pem'));
    writeFileSync(path.join(data, 'onprem/ca-bundle.pem'), `${pem('server-cert.pem')}\n${pem('root.pem')}`);
    const r = qm(['update', 'v9.9.9']);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(path.join(data, 'onprem/ca-bundle.pem'))).toBe(false);
    expect(trusted()).toEqual(['datasource.pem']);
    expect(readFileSync(path.join(box, 'seen-at-compose.pem'), 'utf8')).toBe(pem('root.pem'));
  });

  it('a CA that is only in the old bundle is kept as its own file', () => {
    writeFileSync(path.join(data, 'onprem/ca-bundle.pem'), `${pem('server-cert.pem')}\n${pem('root.pem')}`);
    const r = qm(['update', 'v9.9.9']);
    expect(r.status, r.stderr).toBe(0);
    expect(trusted()).toHaveLength(1);
    expect(trusted()[0]).toMatch(/^migrated-[0-9a-f]{12}\.pem$/);
    expect(bundle()).toBe(pem('root.pem'));
    expect(existsSync(path.join(data, 'onprem/ca-bundle.pem'))).toBe(false);
  });
});

describe('the API process does not trust an added CA for provider calls', { timeout: 30000 }, () => {
  let server;
  let port;
  beforeAll(async () => {
    server = https.createServer({ key: pem('leaf.key'), cert: pem('leaf.pem') }, (_q, s) => s.end('ok'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const apiEnv = () => {
    const env = {};
    const api = COMPOSE.split(/\n {2}redis:/)[0];
    const mounts = {};
    for (const m of api.matchAll(/^ {6}- \/data\/quickmind\/(\S+):(\/etc\/quickmind\/\S+):ro$/gm)) mounts[m[2]] = path.join(data, m[1]);
    for (const m of api.matchAll(/^ {6}([A-Z_]+): (\/etc\/quickmind\/\S+)$/gm)) env[m[1]] = mounts[m[2]] || m[2];
    return env;
  };

  const providerCall = (env) => new Promise((resolve) => {
    execFile(process.execPath, ['-e', `
      require('https').get({ host: '127.0.0.1', port: ${port}, servername: 'api.provider.test', headers: { host: 'api.provider.test' }, agent: false },
        (r) => { r.resume(); console.log('trusted'); }).on('error', (e) => console.log('refused ' + e.code));
    `], { encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, ...env } }, (_e, out) => resolve(String(out || '').trim()));
  });

  it('after trust add, a call with the API\'s environment refuses a server signed by that CA', async () => {
    const r = qm(['trust', 'add', path.join(certs, 'root.pem'), 'corp', '--yes']);
    expect(r.status, r.stderr).toBe(0);
    const env = apiEnv();
    expect(env.NODE_EXTRA_CA_CERTS).toBeTruthy();
    expect(await providerCall({ NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS })).toMatch(/^refused /);
    expect(await providerCall({ NODE_EXTRA_CA_CERTS: path.join(certs, 'root.pem') })).toBe('trusted');
  });

  it('the added CAs reach the API only as the data-source file', () => {
    const env = apiEnv();
    expect(env.QM_DATA_SOURCE_CAS).toBe(path.join(data, 'onprem/data-source-cas.pem'));
    expect(COMPOSE).toMatch(/NODE_EXTRA_CA_CERTS: \/etc\/quickmind\/server-cert\.pem/);
  });
});

describe('qm-onprem wiring', () => {
  it('is a subcommand with list, add and remove', () => {
    expect(QM).toMatch(/^ {2}trust\) +shift; cmd_trust "\$@" ;;$/m);
    expect(QM).toMatch(/trust \[list\|add <pem> <name> \[--yes\]\|remove <name>\]/);
  });

  it('writes the data-source CA file before every compose call', () => {
    expect(QM).toMatch(/write_sandbox_env\n {4}write_data_source_cas\n {4}docker compose -p quickmind/);
  });
});
