import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const WF = path.join(ROOT, '.github/workflows');

/**
 * Every third-party action runs with the job's secrets: the deploy job's AWS
 * role, the release jobs' signing certificates. A tag (`@v4`) can be moved to
 * different code by whoever controls that repository; a commit SHA cannot.
 * So every `uses:` is pinned to a full SHA, with the version in a comment
 * (2026-10-05 review).
 */
describe('GitHub Actions are pinned to commit SHAs', () => {
  const files = readdirSync(WF).filter((f) => /\.ya?ml$/.test(f));

  it('finds the workflows', () => { expect(files.length).toBeGreaterThan(3); });

  for (const f of files) {
    it(`${f}: every uses: is owner/repo@<40-hex sha> # version`, () => {
      const lines = readFileSync(path.join(WF, f), 'utf8').split('\n').filter((l) => /^\s*-?\s*uses:/.test(l));
      for (const l of lines) {
        if (/uses:\s*\.\//.test(l)) continue;   // a local action in this repo
        expect(l, `${f}: ${l.trim()}`).toMatch(/uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v?\d+\.\d+\.\d+\s*$/);
      }
    });
  }
});
