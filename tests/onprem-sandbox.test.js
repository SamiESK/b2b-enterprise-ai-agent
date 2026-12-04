import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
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

  it('is locked down: read-only, non-root, no capabilities, no new privileges, limits on processes, memory and CPU', () => {
    expect(S).toMatch(/^ {4}read_only: true$/m);
    expect(S).toMatch(/^ {4}user: "10001:10001"$/m);
    expect(S).toMatch(/^ {4}cap_drop: \[ALL\]$/m);
    expect(S).toMatch(/^ {4}security_opt: \["no-new-privileges:true"\]$/m);
    expect(S).toMatch(/^ {4}pids_limit: \d+$/m);
    expect(S).toMatch(/^ {4}mem_limit: \d+m$/m);
    expect(S).toMatch(/^ {4}memswap_limit: \d+m$/m);
    expect(S).toMatch(/^ {4}cpus: \d+$/m);
    expect(S).toMatch(/- \/jobs:size=\d+m,mode=0700,uid=10001,gid=10001/);
  });

  it('has no ports, no volumes, no secrets and no settings files', () => {
    for (const key of ['ports', 'volumes', 'env_file', 'secrets', 'privileged', 'extra_hosts', 'devices']) expect(S).not.toMatch(new RegExp(`^ {4}${key}:`, 'm'));
    expect(S).not.toMatch(/docker\.sock/);
    expect(ONPREM).not.toMatch(/docker\.sock/);
    expect(S).not.toMatch(/KEY|TOKEN|PASSWORD|SECRET|DATABASE|REDIS/);
  });

  it('is only on an internal network it shares with the API', () => {
    expect(S).toMatch(/^ {4}networks: \[sandbox\]$/m);
    expect(ONPREM).toMatch(/\nnetworks:\n {2}sandbox:\n {4}internal: true\n/);
    const api = block(ONPREM, 'api');
    expect(api).toMatch(/^ {4}networks: \[default, sandbox\]$/m);
    expect(api).toMatch(/SANDBOX_URL: http:\/\/sandbox:8080/);
    expect(block(ONPREM, 'redis')).not.toMatch(/sandbox/);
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
  it('VERSION is x.y.z and the compose default, qm-onprem and onprem.conf name it', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(ONPREM).toContain(`image: \${SANDBOX_IMAGE:-ghcr.io/samiesk/quickmind-onprem-sandbox:${VERSION}}`);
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

  it('never starts it without the runtime it is set to, and says how to fix that', () => {
    expect(QM).toMatch(/if ! has_runtime "\$SANDBOX_RUNTIME"; then/);
    expect(QM).toMatch(/run 'sudo qm-onprem gvisor', then 'sudo qm-onprem sandbox'/);
    expect(QM).toMatch(/WARNING: the analysis sandbox runs without gVisor/);
  });

  it('installs gVisor from a dated release, checking the signing key', () => {
    expect(QM).toMatch(/GVISOR_RELEASE="\$\{GVISOR_RELEASE:-\d{8}\}"/);
    expect(QM).toMatch(/GVISOR_KEY_FPR=[0-9A-F]{40}\n/);
    expect(QM).toMatch(/\[ "\$got" != "\$GVISOR_KEY_FPR" \]/);
    expect(QM).toMatch(/https:\/\/storage\.googleapis\.com\/gvisor\/releases %s main/);
    expect(QM).toMatch(/runsc install\n {2}systemctl reload docker/);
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

  it('installs only hashed, exactly pinned wheels, and runs as a non-root user', () => {
    expect(DOCKERFILE).toMatch(/pip install --require-hashes --no-deps -r \/tmp\/requirements\.txt/);
    expect(DOCKERFILE).toMatch(/&& pip check/);
    expect(DOCKERFILE).toMatch(/^USER 10001:10001$/m);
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
    expect(WORKFLOW).toMatch(/docker run --rm --network none --read-only --cap-drop ALL/);
    expect(WORKFLOW).toMatch(/python -I \/tests\/test_runner\.py/);
    expect(WORKFLOW).toMatch(/docker network create --internal/);
    expect(WORKFLOW).toMatch(/the sandbox reached the internet/);
  });

  it('publishes only from dev or by hand, never replaces a published version, and keeps a file to load offline', () => {
    expect(WORKFLOW).toMatch(/if: github\.event_name == 'workflow_dispatch' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/dev'\)/);
    expect(WORKFLOW).toMatch(/is already published and is not replaced/);
    expect(WORKFLOW).toMatch(/docker save "\$\{IMAGE_REPO\}:\$\{TAG\}" \| gzip/);
    expect(WORKFLOW).not.toMatch(/\$\{\{\s*inputs\./);
  });
});
