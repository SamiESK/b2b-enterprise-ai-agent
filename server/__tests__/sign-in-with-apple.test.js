import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Sign in with Apple (ADR 0027). Apple's "client secret" is a JWT we sign with
// the Sign in with Apple key and that Apple refuses past six months; GoTrue
// takes it as-is and cannot renew it. So it is minted, never stored: by the
// host at every deploy and monthly (infra/host/stack/bin/apple-secret.sh),
// inside the API image (node server/appleClientSecret.js).
const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const { mintAppleClientSecret, APPLE_AUDIENCE, MAX_TTL_SEC } = require_(path.join(ROOT, 'server/appleClientSecret.js'));
const CLI = path.join(ROOT, 'server/appleClientSecret.js');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const IDS = { teamId: '3WATNNLJXB', keyId: 'ABC123DEFG', clientId: 'com.tryquickmind.signin' };

const parts = (jwt) => jwt.split('.');
const json = (seg) => JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
const verifies = (jwt) => {
  const [h, p, s] = parts(jwt);
  return crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
};

describe('the client secret', () => {
  const now = 1_800_000_000;
  const jwt = mintAppleClientSecret({ ...IDS, privateKey: PEM, nowSec: now });

  it('is an ES256 JWT that the key actually signed', () => {
    expect(parts(jwt)).toHaveLength(3);
    expect(json(parts(jwt)[0])).toEqual({ alg: 'ES256', kid: 'ABC123DEFG' });
    expect(Buffer.from(parts(jwt)[2], 'base64url')).toHaveLength(64);   // raw r||s, not DER
    expect(verifies(jwt)).toBe(true);
  });

  it('names the team, the Services ID and Apple, for 150 days', () => {
    expect(json(parts(jwt)[1])).toEqual({ iss: '3WATNNLJXB', sub: 'com.tryquickmind.signin', aud: APPLE_AUDIENCE, iat: now, exp: now + 150 * 86400 });
  });

  it('never outlives Apple\'s six months, however long it is asked for', () => {
    const long = mintAppleClientSecret({ ...IDS, privateKey: PEM, nowSec: now, ttlDays: 365 });
    expect(json(parts(long)[1]).exp - now).toBe(MAX_TTL_SEC);
  });

  it('refuses malformed IDs and anything but a P-256 key', () => {
    expect(() => mintAppleClientSecret({ ...IDS, teamId: '3watnnljxb', privateKey: PEM })).toThrow(/teamId/);
    expect(() => mintAppleClientSecret({ ...IDS, keyId: 'SHORT', privateKey: PEM })).toThrow(/keyId/);
    expect(() => mintAppleClientSecret({ ...IDS, clientId: 'signin', privateKey: PEM })).toThrow(/clientId/);
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(() => mintAppleClientSecret({ ...IDS, privateKey: rsa })).toThrow(/P-256/);
    expect(() => mintAppleClientSecret({ ...IDS, privateKey: p384 })).toThrow(/P-256/);
    expect(() => mintAppleClientSecret({ ...IDS, privateKey: 'not a key' })).toThrow(/readable/);
  });
});

describe('the command the host runs', () => {
  const env = (extra) => ({ PATH: process.env.PATH, APPLE_SIGNIN_KEY_ID: IDS.keyId, APPLE_TEAM_ID: IDS.teamId, APPLE_SERVICES_ID: IDS.clientId, ...extra });

  it('prints the secret and nothing else', () => {
    const r = spawnSync(process.execPath, [CLI], { env: env({ APPLE_SIGNIN_KEY: PEM }), encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(verifies(r.stdout.trim())).toBe(true);
  });

  it('fails with a reason, and never prints the key', () => {
    const r = spawnSync(process.execPath, [CLI], { env: env({ APPLE_SIGNIN_KEY: PEM, APPLE_TEAM_ID: '' }), encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/teamId/);
    expect(r.stderr).not.toMatch(/PRIVATE KEY/);
  });
});

// The host script, run for real with stand-ins for `aws` and `docker`. The
// docker stand-in runs the real command above, with the environment the real
// `docker run -e` would hand the container.
describe('bin/apple-secret.sh on the host', () => {
  let dir, data;
  const PRIOR = "GOTRUE_JWT_SECRET='jwt'\nGOTRUE_EXTERNAL_APPLE_ENABLED='true'\nGOTRUE_EXTERNAL_APPLE_SECRET='stale'\n";

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'qm-apple-'));
    data = path.join(dir, 'data');
    mkdirSync(path.join(data, 'env'), { recursive: true });
    mkdirSync(path.join(dir, 'bin'));
    writeFileSync(path.join(dir, 'common.sh'), [
      'set -euo pipefail',
      `DATA=${JSON.stringify(data)}`,
      'ENVIRONMENT=production',
      'log() { echo "LOG $*"; }',
      'take_lock() { echo LOCKED; }',
      'write_compose_env() { echo "API_IMAGE=registry/qm:abc" > "$DATA/compose.env"; }',
      'dc() { echo "DC $*"; }',
    ].join('\n'));
    // aws ssm get-parameter --name /quickmind/production/apple/<NAME> …
    writeFileSync(path.join(dir, 'bin', 'aws'), `#!/bin/bash
name=""; while [ $# -gt 0 ]; do [ "$1" = --name ] && name="$2"; shift; done
case "$name" in
  */apple/SIGNIN_KEY)    [ -n "\${FAKE_KEY:-}" ] && printf '%s\\n' "$FAKE_KEY" && exit 0 ;;
  */apple/SIGNIN_KEY_ID) [ -n "\${FAKE_KID:-}" ] && printf '%s\\n' "$FAKE_KID" && exit 0 ;;
esac
echo "ParameterNotFound" >&2; exit 254
`);
    // docker run --rm --pull=never -e NAME[=VALUE]… IMAGE node SCRIPT
    writeFileSync(path.join(dir, 'bin', 'docker'), `#!/bin/bash
echo "$*" > "$DOCKER_ARGS_LOG"
shift # run
envs=(); while [ $# -gt 0 ]; do
  case "$1" in
    --rm|--pull=never) shift ;;
    -e) if [[ "$2" == *=* ]]; then envs+=("$2"); else envs+=("$2=\${!2}"); fi; shift 2 ;;
    *) break ;;
  esac
done
shift # image
exec env -i PATH="$PATH" "\${envs[@]}" "$@"
`);
    chmodSync(path.join(dir, 'bin', 'aws'), 0o755);
    chmodSync(path.join(dir, 'bin', 'docker'), 0o755);
    // `node server/scripts/…` inside the image: the repo's own copy here.
    writeFileSync(path.join(dir, 'bin', 'node'), `#!/bin/bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(ROOT)}/"$@"\n`);
    chmodSync(path.join(dir, 'bin', 'node'), 0o755);
    const src = read('infra/host/stack/bin/apple-secret.sh')
      .replace('. /opt/quickmind/stack/bin/common.sh', `. ${JSON.stringify(path.join(dir, 'common.sh'))}`);
    writeFileSync(path.join(dir, 'apple-secret.sh'), src);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (env, args = []) => {
    writeFileSync(path.join(data, 'env', 'gotrue.env'), PRIOR);
    const r = spawnSync('bash', [path.join(dir, 'apple-secret.sh'), ...args], {
      env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, DOCKER_ARGS_LOG: path.join(dir, 'docker-args'), ...env },
      encoding: 'utf8',
    });
    return { ...r, gotrue: readFileSync(path.join(data, 'env', 'gotrue.env'), 'utf8') };
  };

  it('mints a fresh secret into gotrue.env and switches Apple on', () => {
    const r = run({ FAKE_KEY: PEM, FAKE_KID: IDS.keyId });
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.gotrue).toMatch(/^GOTRUE_JWT_SECRET='jwt'$/m);
    expect(r.gotrue).toMatch(/^GOTRUE_EXTERNAL_APPLE_ENABLED='true'$/m);
    const secret = r.gotrue.match(/^GOTRUE_EXTERNAL_APPLE_SECRET='([^']+)'$/m)[1];
    expect(verifies(secret)).toBe(true);
    expect(json(parts(secret)[1])).toMatchObject({ iss: '3WATNNLJXB', sub: 'com.tryquickmind.signin' });
    expect(r.gotrue.match(/GOTRUE_EXTERNAL_APPLE_SECRET=/g)).toHaveLength(1);   // the stale one is gone
    // The key went through the environment, never the command line.
    const args = readFileSync(path.join(dir, 'docker-args'), 'utf8');
    expect(args).toMatch(/-e APPLE_SIGNIN_KEY -e/);
    expect(args).not.toMatch(/PRIVATE KEY/);
    expect(args).toMatch(/--pull=never/);
  });

  it('with no key in SSM, Apple is off', () => {
    const r = run({});
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Apple sign-in stays off/);
    expect(r.gotrue).toBe("GOTRUE_JWT_SECRET='jwt'\n");
  });

  it('a failed mint turns Apple off and lets the deploy go on', () => {
    const r = run({ FAKE_KEY: 'not a key', FAKE_KID: IDS.keyId });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/minting the client secret failed, Apple sign-in is OFF/);
    expect(r.stdout).not.toMatch(/not a key/);   // the key's contents never reach the log
    expect(r.gotrue).toBe("GOTRUE_JWT_SECRET='jwt'\n");
  });

  it('the monthly renewal takes the lock and restarts GoTrue', () => {
    const r = run({ FAKE_KEY: PEM, FAKE_KID: IDS.keyId }, ['--restart']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^LOCKED$/m);
    expect(r.stdout).toMatch(/^DC up -d gotrue$/m);
  });
});

describe('wiring', () => {
  const compose = read('infra/host/stack/compose.yaml');
  const script = read('infra/host/stack/bin/apple-secret.sh');
  const deploy = read('infra/host/stack/bin/deploy.sh');

  it('GoTrue gets the Services ID first and Apple\'s return URL; on/off and the secret only from gotrue.env', () => {
    const ids = compose.match(/^\s+GOTRUE_EXTERNAL_APPLE_CLIENT_ID: "([^"]+)"$/m)[1].split(',');
    expect(ids[0]).toBe(script.match(/^SERVICES_ID=(\S+)/m)[1]);
    expect(compose).toMatch(/^\s+GOTRUE_EXTERNAL_APPLE_REDIRECT_URI: "https:\/\/\$\{DOMAIN\}\/auth\/v1\/callback"$/m);
    // Compose's environment overrides env_file: set here, these would win.
    expect(compose).not.toMatch(/^\s+GOTRUE_EXTERNAL_APPLE_(ENABLED|SECRET):/m);
    expect(script).toMatch(/^TEAM_ID=3WATNNLJXB$/m);
  });

  it('what the host runs inside the API image is in the image', () => {
    // The first deploy ran node server/scripts/…, which .dockerignore leaves
    // out of the image, so the mint failed and Apple stayed off. The test
    // above ran the repo's copy and could not see it. Rules match from the
    // context root and cover everything under a matched directory.
    const rules = read('.dockerignore').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const glob = (g) => new RegExp(`^${g.replace(/^\/|\/$/g, '').replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*')}$`);
    const leftOut = (rel) => {
      const parts = rel.split('/');
      let out = false;
      for (const rule of rules) {
        const keep = rule.startsWith('!');
        const re = glob(keep ? rule.slice(1) : rule);
        if (parts.some((_, i) => re.test(parts.slice(0, i + 1).join('/')))) out = !keep;
      }
      return out;
    };
    expect(leftOut('server/scripts/apple-client-secret.js')).toBe(true);   // the old path
    const ran = script.match(/"\$API_IMAGE" node (\S+)/)[1];
    expect(ran).toBe('server/appleClientSecret.js');
    expect(leftOut(ran)).toBe(false);
    expect(read('Dockerfile')).toMatch(/^COPY server \.\/server$/m);
  });

  it('every deploy mints after the new image is pulled and before GoTrue starts', () => {
    const pulled = deploy.indexOf('write_compose_env\n');
    const minted = deploy.indexOf('"$STACK/bin/apple-secret.sh"');
    const started = deploy.indexOf('dc up -d --quiet-pull gotrue api');
    expect(pulled).toBeGreaterThan(deploy.indexOf('docker pull'));
    expect(minted).toBeGreaterThan(pulled);
    expect(started).toBeGreaterThan(minted);
  });

  it('a monthly timer renews it between deploys', () => {
    expect(read('infra/host/stack/systemd/qm-apple-secret.timer')).toMatch(/OnCalendar=\*-\*-01 04:17:00 UTC/);
    expect(read('infra/host/stack/systemd/qm-apple-secret.service')).toMatch(/ExecStart=\/opt\/quickmind\/stack\/bin\/apple-secret\.sh --restart/);
    expect(read('infra/host/stack/bin/install.sh')).toMatch(/systemctl enable --now [^\n]*qm-apple-secret\.timer/);
  });

  it('the image carries the command (Dockerfile copies server/)', () => {
    expect(read('Dockerfile')).toMatch(/^COPY server \.\/server$/m);
  });
});
