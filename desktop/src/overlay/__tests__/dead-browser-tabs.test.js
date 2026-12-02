import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SELF = fileURLToPath(import.meta.url);

const NEEDLES = ['allBrowserTabs', 'getAllBrowserTabs', 'get-all-browser-tabs', 'onAllBrowserTabsChanged', 'strip-all-browser-tabs-changed'];
const EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.html']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-renderer', 'build']);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.has(path.extname(name))) out.push(p);
  }
  return out;
}

const FILES = [
  ...walk(path.join(DESKTOP, 'lib')),
  ...walk(path.join(DESKTOP, 'ipc')),
  ...walk(path.join(DESKTOP, 'src')),
  ...readdirSync(DESKTOP).filter((n) => /^preload.*\.js$/.test(n)).map((n) => path.join(DESKTOP, n)),
  path.join(DESKTOP, 'context-picker.js'),
].filter((f) => f !== SELF);

describe('the dead browser-tab list does not come back', () => {
  it('covers the main process, every preload, both pickers and the renderer', () => {
    const has = (...p) => FILES.some((f) => f.endsWith(path.join(...p)));
    expect(has('lib', 'appState.js')).toBe(true);
    expect(has('lib', 'meetingCapture.js')).toBe(true);
    expect(has('lib', 'screenCapture.js')).toBe(true);
    expect(has('lib', 'commandContext.js')).toBe(true);
    expect(has('ipc', 'strip.js')).toBe(true);
    expect(has('preload-strip.js')).toBe(true);
    expect(has('preload-context-picker.js')).toBe(true);
    expect(has('context-picker.js')).toBe(true);
    expect(has('src', 'strip', 'app-context.js')).toBe(true);
    expect(has('src', 'overlay', '__tests__', 'meeting-detect.test.js')).toBe(true);
  });

  it('no file mentions the field, the bridge method or the IPC channel', () => {
    const hits = [];
    for (const f of FILES) {
      const src = readFileSync(f, 'utf8');
      for (const needle of NEEDLES) {
        if (src.includes(needle)) hits.push(`${path.relative(DESKTOP, f)} mentions ${needle}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
