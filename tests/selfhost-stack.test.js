import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';

// A company's own server (ADR 0046): QuickMind's host stack with
// infra/selfhost/stack laid over it, no AWS anywhere. These run the real
// scripts that make its secrets and write its containers' settings, in a
// scratch folder, and hold the Compose override to what the API expects.
const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(ROOT, 'infra/selfhost/stack/bin');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const envFile = (p) => Object.fromEntries(readFileSync(p, 'utf8').trim().split('\n').map((l) => {
  const i = l.indexOf('=');
  return [l.slice(0, i), l.slice(i + 1).replace(/^'(.*)'$/, '$1')];
}));

describe('a company server\'s settings (secrets.sh, render-env.sh)', () => {
  let dir, etc, data, env;
  const run = (script) => spawnSync('bash', [path.join(BIN, script)], { env, encoding: 'utf8' });
  const settings = (text) => writeFileSync(path.join(etc, 'settings.env'), text, { mode: 0o600 });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'qm-selfhost-'));
    etc = path.join(dir, 'etc');
    data = path.join(dir, 'data');
    mkdirSync(etc);
    mkdirSync(data);
    writeFileSync(path.join(etc, 'host.conf'), [
      'DOMAIN=modhs-staging.example.com',
      'API_IMAGE_REPO=ghcr.io/samiesk/quickmind-api',
      'TEI_MODEL=Qwen/Qwen3-Embedding-0.6B',
      'EMBEDDINGS_DIMS=1024',
      'BUCKET=',
      'R2_ENDPOINT=',
    ].join('\n'));
    env = { PATH: process.env.PATH, QM_ETC: etc, QM_DATA: data, QM_STACK: path.join(dir, 'stack') };
    settings([
      '# pasted into the SERVER_SETTINGS secret',
      'OPENROUTER_API_KEY=sk-or-test',
      "DEEPGRAM_API_KEY='dg-test'",
      'RESEND_API_KEY="re-test"',
      'GOTRUE_SMTP_PASS=re-test',
      'R2_ACCESS_KEY_ID=r2-id',
      'R2_SECRET_ACCESS_KEY=r2-secret',
      'HEALTH_PING_URL=https://hc-ping.example/abc',
      'INTEGRATION_ENCRYPTION_KEY=not-from-a-paste',
      '',
    ].join('\n'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('the server makes its own secrets once, root-only, and keeps them on every deploy after', () => {
    expect(run('secrets.sh').status).toBe(0);
    const gen = path.join(etc, 'generated.env');
    const first = envFile(gen);
    expect(Object.keys(first).sort()).toEqual([
      'ADMIN_API_TOKEN', 'APP_DB_PASSWORD', 'AUTH_ANON_KEY', 'AUTH_SERVICE_KEY',
      'GOTRUE_JWT_SECRET', 'INTEGRATION_ENCRYPTION_KEY', 'POSTGRES_PASSWORD',
    ]);
    expect(first.INTEGRATION_ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);   // AES-256 key, as integrations/crypto.js wants
    expect(statSync(gen).mode & 0o777).toBe(0o600);
    expect(run('secrets.sh').status).toBe(0);
    expect(envFile(gen)).toEqual(first);
  });

  it('GoTrue\'s two keys are JWTs signed with its secret, the admin one with the role GoTrue lets in', () => {
    run('secrets.sh');
    const gen = envFile(path.join(etc, 'generated.env'));
    for (const [key, role] of [['AUTH_ANON_KEY', 'anon'], ['AUTH_SERVICE_KEY', 'service_role']]) {
      const [h, p, sig] = gen[key].split('.');
      const want = createHmac('sha256', gen.GOTRUE_JWT_SECRET).update(`${h}.${p}`).digest('base64url');
      expect(sig, key).toBe(want);
      expect(JSON.parse(Buffer.from(h, 'base64url'))).toEqual({ alg: 'HS256', typ: 'JWT' });
      const claims = JSON.parse(Buffer.from(p, 'base64url'));
      expect(claims.role).toBe(role);
      expect(claims.exp - claims.iat).toBeGreaterThan(10 * 365 * 24 * 3600);
    }
  });

  it('writes each container its own settings: the API\'s from the paste and the server, GoTrue\'s mail password, nothing of the backups\'', () => {
    run('secrets.sh');
    const r = run('render-env.sh');
    expect(r.status, r.stderr).toBe(0);
    const gen = envFile(path.join(etc, 'generated.env'));
    const api = envFile(path.join(data, 'env/api.env'));
    const gotrue = envFile(path.join(data, 'env/gotrue.env'));
    const db = envFile(path.join(data, 'env/db.env'));

    expect(api).toMatchObject({
      DATABASE_URL: `postgres://quickmind_app:${gen.APP_DB_PASSWORD}@postgres:5432/quickmind`,
      AUTH_URL: 'https://modhs-staging.example.com',
      AUTH_ANON_KEY: gen.AUTH_ANON_KEY,
      AUTH_SERVICE_KEY: gen.AUTH_SERVICE_KEY,
      ADMIN_API_TOKEN: gen.ADMIN_API_TOKEN,
      OPENROUTER_API_KEY: 'sk-or-test',
      DEEPGRAM_API_KEY: 'dg-test',     // quotes in the paste are dropped
      RESEND_API_KEY: 're-test',
    });
    // A paste never replaces the key that decrypts stored keys.
    expect(api.INTEGRATION_ENCRYPTION_KEY).toBe(gen.INTEGRATION_ENCRYPTION_KEY);
    expect(r.stderr).toMatch(/ignoring INTEGRATION_ENCRYPTION_KEY from SERVER_SETTINGS/);
    for (const k of ['GOTRUE_SMTP_PASS', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'HEALTH_PING_URL']) expect(api, k).not.toHaveProperty(k);

    expect(gotrue).toEqual({
      GOTRUE_JWT_SECRET: gen.GOTRUE_JWT_SECRET,
      GOTRUE_DB_DATABASE_URL: `postgres://quickmind_app:${gen.APP_DB_PASSWORD}@postgres:5432/quickmind?search_path=auth`,
      GOTRUE_SMTP_PASS: 're-test',
    });
    expect(db).toEqual({ POSTGRES_PASSWORD: gen.POSTGRES_PASSWORD, APP_DB_PASSWORD: gen.APP_DB_PASSWORD });
    for (const f of ['api', 'gotrue', 'db']) expect(statSync(path.join(data, `env/${f}.env`)).mode & 0o777).toBe(0o600);
  });

  it('the License Manager key is the paste\'s when it brings one', () => {
    settings('OPENROUTER_API_KEY=k\nADMIN_API_TOKEN=chosen-by-staff\n');
    run('secrets.sh');
    expect(run('render-env.sh').status).toBe(0);
    expect(envFile(path.join(data, 'env/api.env')).ADMIN_API_TOKEN).toBe('chosen-by-staff');
  });

  it('no OpenRouter key: the deploy stops before anything restarts, and says why', () => {
    run('secrets.sh');
    expect(run('render-env.sh').status).toBe(0);
    const before = readFileSync(path.join(data, 'env/api.env'), 'utf8');
    settings('DEEPGRAM_API_KEY=dg\n');
    const r = run('render-env.sh');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/OPENROUTER_API_KEY is not in SERVER_SETTINGS/);
    expect(readFileSync(path.join(data, 'env/api.env'), 'utf8')).toBe(before);
  });

  it('a value an env file cannot hold fails the deploy, leaving the last good file and no scraps', () => {
    run('secrets.sh');
    run('render-env.sh');
    const before = readFileSync(path.join(data, 'env/api.env'), 'utf8');
    settings("OPENROUTER_API_KEY=k\nBRAVE_API_KEY=it's\n");
    const r = run('render-env.sh');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/BRAVE_API_KEY contains a single quote/);
    expect(readFileSync(path.join(data, 'env/api.env'), 'utf8')).toBe(before);
    expect(spawnSync('ls', ['-A', path.join(data, 'env')], { encoding: 'utf8' }).stdout.trim().split('\n').sort())
      .toEqual(['api.env', 'db.env', 'gotrue.env']);
  });

  it('missing mail and dictation keys are named, not fatal', () => {
    settings('OPENROUTER_API_KEY=k\n');
    run('secrets.sh');
    const r = run('render-env.sh');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/DEEPGRAM_API_KEY is not in SERVER_SETTINGS: dictation will not work/);
    expect(r.stdout).toMatch(/GOTRUE_SMTP_PASS is not in SERVER_SETTINGS: sign-in codes by email will not work/);
    expect(envFile(path.join(data, 'env/gotrue.env'))).not.toHaveProperty('GOTRUE_SMTP_PASS');
  });
});

describe('the Compose override', () => {
  const over = yaml.load(read('infra/selfhost/stack/compose.selfhost.yaml'));
  const base = yaml.load(read('infra/host/stack/compose.yaml'));

  it('runs memory search on TEI beside the API, pinned, private, sized as the API asks it in batches', () => {
    const tei = over.services.tei;
    expect(tei.image).toMatch(/^ghcr\.io\/huggingface\/text-embeddings-inference:cpu-\d+\.\d+\.\d+$/);
    expect(tei).not.toHaveProperty('ports');
    const api = over.services.api.environment;
    expect(api).toMatchObject({ EMBEDDINGS_PROVIDER: 'tei', EMBEDDINGS_URL: 'http://tei:80', EMBEDDINGS_MODEL: '${TEI_MODEL}', EMBEDDINGS_DIMS: '${EMBEDDINGS_DIMS}' });
    expect(api.EMBEDDINGS_BATCH).toBe(tei.environment.MAX_CLIENT_BATCH_SIZE);
    expect(tei.environment.MODEL_ID).toBe('${TEI_MODEL}');
    expect(tei.volumes).toEqual(['/data/quickmind/tei:/data']);
  });

  it('signs a company in its own way: no Google, sent back only to the app and this server', () => {
    const g = over.services.gotrue.environment;
    expect(g.GOTRUE_EXTERNAL_GOOGLE_ENABLED).toBe('false');
    expect(g.GOTRUE_URI_ALLOW_LIST).not.toMatch(/tryquickmind\.com/);
    expect(g.GOTRUE_URI_ALLOW_LIST).toMatch(/https:\/\/\$\{DOMAIN\}\/auth\/desktop-callback/);
    expect(g.GOTRUE_URI_ALLOW_LIST).toMatch(/http:\/\/127\.0\.0\.1:43110\/oauth-callback/);
  });

  it('overrides only services production has, plus TEI', () => {
    for (const name of Object.keys(over.services)) {
      if (name !== 'tei') expect(base.services, name).toHaveProperty(name);
    }
  });

  it('every variable either file reads is written by write_compose_env', () => {
    const common = read('infra/selfhost/stack/bin/common.sh');
    const written = new Set([...common.match(/cat > "\$DATA\/compose\.env" <<ENV\n([\s\S]*?)\nENV/)[1].matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]));
    const used = new Set();
    for (const f of ['infra/selfhost/stack/compose.selfhost.yaml', 'infra/host/stack/compose.yaml']) {
      const body = read(f).split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
      for (const m of body.matchAll(/\$\{([A-Z_]+)\}/g)) used.add(m[1]);
    }
    expect([...used].filter((v) => !written.has(v))).toEqual([]);
  });
});

describe('the host scripts a company server keeps', () => {
  const common = read('infra/selfhost/stack/bin/common.sh');
  const defined = new Set([...common.matchAll(/^([a-z_0-9]+)\(\)\s*\{/gm)].map((m) => m[1]));

  it('find every function they call in this server\'s common.sh', () => {
    const uses = { 'watchdog.sh': ['dc', 'log'], 'restore-db.sh': ['dc', 'log', 'take_lock', 'wait_pg', 'write_compose_env', 'aws'], 'enable-edge.sh': [] };
    for (const [script, fns] of Object.entries(uses)) {
      const body = read(`infra/host/stack/bin/${script}`);
      expect(body, script).toMatch(/\. \/opt\/quickmind\/stack\/bin\/common\.sh/);
      for (const fn of fns) {
        expect(body, `${script} calls ${fn}`).toMatch(new RegExp(`\\b${fn}\\b`));
        expect(defined.has(fn), `${fn} in selfhost common.sh`).toBe(true);
      }
    }
  });

  it('turns on the backup, watchdog and heartbeat timers, never Sign in with Apple\'s', () => {
    const install = read('infra/selfhost/stack/bin/install.sh');
    expect(install).toMatch(/for name in qm-backup qm-watchdog qm-heartbeat; do/);
    expect(install).not.toMatch(/qm-apple-secret/);
    for (const unit of ['qm-backup', 'qm-watchdog', 'qm-heartbeat']) {
      expect(existsSync(path.join(ROOT, `infra/host/stack/systemd/${unit}.service`))).toBe(true);
      expect(existsSync(path.join(ROOT, `infra/host/stack/systemd/${unit}.timer`))).toBe(true);
    }
  });

  it('prepares an empty database the way GoTrue and the API need it, and never as a superuser app', () => {
    const init = read('infra/selfhost/stack/bin/init-db.sh');
    expect(init).toMatch(/ALTER ROLE quickmind_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS/);
    expect(init).toMatch(/ALTER DATABASE quickmind OWNER TO quickmind_app;/);
    expect(init).toMatch(/CREATE EXTENSION IF NOT EXISTS vector;/);
    expect(init).toMatch(/CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION quickmind_app;/);
    // Only on an empty database: one with tables was restored or set up before.
    expect(init).toMatch(/already holds \$\{tables\} tables: not setting it up again/);
  });
});
