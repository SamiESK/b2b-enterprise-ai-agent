import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// What a company's admins decide for everyone, applied in its app
// (lib/companyPolicy.js, ADR 0037 addendum 2026-11-06). The owner: "screen
// context and magicdot should be turned off by default. for people who
// already use it, and new installs", "admins should be able to lock these
// three settings for everyone", and "this is only for the enterprise
// solutions. the consumer side of quickmind will remain as it".

const require_ = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROOT = path.resolve(DESKTOP, '..');
const src = (p) => fs.readFileSync(path.join(DESKTOP, p), 'utf8');
const P = require_('../../../lib/companyPolicy.js');

const T0 = Date.parse('2026-11-06T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const policy = (sc, md, ra, { since = {}, now = T0 } = {}) => ({
  screenContext: { choice: sc, since: since.screenContext || null },
  magicDot: { choice: md, since: since.magicDot || null },
  runningApps: { choice: ra, since: since.runningApps || null },
  now: iso(now),
});

let mem, store, writes, enterprise, signedIn;
function fresh(initial = {}) {
  P._reset();
  mem = { ...initial };
  writes = [];
  store = {
    get: (k, d) => (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : d),
    set: (k, v) => { writes.push(k); mem[k] = v; },
    delete: (k) => { delete mem[k]; },
  };
  enterprise = true;
  signedIn = true;
  P.init({ store, isEnterprise: () => enterprise, signedIn: () => signedIn });
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); fresh(); vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); P._reset(); });

describe('the defaults', () => {
  it('are the server\'s: screen context and MagicDot off, running apps on', () => {
    expect(P.DEFAULTS).toEqual({ screenContext: 'off', magicDot: 'off', runningApps: 'on' });
    const server = fs.readFileSync(path.join(ROOT, 'server/companyPolicies.js'), 'utf8');
    const m = server.match(/const DEFAULTS = Object\.freeze\((\{[^}]+\})\)/);
    expect(m).toBeTruthy();
    expect(Function(`return (${m[1]})`)()).toEqual(P.DEFAULTS);
    expect(P.CHOICES).toEqual(['on-locked', 'on', 'off', 'off-locked']);
    expect(server).toContain("const CHOICES = ['on-locked', 'on', 'off', 'off-locked']");
  });

  it('hold before the server ever answered (a new install, offline)', () => {
    expect(P.snapshot()).toEqual({
      active: true,
      screenContext: { on: false, locked: false },
      magicDot: { on: false, locked: false },
      runningApps: { on: true, locked: false },
    });
  });
});

describe('who wins, for one switch (decide)', () => {
  const at = (ms) => iso(ms);
  it('a locked choice always, whatever the person chose and when', () => {
    expect(P.decide('screenContext', { choice: 'off-locked', since: null }, { stored: true, chosenAt: T0 })).toMatchObject({ on: false, locked: true });
    expect(P.decide('magicDot', { choice: 'on-locked', since: null }, { stored: false, chosenAt: T0 })).toMatchObject({ on: true, locked: true });
  });

  it('the admin\'s choice when the person never flipped it (everyone who had it on before)', () => {
    expect(P.decide('screenContext', { choice: 'off', since: null }, { stored: true })).toMatchObject({ on: false, mine: false });
  });

  it('the person\'s flip once it is newer than the admin\'s last change', () => {
    expect(P.decide('screenContext', { choice: 'off', since: at(T0) }, { stored: true, chosenAt: T0 + 1 })).toMatchObject({ on: true, mine: true });
  });

  it('the admin\'s change once it is newer than the person\'s flip', () => {
    expect(P.decide('screenContext', { choice: 'off', since: at(T0 + 5) }, { stored: true, chosenAt: T0 })).toMatchObject({ on: false, mine: false });
  });

  it('a choice it cannot read is the default for that switch, never on', () => {
    expect(P.decide('magicDot', { choice: 'sometimes' }, {})).toMatchObject({ on: false, choice: 'off' });
    expect(P.decide('runningApps', null, {})).toMatchObject({ on: true, choice: 'on' });
  });
});

describe('everyone who had screen context and MagicDot on', () => {
  it('finds them off, then can turn them back on', () => {
    fresh({ screenContextEnabled: true, magicDotEnabled: true });
    expect(P.isOn('screenContext')).toBe(false);
    expect(P.isOn('magicDot')).toBe(false);
    expect(P.setMine('screenContext', true)).toEqual({ ok: true, locked: false, on: true });
    expect(P.isOn('screenContext')).toBe(true);
    expect(P.isOn('magicDot')).toBe(false);   // one switch at a time
  });

  it('nothing is written to switch them off: it is decided, so a second computer or a late cloud pull cannot undo it', () => {
    fresh({ screenContextEnabled: true, magicDotEnabled: true });
    P.apply(policy('off', 'off', 'on'));
    expect(writes.filter((k) => k !== P.CACHE_KEY)).toEqual([]);
    expect(mem.screenContextEnabled).toBe(true);
    expect(P.isOn('screenContext')).toBe(false);
  });

  it('a flip made on another computer arrives with the settings and counts here', () => {
    fresh({ screenContextEnabled: true });
    P.apply(policy('off', 'off', 'on'));
    expect(P.isOn('screenContext')).toBe(false);
    // the cloud pull writes the synced keys
    mem.screenContextEnabled = true;
    mem.settingChosenAt = { screenContext: T0 + 10 };
    expect(P.isOn('screenContext')).toBe(true);
  });
});

describe('an admin\'s change', () => {
  it('applies to everyone when it changes, over what people chose before it', () => {
    P.setMine('magicDot', true);
    expect(P.isOn('magicDot')).toBe(true);
    vi.setSystemTime(T0 + 60_000);
    P.apply(policy('off', 'off', 'on', { since: { magicDot: iso(T0 + 30_000) }, now: T0 + 60_000 }));
    expect(P.isOn('magicDot')).toBe(false);
    // ...and the person may turn it on again
    P.setMine('magicDot', true);
    expect(P.isOn('magicDot')).toBe(true);
  });

  it('a lock holds and the person\'s flip is refused, saying what it stays at', () => {
    P.apply(policy('off-locked', 'on-locked', 'off-locked'));
    expect(P.setMine('screenContext', true)).toEqual({ ok: false, locked: true, on: false });
    expect(P.setMine('magicDot', false)).toEqual({ ok: false, locked: true, on: true });
    expect(P.setMine('runningApps', true)).toEqual({ ok: false, locked: true, on: false });
    expect(mem.settingChosenAt).toBeUndefined();
    expect(P.snapshot().magicDot).toEqual({ on: true, locked: true });
  });

  it('a lock holds from the first moment of the next launch, before the server answers', () => {
    P.apply(policy('off-locked', 'off', 'on'));
    const kept = { ...mem };
    fresh(kept);                                // the app starts again, offline
    expect(P.stateOf('screenContext')).toMatchObject({ on: false, locked: true });
  });

  it('half an answer is no answer: the policy this app has stays', () => {
    P.apply(policy('on-locked', 'off', 'on'));
    expect(P.apply({ screenContext: { choice: 'off' }, magicDot: { choice: 'on' } })).toBe(false);
    expect(P.apply({ screenContext: { choice: 'nope' }, magicDot: { choice: 'on' }, runningApps: { choice: 'on' } })).toBe(false);
    expect(P.stateOf('screenContext')).toMatchObject({ on: true, locked: true });
  });

  it('a person whose clock is behind still flips after the admin\'s change', () => {
    // The admin changed screen context at server time T0+10min; this computer
    // reads T0 (ten minutes behind). The flip must still count.
    P.apply(policy('off', 'off', 'on', { since: { screenContext: iso(T0 + 600_000) }, now: T0 + 660_000 }));
    expect(P.setMine('screenContext', true).ok).toBe(true);
    expect(P.isOn('screenContext')).toBe(true);
    expect(mem.settingChosenAt.screenContext).toBeGreaterThan(T0 + 600_000);
  });

  it('a person whose clock is ahead does not outrun the admin\'s next change', () => {
    // this computer reads T0 + 1h; the server reads T0
    vi.setSystemTime(T0 + 3_600_000);
    P.apply(policy('off', 'off', 'on', { now: T0 }));
    P.setMine('screenContext', true);
    // the admin turns it off 30 minutes later (server time)
    P.apply(policy('off-locked', 'off', 'on', { since: { screenContext: iso(T0 + 1_800_000) }, now: T0 + 1_800_000 }));
    P.apply(policy('off', 'off', 'on', { since: { screenContext: iso(T0 + 1_800_001) }, now: T0 + 1_800_001 }));
    expect(P.isOn('screenContext')).toBe(false);
  });
});

describe('telling the windows', () => {
  it('a listener hears each change once, with what changed', () => {
    const heard = [];
    P.onChange((e) => heard.push([e.changed, e.policy.screenContext]));
    P.apply(policy('off', 'off', 'on'));          // same as the defaults: nothing changed
    P.apply(policy('on-locked', 'off', 'on'));
    P.apply(policy('on-locked', 'off', 'on'));    // again: nothing new
    expect(heard).toEqual([[['screenContext'], { on: true, locked: true }]]);
  });

  it('a flip pushes the settings once, stamped like any settings change', () => {
    const pushed = [];
    P.setPersist((why) => pushed.push(why));
    P.setMine('runningApps', false);
    P.setMine('magicDot', true, { persist: false });   // Settings › save pushes itself
    expect(pushed).toEqual(['company-policy:runningApps']);
    expect(mem.runningAppsEnabled).toBe(false);
  });

  it('recheck tells the listeners about a change the settings pull made', () => {
    const heard = [];
    P.onChange((e) => heard.push(e.changed));
    mem.magicDotEnabled = true;
    mem.settingChosenAt = { magicDot: T0 + 5 };
    P.recheck('settings pulled from the cloud');
    expect(heard).toEqual([['magicDot']]);
  });
});

describe('asking the server', () => {
  it('reads it on startup and sign-in, then at most every 2 minutes on focus', async () => {
    const fetchPolicies = vi.fn(async () => ({ policies: policy('on', 'off', 'on') }));
    P.setFetcher(fetchPolicies);
    await P.refresh({ force: true, reason: 'startup' });
    await P.refresh({ reason: 'window focus' });
    expect(fetchPolicies).toHaveBeenCalledTimes(1);
    vi.setSystemTime(T0 + P.MIN_GAP_MS + 1);
    await P.refresh({ reason: 'window focus' });
    expect(fetchPolicies).toHaveBeenCalledTimes(2);
    expect(P.isOn('screenContext')).toBe(true);
  });

  it('asks nothing while signed out, and nothing in QuickMind\'s own app', async () => {
    const fetchPolicies = vi.fn(async () => ({ policies: policy('on', 'on', 'on') }));
    P.setFetcher(fetchPolicies);
    signedIn = false;
    expect(await P.refresh({ force: true })).toBeNull();
    signedIn = true; enterprise = false;
    expect(await P.refresh({ force: true })).toBeNull();
    expect(fetchPolicies).not.toHaveBeenCalled();
  });

  it('a failed read keeps the policy this app has', async () => {
    P.apply(policy('off-locked', 'off', 'on'));
    P.setFetcher(async () => { throw new Error('ECONNRESET'); });
    expect(await P.refresh({ force: true })).toBeNull();
    expect(P.stateOf('screenContext')).toMatchObject({ on: false, locked: true });
  });
});

describe('QuickMind\'s own app stays as it is', () => {
  beforeEach(() => { fresh({ screenContextEnabled: false }); enterprise = false; });

  it('reads the stored switches exactly as before: on unless turned off, running apps always listed', () => {
    expect(P.active()).toBe(false);
    expect(P.isOn('screenContext')).toBe(false);
    delete mem.screenContextEnabled;
    expect(P.isOn('screenContext')).toBe(true);
    expect(P.isOn('magicDot')).toBe(true);
    mem.magicDotEnabled = false;
    expect(P.isOn('magicDot')).toBe(false);
    mem.runningAppsEnabled = false;
    expect(P.isOn('runningApps')).toBe(true);
  });

  it('a server answer, a flip or a recheck changes nothing and writes nothing', () => {
    expect(P.apply(policy('off-locked', 'off-locked', 'off-locked'))).toBe(false);
    expect(P.setMine('magicDot', false)).toMatchObject({ ok: false, reason: 'not_a_company_app' });
    P.recheck();
    expect(writes).toEqual([]);
    // screen context stays the person's own "off" (this block's store), as before
    expect(P.snapshot()).toEqual({ active: false, screenContext: { on: false, locked: false }, magicDot: { on: true, locked: false }, runningApps: { on: true, locked: false } });
  });

  it('every caller keeps QuickMind\'s own path for its own app', () => {
    const cp = src('ipc/contextPicker.js');
    // the old line, untouched, after the company branch
    expect(cp).toMatch(/if \(_policy\.active\(\)\) \{[\s\S]*?return r;\s*\}\s*state\.screenContextEnabled = enabled !== false;\s*try \{ if \(store\) store\.set\('screenContextEnabled', state\.screenContextEnabled\); \} catch \{\}/);
    const st = src('ipc/settings.js');
    expect(st).toMatch(/\} else if \(settings\.magicDotEnabled !== undefined\) \{\s*store\.set\("magicDotEnabled", settings\.magicDotEnabled\);/);
    const md = src('ipc/magicDot.js');
    // A company's app has no dot at all (2026-11-08, lib/companyFeatures.js):
    // register() returns before anything of it, right after the prompt list.
    // QuickMind's own app keeps its right-click presets and preset hotkeys
    // whatever the dot's switch says, as it always has.
    expect(md).toMatch(/registerPromptList\(\{[\s\S]*?\}\);\s*if \(!MAGIC_DOT_ENABLED\) return;[\s\S]{0,800}?if \(!require\('\.\.\/lib\/companyFeatures'\)\.has\('quickDot'\)\) \{[\s\S]*?return;\s*\}/);
    expect(md).not.toContain('_magicDotOffHere');
    expect(md).toContain("state.listQuickDotPresets = () => store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);");
  });
});

describe('every reader goes through the policy', () => {
  it('MagicDot: no reader of the stored switch is left', () => {
    const md = src('ipc/magicDot.js');
    expect(md).not.toMatch(/store\.get\('magicDotEnabled'\)/);
    expect(md.match(/_policy\.isOn\('magicDot'\)/g).length).toBeGreaterThanOrEqual(4);
    // off closes the dot and lets go of the preset hotkeys; on takes them again
    expect(md).toMatch(/_policy\.onChange\(\(\{ changed \}\) => \{\s*if \(!changed\.includes\('magicDot'\)\) return;[\s\S]*?_dismissDot\(true\)[\s\S]*?_registerQuickDotShortcuts\(\)/);
    expect(src('ipc/settings.js')).toContain("magicDotEnabled: require('../lib/companyPolicy').isOn('magicDot'),");
  });

  it('screen context: the one switch every capture path reads is what the person gets', () => {
    const cp = src('ipc/contextPicker.js');
    expect(cp).toContain("state.screenContextEnabled = _policy.active() ? _policy.isOn('screenContext')");
    expect(cp).toMatch(/_policy\.onChange\(\(\{ changed \}\) => \{\s*if \(!changed\.includes\('screenContext'\)\) return;\s*state\.screenContextEnabled = _policy\.isOn\('screenContext'\);/);
    const st = src('ipc/settings.js');
    expect(st).toContain("const _on = _policy.active() ? _policy.isOn('screenContext') : s.screenContextEnabled !== false;");
    expect(st).toMatch(/if \(_policy\.active\(\)\) \{\s*state\.screenContextEnabled = _policy\.isOn\('screenContext'\);\s*_policy\.recheck\('signed out'\);/);
  });

  it('running apps: every list the + menu reads, and the background tab readers', () => {
    const strip = src('ipc/strip.js');
    for (const ch of ['app-context:get-open-apps', 'app-context:get-browser-tabs']) {
      const at = strip.indexOf(`ipcMain.handle('${ch}'`);
      expect(at, ch).toBeGreaterThan(0);
      expect(strip.slice(at, at + 400), ch).toContain("isOn('runningApps')");
    }
    expect(strip).toMatch(/ipcMain\.handle\('app-context:get-all-apps', \(\) => \(require\('\.\.\/lib\/companyPolicy'\)\.isOn\('runningApps'\)/);
    expect(strip).toMatch(/async function _runBrowserTabPoll\(primeAll = false\) \{[\s\S]{0,300}isOn\('runningApps'\)/);
    expect(strip).toMatch(/state\._pokeBrowserTabPoll = \(hwnd\) => \{\s*if \(!require\('\.\.\/lib\/companyPolicy'\)\.isOn\('runningApps'\)\) return;/);
    expect(src('main.js')).toMatch(/if \(!require\('\.\/lib\/companyPolicy'\)\.isOn\('runningApps'\)\) \{ console\.log\('\[appTracker\] running apps are off/);
    // NOT the recent apps: the main composer's screen-context chip takes its icon from them
    const at = strip.indexOf("ipcMain.handle('app-context:get-recent-apps'");
    expect(strip.slice(at, at + 500)).not.toMatch(/return \[\];/);
  });

  it('the policy is in place before any window and before the settings and picker IPC', () => {
    const main = src('main.js');
    const init = main.indexOf('companyPolicy.init(');
    expect(init).toBeGreaterThan(0);
    for (const later of ['ipcSettings.register(', 'ipcContextPicker.register(', 'createPillWindow(']) {
      expect(main.indexOf(later), later).toBeGreaterThan(init);
    }
    expect(main).toContain("companyPolicy.refresh({ force: true, reason: 'startup' });");
    expect(main).toContain("companyPolicy.refresh({ reason: 'window focus' });");
    expect(src('ipc/auth.js')).toContain("_policy.refresh({ force: true, reason: 'signed in' });");
  });

  it('the person\'s flip times and running apps sync with the settings, and survive a data wipe', () => {
    const st = src('ipc/settings.js');
    expect(st).toMatch(/runningAppsEnabled:\s+true,\s*settingChosenAt:\s+\{\},/);
    const conv = src('ipc/conversations.js');
    expect(conv).toContain("'companyPolicyCache', 'settingChosenAt', 'runningAppsEnabled',");
  });
});

describe('the admin\'s change from the app (ipc/enterprise.js)', () => {
  it('sends only the three switches and their four choices, and applies the answer at once', async () => {
    const brandPath = require_.resolve('../../../lib/brand.js');
    const saved = require_.cache[brandPath];
    require_.cache[brandPath] = { id: brandPath, filename: brandPath, loaded: true, exports: { isEnterprise: () => true, get: () => ({ enterprise: true }) } };
    const entPath = require_.resolve('../../../ipc/enterprise.js');
    delete require_.cache[entPath];
    try {
      const { register } = require_('../../../ipc/enterprise.js');
      const handlers = {};
      const sent = [];
      const answer = policy('off', 'on-locked', 'on');
      register({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, api: { enterpriseSetPolicies: async (p) => { sent.push(p); return { policies: answer }; } } });
      const r = await handlers['enterprise:policies-set']({}, { magicDot: 'on-locked', screenContext: 'maybe', companyId: 'x', runningApps: 'on' });
      expect(sent).toEqual([{ magicDot: 'on-locked', runningApps: 'on' }]);
      expect(r.ok).toBe(true);
      expect(P.stateOf('magicDot')).toMatchObject({ on: true, locked: true });
    } finally {
      if (saved) require_.cache[brandPath] = saved; else delete require_.cache[brandPath];
      delete require_.cache[entPath];
    }
  });
});
