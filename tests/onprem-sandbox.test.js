import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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
    expect(S).not.toMatch(/- \/tmp/);
    expect(S).not.toMatch(/- \/jobs:/);
  });

  it('memory: 20 GB for the container, and the runner holds each job to 1.5 GB in all and 8 processes', () => {
    expect(S).toMatch(/^ {4}mem_limit: 20g$/m);
    expect(S).toMatch(/^ {4}memswap_limit: 20g$/m);
    expect(S).toMatch(/SANDBOX_JOB_RSS_MB: "1536"/);
    expect(S).toMatch(/SANDBOX_NPROC: "8"/);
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

describe('one pinned sandbox version everywhere', () => {
  it('the compose file pins the sandbox image by digest, not only by tag', () => {
    const m = /^ {4}image: \$\{SANDBOX_IMAGE:-ghcr\.io\/samiesk\/quickmind-onprem-sandbox:([0-9.]+)@(sha256:[0-9a-f]+)\}$/m.exec(block(ONPREM, 'sandbox'));
    expect(m, 'image: ${SANDBOX_IMAGE:-<repo>:<version>@sha256:<digest>}').not.toBeNull();
    expect(m[2]).toMatch(DIGEST_RE);
  });

  it('qm-onprem and onprem.conf pin the same digest, and qm-onprem pulls and runs the image by it', () => {
    const digest = /@(sha256:[0-9a-f]{64})\}$/m.exec(block(ONPREM, 'sandbox'))[1];
    expect(QM).toContain(`SANDBOX_DIGEST="\${SANDBOX_DIGEST:-${digest}}"`);
    expect(CONF).toContain(`SANDBOX_DIGEST=${digest}`);
    expect(fn('sandbox_image')).toMatch(/printf '%s:%s@%s' "\$SANDBOX_IMAGE_REPO" "\$SANDBOX_TAG" "\$SANDBOX_DIGEST"/);
    expect(fn('write_sandbox_env')).toMatch(/\[\[ "\$SANDBOX_DIGEST" =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\] \|\| die/);
    expect(fn('write_sandbox_env')).toMatch(/SANDBOX_IMAGE=%s\\n.*"\$\(sandbox_image\)"/);
    expect(fn('start_sandbox')).toMatch(/image="\$\(sandbox_image\)"/);
    expect(fn('start_sandbox')).not.toMatch(/image="\$\{SANDBOX_IMAGE_REPO\}:\$\{SANDBOX_TAG\}"/);
  });

  it('qm-onprem does not start an image whose version label is not SANDBOX_TAG', () => {
    const run = (label) => {
      const script = [
        'exec 3>&1',
        'log() { echo "LOG $*"; }',
        'dc() { echo "DC $*" >&3; }',
        'has_runtime() { return 0; }',
        'runsc_shares_sockets() { return 0; }',
        `docker() { if [ "$1 $2 $3" = "image inspect -f" ]; then echo "${label}"; fi; return 0; }`,
        'sleep() { :; }',
        `SANDBOX=on SANDBOX_RUNTIME=runsc SANDBOX_IMAGE_REPO=r SANDBOX_TAG=${VERSION} SANDBOX_DIGEST=sha256:${'a'.repeat(64)} IMAGES=/nowhere`,
        fn('sandbox_image'), fn('sandbox_image_ok'), fn('start_sandbox'), 'start_sandbox',
      ].join('\n');
      return spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    };
    const good = run(VERSION);
    expect(good.status).toBe(0);
    expect(good.stdout).toMatch(/DC up -d sandbox/);
    const bad = run('0.0.1');
    expect(bad.status).toBe(0);
    expect(bad.stdout).not.toMatch(/DC up -d sandbox/);
    expect(bad.stdout).toMatch(/is version 0\.0\.1, not SANDBOX_TAG/);
  });

  it('VERSION is x.y.z and the compose default, qm-onprem and onprem.conf name it', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(ONPREM).toContain(`image: \${SANDBOX_IMAGE:-ghcr.io/samiesk/quickmind-onprem-sandbox:${VERSION}@sha256:`);
    expect(QM).toContain(`SANDBOX_TAG="\${SANDBOX_TAG:-${VERSION}}"`);
    expect(CONF).toContain(`SANDBOX_TAG=${VERSION}`);
    expect(CONF).toContain('SANDBOX_RUNTIME=runsc');
  });
});

describe('qm-onprem and the sandbox', () => {
  it('writes the image and runtime for compose and passes them on every call', () => {
    expect(QM).toMatch(/--env-file "\$DATA\/compose\.env" --env-file "\$DATA\/sandbox\.env" "\$@"/);
    expect(QM).toMatch(/case "\$SANDBOX_RUNTIME" in runsc\|runc\) ;; \*\) die/);
  });

  it('install and update start it; update starts it before pruning images, so its image is kept', () => {
    const update = QM.slice(QM.indexOf('cmd_update() {'), QM.indexOf('\n}\n', QM.indexOf('cmd_update() {')));
    expect(update.indexOf('start_sandbox')).toBeGreaterThan(-1);
    expect(update.indexOf('start_sandbox')).toBeLessThan(update.indexOf('docker image prune -af'));
    const install = QM.slice(QM.indexOf('cmd_install() {'), QM.indexOf('\n}\n', QM.indexOf('cmd_install() {')));
    expect(install).toMatch(/wait_health "\$API_TAG"\n {2}start_sandbox/);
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
    expect(QM).toMatch(/load_offline "\$image" "\$IMAGES\/quickmind-onprem-sandbox-\$\{SANDBOX_TAG\}\.tar\.gz"/);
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
    expect(WORKFLOW).toMatch(/docker run --rm --init --network none --ipc none --read-only/);
    expect(WORKFLOW).toMatch(/--cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add SETUID --cap-add SETGID --cap-add KILL/);
    expect(WORKFLOW).toMatch(/--tmpfs \/jobs\/slot1:size=256m,mode=0711 --tmpfs \/jobs\/slot2:size=256m,mode=0711/);
    expect(WORKFLOW).toMatch(/python -I \/tests\/test_runner\.py/);
    expect(WORKFLOW).toMatch(/a runner test was skipped inside the image/);
    expect(WORKFLOW).toMatch(/a job user reached the runner socket/);
    expect(WORKFLOW).toMatch(/the sandbox has a network/);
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
    expect(pub).toMatch(/Pin it: SANDBOX_DIGEST=/);
  });

  it('never replaces a published version, and keeps a file to load offline', () => {
    expect(WORKFLOW).toMatch(/is already published and is not replaced/);
    expect(WORKFLOW).toMatch(/docker save "\$\{IMAGE_REPO\}:\$\{TAG\}" \| gzip/);
    expect(WORKFLOW).not.toMatch(/\$\{\{\s*inputs\./);
  });
});
