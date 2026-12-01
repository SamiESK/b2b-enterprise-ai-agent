import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const { createSpeakerPoller } = req(path.join(D, 'lib/speakerPoller.js'));
const { createNativeMacDriver } = req(path.join(D, 'lib/speakerDrivers/nativeMac.js'));
const { TARGETS } = req(path.join(D, 'lib/speakerDrivers/targets.js'));
const { _internal: { wrap } } = req(path.join(D, 'lib/speakerDrivers/index.js'));
const { loadMarkers } = req(path.join(D, 'lib/speakerMarkers.js'));
const { nameFromObservations, soleRemoteName } = req(path.join(D, 'lib/speakerNaming.js'));

/**
 * "While I am in a Google meeting, it is still not checking the app and seeing
 * the name of the user speaking. Just always saying Speaker 1."
 *
 * Two causes, pinned here:
 *  1. A Meet reading is slower than an app window's: on the Mac it is a walk of
 *     the browser's page (it used to be an AppleScript round trip), and past
 *     1.5 s, the generic poll budget, every reading was abandoned: no roster,
 *     no names. The browser driver declares its own budget.
 *  2. Even with the roster read, a 1:1 call stayed "Speaker 1" until Meet's
 *     "is speaking" marker was discovered. One other person + one voice = them.
 */

// What the walker thread answers for the Meet page: the sample it read there.
const READING = {
  found: true, kind: 'page', title: 'Meet - abc-defg-hij', nodeCount: 40, partial: false, ms: 900,
  sample: {
    participants: [{ name: 'Sami Eskirjeh', self: false }, { name: 'Dana Ruiz', self: false }],
    speaking: null, muted: [], matched: { byClass: 0, byRegex: 0, unnamed: 0 },
    tiles: [{ name: 'Dana Ruiz', self: false, classes: ['b'] }],
  },
};

// Only Chrome is running (pid 4242); the walk answers after `ms`.
const fakeExec = () => (cmd, args, opts, cb) => {
  if (cmd === 'pgrep') return setTimeout(() => cb(null, '4242 Google Chrome\n'), 1);
  setTimeout(() => cb(null, 'OK'), 1);
};
const slowProbe = (ms) => () => new Promise((r) => setTimeout(() => r(READING), ms));

let tmp, logSpy, warnSpy;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-meet-names-'));
  vi.useFakeTimers();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore(); warnSpy.mockRestore();
  vi.useRealTimers();
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe('a slow Meet page is still read', () => {
  it('the real poller collects the roster when each walk of the page takes 2.5 s', async () => {
    const driver = () => wrap(createNativeMacDriver(TARGETS.meet_mac, loadMarkers(), { exec: fakeExec(), trusted: () => true, probe: slowProbe(2500) }), 'meet_mac');
    const p = createSpeakerPoller({ app: 'Google Meet', startedAtMs: Date.now(), userDataDir: tmp, driverFactory: driver, platform: 'darwin' });
    expect(p.start()).toBe(true);
    await vi.advanceTimersByTimeAsync(15000);
    p.stop?.();
    expect(p.log.size).toBeGreaterThan(0);
    expect(p.log.participants().map((x) => x.name)).toContain('Dana Ruiz');
  });

  it('the browser driver\'s budget covers its own walk, and both layers honour it', () => {
    const m = loadMarkers();
    const d = createNativeMacDriver(TARGETS.meet_mac, m, { exec: fakeExec(), trusted: () => true, probe: () => READING });
    expect(d.pollTimeoutMs).toBeGreaterThan(m.meet.mac.budgetMs);
    expect(wrap(d, 'meet_mac').pollTimeoutMs).toBe(d.pollTimeoutMs);
    // An app window keeps the generic budget.
    const z = createNativeMacDriver(TARGETS.zoom_mac, m, { exec: fakeExec(), trusted: () => true, probe: () => READING });
    expect(z.pollTimeoutMs).toBeUndefined();
    expect(wrap(z, 'zoom_mac').pollTimeoutMs).toBe(1500);
  });
});

describe('Meet on the Mac asks the browser for nothing but what Accessibility shows', () => {
  it('no AppleScript to the browser, no page script, no "Allow JavaScript from Apple Events"', () => {
    for (const f of ['lib/speakerDrivers/nativeMac.js', 'lib/speakerDrivers/axCore.js', 'lib/speakerDrivers/axHost.js', 'lib/speakerDrivers/axWorker.js', 'lib/browserCallTabs.js']) {
      const src = readFileSync(path.join(D, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(src, f).not.toMatch(/tell application/);
      expect(src, f).not.toMatch(/execute javascript|do JavaScript/i);
    }
  });

  it('the AppleScript reader and its notices are gone', () => {
    expect(() => req(path.join(D, 'lib/speakerDrivers/meetMac.js'))).toThrow();
    const m = readFileSync(path.join(D, 'ipc/meeting.js'), 'utf8');
    expect(m).not.toMatch(/_notifyNamesBlocked/);
    expect(m).not.toMatch(/Allow JavaScript from Apple Events/);
  });
});

describe('a 1:1 call names its one other voice from the participant list', () => {
  const log = (people) => ({ size: 5, samples: () => [{ tMs: 0, participants: [] }], participants: () => people });
  const segs = [
    { speaker: 'Me', start: 0, end: 3, text: 'hi' },
    { speaker: 'Speaker 1', start: 3, end: 8, text: 'hello' },
    { speaker: 'Speaker 1', start: 9, end: 12, text: 'how are you' },
  ];
  const you = { name: 'You', self: true };

  it('one other person, one voice → that person; the user stays "Me"', () => {
    const r = nameFromObservations(segs, log([you, { name: 'Dana Ruiz' }]), { intervals: [] });
    expect(r.segments.map((s) => s.speaker)).toEqual(['Me', 'Dana Ruiz', 'Dana Ruiz']);
    expect(r.receipt).toMatch(/the only other participant listed/);
  });

  it('two other people → no guess', () => {
    const r = nameFromObservations(segs, log([you, { name: 'Dana Ruiz' }, { name: 'Lee Park' }]), { intervals: [] });
    expect(r.segments[1].speaker).toBe('Speaker 1');
  });

  it('two voices → no guess', () => {
    const two = [...segs, { speaker: 'Speaker 2', start: 13, end: 16, text: 'and me' }];
    const r = nameFromObservations(two, log([you, { name: 'Dana Ruiz' }]), { intervals: [] });
    expect(r.segments.map((s) => s.speaker)).toEqual(['Me', 'Speaker 1', 'Speaker 1', 'Speaker 2']);
  });

  it('only the user listed, or only reserved names → no guess', () => {
    expect(soleRemoteName(log([you]))).toBe(null);
    expect(soleRemoteName(log([you, { name: 'Speaker 3' }]))).toBe(null);
    expect(soleRemoteName(log([you, { name: 'Dana Ruiz' }, { name: 'dana ruiz' }]))).toBe('Dana Ruiz');
  });

  it('the live view applies the same rule', () => {
    const src = readFileSync(path.join(D, 'lib/localMeetingStream.js'), 'utf8');
    expect(src).toMatch(/names = withSoleRemoteName\(all, nameSpeakers\(all, this\._observationIntervals\(\)\)\.names, this\._observations\)\.names;/);
  });
});
