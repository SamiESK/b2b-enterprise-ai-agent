import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── The single-host stack (ADR 0019) ─────────────────────────────────────────
//
// The stack every company server runs (infra/host/stack, with infra/selfhost
// and infra/onprem laid over it). QuickMind's own AWS files (its Terraform and
// host scripts) were not brought into this repository, so the checks that
// compared against them are gone; everything about the stack itself stays.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const compose = read('infra/host/stack/compose.yaml');
const caddy = read('infra/host/stack/Caddyfile');

// The `name: { ... }` block of one compose service, as text.
function service(name) {
  const start = compose.indexOf(`\n  ${name}:\n`);
  expect(start, `service ${name} missing from compose.yaml`).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

// `KEY: "value"` lines from a compose service's environment block.
function composeEnv(name) {
  const env = {};
  for (const m of service(name).matchAll(/^ {6}([A-Z][A-Z0-9_]*):\s*"?(.*?)"?\s*$/gm)) env[m[1]] = m[2];
  return env;
}

describe('GoTrue in the stack', () => {
  const host = composeEnv('gotrue');

  it('runs an exact GoTrue version — a newer one migrates the auth schema at boot', () => {
    expect(service('gotrue').match(/image:\s*(\S+)/)[1]).toMatch(/^supabase\/gotrue:v\d+\.\d+\.\d+$/);
  });

  it('fetches the code-not-link mail templates from the API over the private network', () => {
    expect(host.GOTRUE_MAILER_TEMPLATES_RECOVERY).toBe('http://api:5000/email-templates/recovery');
    expect(host.GOTRUE_MAILER_TEMPLATES_CONFIRMATION).toBe('http://api:5000/email-templates/confirmation');
  });
});

describe('the API container', () => {
  const api = service('api');
  const env = composeEnv('api');

  it('reaches the same-host Postgres without TLS, and the server honours that', () => {
    expect(env.DB_SSL).toBe('false');
    expect(read('server/db.js')).toMatch(/process\.env\.DB_SSL === 'false'\s*\n?\s*\? false/);
    expect(read('server/migrations.js')).toMatch(/ssl: process\.env\.DB_SSL === 'false' \? false :/);
  });

  it('runs migrations — the ECS-metadata signal it used to rely on is gone', () => {
    expect(env.RUN_MIGRATIONS).toBe('true');
  });

  it('keeps node as PID 1 and gives the graceful drain its 30 seconds', () => {
    expect(api).not.toMatch(/^\s*init:\s*true/m);
    expect(api).not.toMatch(/^\s*(command|entrypoint):/m);
    expect(Number(api.match(/stop_grace_period:\s*(\d+)s/)[1])).toBeGreaterThanOrEqual(30);
  });

  it('publishes its port on the host loopback only', () => {
    expect(api).toMatch(/ports: \["127\.0\.0\.1:5000:5000"\]/);
    expect(service('postgres')).toMatch(/ports: \["127\.0\.0\.1:5432:5432"\]/);
  });
});

describe('Caddy, the edge', () => {
  it('strips /auth/v1 on the way to GoTrue, as the nginx sidecar did', () => {
    expect(caddy).toMatch(/handle_path \/auth\/v1\/\* \{\s*reverse_proxy gotrue:9998/);
  });

  it('streams SSE unbuffered and rides out an API restart', () => {
    expect(caddy).toMatch(/flush_interval -1/);
    expect(caddy).toMatch(/lb_try_duration \d+s/);
  });

  it('drops idle upstream sockets before Node does (the old ALB 502)', () => {
    const caddyKeepalive = Number(caddy.match(/keepalive (\d+)s/)[1]);
    const nodeKeepalive = Number(read('server/index.js').match(/parseInt\(process\.env\.ALB_IDLE_TIMEOUT_S, 10\) \|\| (\d+)/)[1]) + 5;
    expect(caddyKeepalive).toBeLessThan(nodeKeepalive);
  });

  it('starts only when DNS points at the host', () => {
    expect(service('caddy')).toMatch(/profiles: \[edge\]/);
  });
});

describe('the host', () => {
  it('refuses to start GoTrue without its JWT secret', () => {
    expect(read('infra/host/stack/bin/render-env.sh')).toMatch(/render gotrue GOTRUE_JWT_SECRET/);
  });
});

describe('the stack ships no logs to a paid service', () => {
  it('ships no container logs to CloudWatch', () => {
    expect(compose).not.toMatch(/awslogs/);
    expect(compose).toMatch(/driver: local/);
    for (const svc of ['postgres', 'gotrue', 'api', 'caddy']) {
      expect(service(svc), svc).toMatch(/logging: \*logging/);
    }
  });
});

// ── Review findings, pinned so they stay fixed ──────────────────────────────
describe('the host scripts keep the guards the review asked for', () => {
  const bin = (f) => read(`infra/host/stack/bin/${f}`);

  it('deploys remove old tagged images, or the 16 GB root disk fills', () => {
    expect(bin('deploy.sh')).toMatch(/docker image prune -af/);
  });

  it('infrastructure images are pinned to exact versions, not floating tags', () => {
    for (const svc of ['postgres', 'caddy']) {
      const image = service(svc).match(/image:\s*(\S+)/)[1];
      expect(image, svc).toMatch(/:\d+\.\d+\.\d+/);
    }
  });

  it('a restore refuses to overwrite a live host, dumps first, and checks every row', () => {
    const r = bin('restore-db.sh');
    expect(r).toMatch(/edge-enabled[\s\S]*QM_FORCE_RESTORE/);
    expect(r).toMatch(/pre-restore-/);
    expect(r.indexOf('pre-restore-')).toBeLessThan(r.indexOf('DROP DATABASE'));
    expect(r).toMatch(/counts\.txt/);
    expect(r).toMatch(/QM_STRICT_COUNTS/);
  });

  it('the app connects as a non-superuser that owns the data', () => {
    expect(bin('restore-db.sh')).toMatch(/NOSUPERUSER/);
    expect(bin('restore-db.sh')).toMatch(/CREATE DATABASE quickmind OWNER quickmind_app/);
  });

  it('Docker waits for the data volume and survives its own upgrades', () => {
    expect(bin('install.sh')).toMatch(/RequiresMountsFor=\/data/);
    expect(bin('install.sh')).toMatch(/live-restore/);
  });
});

describe('second-review fixes', () => {
  const restore = read('infra/host/stack/bin/restore-db.sh');

  it('strict mode fails when there is nothing to compare against', () => {
    expect(restore).toMatch(/QM_STRICT_COUNTS:-\}" = 1 \] && \[ ! -s "\$DATA\/counts\.txt" \]/);
  });

  it('extensions go back into the schema they came from', () => {
    expect(restore).toMatch(/CREATE EXTENSION IF NOT EXISTS \\"\$\{ext\}\\" WITH SCHEMA \\"\$\{nsp\}\\"/);
  });

  it('every deploy re-applies the app database password', () => {
    expect(read('infra/host/stack/bin/deploy.sh')).toMatch(/ALTER ROLE quickmind_app WITH BYPASSRLS PASSWORD/);
  });
});

describe('rehearsal-1 fix: docker exec must not eat a loop’s input', () => {
  it('every psql_ call inside a while-read loop reads from /dev/null', () => {
    const r = read('infra/host/stack/bin/restore-db.sh');
    // Each `while … read` loop body, up to its `done`.
    const loops = [...r.matchAll(/while IFS=[^\n]*read[\s\S]*?\ndone/g)].map((m) => m[0]);
    expect(loops.length).toBeGreaterThanOrEqual(2);
    for (const body of loops) {
      const calls = body.split('\n').filter((l) => /psql_ /.test(l));
      expect(calls.length, body.slice(0, 60)).toBeGreaterThan(0);
      // The psql_ command (possibly continued on the next line) ends in </dev/null.
      const joined = body.replace(/\\\n\s*/g, ' ');
      for (const line of joined.split('\n').filter((l) => /psql_ /.test(l))) {
        expect(line, line.trim()).toMatch(/<\/dev\/null/);
      }
    }
  });
});

describe('cutover fix: the app connection bypasses row-level security', () => {
  // Every request failed with "new row violates row-level security policy for
  // table users" until quickmind_app had BYPASSRLS. migrations.js documents the
  // app as the trusted connection the policies do not bind.
  it('restore grants it and every deploy re-asserts it', () => {
    expect(read('infra/host/stack/bin/restore-db.sh')).toMatch(/ALTER ROLE quickmind_app WITH [^;]*BYPASSRLS/);
    expect(read('infra/host/stack/bin/deploy.sh')).toMatch(/ALTER ROLE quickmind_app WITH BYPASSRLS/);
  });

  it('still never makes it a superuser', () => {
    expect(read('infra/host/stack/bin/restore-db.sh')).toMatch(/NOSUPERUSER/);
    expect(read('infra/host/stack/bin/restore-db.sh')).not.toMatch(/quickmind_app[^;\n]*\bSUPERUSER\b(?<!NOSUPERUSER)/);
  });
});

describe('a deploy runs the stack it ships, deploy.sh included', () => {
  // The host runs the deploy.sh it already has, and that copy syncs the new
  // stack over itself while bash goes on reading the file it opened. So the
  // deploy that shipped the apple-secret.sh call (2026-10-22) synced it and
  // never made it: Sign in with Apple stayed off until the next deploy. Run for
  // real: the stand-in sync writes each file beside its target and renames it
  // over, as the AWS CLI does, and the new copy must be the one that goes on.
  it('starts over in the synced copy once, still holding the lock', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qm-deploy-'));
    try {
      const stack = path.join(dir, 'stack');
      const data = path.join(dir, 'data');
      const s3 = path.join(dir, 's3');
      const fakes = path.join(dir, 'fakes');
      for (const d of [path.join(stack, 'bin'), data, s3, fakes]) mkdirSync(d, { recursive: true });
      const common = path.join(dir, 'common.sh');
      writeFileSync(common, [
        'set -euo pipefail',
        `STACK=${JSON.stringify(stack)}`,
        `DATA=${JSON.stringify(data)}`,
        'BUCKET=qm-test ECR_REGISTRY=registry ECR_REPO=qm',
        'log() { echo "LOG $*"; }',
        'take_lock() { if [ "${QM_LOCK_HELD:-}" != 1 ]; then exec 9>"$DATA/lock"; echo LOCKED; export QM_LOCK_HELD=1; fi; }',
        'write_compose_env() { :; }',
        'dc() { echo "DC $*"; }',
      ].join('\n'));
      const shipped = read('infra/host/stack/bin/deploy.sh')
        .replace('. /opt/quickmind/stack/bin/common.sh', `. ${JSON.stringify(common)}`);
      expect(shipped).toContain(`. ${JSON.stringify(common)}`);
      writeFileSync(path.join(stack, 'bin', 'deploy.sh'), shipped);
      // What S3 holds: the same deploy.sh, marked, and the stack's other scripts.
      writeFileSync(path.join(s3, 'deploy.sh'), shipped.replace('"$STACK/bin/install.sh"',
        'echo "NEW COPY, lock fd $([ -e /dev/fd/9 ] && echo open || echo closed)"\n"$STACK/bin/install.sh"'));
      for (const f of ['install.sh', 'render-env.sh', 'apple-secret.sh']) writeFileSync(path.join(s3, f), `#!/bin/bash\necho RAN ${f}\n`);
      writeFileSync(path.join(fakes, 'aws'), `#!/bin/bash
if [ "$1 $2" = "s3 sync" ]; then
  for f in ${JSON.stringify(s3)}/*; do
    b="$(basename "$f")"; cp "$f" "$4/bin/.$b.tmp" && mv "$4/bin/.$b.tmp" "$4/bin/$b"
  done
fi
`);
      writeFileSync(path.join(fakes, 'docker'), '#!/bin/bash\nexit 0\n');
      for (const f of ['aws', 'docker']) chmodSync(path.join(fakes, f), 0o755);

      const r = spawnSync('bash', [path.join(stack, 'bin', 'deploy.sh'), 'abc123'], {
        env: { PATH: `${fakes}:${process.env.PATH}` }, encoding: 'utf8',
      });
      expect(r.status, r.stderr).toBe(0);
      const lines = r.stdout.trim().split('\n');
      expect(lines).toContain('NEW COPY, lock fd open');
      expect(lines.filter((l) => l === 'LOCKED')).toHaveLength(1);
      expect(lines.filter((l) => l.startsWith('LOG sync stack'))).toHaveLength(1);
      for (const f of ['install.sh', 'render-env.sh', 'apple-secret.sh']) {
        expect(lines.filter((l) => l === `RAN ${f}`)).toHaveLength(1);
      }
      // It stopped where a host with no restored data stops.
      expect(lines.at(-1)).toMatch(/^LOG no data restored yet/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('API-only environment refresh preserves other services', () => {
  // Exercise the shipped shell dispatch and file writes with local stand-ins
  // for AWS and jq. Provider behavior and jq escaping are outside this fixture.
  function render(args) {
    const dir = mkdtempSync(path.join(tmpdir(), 'qm-render-'));
    try {
      const data = path.join(dir, 'data');
      const fakes = path.join(dir, 'fakes');
      mkdirSync(path.join(data, 'env'), { recursive: true });
      mkdirSync(fakes);
      const calls = path.join(dir, 'calls');
      writeFileSync(calls, '');
      const common = path.join(dir, 'common.sh');
      writeFileSync(common, `set -euo pipefail\nDATA=${JSON.stringify(data)}\nENVIRONMENT=fixture\nlog() { :; }\n`);
      const script = path.join(dir, 'render-env.sh');
      writeFileSync(script, read('infra/host/stack/bin/render-env.sh')
        .replace('. /opt/quickmind/stack/bin/common.sh', `. ${JSON.stringify(common)}`));
      writeFileSync(path.join(data, 'env', 'gotrue.env'), 'GOTRUE_EXTERNAL_APPLE_SECRET=preserve-fixture\n');
      writeFileSync(path.join(data, 'env', 'db.env'), 'db-before\n');
      writeFileSync(path.join(fakes, 'aws'), `#!/bin/bash
printf '%s\\n' "$*" >> "$CALL_LOG"
case "$*" in
  *'/api/'*) printf '%s\\n' "DATABASE_URL='dummy'" "AUTH_URL='https://auth.example'" "INTEGRATION_ENCRYPTION_KEY='dummy'" "CONNECTOR_EXTRA_REDIRECTS='https://executor.example:4788/api/oauth/callback'" ;;
  *'/gotrue/'*) printf '%s\\n' "GOTRUE_JWT_SECRET='dummy'" "GOTRUE_DB_DATABASE_URL='dummy'" ;;
  *'/db/'*) printf '%s\\n' "POSTGRES_PASSWORD='dummy'" "APP_DB_PASSWORD='dummy'" ;;
  *) exit 1 ;;
esac
`);
      writeFileSync(path.join(fakes, 'jq'), '#!/bin/bash\ncat\n');
      for (const name of ['aws', 'jq']) chmodSync(path.join(fakes, name), 0o755);
      const result = spawnSync('bash', [script, ...args], {
        env: { PATH: `${fakes}:/usr/bin:/bin`, CALL_LOG: calls }, encoding: 'utf8', timeout: 5000,
      });
      return { status: result.status, stderr: result.stderr,
        calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean),
        gotrue: readFileSync(path.join(data, 'env', 'gotrue.env'), 'utf8'),
        db: readFileSync(path.join(data, 'env', 'db.env'), 'utf8') };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('refreshes only api without changing generated GoTrue or database configuration', () => {
    const result = render(['api']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toContain('/quickmind/fixture/api/');
    expect(result.gotrue).toBe('GOTRUE_EXTERNAL_APPLE_SECRET=preserve-fixture\n');
    expect(result.db).toBe('db-before\n');
  });

  it('keeps all three groups as the default and refuses unknown groups before fetching', () => {
    const all = render([]);
    expect(all.status, all.stderr).toBe(0);
    expect(all.calls.map((line) => line.match(/\/quickmind\/fixture\/(\w+)\//)[1])).toEqual(['db', 'gotrue', 'api']);
    const invalid = render(['unknown']);
    expect(invalid.status).toBe(2);
    expect(invalid.calls).toEqual([]);
  });
});
