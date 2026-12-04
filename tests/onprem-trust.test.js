import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');
const COMPOSE = readFileSync(path.resolve(ROOT, 'infra/onprem/stack/compose.onprem.yaml'), 'utf8');

describe('qm-onprem trusted certificates', () => {
  it('is a subcommand with list, add and remove', () => {
    expect(QM).toMatch(/^ {2}trust\) +shift; cmd_trust "\$@" ;;$/m);
    expect(QM).toMatch(/trust \[list\|add <pem> <name>\|remove <name>\]/);
  });

  it('builds the bundle before every compose call, from the server certificate and the added ones', () => {
    expect(QM).toMatch(/write_sandbox_env\n {4}write_ca_bundle\n {4}docker compose -p quickmind/);
    expect(QM).toMatch(/\[ -f "\$dir\/cert\.pem" \] && cat "\$dir\/cert\.pem" >> "\$tmp"/);
    expect(QM).toMatch(/for f in "\$dir"\/trusted-cas\/\*\.pem; do/);
  });

  it('accepts only real certificates and writes the bundle in place', () => {
    expect(QM).toMatch(/openssl x509 -in "\$f" -noout 2>\/dev\/null/);
    expect(QM).toMatch(/openssl x509 -in "\$file" -noout 2>\/dev\/null \|\| die/);
    expect(QM).toMatch(/cat "\$tmp" > "\$out"/);
  });

  it('shows the fingerprint when a certificate is added, and restarts the API to load it', () => {
    expect(QM).toMatch(/-fingerprint -sha256/);
    expect(QM).toMatch(/dc up -d --force-recreate api/);
  });

  it('points the API at the bundle', () => {
    expect(COMPOSE).toMatch(/\/data\/quickmind\/onprem\/ca-bundle\.pem:\/etc\/quickmind\/ca-bundle\.pem:ro/);
    expect(COMPOSE).toMatch(/NODE_EXTRA_CA_CERTS: \/etc\/quickmind\/ca-bundle\.pem/);
  });
});
