import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.resolve(ROOT, p), 'utf8');
const ONPREM = read('infra/onprem/stack/compose.onprem.yaml');

describe('an on-prem server has Redis', () => {
  it('the on-prem layer runs it at a pinned version', () => {
    expect(ONPREM).toMatch(/^ {2}redis:\n {4}image: redis:\d+\.\d+\.\d+-alpine$/m);
  });

  it('the API is pointed at it', () => {
    expect(ONPREM).toMatch(/REDIS_URL: redis:\/\/redis:6379/);
  });

  it('it is reachable from the stack only: no port published', () => {
    const block = ONPREM.slice(ONPREM.indexOf('  redis:'), ONPREM.indexOf('  caddy:'));
    expect(block).not.toMatch(/ports:/);
  });

  it('it keeps nothing on disk and has a memory ceiling', () => {
    expect(ONPREM).toMatch(/"--save", ""/);
    expect(ONPREM).toMatch(/"--appendonly", "no"/);
    expect(ONPREM).toMatch(/"--maxmemory", "\d+gb"/);
  });

  it('install starts it', () => {
    expect(read('infra/onprem/qm-onprem')).toMatch(/dc up -d --quiet-pull redis tei gotrue api caddy/);
  });
});
