import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── The mac-ax fuse must not arm outside a packaged build ──────────────────
//
// "i dont even see the dot anymore when restarting the app."
//
// The fuse (see quickdot-mac.test.js "is fused, because FFI cannot be
// caught") writes a marker before the first AX probe of a process and only
// clears it after FUSE_SETTLE_PROBES (8) probes return cleanly IN THAT SAME
// RUN. A dev session commonly ends — Ctrl+C, a supervisor restart — well
// before 8 selections have been made, so the marker is still on disk when
// the process dies, and the NEXT launch reads that as "the last run died
// inside the AX probe" and disables AX for the whole session, even though
// nothing crashed.
//
// lib/backdrop.js hit this exact shape of problem for its own native-FFI
// crash breaker and fixed it by gating arming to packaged builds (a dev
// Ctrl+C and a real crash are indistinguishable from the session stamp, but
// a dev crash is visible in the terminal right when it happens, so the
// protection is only needed for what ships). This pins the same gate added
// to macSelection.js's fuse.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('mac-ax fuse only protects packaged builds', () => {
  const AX = read('lib', 'macSelection.js');
  const A = squeeze(AX);

  it('has the same _isPackaged shape backdrop.js already uses for this exact problem', () => {
    expect(A).toContain('function_isPackaged(){');
    expect(A).toContain("try{return!!require('electron').app.isPackaged;}catch{returnfalse;}");
  });

  it('never arms the fuse in a dev build', () => {
    const fn = A.slice(A.indexOf('function_armFuse(){'), A.indexOf('function_clearFuse('));
    expect(fn).toMatch(/^function_armFuse\(\)\{if\(!_isPackaged\(\)\)return;/);
  });

  it('never reports tripped in a dev build, regardless of a stale marker on disk', () => {
    const fn = A.slice(A.indexOf('function_fuseTripped(){'), A.indexOf('function_armFuse('));
    expect(fn).toMatch(/^function_fuseTripped\(\)\{if\(!_isPackaged\(\)\)returnfalse;/);
  });

  it('packaged builds keep the real protection unchanged', () => {
    // The version-scoping and marker read/write logic is untouched — only a
    // dev-mode short-circuit was added in front of it.
    expect(A).toContain('if(raw!==ver){_clearFuse();returnfalse;}');
    expect(A).toContain("require('fs').writeFileSync(p,ver);");
  });
});
