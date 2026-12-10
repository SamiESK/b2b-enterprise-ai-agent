import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.resolve(ROOT, p), 'utf8');
const ONPREM = read('infra/onprem/stack/compose.onprem.yaml');
const QM = read('infra/onprem/qm-onprem');
const CONF = read('infra/onprem/scripts/onprem.conf.example');
const DOCKERFILE = read('infra/sandbox/Dockerfile');
const REQS = read('infra/sandbox/requirements.txt');
const WORKFLOW = read('.github/workflows/sandbox-image.yml');
const VERSION = read('infra/sandbox/VERSION').trim();
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const RUNNER = read('infra/sandbox/runner.py');

function runnerDefault(key) {
  const m = new RegExp(`'${key}': _env_int\\(env, '[A-Z_]+', (\\d+)\\)`).exec(RUNNER);
  if (!m) throw new Error(`no default for ${key} in runner.py`);
  return Number(m[1]);
}
const PIN_TEXT = read('infra/onprem/stack/sandbox.pin');
const PIN = Object.fromEntries(PIN_TEXT.trim().split('\n').map((l) => l.split('=')));

const semver = (v) => v.split('.').map(Number);
const notNewer = (a, b) => { const [x, y] = [semver(a), semver(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return true; };

function bash(script, env = {}) {
  const r = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

function tmp() { return mkdtempSync(path.join(os.tmpdir(), 'pin-')); }

function fn(name) {
  const a = QM.indexOf(`\n${name}() {\n`);
  if (a < 0) throw new Error(`no ${name} in qm-onprem`);
  return QM.slice(a + 1, QM.indexOf('\n}\n', a + 1) + 3);
}

function block(text, start) {
  const a = text.indexOf(`\n  ${start}:\n`);
  if (a < 0) throw new Error(`no ${start} service`);
  const rest = text.slice(a + 1);
  const m = /\n {2}[a-z]+:\n|\n[a-z]+:\n/.exec(rest.slice(1));
  return m ? rest.slice(0, m.index + 1) : rest;
}

describe('the sandbox service', () => {
  const S = block(ONPREM, 'sandbox');

  it('runs under gVisor unless the operator says otherwise', () => {
    expect(S).toMatch(/^ {4}runtime: \$\{SANDBOX_RUNTIME:-runsc\}$/m);
  });

  it('is locked down: read-only, no network, no shared memory, only the capabilities it needs to run each job as its own user', () => {
    expect(S).toMatch(/^ {4}read_only: true$/m);
    expect(S).toMatch(/^ {4}network_mode: none$/m);
    expect(S).toMatch(/^ {4}ipc: none$/m);
    expect(S).toMatch(/^ {4}init: true$/m);
    expect(S).toMatch(/^ {4}user: "0:0"$/m);
    expect(S).toMatch(/^ {4}cap_drop: \[ALL\]$/m);
    expect(S).toMatch(/^ {4}cap_add: \[CHOWN, DAC_OVERRIDE, SETUID, SETGID, KILL\]$/m);
    expect(S).toMatch(/^ {4}security_opt: \["no-new-privileges:true"\]$/m);
    expect(S).toMatch(/^ {4}pids_limit: \d+$/m);
    expect(S).toMatch(/^ {4}cpus: \d+$/m);
    expect(S).not.toMatch(/^ {4}networks:/m);
  });

  it('each job slot has its own size-capped space that job users cannot list', () => {
    expect(S).toMatch(/^ {6}- \/jobs\/slot1:size=\d+m,mode=0711$/m);
    expect(S).toMatch(/^ {6}- \/jobs\/slot2:size=\d+m,mode=0711$/m);
    expect(S).not.toMatch(/- \/jobs:/);
  });

  it('/tmp is a tiny folder only root can use, because gVisor would otherwise give every job a shared writable /tmp', () => {
    expect(S).toMatch(/^ {6}- \/tmp:size=1m,mode=0700$/m);
  });

  it('memory: the container\'s limit comes from the host\'s size, and the runner holds all jobs together below it', () => {
    expect(S).toMatch(/^ {4}mem_limit: \$\{SANDBOX_MEM_LIMIT:-5632m\}$/m);
    expect(S).toMatch(/^ {4}memswap_limit: \$\{SANDBOX_MEM_LIMIT:-5632m\}$/m);
    expect(S).not.toMatch(/mem_limit: \d+g/);
    expect(S).toMatch(/SANDBOX_TOTAL_RSS_MB: "\$\{SANDBOX_TOTAL_RSS_MB:-4096\}"/);
    expect(S).toMatch(/SANDBOX_JOB_RSS_MB: "1536"/);
    expect(S).toMatch(/SANDBOX_NPROC: "2"/);
    expect(runnerDefault('total_rss_mb')).toBe(4096);
    expect(runnerDefault('nproc')).toBe(2);
    const n = (k) => Number(new RegExp(`${k}: "(\\d+)"`).exec(S)[1]);
    const bound = n('SANDBOX_MAX_JOBS') * n('SANDBOX_NPROC') * n('SANDBOX_MEMORY_MB');
    expect(bound, 'jobs x processes x memory per process, held by the kernel (RLIMIT_AS, RLIMIT_NPROC)').toBeLessThanOrEqual(4096);
    expect(RUNNER).toMatch(/if conf\['require_isolation'\] and not memory_bound_ok\(conf\):/);
  });

  it('its only volume is the socket the API calls it on; no ports, secrets or settings files', () => {
    for (const key of ['ports', 'env_file', 'secrets', 'privileged', 'extra_hosts', 'devices']) expect(S).not.toMatch(new RegExp(`^ {4}${key}:`, 'm'));
    expect(S).toMatch(/^ {4}volumes:\n {6}- sandbox-sock:\/run\/sandbox\n {4}[a-z]/m);
    expect(ONPREM).toMatch(/\nvolumes:\n {2}sandbox-sock: \{\}\n/);
    expect(S).not.toMatch(/docker\.sock/);
    expect(ONPREM).not.toMatch(/docker\.sock/);
    expect(S).not.toMatch(/KEY|TOKEN|PASSWORD|SECRET|DATABASE|REDIS/);
  });

  it('the API reaches it through the socket only, which belongs to the API\'s user', () => {
    const api = block(ONPREM, 'api');
    expect(api).toMatch(/^ {6}- sandbox-sock:\/run\/sandbox$/m);
    expect(api).toMatch(/SANDBOX_URL: unix:\/run\/sandbox\/runner\.sock/);
    expect(api).not.toMatch(/^ {4}networks:/m);
    expect(ONPREM).not.toMatch(/\nnetworks:/);
    expect(S).toMatch(/SANDBOX_SOCKET_UID: "1000"/);
    expect(read('Dockerfile')).toMatch(/^USER node$/m);
    expect(S).toMatch(/test: \["CMD", "python", "-I", "\/app\/runner\.py", "--health"\]/);
    expect(QM).toMatch(/dc exec -T sandbox python -I \/app\/runner\.py --health/);
  });

  it('the limits match what the owner set: 30 seconds, 1 GB, two jobs at once', () => {
    expect(S).toMatch(/SANDBOX_WALL_SECONDS: "30"/);
    expect(S).toMatch(/SANDBOX_MEMORY_MB: "1024"/);
    expect(S).toMatch(/SANDBOX_MAX_JOBS: "2"/);
  });

  it('the API does not wait for it, so a server without gVisor still serves', () => {
    expect(block(ONPREM, 'api')).not.toMatch(/sandbox: \{ condition/);
  });
});

describe('the API waits longer than the sandbox can take', () => {
  it('the API\'s wait covers the sandbox\'s queue, the run and the clean-up', () => {
    const S = block(ONPREM, 'sandbox');
    const wall = Number(/SANDBOX_WALL_SECONDS: "(\d+)"/.exec(S)[1]);
    const ipcrm = Number(/^IPCRM_SECONDS = (\d+)$/m.exec(RUNNER)[1]);
    const worst = runnerDefault('queue_wait_seconds') + wall + 2 * runnerDefault('cleanup_seconds') + ipcrm + 2;
    expect(RUNNER).toMatch(/return conf\['queue_wait_seconds'\] \+ conf\['wall_seconds'\] \+ 2 \* conf\['cleanup_seconds'\] \+ IPCRM_SECONDS \+ 2$/m);
    const client = createRequire(import.meta.url)('../server/sandboxClient');
    expect(client.LIMITS.RUN_TIMEOUT_MS).toBeGreaterThan(worst * 1000);
  });
});

describe('qm-onprem sizes the sandbox\'s memory to the host', () => {
  const size = (memKb, env = {}) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'meminfo-'));
    try {
      const file = path.join(dir, 'meminfo');
      writeFileSync(file, `MemTotal:       ${memKb} kB\nMemFree:        1000 kB\n`);
      return bash(`die() { echo "$*" >&2; exit 1; }\nMEMINFO=${file}\n${fn('sandbox_memory')}\nsandbox_memory`, env);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it('a quarter of the host, at least 5.5 GB (two jobs x 2 processes x 1 GB, plus 1.5 GB) and at most 8 GB', () => {
    expect(size(32 * 1024 * 1024).out.trim()).toBe('8192 6656');
    expect(size(24 * 1024 * 1024).out.trim()).toBe('6144 4608');
    expect(size(8 * 1024 * 1024).out.trim()).toBe('5632 4096');
    expect(size(256 * 1024 * 1024).out.trim()).toBe('8192 6656');
  });

  it('the operator can set it in onprem.conf, but not below 5.5 GB', () => {
    expect(size(256 * 1024 * 1024, { SANDBOX_MEM_MB: '12288' }).out.trim()).toBe('12288 10752');
    const bad = size(256 * 1024 * 1024, { SANDBOX_MEM_MB: '4096' });
    expect(bad.status).not.toBe(0);
    expect(bad.err).toMatch(/at least 5632/);
    expect(size(256 * 1024 * 1024, { SANDBOX_MEM_MB: '8g' }).status).not.toBe(0);
  });

  it('writes both for compose next to the image and the runtime', () => {
    expect(fn('write_sandbox_env')).toMatch(/printf 'SANDBOX_MEM_LIMIT=%sm\\nSANDBOX_TOTAL_RSS_MB=%s\\n' "\$\{mem% \*\}" "\$\{mem#\* \}" >> "\$DATA\/sandbox\.env"/);
    expect(CONF).toMatch(/^SANDBOX_MEM_MB=$/m);
  });
});

describe('qm-onprem refuses runc unless the operator accepts the risk', () => {
  const start = (env) => {
    const script = [
      'exec 3>&1',
      'log() { echo "LOG $*"; }',
      'dc() { echo "DC $*" >&3; }',
      'has_runtime() { return 0; }',
      'runsc_shares_sockets() { return 0; }',
      `docker() { if [ "\${1:-} \${2:-} \${3:-}" = "image inspect -f" ]; then case "$4" in *Labels*) echo 1.0.0 ;; *) echo "sha256:${'d'.repeat(64)}" ;; esac; fi; return 0; }`,
      'sleep() { :; }',
      `DATA=$(mktemp -d) SANDBOX=on SANDBOX_IMAGE_REPO=r SANDBOX_TAG=1.0.0 SANDBOX_DIGEST=sha256:${'a'.repeat(64)} IMAGES=/nowhere`,
      fn('runc_allowed'),
      fn('sandbox_image'),
      fn('sandbox_image_ok'),
      fn('start_sandbox'),
      'start_sandbox',
    ].join('\n');
    return bash(script, env);
  };

  it('runc alone does not start the sandbox and stops one that runs', () => {
    const r = start({ SANDBOX_RUNTIME: 'runc' });
    expect(r.status).toBe(0);
    expect(r.out).not.toMatch(/DC up -d sandbox/);
    expect(r.out).toMatch(/DC rm -sf sandbox/);
    expect(r.out).toMatch(/not starting the analysis sandbox: SANDBOX_RUNTIME=runc/);
  });

  it('runc with SANDBOX_ALLOW_RUNC=1 starts it with a warning; runsc starts it', () => {
    const r = start({ SANDBOX_RUNTIME: 'runc', SANDBOX_ALLOW_RUNC: '1' });
    expect(r.out).toMatch(/DC up -d sandbox/);
    expect(r.out).toMatch(/runs without gVisor/);
    const g = start({ SANDBOX_RUNTIME: 'runsc' });
    expect(g.out).toMatch(/DC up -d sandbox/);
    expect(g.out).not.toMatch(/without gVisor/);
  });

  it('status says when runc was refused', () => {
    expect(fn('sandbox_status')).toMatch(/refused: SANDBOX_RUNTIME=runc without SANDBOX_ALLOW_RUNC=1/);
    expect(CONF).toMatch(/^SANDBOX_ALLOW_RUNC=0$/m);
  });
});
describe('the sandbox image is pinned in one place: the stack\'s sandbox.pin', () => {
  it('sandbox.pin holds a version, a registry digest and a config digest, and nothing else', () => {
    expect(Object.keys(PIN)).toEqual(['SANDBOX_PIN_TAG', 'SANDBOX_PIN_DIGEST', 'SANDBOX_PIN_CONFIG']);
    expect(PIN.SANDBOX_PIN_TAG).toMatch(/^\d+\.\d+\.\d+$/);
    expect(PIN.SANDBOX_PIN_DIGEST).toMatch(DIGEST_RE);
    expect(PIN.SANDBOX_PIN_CONFIG).toMatch(DIGEST_RE);
  });

  it('the pin may trail VERSION (between publish and the pin pull request) but never lead it', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(notNewer(PIN.SANDBOX_PIN_TAG, VERSION), `pin ${PIN.SANDBOX_PIN_TAG} vs VERSION ${VERSION}`).toBe(true);
  });

  it('the compose file pins the image by digest, read from sandbox.pin, with no fallback', () => {
    expect(block(ONPREM, 'sandbox')).toMatch(/^ {4}image: \$\{SANDBOX_IMAGE:-ghcr\.io\/samiesk\/quickmind-onprem-sandbox:\$\{SANDBOX_PIN_TAG:\?\}@\$\{SANDBOX_PIN_DIGEST:\?\}\}$/m);
    expect(QM).toMatch(/--env-file "\$DATA\/compose\.env" --env-file "\$SANDBOX_PIN_FILE" --env-file "\$DATA\/sandbox\.env" "\$@"/);
  });

  it('no other file in the stack, qm-onprem or the conf example carries a sandbox version or digest', () => {
    for (const [name, text] of [['compose.onprem.yaml', ONPREM], ['qm-onprem', QM], ['onprem.conf.example', CONF]]) {
      expect(text, name).not.toMatch(/sha256:[0-9a-f]{64}/);
      expect(text, name).not.toContain(PIN.SANDBOX_PIN_TAG === VERSION ? `:${VERSION}` : `:${PIN.SANDBOX_PIN_TAG}`);
    }
    expect(CONF).toMatch(/^SANDBOX_PIN=bundle\nSANDBOX_TAG=\nSANDBOX_DIGEST=\nSANDBOX_CONFIG=$/m);
  });

  it('qm-onprem pulls and runs by digest, then by the verified local image ID', () => {
    expect(fn('sandbox_image')).toMatch(/printf '%s:%s@%s' "\$SANDBOX_IMAGE_REPO" "\$SANDBOX_TAG" "\$SANDBOX_DIGEST"/);
    expect(fn('start_sandbox')).toMatch(/image="\$\(sandbox_image\)"/);
    expect(fn('start_sandbox')).toMatch(/printf '%s %s %s\\n' "\$SANDBOX_TAG" "\$SANDBOX_DIGEST" "\$id" > "\$DATA\/sandbox\.image"/);
    expect(fn('write_sandbox_env')).toMatch(/"\$\(sandbox_run_image\)"/);
  });
});

describe('qm-onprem follows the bundle\'s pin unless the operator pinned both', () => {
  const run = (conf, extra = '') => {
    const dir = tmp();
    try {
      const pin = path.join(dir, 'sandbox.pin');
      writeFileSync(pin, PIN_TEXT);
      const file = path.join(dir, 'onprem.conf');
      writeFileSync(file, conf);
      const script = [
        'log() { echo "LOG $*"; }', 'die() { echo "DIE $*"; exit 1; }',
        `ONPREM_CONF=${file}`, `SANDBOX_PIN_FILE=${pin}`, `. ${file}`,
        'SANDBOX_PIN="${SANDBOX_PIN:-}" SANDBOX_TAG="${SANDBOX_TAG:-}" SANDBOX_DIGEST="${SANDBOX_DIGEST:-}" SANDBOX_CONFIG="${SANDBOX_CONFIG:-}" SANDBOX_FROM_BUNDLE=0',
        fn('pin_value'), fn('sandbox_resolve'), fn('set_conf'), fn('check_sandbox_pin'), fn('migrate_sandbox_pin'),
        'sandbox_resolve', 'migrate_sandbox_pin', extra,
        'echo "USE $SANDBOX_TAG $SANDBOX_DIGEST $SANDBOX_CONFIG"',
      ].join('\n');
      const r = bash(script);
      return { ...r, conf: readFileSync(file, 'utf8') };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const OLD = `sha256:${'1'.repeat(64)}`;
  const USE_PIN = `USE ${PIN.SANDBOX_PIN_TAG} ${PIN.SANDBOX_PIN_DIGEST} ${PIN.SANDBOX_PIN_CONFIG}`;

  it('an older onprem.conf with only SANDBOX_TAG (as on GOFSCO) gets the bundle\'s tag and digest', () => {
    const r = run('ADDRESSES="10.0.0.1"\nSANDBOX=on\nSANDBOX_TAG=1.2.0\nSANDBOX_RUNTIME=runsc\n');
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toContain(USE_PIN);
    expect(r.conf).toContain(`SANDBOX_TAG=${PIN.SANDBOX_PIN_TAG}\n`);
    expect(r.conf).toContain(`SANDBOX_DIGEST=${PIN.SANDBOX_PIN_DIGEST}\n`);
    expect(r.conf).toContain(`SANDBOX_CONFIG=${PIN.SANDBOX_PIN_CONFIG}\n`);
    expect(r.conf).toContain('SANDBOX_PIN=bundle\n');
    expect(r.conf).toContain('ADDRESSES="10.0.0.1"\nSANDBOX=on\n');
    expect(r.conf.match(/^SANDBOX_TAG=/gm)).toHaveLength(1);
  });

  it('a conf that follows the bundle is refreshed when the bundle\'s pin moves', () => {
    const r = run(`SANDBOX_PIN=bundle\nSANDBOX_TAG=1.0.0\nSANDBOX_DIGEST=${OLD}\nSANDBOX_CONFIG=${OLD}\n`);
    expect(r.out).toContain(USE_PIN);
    expect(r.conf).not.toContain(OLD);
  });

  it('the example conf follows the bundle', () => {
    const r = run(CONF);
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toContain(USE_PIN);
  });

  it('an operator who pinned both keeps them', () => {
    const conf = `SANDBOX_TAG=1.0.0\nSANDBOX_DIGEST=${OLD}\n`;
    const r = run(conf);
    expect(r.out).toContain(`USE 1.0.0 ${OLD} `);
    expect(r.out).toMatch(/pins the sandbox image itself/);
    expect(r.conf).toBe(conf);
    const held = run(`SANDBOX_PIN=operator\nSANDBOX_TAG=1.0.0\nSANDBOX_DIGEST=${OLD}\n`);
    expect(held.out).toContain(`USE 1.0.0 ${OLD} `);
  });

  it('install, update and sandbox migrate before they start the sandbox; every command resolves the pin', () => {
    for (const cmd of ['cmd_install', 'cmd_update', 'cmd_sandbox']) expect(fn(cmd), cmd).toMatch(/\n {2}migrate_sandbox_pin\n {2}start_sandbox\n/);
    expect(QM).toMatch(/\nsandbox_resolve\n\ncase "\$\{1:-\}" in\n/);
  });
});

describe('qm-onprem checks an offline sandbox file before it loads it', () => {
  const make = (dir, { config = { rootfs: { diff_ids: ['sha256:aa', 'sha256:bb'] } }, images = 1 } = {}) => {
    const body = JSON.stringify(config);
    const hex = createHash('sha256').update(body).digest('hex');
    const work = path.join(dir, 'img');
    execFileSync('mkdir', ['-p', path.join(work, 'blobs/sha256')]);
    writeFileSync(path.join(work, 'blobs/sha256', hex), body);
    writeFileSync(path.join(work, 'manifest.json'), JSON.stringify(Array.from({ length: images }, () => ({ Config: `blobs/sha256/${hex}`, RepoTags: ['r:1.2.3'] }))));
    const file = path.join(dir, 'img.tar.gz');
    execFileSync('bash', ['-c', `tar -C "${work}" -czf "${file}" manifest.json blobs`]);
    return { file, hex, body };
  };
  const load = (file, pin, layers = '["sha256:aa","sha256:bb"]') => {
    const script = [
      'log() { echo "LOG $*"; }',
      `docker() { case "\${1:-} \${2:-}" in "load ") cat >/dev/null; echo "LOADED" >&2; echo "Loaded image: r:1.2.3" ;; "image inspect") case "\${4:-}" in *RootFS*) echo '${layers}' ;; *Id*) echo "sha256:${'c'.repeat(64)}" ;; esac ;; esac; }`,
      `SANDBOX_CONFIG=${pin}`,
      fn('load_sandbox_offline'),
      `if id="$(load_sandbox_offline ${file})"; then echo "ID $id"; else echo REFUSED; fi`,
    ].join('\n');
    return bash(script);
  };

  it('a file whose config digest is the pin is loaded, and the image is run by its local ID', () => {
    const dir = tmp();
    try {
      const { file, hex } = make(dir);
      const r = load(file, `sha256:${hex}`);
      expect(r.out + r.err).toContain('LOADED');
      expect(r.out).toContain(`ID sha256:${'c'.repeat(64)}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('another image, two images, no pin or other layers after loading are refused', () => {
    const dir = tmp();
    try {
      const { file } = make(dir);
      const other = load(file, `sha256:${'2'.repeat(64)}`);
      expect(other.out).toContain('REFUSED');
      expect(other.err).not.toContain('LOADED');
      expect(other.err).toMatch(/not the pinned sandbox image/);
      expect(load(file, '').out).toContain('REFUSED');
      const { hex } = make(dir);
      expect(load(file, `sha256:${hex}`, '["sha256:aa"]').out).toContain('REFUSED');
      const two = make(dir, { images: 2 });
      expect(load(two.file, `sha256:${two.hex}`).out).toContain('REFUSED');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('start_sandbox uses it when the pull fails', () => {
    expect(fn('start_sandbox')).toMatch(/elif id="\$\(load_sandbox_offline "\$IMAGES\/quickmind-onprem-sandbox-\$\{SANDBOX_TAG\}\.tar\.gz"\)"; then/);
  });
});

describe('qm-onprem refuses an image whose version label is not the pinned version', () => {
  const start = (label) => bash([
    'exec 3>&1',
    'log() { echo "LOG $*"; }',
    'dc() { echo "DC $*" >&3; }',
    'has_runtime() { return 0; }',
    'runsc_shares_sockets() { return 0; }',
    `docker() { if [ "$1 $2 $3" = "image inspect -f" ]; then case "$4" in *Labels*) echo "${label}" ;; *) echo "sha256:${'d'.repeat(64)}" ;; esac; fi; return 0; }`,
    'sleep() { :; }',
    `DATA=$(mktemp -d) SANDBOX=on SANDBOX_RUNTIME=runsc SANDBOX_IMAGE_REPO=r SANDBOX_TAG=${PIN.SANDBOX_PIN_TAG} SANDBOX_DIGEST=sha256:${'a'.repeat(64)} IMAGES=/nowhere`,
    fn('runc_allowed'), fn('sandbox_image'), fn('sandbox_image_ok'), fn('start_sandbox'), 'start_sandbox', 'cat "$DATA/sandbox.image" 2>/dev/null || echo NO-RECORD',
  ].join('\n'));

  it('the pinned version starts, and the image ID is recorded for compose', () => {
    const r = start(PIN.SANDBOX_PIN_TAG);
    expect(r.out).toMatch(/DC up -d sandbox/);
    expect(r.out).toContain(`${PIN.SANDBOX_PIN_TAG} sha256:${'a'.repeat(64)} sha256:${'d'.repeat(64)}`);
  });

  it('another version label does not start', () => {
    const r = start('0.0.1');
    expect(r.out).not.toMatch(/DC up -d sandbox/);
    expect(r.out).toMatch(/version 0\.0\.1, not SANDBOX_TAG/);
    expect(r.out).toContain('NO-RECORD');
  });
});

describe('qm-onprem and the sandbox', () => {
  it('writes the image and runtime for compose and passes them on every call', () => {
    expect(QM).toMatch(/--env-file "\$DATA\/sandbox\.env" "\$@"/);
    expect(QM).toMatch(/case "\$SANDBOX_RUNTIME" in runsc\|runc\) ;; \*\) die/);
  });

  it('install and update start it; update starts it before pruning images, so its image is kept', () => {
    const update = QM.slice(QM.indexOf('cmd_update() {'), QM.indexOf('\n}\n', QM.indexOf('cmd_update() {')));
    expect(update.indexOf('start_sandbox')).toBeGreaterThan(-1);
    expect(update.indexOf('start_sandbox')).toBeLessThan(update.indexOf('docker image prune -af'));
    const install = QM.slice(QM.indexOf('cmd_install() {'), QM.indexOf('\n}\n', QM.indexOf('cmd_install() {')));
    expect(install).toMatch(/wait_health "\$API_TAG"\n {2}migrate_sandbox_pin\n {2}start_sandbox/);
  });

  it('installs gVisor itself when it is missing, and a failure there leaves the rest of the install done', () => {
    const start = QM.slice(QM.indexOf('start_sandbox() {'), QM.indexOf('\n}\n', QM.indexOf('start_sandbox() {')));
    expect(start).toMatch(/if ! has_runtime "\$SANDBOX_RUNTIME"; then/);
    expect(start).toMatch(/if ! \( cmd_gvisor \); then/);
    expect(start).toMatch(/gVisor could not be installed, so data analysis is unavailable; everything else is installed/);
    expect(start).not.toMatch(/\bdie\b/);
    expect(QM).toMatch(/WARNING: the analysis sandbox runs without gVisor/);
  });

  it('status shows the sandbox and warns when gVisor is missing', () => {
    expect(QM).toMatch(/echo "== analysis sandbox =="\n {2}sandbox_status/);
    expect(QM).toMatch(/WARNING: SANDBOX is on but Docker has no \$\{SANDBOX_RUNTIME\} runtime/);
    expect(QM).toMatch(/\{\{\.Config\.Image\}\}, runtime \{\{\.HostConfig\.Runtime\}\}/);
  });

  it('an offline bundle can carry the images, and qm-onprem loads them when the registry cannot be reached', () => {
    const PACK = read('infra/onprem/scripts/pack-stack.sh');
    expect(PACK).toMatch(/quickmind-onprem-\*\.tar\.gz\) cp "\$img" "\$work\/images\/" ;;/);
    expect(PACK).toMatch(/install -m 644 "\$img" \/opt\/quickmind\/images\//);
    expect(PACK).toMatch(/onprem\.conf\.example images$/m);
    expect(QM).toMatch(/load_offline "\$\{API_IMAGE_REPO\}:\$\{API_TAG\}" "\$IMAGES\/quickmind-onprem-\$\{API_TAG\}\.tar\.gz"/);
    expect(QM).toMatch(/load_offline "\$\{API_IMAGE_REPO\}:\$\{tag\}" "\$IMAGES\/quickmind-onprem-\$\{tag\}\.tar\.gz"/);
  });

  it('installs gVisor from a dated release, checking the signing key', () => {
    expect(QM).toMatch(/GVISOR_RELEASE="\$\{GVISOR_RELEASE:-\d{8}\}"/);
    expect(QM).toMatch(/GVISOR_KEY_FPR=[0-9A-F]{40}\n/);
    expect(QM).toMatch(/\[ "\$got" != "\$GVISOR_KEY_FPR" \]/);
    expect(QM).toMatch(/https:\/\/storage\.googleapis\.com\/gvisor\/releases %s main/);
    expect(QM).toMatch(/runsc install -- --host-uds=create\n {2}systemctl reload docker/);
  });

  it('lets gVisor create the sandbox socket on the host, and repairs an older runsc runtime', () => {
    expect(QM).toMatch(/index\("--host-uds=create"\) != null/);
    expect(QM).toMatch(/if \[ "\$SANDBOX_RUNTIME" = runsc \] && ! runsc_shares_sockets; then/);
  });

  it('has the commands', () => {
    expect(QM).toMatch(/^ {2}sandbox\) +cmd_sandbox ;;$/m);
    expect(QM).toMatch(/^ {2}gvisor\) +cmd_gvisor ;;$/m);
  });
});

describe('CI runs the isolation tests under gVisor, the runtime the server uses', () => {
  it('runs every test job under runsc and under runc', () => {
    expect(WORKFLOW).toMatch(/matrix:\n {8}runtime: \[runsc, runc\]/);
    expect(WORKFLOW).toMatch(/RUNTIME: \$\{\{ matrix\.runtime \}\}/);
  });

  it('installs gVisor from the same dated, signed release qm-onprem uses, with the same socket option', () => {
    const release = /GVISOR_RELEASE="\$\{GVISOR_RELEASE:-(\d{8})\}"/.exec(QM)[1];
    const fpr = /GVISOR_KEY_FPR=([0-9A-F]{40})/.exec(QM)[1];
    expect(WORKFLOW).toContain(`GVISOR_RELEASE: '${release}'`);
    expect(WORKFLOW).toContain(`GVISOR_KEY_FPR: ${fpr}`);
    expect(WORKFLOW).toMatch(/\[ "\$got" = "\$GVISOR_KEY_FPR" \]/);
    expect(WORKFLOW).toMatch(/https:\/\/storage\.googleapis\.com\/gvisor\/releases \$\{GVISOR_RELEASE\} main/);
    expect(WORKFLOW).toMatch(/sudo runsc install -- --host-uds=create/);
  });

  it('checks the container\'s pids_limit in a throwaway container under each runtime', () => {
    expect(WORKFLOW).toMatch(/--pids-limit 64 --user 0:0 sandbox:test python -I -c/);
    expect(WORKFLOW).toMatch(/pids_limit did not hold/);
    expect(WORKFLOW).not.toMatch(/--pids-limit 64[\s\S]{0,600}\|\| true/);
    expect(WORKFLOW).toMatch(/grep -qx 'started' \|\| \{ echo "::error::the throwaway container did not start"; exit 1; \}/);
    expect(WORKFLOW).toMatch(/\[ "\$\{last:-0\}" -lt 64 \]/);
  });

  it('checks the tests really ran inside gVisor', () => {
    expect(WORKFLOW).toMatch(/if \[ "\$RUNTIME" = runsc \]; then echo "\$kernel" \| grep -q gvisor;/);
    expect(WORKFLOW).toMatch(/docker inspect -f '\{\{\.HostConfig\.Runtime\}\}' "\$cid" \| grep -Fx "\$RUNTIME"/);
  });
});
describe('the sandbox image', () => {
  it('starts from Python 3.13 slim bookworm pinned by digest', () => {
    expect(DOCKERFILE).toMatch(/^ARG PYTHON_IMAGE=python:3\.13\.\d+-slim-bookworm@sha256:[0-9a-f]{64}$/m);
  });

  it('installs only hashed, exactly pinned wheels; the runner starts as root only to run each job as its own user', () => {
    expect(DOCKERFILE).toMatch(/pip install --require-hashes --no-deps -r \/tmp\/requirements\.txt/);
    expect(DOCKERFILE).toMatch(/&& pip check/);
    expect(DOCKERFILE).not.toMatch(/^USER /m);
    expect(DOCKERFILE).toMatch(/SANDBOX_REQUIRE_ISOLATION=1/);
    expect(DOCKERFILE).toMatch(/chmod 0711 \/jobs \/jobs\/slot1 \/jobs\/slot2/);
    expect(DOCKERFILE).toContain('find / -xdev -perm /6000 -type f -exec chmod a-s {} +');
    expect(REQS).toMatch(/^--only-binary=:all:$/m);
    for (const [pkg, v] of [['pandas', '2.3.3'], ['numpy', '2.3.5'], ['matplotlib', '3.10.9'], ['openpyxl', '3.1.5']]) {
      expect(REQS).toMatch(new RegExp(`^${pkg}==${v.replace(/\./g, '\\.')} \\\\$`, 'm'));
    }
    const pins = REQS.split('\n').filter((l) => /^[a-z]/i.test(l) && !l.startsWith('--'));
    expect(pins.length).toBeGreaterThanOrEqual(16);
    for (const l of pins) expect(l, l).toMatch(/^[a-z0-9-]+==[0-9][0-9a-z.]* \\$/i);
    const blocks = REQS.split(/\n(?=[a-z])/i).filter((b) => /==/.test(b));
    for (const b of blocks) expect(b, b.split('\n')[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
  });

  it('CI builds it, runs the runner tests inside it locked down, and checks it has no way out', () => {
    expect(WORKFLOW).toMatch(/python3 -I infra\/sandbox\/test_runner\.py/);
    expect(WORKFLOW).toMatch(/docker run --rm --runtime "\$RUNTIME" --init --network none --ipc none --read-only/);
    expect(WORKFLOW).toMatch(/cid="\$\(docker run -d --runtime "\$RUNTIME" --init/);
    expect(WORKFLOW).toMatch(/--tmpfs \/tmp:size=1m,mode=0700 --tmpfs \/testtmp/);
    expect(WORKFLOW).toMatch(/a job kept running after its caller hung up/);
    expect(WORKFLOW).toMatch(/--cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add SETUID --cap-add SETGID --cap-add KILL/);
    expect(WORKFLOW).toMatch(/--tmpfs \/jobs\/slot1:size=256m,mode=0711 --tmpfs \/jobs\/slot2:size=256m,mode=0711/);
    expect(WORKFLOW).toMatch(/python -I \/tests\/test_runner\.py/);
    expect(WORKFLOW).toMatch(/a runner test was skipped inside the image/);
    expect(WORKFLOW).toMatch(/a job user reached the runner socket/);
    expect(WORKFLOW).toMatch(/the sandbox has a network/);
  });

  it('takes system packages from one dated Debian snapshot, signatures checked, and leaves no GPL library or broken package record', () => {
    expect(DOCKERFILE).toMatch(/^ARG DEBIAN_SNAPSHOT=\d{8}T\d{6}Z$/m);
    expect(DOCKERFILE).toMatch(/rm \/etc\/apt\/sources\.list\.d\/debian\.sources/);
    expect(DOCKERFILE).toMatch(/URIs: http:\/\/snapshot\.debian\.org\/archive\/debian\/%s/);
    expect(DOCKERFILE).toMatch(/URIs: http:\/\/snapshot\.debian\.org\/archive\/debian-security\/%s/);
    expect(DOCKERFILE.match(/Check-Valid-Until: no\\nSigned-By: \/usr\/share\/keyrings\/debian-archive-keyring\.gpg/g)).toHaveLength(2);
    expect(DOCKERFILE).toMatch(/Acquire::Retries "8"/);
    expect(DOCKERFILE).not.toMatch(/force-depends|allow-unauthenticated|trusted=yes|AllowUnauthenticated/);
    expect(DOCKERFILE.match(/^FROM base/gm)).toHaveLength(2);
    expect(DOCKERFILE).toMatch(/test -z "\$\(dpkg --audit\)"/);
    expect(DOCKERFILE).toMatch(/&& apt-get check/);
    expect(DOCKERFILE).toMatch(/grep -E '\^\(libx265\|libgd3\|libheif\)'/);
    expect(DOCKERFILE).toMatch(/-name 'libx265\*' -o -name 'libgd\.so\*' -o -name 'libheif\*'/);
    const final = DOCKERFILE.slice(DOCKERFILE.lastIndexOf('\nFROM base\n'));
    expect(final).not.toMatch(/libgvc6=|fonts-noto-core=|gcc=/);
    for (const l of DOCKERFILE.split('\n').filter((x) => /^ {6}[a-z]/.test(x) && /=/.test(x))) {
      for (const pkg of l.trim().replace(/ \\$/, '').split(' ')) expect(pkg, pkg).toMatch(/^[a-z0-9.+-]+=[0-9][0-9a-z.:+~-]*$/);
    }
  });

  it('CI also runs the library tests inside the image, and builds and tests every week without publishing', () => {
    expect(WORKFLOW).toMatch(/python -I \/tests\/test_libs\.py/);
    expect(WORKFLOW).toMatch(/a library test was skipped inside the image/);
    expect(WORKFLOW).toMatch(/^ {2}schedule:\n {4}- cron: '17 3 \* \* 1'$/m);
    expect(WORKFLOW).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/);
  });

  it('publishes only from a sandbox-v tag on a commit of dev, behind the sandbox-publish environment; never by hand', () => {
    expect(WORKFLOW).not.toMatch(/workflow_dispatch/);
    expect(WORKFLOW).toMatch(/^ {4}tags: \['sandbox-v\*'\]$/m);
    const pub = WORKFLOW.slice(WORKFLOW.indexOf('\n  publish:\n'));
    expect(pub).toMatch(/^ {4}if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/sandbox-v'\)$/m);
    expect(pub).toMatch(/^ {4}environment: sandbox-publish$/m);
    expect(pub).toMatch(/\[ "\$REF_NAME" = "sandbox-v\$\{tag\}" \]/);
    expect(pub).toMatch(/REF_NAME: \$\{\{ github\.ref_name \}\}/);
    expect(pub).toMatch(/git merge-base --is-ancestor "\$GITHUB_SHA" FETCH_HEAD \|\| \{ echo "::error::the tagged commit is not on dev"; exit 1; \}/);
    expect(pub).toMatch(/Step 2: a pull request that sets infra\/onprem\/stack\/sandbox\.pin to:/);
    expect(pub).toMatch(/SANDBOX_PIN_TAG=%s\\nSANDBOX_PIN_DIGEST=%s\\nSANDBOX_PIN_CONFIG=%s/);
  });

  it('CI checks on every pull request that the pin names a published image with that config and version', () => {
    const job = WORKFLOW.slice(WORKFLOW.indexOf('\n  pin:\n'), WORKFLOW.indexOf('\n  test:\n'));
    expect(job).toMatch(/docker buildx imagetools inspect "\$\{IMAGE_REPO\}@\$\{digest\}" --raw \| jq -r \.config\.digest/);
    expect(job).toMatch(/\[ "\$got" = "\$config" \]/);
    expect(job).toMatch(/\[ "\$label" = "\$tag" \]/);
    expect(job).toMatch(/the pin \$\{tag\} is newer than infra\/sandbox\/VERSION/);
    expect(WORKFLOW).toMatch(/- 'infra\/onprem\/stack\/sandbox\.pin'/);
  });

  it('never replaces a published version, and keeps a file to load offline', () => {
    expect(WORKFLOW).toMatch(/is already published and is not replaced/);
    expect(WORKFLOW).toMatch(/docker save "\$\{IMAGE_REPO\}:\$\{TAG\}" \| gzip/);
    expect(WORKFLOW).not.toMatch(/\$\{\{\s*inputs\./);
  });
});
