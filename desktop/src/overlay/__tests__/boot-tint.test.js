import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const HTML = read('overlay.html');
const RJS  = read('src/overlay/settings.js');
const IPC  = read('ipc/settings.js');

describe('the first paint wears the saved tint', () => {
  it('macOS: an inline pre-stylesheet seed reads the cached value', () => {
    const head = HTML.slice(0, HTML.indexOf('</head>'));
    const seedAt  = head.indexOf("localStorage.getItem('qm-bg-base')");
    const sheetAt = head.indexOf('overlay.css');
    expect(seedAt, 'the seed exists').toBeGreaterThan(-1);
    expect(seedAt, 'and runs BEFORE the stylesheet, or the default resolves first')
      .toBeLessThan(sheetAt);
    expect(head).toMatch(/rgba\?/);
  });

  it('macOS: both writers of --bg-base cache what they paint', () => {
    const writer = /const writeTint = \(css, alpha\) => \{([\s\S]*?)\n {2}\};/.exec(RJS);
    expect(writer, 'writeTint exists').toBeTruthy();
    expect(writer[1]).toMatch(/localStorage\.setItem\('qm-bg-base', css\)/);
    expect(writer[1]).toMatch(/setProperty\('--bg-base', css\)/);
    expect(writer[1]).toMatch(/setProperty\('--bg-alpha'/);
    const writes = (RJS.match(/localStorage\.setItem\('qm-bg-base'/g) || []).length;
    expect(writes, 'the cache has exactly one writer').toBe(1);
    const setLocal = /const setLocal = \(t\) => \{([\s\S]*?)\n {2}\};/.exec(RJS);
    expect(setLocal && setLocal[1], 'drag path').toMatch(/writeTint\(/);
    const push = /onGlassTintCss\(\(\{ css, alpha, vars \} = \{\}\) => \{([\s\S]*?)\n\s*\}\)/.exec(RJS);
    expect(push && push[1], 'push path').toMatch(/writeTint\(css, Number\(alpha\)\)/);
  });

  it('both platforms: the alpha is primed before any window exists', () => {
    const at = IPC.indexOf('setGlassAlpha(glassTintFor(store))');
    expect(at, 'primed in register()').toBeGreaterThan(-1);
    expect(at, 'before the ipcMain handlers are wired')
      .toBeLessThan(IPC.indexOf("ipcMain.on('glass:set-tint-live'"));
  });
});
