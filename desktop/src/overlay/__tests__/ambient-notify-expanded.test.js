import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PN = readFileSync(path.join(D, 'lib/pillNotify.js'), 'utf8');
const PILL = readFileSync(path.join(D, 'ipc/pill.js'), 'utf8');

describe('ambient notifications and the expanded strip', () => {
  const dispatch = PN.slice(PN.indexOf("case 'ambient':"), PN.indexOf("case 'update':"));

  it('checks expanded() before painting a pill, like every other op', () => {
    expect(dispatch).toMatch(/if \(expanded\(\)\) \{ railNotify\(o\.item\); break; \}/);
    expect(dispatch.indexOf('playAmbient')).toBeGreaterThan(dispatch.indexOf('expanded()'));
  });

  it('does not dismiss the queue on its way out', () => {
    const ambientOnly = dispatch.slice(0, dispatch.indexOf('playAmbient'));
    const code = ambientOnly.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(code).not.toMatch(/q\.dismiss\(\)/);
  });

  it('still uses the pill when the strip is NOT open', () => {
    expect(dispatch).toMatch(/playAmbient\(o\.item\)/);
  });

  it('is not reachable through the shade, which is why the rail is correct', () => {
    expect(PILL).toMatch(/pillNotify\.tierFor\(normalized\.tier\)\.grows/);
    expect(PN).toMatch(/id: 'ambient', grows: false/);
  });
});
