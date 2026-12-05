import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { fileURLToPath } from 'node:url';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function loadPreload() {
  const exposed = {};
  const listeners = {};
  const ipcRenderer = new Proxy({
    on: (channel, cb) => { (listeners[channel] ||= []).push(cb); },
  }, { get: (t, k) => (k in t ? t[k] : () => Promise.resolve()) });
  const electron = new Proxy({
    contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } },
    ipcRenderer,
  }, { get: (t, k) => (k in t ? t[k] : new Proxy(() => {}, { get: () => () => {} })) });
  const src = readFileSync(path.join(D, 'preload-strip.js'), 'utf8');
  const requireShim = (m) => (m === 'electron' ? electron : new Proxy(() => {}, { get: () => () => {} }));
  const fn = vm.runInNewContext(`(function (require, module, exports, process) {\n${src}\n})`, {
    console, setTimeout, clearTimeout, URL, Buffer,
  });
  fn(requireShim, { exports: {} }, {}, { platform: 'win32', env: {}, versions: {} });
  return { exposed, listeners };
}

function stripPageCalls() {
  const dir = path.join(D, 'src/strip');
  const calls = new Set();
  for (const f of require('node:fs').readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const src = readFileSync(path.join(dir, f), 'utf8');
    for (const m of src.matchAll(/window\.stripAPI\.(\w+)/g)) calls.add(m[1]);
  }
  return [...calls];
}

describe('the strip page reaches what it calls through stripAPI', () => {
  const { exposed, listeners } = loadPreload();

  it('stripAPI carries onStripOpenedBy, so the page learns the person opened the strip', () => {
    expect(typeof exposed.stripAPI?.onStripOpenedBy).toBe('function');
    let got;
    exposed.stripAPI.onStripOpenedBy((by) => { got = by; });
    for (const cb of listeners['strip-opened-by'] || []) cb({}, 'person');
    expect(got).toBe('person');
  });

  it('every stripAPI call the strip page makes exists on the real stripAPI', () => {
    const missing = stripPageCalls().filter((k) => !(exposed.stripAPI && k in exposed.stripAPI));
    expect(missing).toEqual([]);
  });
});
