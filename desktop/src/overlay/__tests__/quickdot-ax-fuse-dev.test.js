import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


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
    expect(A).toContain('if(raw!==ver){_clearFuse();returnfalse;}');
    expect(A).toContain("require('fs').writeFileSync(p,ver);");
  });
});
