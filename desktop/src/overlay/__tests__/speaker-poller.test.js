import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, existsSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const { createSpeakerPoller, POLL_TIMEOUT_MS, UNREADABLE_TICKS, DUMP_DELAY_MS } =
  require_(path.join(DESKTOP, 'lib', 'speakerPoller.js'));

/**
 * THE POLLER RUNS NEXT TO A RECORDING AND MAY NEVER TOUCH IT.
 *
 * speakerPoller.js reads the meeting app's window through a driver about once a
 * second and collects what it saw into an observation log (ADR 0012). The
 * driver is accessibility APIs and helper processes on a machine we cannot
 * see: it can be missing, refuse, hang, or throw. These tests run the real
 * poller under fake timers with a fake driver and pin that every one of those
 * outcomes is "no observations" — never an exception, never a stalled loop,
 * never two polls at once — and that what it does collect is stamped on both
 * clocks and written out in the diagnosable NDJSON shape.
 */

const T0 = 1_700_000_000_000;              // wall clock at test start
const STARTED = T0 - 5000;                 // the recorder started 5 s earlier
const P = [{ name: 'Sami', self: true }, { name: 'Alice' }, { name: 'Bob' }];

function fakeDriver(overrides = {}) {
  const d = {
    source: 'zoom_mac',
    calls: 0,
    closed: 0,
    dumps: 0,
    async poll() { d.calls++; return { participants: P, speaking: ['Alice'], muted: ['Sami'], source: 'zoom_mac' }; },
    async dump() { d.dumps++; return { tree: 'x' }; },
    async close() { d.closed++; },
    ...overrides,
  };
  return d;
}

let tmp, logSpy, warnSpy;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-speaker-poller-'));
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  vi.useRealTimers();
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const logs = () => logSpy.mock.calls.map((c) => c.join(' '));
const warns = () => warnSpy.mock.calls.map((c) => c.join(' '));
const advance = (ms) => vi.advanceTimersByTimeAsync(ms);
/** Settle promise chains that need no timer (the fake clock leaves microtasks alone). */
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
const make = (driver, opts = {}) =>
  createSpeakerPoller({ app: 'Zoom', startedAtMs: STARTED, userDataDir: tmp, driverFactory: () => driver, platform: 'darwin', ...opts });

describe('the loop: one poll per interval, stamped on the recording clock', () => {
  it('polls at start and then every intervalMs; tMs is measured from startedAtMs, wallMs from the clock', async () => {
    const d = fakeDriver();
    const p = make(d);
    expect(p.start()).toBe(true);
    expect(p.running).toBe(true);
    expect(d.calls, 'the first poll is issued at start').toBe(1);
    await flush();
    expect(p.log.size).toBe(1);
    expect(p.log.samples()[0]).toMatchObject({ tMs: 5000, wallMs: T0, speaking: ['Alice'], muted: ['Sami'], source: 'zoom_mac' });
    expect(p.log.participants()).toEqual([{ name: 'Sami', self: true }, { name: 'Alice', self: false }, { name: 'Bob', self: false }]);

    await advance(999);
    expect(d.calls).toBe(1);
    await advance(1);
    await flush();
    expect(d.calls).toBe(2);
    expect(p.log.samples()[1]).toMatchObject({ tMs: 6000, wallMs: T0 + 1000 });
    await advance(2000);
    await flush();
    expect(d.calls).toBe(4);
    expect(p.log.samples().map((s) => s.tMs)).toEqual([5000, 6000, 7000, 8000]);
    await p.stop();
  });

  it('honours intervalMs and stamps a driver that has no source of its own from the poller', async () => {
    const d = fakeDriver({ source: undefined, async poll() { d.calls++; return { participants: P, speaking: [] }; } });
    const p = make(d, { intervalMs: 250 });
    p.start();
    await advance(1000);
    await flush();
    expect(d.calls).toBe(5);
    expect(p.log.samples()[0].source).toBe('');
    const s = await p.stop();
    expect(s.source).toBeNull();
  });

  it('never overlaps: the next poll waits for the previous one to settle, then the interval', async () => {
    let resolvePoll = null;
    const d = fakeDriver({ poll() { d.calls++; return new Promise((r) => { resolvePoll = r; }); } });
    const p = make(d);
    p.start();
    expect(d.calls).toBe(1);
    await advance(1400);                       // in flight, under the timeout → no second poll
    expect(d.calls).toBe(1);
    resolvePoll({ participants: P, speaking: [] });
    await flush();
    expect(p.log.size).toBe(1);
    await advance(999);                        // the interval runs from settle (t=1400), not from issue
    expect(d.calls).toBe(1);
    await advance(1);
    expect(d.calls).toBe(2);
    resolvePoll({ participants: P, speaking: [] });
    await flush();
    await p.stop();
  });
});

describe('a bad driver is "no sample this tick", never a broken loop', () => {
  it('a poll that never resolves is abandoned after POLL_TIMEOUT_MS and polling goes on', async () => {
    let n = 0;
    const d = fakeDriver({ poll() { d.calls++; n++; return n === 1 ? new Promise(() => {}) : Promise.resolve({ participants: P, speaking: ['Bob'] }); } });
    const p = make(d);
    p.start();
    await advance(POLL_TIMEOUT_MS - 1);
    expect(d.calls).toBe(1);
    await advance(1);                          // the race times out → the loop re-arms
    expect(d.calls).toBe(1);
    await advance(1000);
    await flush();
    expect(d.calls).toBe(2);
    expect(p.log.size, 'the hung poll produced nothing; the next one did').toBe(1);
    expect(p.log.samples()[0]).toMatchObject({ tMs: 5000 + POLL_TIMEOUT_MS + 1000, speaking: ['Bob'] });
    await p.stop();
  });

  it('a throwing, then rejecting, driver is logged once and the loop keeps going', async () => {
    let n = 0;
    const d = fakeDriver({
      poll() {
        d.calls++; n++;
        if (n === 1) throw new Error('sync boom');
        if (n === 2) return Promise.reject(new Error('async boom'));
        return Promise.resolve({ participants: P, speaking: ['Alice'] });
      },
    });
    const p = make(d);
    expect(() => p.start()).not.toThrow();
    await advance(2000);
    await flush();
    expect(d.calls).toBe(3);
    expect(p.log.size).toBe(1);
    expect(warns()).toHaveLength(1);
    expect(warns()[0]).toMatch(/\[speakerPoller\] poll failed: sync boom \(further failures not logged\)/);
    await p.stop();
  });

  it('null, garbage, and a sample the log rejects are all "no sample", silently', async () => {
    let n = 0;
    const d = fakeDriver({ poll() { d.calls++; n++; return [null, 'junk', 7, { participants: P, speaking: 'Alice' }][n % 4]; } });
    const p = make(d);
    p.start();
    await advance(7000);
    await flush();
    expect(d.calls).toBe(8);
    expect(p.log.size).toBe(0);
    expect(warns()).toEqual([]);
    await p.stop();
  });
});

describe('no driver → inert, and the recording is none the wiser', () => {
  it('a factory answering null: start() is false, stop() resolves an empty summary, nothing is written', async () => {
    const factory = vi.fn(() => null);
    const p = createSpeakerPoller({ app: 'Microsoft Teams', startedAtMs: STARTED, userDataDir: tmp, driverFactory: factory, platform: 'win32' });
    expect(p.start()).toBe(false);
    expect(p.running).toBe(false);
    expect(factory.mock.calls[0][0]).toMatchObject({ app: 'Microsoft Teams', platform: 'win32', userDataDir: tmp });
    expect(await p.stop()).toEqual({ samples: 0, participants: [], source: null, artifactPath: null });
    expect(existsSync(path.join(tmp, 'speaker-observations'))).toBe(false);
    expect(logs().join('\n')).toMatch(/\[speakerPoller\] no driver for Microsoft Teams on win32 — labels stay anonymous/);
  });

  it('a factory that throws, or a driver without poll(), is the same inert poller', async () => {
    const p = make(null, { driverFactory: () => { throw new Error('no helper'); } });
    expect(p.start()).toBe(false);
    expect(logs().join('\n')).toMatch(/driver failed to start for Zoom: no helper/);
    const q = make({ source: 'x' });
    expect(q.start()).toBe(false);
    expect((await q.stop()).samples).toBe(0);
  });

  it('a missing drivers module is inert without throwing; a broken one too', async () => {
    const missing = createSpeakerPoller({ app: 'Zoom', startedAtMs: STARTED, userDataDir: tmp, driverModule: path.join(tmp, 'nonesuch-drivers.js') });
    expect(missing.start()).toBe(false);
    expect(await missing.stop()).toMatchObject({ samples: 0, artifactPath: null });
    expect(logs().join('\n')).toMatch(/\[speakerPoller\] no speaker drivers \(not present\) — labels stay anonymous/);

    const broken = path.join(tmp, 'broken-drivers.js');
    writeFileSync(broken, "throw new Error('native addon failed to load');");
    const b = createSpeakerPoller({ app: 'Zoom', startedAtMs: STARTED, userDataDir: tmp, driverModule: broken });
    expect(b.start()).toBe(false);
    expect(logs().join('\n')).toMatch(/no speaker drivers \(native addon failed to load\)/);

    const noExport = path.join(tmp, 'empty-drivers.js');
    writeFileSync(noExport, 'module.exports = {};');
    const e = createSpeakerPoller({ app: 'Zoom', startedAtMs: STARTED, userDataDir: tmp, driverModule: noExport });
    expect(e.start()).toBe(false);
  });

  it('a present drivers module is loaded lazily, at start(), with app, platform, markers and userDataDir', async () => {
    const modPath = path.join(tmp, 'fake-drivers.js');
    writeFileSync(modPath, `
      module.exports = {
        createSpeakerDriver(o) {
          globalThis.__qmDriverArgs = o;
          return { source: 'fake', async poll() { return { participants: [{ name: 'Zed' }], speaking: ['Zed'] }; }, async dump() { return null; }, async close() {} };
        },
      };`);
    const markers = { zoom: { activeClass: 'abc' } };
    const p = createSpeakerPoller({ app: 'Google Meet', startedAtMs: STARTED, userDataDir: tmp, driverModule: modPath, platform: 'darwin', markers });
    expect(globalThis.__qmDriverArgs, 'nothing is required at construction').toBeUndefined();
    expect(p.start()).toBe(true);
    // selfNames: the signed-in user's name, so their own tile is marked self (speakerDrivers/index.js)
    expect(globalThis.__qmDriverArgs).toEqual({ app: 'Google Meet', platform: 'darwin', markers, userDataDir: tmp, selfNames: null });
    await flush();
    expect(p.log.size).toBe(1);
    const s = await p.stop();
    expect(s.source).toBe('fake');
    expect(s.participants).toEqual([{ name: 'Zed', self: false }]);
    delete globalThis.__qmDriverArgs;
  });
});

describe('stop(): closes the driver, keeps the last sample, writes the artifact', () => {
  it('writes <userData>/speaker-observations/<startedAt>.ndjson in the meta / participant / obs shape', async () => {
    let n = 0;
    const d = fakeDriver({
      poll() {
        d.calls++; n++;
        if (n === 1) return Promise.resolve({ participants: P, speaking: ['Alice'], muted: ['Sami'] });
        if (n === 2) return Promise.resolve({ participants: P, speaking: null });
        return Promise.resolve({ participants: [...P, { name: 'Carol' }], speaking: ['Bob', 'Dave'], muted: [] });
      },
    });
    const p = make(d);
    p.start();
    await advance(2000);
    await flush();
    const s = await p.stop();
    expect(d.closed).toBe(1);
    expect(p.running).toBe(false);
    expect(s.samples).toBe(3);
    expect(s.source).toBe('zoom_mac');
    expect(s.participants.map((x) => x.name)).toEqual(['Sami', 'Alice', 'Bob', 'Carol']);
    expect(s.artifactPath).toBe(path.join(tmp, 'speaker-observations', '2023-11-14T22-13-15.000Z.ndjson'));
    expect(s.artifactPath).not.toMatch(/:/);

    const rows = readFileSync(s.artifactPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows[0]).toEqual({ meta: { v: 1, app: 'Zoom', source: 'zoom_mac', os: 'darwin', startedAtEpochMs: STARTED, clock: 'recording_ms' } });
    expect(rows.slice(1, 6), 'pids in first-seen order; a name seen only as speaking still gets one').toEqual([
      { participant: { pid: 'p1', name: 'Sami', self: true } },
      { participant: { pid: 'p2', name: 'Alice', self: false } },
      { participant: { pid: 'p3', name: 'Bob', self: false } },
      { participant: { pid: 'p4', name: 'Carol', self: false } },
      { participant: { pid: 'p5', name: 'Dave', self: false } },
    ]);
    expect(rows.slice(6)).toEqual([
      { obs: { tMs: 5000, wallMs: T0, speaking: ['p2'], muted: ['p1'] } },
      { obs: { tMs: 6000, wallMs: T0 + 1000, speaking: null, muted: [] } },
      { obs: { tMs: 7000, wallMs: T0 + 2000, speaking: ['p3', 'p5'], muted: [] } },
    ]);

    expect(await p.stop(), 'idempotent').toBe(s);
    expect(d.closed).toBe(1);
    await advance(5000);
    expect(d.calls, 'no polls after stop').toBe(3);
  });

  it('waits for the poll in flight so its sample is in the log', async () => {
    let resolvePoll = null;
    const d = fakeDriver({ poll() { d.calls++; return new Promise((r) => { resolvePoll = r; }); } });
    const p = make(d);
    p.start();
    let done = false;
    const stopping = p.stop().then((s) => { done = true; return s; });
    await flush();
    expect(done).toBe(false);
    expect(d.closed, 'the driver is not closed under a running poll').toBe(0);
    resolvePoll({ participants: P, speaking: ['Alice'] });
    const s = await stopping;
    expect(s.samples).toBe(1);
    expect(d.closed).toBe(1);
  });

  it('…but only for as long as the poll timeout, and a hung close() is bounded too', async () => {
    const d = fakeDriver({ poll() { d.calls++; return new Promise(() => {}); }, close() { d.closed++; return new Promise(() => {}); } });
    const p = make(d);
    p.start();
    let done = false;
    const stopping = p.stop().then((s) => { done = true; return s; });
    await advance(POLL_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await advance(1);                          // the poll is abandoned → close() is called…
    await flush();
    expect(d.closed).toBe(1);
    expect(done).toBe(false);
    await advance(1500);                       // …and abandoned in turn
    await flush();
    expect(done).toBe(true);
    expect((await stopping).samples).toBe(0);
  });

  it('writes nothing without a userDataDir, and swallows a write failure', async () => {
    const p = make(fakeDriver(), { userDataDir: null });
    p.start();
    await flush();
    const s = await p.stop();
    expect(s).toMatchObject({ samples: 1, artifactPath: null });

    const notADir = path.join(tmp, 'not-a-dir');
    writeFileSync(notADir, 'x');
    const q = make(fakeDriver(), { userDataDir: notADir });
    q.start();
    await flush();
    const t = await q.stop();
    expect(t).toMatchObject({ samples: 1, artifactPath: null });
    expect(warns().join('\n')).toMatch(/could not write the observation artifact/);
  });

  it('stop() before start(), and start() after stop(), are harmless', async () => {
    const d = fakeDriver();
    const p = make(d);
    expect(await p.stop()).toEqual({ samples: 0, participants: [], source: null, artifactPath: null });
    expect(p.start()).toBe(false);
    expect(d.calls).toBe(0);
  });
});

describe('receipts, not per-tick logs', () => {
  it('first sample, first readable indicator, ONE "indicator unavailable" after 30 unreadable ticks', async () => {
    let n = 0;
    const d = fakeDriver({ source: 'zoom_win', poll() { d.calls++; n++; return Promise.resolve({ participants: P, speaking: n <= 40 ? null : ['Alice'] }); } });
    const p = make(d);
    p.start();
    await flush();
    expect(logs()).toEqual(['[speakerPoller] zoom_win: 3 participant(s): Sami (you), Alice, Bob']);
    await advance((UNREADABLE_TICKS - 2) * 1000);   // ticks 1..29 unreadable
    await flush();
    expect(logs()).toHaveLength(1);
    await advance(1000);                            // tick 30
    await flush();
    expect(logs()[1]).toBe('[speakerPoller] indicator unavailable — see docs/runbooks/speaker-markers.md');
    await advance(10 * 1000);                       // ticks 31..40: no repeat
    await flush();
    expect(logs()).toHaveLength(2);
    await advance(1000);                            // tick 41: readable at last
    await flush();
    expect(logs()[2]).toBe('[speakerPoller] speaking indicator readable (zoom_win)');
    await advance(20 * 1000);
    await flush();
    expect(logs(), 'nothing per tick').toHaveLength(3);
    expect(d.calls, 'one poll at t=0 and one per second through t=60 s').toBe(61);
    await p.stop();
  });

  it('a driver that never yields a sample gets ONE line pointing at the runbook', async () => {
    const d = fakeDriver({ poll() { d.calls++; return Promise.resolve(null); } });
    const p = make(d);
    p.start();
    await advance((UNREADABLE_TICKS - 2) * 1000);
    await flush();
    expect(logs()).toEqual([]);
    await advance(1000);
    await flush();
    expect(logs()).toEqual(['[speakerPoller] no samples from zoom_mac in 30 ticks — the meeting window could not be read; see docs/runbooks/speaker-markers.md']);
    await advance(60 * 1000);
    await flush();
    expect(logs()).toHaveLength(1);
    await p.stop();
  });
});

describe('QM_SPEAKER_DUMP=1: the discovery artifact', () => {
  afterEach(() => { delete process.env.QM_SPEAKER_DUMP; });

  it('calls driver.dump() once, ~10 s after start, and writes dump-<ts>.json beside the observations', async () => {
    process.env.QM_SPEAKER_DUMP = '1';
    const d = fakeDriver();
    const p = make(d);
    p.start();
    await advance(DUMP_DELAY_MS - 1);
    await flush();
    expect(d.dumps).toBe(0);
    await advance(1);
    await flush();
    expect(d.dumps).toBe(1);
    const dir = path.join(tmp, 'speaker-observations');
    const files = readdirSync(dir).filter((f) => /^dump-\d+\.json$/.test(f));
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(dir, files[0]), 'utf8'))).toEqual({ tree: 'x' });
    await advance(60 * 1000);
    expect(d.dumps, 'once').toBe(1);
    await p.stop();
  });

  it('is not taken when unset, nor when the meeting ends first', async () => {
    const d = fakeDriver();
    const p = make(d);
    p.start();
    await advance(30 * 1000);
    expect(d.dumps).toBe(0);
    await p.stop();

    process.env.QM_SPEAKER_DUMP = '1';
    const e = fakeDriver();
    const q = make(e);
    q.start();
    await advance(5000);
    await q.stop();
    await advance(30 * 1000);
    expect(e.dumps).toBe(0);
  });

  it('dump() answers the driver tree while running, null otherwise', async () => {
    const d = fakeDriver();
    const p = make(d);
    expect(await p.dump()).toBeNull();
    p.start();
    expect(await p.dump()).toEqual({ tree: 'x' });
    await p.stop();
    expect(await p.dump()).toBeNull();
  });
});

describe('the module keeps its failure modes by construction', () => {
  const SRC = readFileSync(path.join(DESKTOP, 'lib', 'speakerPoller.js'), 'utf8');

  it('loads the drivers module lazily inside start(), never at module scope', () => {
    expect(SRC).not.toMatch(/^const .*require\('\.\/speakerDrivers'\)/m);
    const start = SRC.slice(SRC.indexOf('function start() {'), SRC.indexOf('function tick() {'));
    expect(start).toMatch(/try \{\s*factory = resolveFactory\(\);\s*\} catch/);
    expect(SRC).toMatch(/const mod = require\(driverModule\);/);
    expect(SRC).toMatch(/driverModule = '\.\/speakerDrivers'/);
  });

  it('self-schedules with unref\'d timeouts, never setInterval', () => {
    expect(SRC).not.toMatch(/setInterval\(/);
    expect(SRC).toMatch(/timer = setTimeout\(tick, interval\);\s*if \(timer\.unref\) timer\.unref\(\);/);
  });
});
