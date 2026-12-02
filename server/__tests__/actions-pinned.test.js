import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const WF = path.join(ROOT, '.github/workflows');

describe('GitHub Actions are pinned to commit SHAs', () => {
  const files = readdirSync(WF).filter((f) => /\.ya?ml$/.test(f));

  it('finds the workflows', () => { expect(files.length).toBeGreaterThan(3); });

  for (const f of files) {
    it(`${f}: every uses: is owner/repo@<40-hex sha> # version`, () => {
      const lines = readFileSync(path.join(WF, f), 'utf8').split('\n').filter((l) => /^\s*-?\s*uses:/.test(l));
      for (const l of lines) {
        if (/uses:\s*\.\//.test(l)) continue;
        expect(l, `${f}: ${l.trim()}`).toMatch(/uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v?\d+\.\d+\.\d+\s*$/);
      }
    });
  }
});
