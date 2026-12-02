import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const idx = readFileSync(path.resolve(ROOT, 'server/index.js'), 'utf8');

describe('keep-alive outlasts the load balancer', () => {
  it('the server waits longer than the ALB idle timeout, and headers longer still', () => {
    const dflt = Number(idx.match(/parseInt\(process\.env\.ALB_IDLE_TIMEOUT_S, 10\) \|\| (\d+)/)[1]);
    expect(dflt).toBeGreaterThanOrEqual(180);
    expect(idx).toMatch(/httpServer\.keepAliveTimeout = \(ALB_IDLE_S \+ 5\) \* 1000;/);
    expect(idx).toMatch(/httpServer\.headersTimeout = \(ALB_IDLE_S \+ 6\) \* 1000;/);
  });
});
