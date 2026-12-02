import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const STRIP     = read('ipc/strip.js');
const SHORTCUTS = read('lib/shortcuts.js');
const PILL      = read('ipc/pill.js');

describe('the command origin snapshot is spent when it is used', () => {
  const fn = STRIP.slice(STRIP.indexOf('const _origin = (state.cmdOriginTarget'));
  const body = fn.slice(0, 2000);

  it('clears the snapshot at the point it is consumed', () => {
    expect(body).toMatch(/state\.cmdOriginTarget = null;/);
  });

  it('clears it immediately after reading, not after a paste that may not happen', () => {
    const read_ = body.indexOf('const _origin = (state.cmdOriginTarget');
    const clear = body.indexOf('state.cmdOriginTarget = null;');
    const paste = body.indexOf('convertForApp');
    expect(clear).toBeGreaterThan(read_);
    expect(clear, 'cleared before the paste work begins').toBeLessThan(paste);
  });

  it('still honours the snapshot for the command that made it', () => {
    expect(body).toMatch(/Date\.now\(\) - state\.cmdOriginTarget\.ts < 5 \* 60 \* 1000/);
    expect(body).toMatch(/\(_origin && _origin\.app\)/);
  });

  it('falls back to live focus when there is no snapshot', () => {
    expect(body).toMatch(/getFocusedAppName\(\)/);
    expect(body).toMatch(/recentApps/);
  });
});

describe('a dictation does not bequeath its origin to the next command', () => {
  const at = PILL.indexOf('state._lastDictationPaste = { text: textToPaste');
  const block = PILL.slice(at, at + 6000);

  it('clears the snapshot on the dictation paste path', () => {
    expect(at, 'found the dictation delivery point').toBeGreaterThan(-1);
    expect(block).toMatch(/state\.cmdOriginTarget = null;/);
  });

  it('clears it before the exits, so copy-instead-of-paste drops it too', () => {
    const clear = block.indexOf('state.cmdOriginTarget = null;');
    const movedAway = block.indexOf('copied instead of pasting');
    expect(clear).toBeGreaterThan(-1);
    expect(movedAway).toBeGreaterThan(-1);
    expect(clear, 'cleared before the early return').toBeLessThan(movedAway);
  });

  it('still lets a VOICE command keep its snapshot to paste with', () => {
    expect(STRIP).toMatch(/const _origin = \(state\.cmdOriginTarget/);
    expect(PILL).toMatch(/state\.cmdOriginTarget = \{/);
  });
});

describe('an abandoned run does not keep its target either', () => {
  it('clears the snapshot when the pill is cancelled', () => {
    const at = PILL.indexOf('ipcMain.on("floating-pill-cancel"');
    expect(at, 'found the cancel handler').toBeGreaterThan(-1);
    expect(PILL.slice(at, at + 900)).toMatch(/state\.cmdOriginTarget = null;/);
  });
});

describe('every path that can strand a snapshot cleans it up', () => {
  it('has a clear for each of the three ways a run ends', () => {
    const clears = (PILL.match(/state\.cmdOriginTarget = null;/g) || []).length
                 + (STRIP.match(/state\.cmdOriginTarget = null;/g) || []).length;
    expect(clears).toBeGreaterThanOrEqual(3);
  });
});

describe('where snapshots are taken', () => {
  it('both sites are voice command starts, which is why reuse hurt', () => {
    expect(SHORTCUTS).toMatch(/state\.cmdOriginTarget = \{/);
    expect(PILL).toMatch(/state\.cmdOriginTarget = \{/);
    const sites = STRIP.match(/state\.cmdOriginTarget = \{/g) || [];
    expect(sites.length).toBe(1);
    const at = STRIP.indexOf('state.cmdOriginTarget = {');
    const handler = STRIP.lastIndexOf('ipcMain.on("replace-selection"', at);
    expect(handler).toBeGreaterThan(-1);
    expect(at - handler).toBeLessThan(2500);
    const spent = STRIP.indexOf('state.cmdOriginTarget = null;', at);
    expect(spent).toBeGreaterThan(at);
    expect(STRIP.slice(at, spent)).toMatch(/const _origin = \(state\.cmdOriginTarget && Date\.now\(\) - state\.cmdOriginTarget\.ts < 5 \* 60 \* 1000\)/);
  });

  it('each snapshot stamps its own time', () => {
    for (const [name, src] of [['shortcuts', SHORTCUTS], ['pill', PILL]]) {
      const at = src.indexOf('state.cmdOriginTarget = {');
      expect(src.slice(at, at + 400), `${name} stamps ts`).toMatch(/ts: Date\.now\(\)/);
    }
  });
});
