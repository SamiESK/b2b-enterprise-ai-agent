import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';


const require_ = createRequire(import.meta.url);
const Conf = (() => { const m = require_('conf'); return m.default || m; })();
const P = require_('../../../lib/companyPolicy.js');

const BIG = 'x'.repeat(1800);
let dir, store, reads;

function makeStore() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-policy-store-'));
  const s = new Conf({ cwd: dir, projectName: 'qm-policy-test' });
  s.set('chatHistory', Array.from({ length: 50 }, (_, i) => ({
    id: `hist_${i}`, title: `Conversation ${i}`,
    messages: Array.from({ length: 10 }, (_, k) => ({ role: k % 2 ? 'assistant' : 'user', content: BIG })),
  })));
  return s;
}

function countReads() {
  reads = 0;
  const real = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation(function (file, ...rest) {
    if (file === store.path) reads++;
    return real.call(this, file, ...rest);
  });
}

const POLICY = (md) => ({
  screenContext: { choice: 'off', since: null },
  magicDot: { choice: md, since: null },
  runningApps: { choice: 'on', since: null },
  now: new Date().toISOString(),
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  store = makeStore();
});
afterEach(() => {
  vi.restoreAllMocks();
  P._reset();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
});

describe('a policy question does not read the settings file each time', () => {
  for (const [app, enterprise] of [['a company\'s app', true], ['QuickMind\'s own app', false]]) {
    it(`${app}: a scroll's worth of MagicDot checks, and the + menu's lists, read the file at most once`, () => {
      P.init({ store, isEnterprise: () => enterprise, signedIn: () => true });
      countReads();
      for (let i = 0; i < 300; i++) P.isOn('magicDot');
      for (let i = 0; i < 20; i++) P.isOn('runningApps');
      for (let i = 0; i < 20; i++) P.snapshot();
      expect(reads).toBeLessThanOrEqual(1);
    });
  }
});

describe('and still answers from what is stored now', () => {
  it('QuickMind\'s own app: the switch saved in Settings counts at once', () => {
    P.init({ store, isEnterprise: () => false, signedIn: () => true });
    expect(P.isOn('magicDot')).toBe(true);
    store.set('magicDotEnabled', false);
    expect(P.isOn('magicDot')).toBe(false);
    store.set('magicDotEnabled', true);
    expect(P.isOn('magicDot')).toBe(true);
  });

  it('a company\'s app: an admin\'s policy and the person\'s own flip count at once', () => {
    P.init({ store, isEnterprise: () => true, signedIn: () => true });
    expect(P.isOn('magicDot')).toBe(false);
    P.apply(POLICY('on'));
    expect(P.isOn('magicDot')).toBe(true);
    expect(P.setMine('magicDot', false).ok).toBe(true);
    expect(P.isOn('magicDot')).toBe(false);
    P.apply(POLICY('on-locked'));
    expect(P.stateOf('magicDot')).toMatchObject({ on: true, locked: true });
  });

  it('a write made through another store on the same file (analytics keeps one) counts at once', () => {
    P.init({ store, isEnterprise: () => false, signedIn: () => true });
    expect(P.isOn('screenContext')).toBe(true);
    const other = new Conf({ cwd: dir, projectName: 'qm-policy-test' });
    other.set('screenContextEnabled', false);
    expect(P.isOn('screenContext')).toBe(false);
  });

  it('a settings pull written while the policy waits is seen by recheck', () => {
    P.init({ store, isEnterprise: () => true, signedIn: () => true });
    P.apply(POLICY('on'));
    const heard = [];
    P.onChange((e) => heard.push(e.changed));
    store.set('magicDotEnabled', false);
    store.set('settingChosenAt', { magicDot: Date.now() + 60000 });
    P.recheck('settings pulled from the cloud');
    expect(heard).toEqual([['magicDot']]);
    expect(P.isOn('magicDot')).toBe(false);
  });
});
