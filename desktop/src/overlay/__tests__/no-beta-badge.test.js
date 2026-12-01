import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');

/**
 * The BETA badge is gone — from the sidebar, the strip's context bar, the
 * QuickDot page, the Style rail and banner, and the sign-in screens. It was
 * in five places with three different class names, which is how one "remove
 * the beta text" request needs a test: the next badge someone adds in one of
 * those places should fail here, not be found in a screenshot.
 */

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    if (f === 'node_modules' || f === '__tests__' || f === 'dist' || f.startsWith('.')) continue;
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(html|js|css)$/.test(f)) out.push(p);
  }
  return out;
}

describe('no BETA badge anywhere in the desktop UI', () => {
  const files = [
    ...walk(path.join(D, 'src')),
    ...walk(path.join(D, 'css')),
    ...readdirSync(D).filter((f) => /\.(html|js|css)$/.test(f)).map((f) => path.join(D, f)),
  ];

  it('no badge markup, class, or literal label', () => {
    const hits = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const re of [/qm-beta-badge/, /qd-beta-chip/, /style-beta-badge/, />\s*BETA\s*</, /'BETA'/, /\bbeta:\s*true/]) {
        if (re.test(src)) hits.push(`${path.relative(D, f)} — ${re}`);
      }
    }
    expect(hits, `BETA badge found:\n  ${hits.join('\n  ')}`).toEqual([]);
  });
});
