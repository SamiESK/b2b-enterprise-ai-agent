import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

// ── Safari's "Allow JavaScript from Apple Events", set up for the user ──────
//
// With it off, a Google Meet call in Safari is "Speaker 1" from start to finish
// (the Meet reader runs a page script, and Safari refuses every one). The fix
// is one checkbox two panes deep in Safari's Settings, behind another checkbox.
// lib/safariSetup.js walks there, points at it (lib/pointCoach.js), and turns
// green the moment Safari actually runs a script.
//
// None of Safari, System Events or AppleScript exists where these tests run, so:
//   · the pure parts (reading a probe, deciding a watch tick, placing the card)
//     are tested directly;
//   · the flow runs end to end against a fake osascript that answers like
//     Safari would, with the card and the macOS permission check stubbed;
//   · the scripts and the wiring are pinned by reading them.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');

const setup = require_(path.join(D, 'lib/safariSetup.js'));
const coach = require_(path.join(D, 'lib/pointCoach.js'));
const auto = require_(path.join(D, 'lib/automationPermission.js'));
const pane = require_(path.join(D, 'lib/settingsPane.js'));
const probeWin = require_(path.join(D, 'lib/macWindowProbe.js'));
const cp = require_('child_process');

const SAFARI_OFF = "QMERR:8 You must enable 'Allow JavaScript from Apple Events' in the Developer section of Safari Settings to use 'do JavaScript'.";

describe('reading the probe', () => {
  const t = (out, err = null) => setup.stateFromProbe(err, out);

  it('a script that ran is on', () => {
    expect(t('OK')).toBe('on');
  });

  it("Safari's own refusal is off", () => {
    expect(t(SAFARI_OFF)).toBe('off');
  });

  it('macOS refusing QuickMind is its own answer, checked before "off"', () => {
    // "-1743 Not authorized to send Apple events" contains "Apple events" too;
    // read as "off" it would send the user to the wrong fix.
    expect(t('QMERR:-1743 Not authorized to send Apple events to Safari.')).toBe('automation');
  });

  it('Safari closed is not-running', () => {
    expect(t('QMERR:notrunning')).toBe('not-running');
  });

  it('everything else is unknown, never off', () => {
    for (const out of ['QMERR:nowindow', 'QMERR:-1728 Can’t get window 1.', '', 'garbage']) expect(t(out)).toBe('unknown');
    expect(t('', new Error('timed out'))).toBe('unknown');
  });
});

describe('a tick of the watch', () => {
  const s0 = { gone: 0, boxOn: 0 };
  const step = (s, probe, box, mode = 'point') => setup.watchStep(s, { probe, box, mode });

  it('Safari running a script is done, whatever the box says', () => {
    expect(step(s0, 'on', null).act).toBe('done');
    expect(step(s0, 'on', 'off').act).toBe('done');
  });

  it('the box alone counts only when the probe has no page to ask, and twice running', () => {
    const a = step(s0, 'unknown', 'on');
    expect(a.act).toBe('wait');
    expect(step(a.s, 'unknown', 'on').act).toBe('done');
    // With a page to ask, the probe wins: a ticked box Safari ignores is not on.
    const b = step(s0, 'off', 'on');
    expect(step(b.s, 'off', 'on').act).toBe('wait');
  });

  it('a ticked box behind an unanswered confirmation is not on', () => {
    const a = step(s0, 'unknown', 'on+sheet');
    expect(step(a.s, 'unknown', 'on+sheet').act).toBe('wait');
  });

  it('Settings closed twice running ends a pointing card, not the written steps', () => {
    const a = step(s0, 'off', 'none');
    expect(a.act).toBe('wait');
    expect(step(a.s, 'off', 'none').act).toBe('gone');
    const b = step(s0, 'off', 'none', 'steps');
    expect(step(b.s, 'off', 'none', 'steps').act).toBe('wait');
  });

  it('a tick that did not read the box carries the counts unchanged', () => {
    const a = step(s0, 'unknown', 'on');
    expect(step(a.s, 'unknown', null)).toEqual({ s: a.s, act: 'wait' });
  });
});

describe('where the card goes', () => {
  const wa = { x: 0, y: 25, width: 1512, height: 920 };
  const size = { w: 404, h: 130 };

  it('beside the window, level with the box, pointing left at it', () => {
    const box = { x: 520, y: 300, w: 280, h: 18 };
    const r = coach.placeCard({ target: box, anchor: { x: 400, y: 150, w: 600, h: 480 }, workArea: wa, size });
    expect(r.arrow).toBe('left');
    expect(r.x).toBeGreaterThanOrEqual(1000);
    expect(r.y + size.h / 2).toBeCloseTo(box.y + box.h / 2, 0);
  });

  it('with an aim, the ARROW is level with the box, not the card\'s middle', () => {
    const box = { x: 520, y: 300, w: 280, h: 18 };
    const r = coach.placeCard({ target: box, anchor: { x: 400, y: 150, w: 600, h: 480 }, workArea: wa, size, aim: coach.AIM });
    expect(r.y + coach.AIM.y).toBeCloseTo(box.y + box.h / 2, 0);
    // AIM is the badge's centre: PAD, the card's padding (16 left, 15 top), half the 38px badge.
    expect(coach.AIM).toEqual({ x: coach.PAD + 16 + 19, y: coach.PAD + 15 + 19 });
    const html = read('point-coach.html');
    expect(html).toMatch(/padding: 15px 44px 16px 16px;/);
    expect(html).toMatch(/width: 38px; height: 38px;/);
    expect(html).toMatch(/body \{[\s\S]*?padding: 24px;/);
    expect(coach.PAD).toBe(24);
  });

  it('on the left when the right has no room', () => {
    const r = coach.placeCard({ target: { x: 1000, y: 300, w: 280, h: 18 }, anchor: { x: 900, y: 150, w: 600, h: 480 }, workArea: wa, size });
    expect(r.arrow).toBe('right');
    expect(r.x + size.w).toBeLessThanOrEqual(900);
  });

  it('under the window when neither side has room', () => {
    const r = coach.placeCard({ target: { x: 300, y: 300, w: 280, h: 18 }, anchor: { x: 200, y: 150, w: 1200, h: 480 }, workArea: wa, size });
    expect(r.arrow).toBe('up');
    expect(r.y).toBeGreaterThanOrEqual(630);
  });

  it('bottom centre with nothing to point at, and always inside the work area', () => {
    const r = coach.placeCard({ target: null, anchor: null, workArea: wa, size });
    expect(r.arrow).toBe('none');
    const low = coach.placeCard({ target: { x: 520, y: 930, w: 280, h: 18 }, anchor: { x: 400, y: 600, w: 600, h: 340 }, workArea: wa, size });
    expect(low.y + size.h).toBeLessThanOrEqual(wa.y + wa.height);
  });
});

describe('the flow, against a fake Safari', () => {
  let fake, shown, updates, hidden, origPlatform, tokenSeq;

  // What the fake Safari and System Events say. Tests flip fields mid-flow.
  const scenario = (over = {}) => ({
    probe: SAFARI_OFF,
    walk: { ok: true, step: 'pointing', ticked: true, parked: true, win: { x: 400, y: 150, w: 600, h: 480 }, box: { x: 520, y: 300, w: 280, h: 18 } },
    read: 'off',
    calls: [],
    ...over,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    fake = scenario();
    shown = []; updates = []; hidden = []; tokenSeq = 0;
    vi.spyOn(cp, 'execFile').mockImplementation((file, args, _opts, cb) => {
      let out = '';
      if (file === '/usr/bin/osascript' && args[0] === '-e') { fake.calls.push('probe'); out = fake.probe; }
      else if (args.includes(setup.WALK_JXA)) { fake.calls.push('walk'); out = JSON.stringify(fake.walk); }
      else if (args.includes(setup.READ_JXA)) { fake.calls.push('read'); out = fake.read; }
      else if (args.includes(setup.CLOSE_JXA)) { fake.calls.push('close'); out = 'closed'; }
      else fake.calls.push(`other:${file}`);
      // A microtask, not setImmediate: the fake timers freeze setImmediate, and
      // the flow awaits several of these back to back.
      queueMicrotask(() => cb(null, out));
      return {};
    });
    vi.spyOn(auto, 'check').mockReturnValue('granted');
    vi.spyOn(auto, 'requestPrompt').mockResolvedValue('granted');
    vi.spyOn(pane, 'openPrivacyPane').mockImplementation(() => {});
    vi.spyOn(probeWin, 'findWindow').mockImplementation((_n, cb) => cb(null));
    vi.spyOn(coach, 'show').mockImplementation((state, opts) => { shown.push({ state, opts }); return ++tokenSeq; });
    vi.spyOn(coach, 'update').mockImplementation((token, patch) => { updates.push({ token, patch }); return true; });
    vi.spyOn(coach, 'hide').mockImplementation((token) => { hidden.push(token); });
  });

  afterEach(async () => {
    // End any flow a test left watching, so the next one starts clean.
    if (shown.length && shown[shown.length - 1].opts && shown[shown.length - 1].opts.onClose) shown[shown.length - 1].opts.onClose();
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', origPlatform);
  });

  const start = async (source = 'meeting') => {
    const p = setup.startSafariSetup({ source });
    await vi.advanceTimersByTimeAsync(0);
    return p;
  };

  it('off → walks Settings, points at the box, and turns green when Safari runs a script', async () => {
    const r = await start();
    expect(r).toEqual({ ok: true, outcome: 'pointing' });
    expect(fake.calls).toEqual(['probe', 'walk']);
    expect(shown).toHaveLength(1);
    const { state } = shown[0];
    expect(state.mode).toBe('point');
    expect(state.title).toBe(setup.COPY.point.title);
    expect(state.note).toBe(setup.COPY.ticked);          // it says it turned on the dev features
    expect(state.target).toEqual(fake.walk.box);
    expect(state.anchor).toEqual(fake.walk.win);

    // Nothing yet: still off.
    await vi.advanceTimersByTimeAsync(2000);
    expect(updates).toHaveLength(0);

    // The user ticks the box.
    fake.probe = 'OK';
    await vi.advanceTimersByTimeAsync(1000);
    expect(updates).toEqual([{ token: 1, patch: { mode: 'done', ...setup.COPY.done } }]);
    expect(await setup.safariJsAeStatus()).toBe('granted');   // the Settings row flips at once

    // Then Settings closes and the card goes.
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.calls).toContain('close');
    expect(hidden).toContain(1);
  });

  it('already on → says so, and never opens or closes Safari Settings', async () => {
    fake.probe = 'OK';
    const r = await start();
    expect(r).toEqual({ ok: true, outcome: 'already' });
    expect(fake.calls).toEqual(['probe']);
    expect(shown[0].state).toMatchObject({ mode: 'done', ...setup.COPY.already });
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.calls).not.toContain('close');
    expect(hidden).toContain(1);
  });

  it('a walk that stops short shows the steps beside Safari, and still turns green', async () => {
    fake.walk = { ok: false, step: 'advanced', ticked: false, win: { x: 400, y: 150, w: 600, h: 480 } };
    const r = await start();
    expect(r.outcome).toBe('steps');
    const { state } = shown[0];
    expect(state.mode).toBe('steps');
    expect(state.steps).toEqual(setup.COPY.steps.steps);
    expect(state.anchor).toEqual(fake.walk.win);
    expect(state.note).toBe('');                          // nothing was ticked for them

    fake.probe = 'OK';
    await vi.advanceTimersByTimeAsync(1000);
    expect(updates[0].patch.mode).toBe('done');
  });

  it('Settings closed under the pointing card → the card leaves quietly', async () => {
    await start();
    fake.read = 'none';
    await vi.advanceTimersByTimeAsync(4000);
    expect(hidden).toContain(1);
    expect(updates).toHaveLength(0);
    // And it is over: a later "on" changes nothing.
    fake.probe = 'OK';
    await vi.advanceTimersByTimeAsync(3000);
    expect(updates).toHaveLength(0);
  });

  it('✕ ends the watch', async () => {
    await start();
    shown[0].opts.onClose();
    fake.probe = 'OK';
    await vi.advanceTimersByTimeAsync(3000);
    expect(updates).toHaveLength(0);
  });

  it('Automation for Safari denied → opens that System Settings pane, no card', async () => {
    auto.check.mockReturnValue('denied');
    const r = await start();
    expect(r).toEqual({ ok: false, outcome: 'automation' });
    expect(pane.openPrivacyPane).toHaveBeenCalledWith('Privacy_Automation');
    expect(shown).toHaveLength(0);
    expect(fake.calls).not.toContain('walk');
  });

  it('never asked → macOS asks first, then the walk goes on', async () => {
    auto.check.mockReturnValue('not-determined');
    const r = await start();
    expect(auto.requestPrompt).toHaveBeenCalledWith('safari');
    expect(r.outcome).toBe('pointing');
  });

  it('a second press while the walk is running does not race it', async () => {
    const a = setup.startSafariSetup({ source: 'meeting' });
    const b = await setup.startSafariSetup({ source: 'meeting' });
    expect(b).toEqual({ ok: true, outcome: 'busy' });
    await vi.advanceTimersByTimeAsync(0);
    await a;
    expect(fake.calls.filter((c) => c === 'walk')).toHaveLength(1);
  });
});

describe('the scripts — the contract with Safari and System Events', () => {
  it('the probe never launches Safari', () => {
    expect(setup.PROBE_SCRIPT.split('\n')[0]).toBe('if application "Safari" is not running then return "QMERR:notrunning"');
  });

  it('the probe prefers a web page, since a Start Page may run no scripts at all', () => {
    expect(setup.PROBE_SCRIPT).toMatch(/\(URL of t\) starts with "http"/);
    expect(setup.PROBE_SCRIPT).toMatch(/do JavaScript "1" in qmTarget/);
  });

  it('opens Settings from the menu item by its exact name — never "Settings for This Website…"', () => {
    const m = setup.WALK_JXA.match(/\/\^\(Settings\|Preferences\)\(\\u2026\|\\\.\\\.\\\.\)\$\//);
    expect(m, 'the exact Settings… match').not.toBeNull();
    const re = /^(Settings|Preferences)(…|\.\.\.)$/;
    expect(re.test('Settings…')).toBe(true);
    expect(re.test('Settings for This Website…')).toBe(false);
  });

  it('⌘, only while Safari is frontmost — the shortcut goes to whatever app is', () => {
    expect(setup.WALK_JXA).toMatch(/if \(proc\.frontmost\(\)\) \{ SE\.keystroke\(',', \{ using: 'command down' \}\)/);
  });

  it('ticks "Show features for web developers" only when it is off', () => {
    expect(setup.WALK_JXA).toMatch(/if \(!v\) \{ try \{ show\.click\(\); out\.ticked = true; \}/);
  });

  it('NEVER clicks "Allow JavaScript from Apple Events" — that click is the user\'s', () => {
    // The pointer is moved onto it; nothing presses it.
    expect(setup.WALK_JXA).not.toMatch(/box\.click\(/);
    expect(setup.WALK_JXA).toMatch(/kCGEventMouseMoved/);
    expect(setup.WALK_JXA).not.toMatch(/MouseDown|MouseUp|AXPress/);
  });

  it('closes only the Settings window, by its close button', () => {
    expect(setup.CLOSE_JXA).toMatch(/qmSettingsWindow\(proc\)/);
    expect(setup.CLOSE_JXA).toMatch(/AXCloseButton/);
  });

  it('the box read reports a hanging confirmation sheet', () => {
    expect(setup.READ_JXA).toMatch(/\+sheet/);
  });
});

describe('wiring', () => {
  const settings = read('src/overlay/settings.js');
  const auth = read('ipc/auth.js');
  const meeting = read('ipc/meeting.js');
  const preload = read('preload.js');

  it('Settings ▸ Permissions has the Safari row — only on a definite answer', () => {
    expect(settings).toMatch(/if \(p\.safariJsAe === 'granted' \|\| p\.safariJsAe === 'off'\) \{/);
    expect(settings).toMatch(/label: 'Safari Meeting Names \(JavaScript from Apple Events\)'/);
    expect(settings).toMatch(/chip: on \? 'On' : 'Off', fixLabel: 'Set Up'/);
    expect(settings).toMatch(/onFix: \(\) => api\.safariJsAeHelp\(\)/);
  });

  it('the status rides along with the other permissions, and Set Up reaches the flow', () => {
    expect(preload).toMatch(/safariJsAeHelp: \(\) => ipcRenderer\.invoke\("safari-jsae-help"\)/);
    expect(auth).toMatch(/safariJsAe = await require\('\.\.\/lib\/safariSetup'\)\.safariJsAeStatus\(\)/);
    expect(auth).toMatch(/ipcMain\.handle\("safari-jsae-help"[\s\S]{0,200}startSafariSetup\(\{ source: 'settings' \}\)/);
  });

  it('the status read checks Automation without prompting before it asks Safari anything', () => {
    const src = read('lib/safariSetup.js');
    const fn = src.slice(src.indexOf('async function safariJsAeStatus'), src.indexOf('function _remember'));
    expect(fn.indexOf('auto.check(')).toBeGreaterThan(-1);
    expect(fn.indexOf('auto.check(')).toBeLessThan(fn.indexOf('probeSafariJs()'));
    expect(fn).toMatch(/a === 'denied' \|\| a === 'not-determined'\) st = 'unknown'/);
  });

  it('a meeting never asks for the JavaScript switch: names are read through Accessibility (ADR 0012 addendum)', () => {
    // The meeting's Set up notice belonged to the page-script name reader,
    // which is retired. The switch is still offered from Settings, for reading
    // a Safari tab's text into a command.
    expect(meeting).not.toMatch(/startSafariSetup/);
    expect(meeting).not.toMatch(/enableJsFromAeViaMenu/);
    expect(meeting).not.toMatch(/openPrivacyPane\('Privacy_Automation'\)/);
  });

  it('the card ships: page and preload are in the packaged files', () => {
    expect(ships('point-coach.html')).toBe(true);
    expect(ships('preload-point-coach.js')).toBe(true);
  });
});

describe('the card window', () => {
  const src = read('lib/pointCoach.js');

  it('floats above Safari but below the confirmation it may raise', () => {
    expect(src).toMatch(/setAlwaysOnTop\(true, 'floating'\)/);
    expect(src).not.toMatch(/'screen-saver'/);
  });

  it('all-workspaces after setAlwaysOnTop (it resets collection behaviour)', () => {
    expect(src.indexOf("setAlwaysOnTop(true, 'floating')")).toBeLessThan(src.indexOf('setVisibleOnAllWorkspaces('));
  });

  it('never takes focus, and is a non-activating panel', () => {
    expect(src).toMatch(/focusable: false/);
    expect(src).toMatch(/type: 'panel'/);
  });

  it('only listens to its own page', () => {
    expect(src).toMatch(/e\.sender === _win\.webContents/);
  });

  it('an old flow cannot close a newer card', () => {
    expect(src).toMatch(/if \(token != null && token !== _token\) return;/);
  });

  it('the page renders text as text', () => {
    const html = read('point-coach.html');
    expect(html).not.toMatch(/innerHTML/);
    expect(html).toMatch(/\$\('title'\)\.textContent = s\.title/);
  });
});
