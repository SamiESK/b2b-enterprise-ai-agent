import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * THE MAC MEETING READER, RUN — NOT JUST READ.
 *
 * lib/speakerDrivers/axCore.js walks a meeting window (or a browser's Meet
 * page) through the macOS Accessibility API with koffi, where a wrong
 * signature or a reference released twice is a crash, not an exception. None
 * of that API exists off a Mac, so the source-shape pins in
 * speaker-drivers.test.js were all there was. Here the walk RUNS: the C file
 * beside this test (fixtures/fakeax/fakeax.c) implements the same C functions
 * — CFString, CFArray, CFURL, AXUIElement, with real reference counting — and
 * aborts the process the way a Mac would crash on a use after release, an
 * over-release, a pointer that is not an object, or an array koffi did not
 * build right. axCore is pointed at it with configure({ libs }), and the same
 * walk runs on the main thread and on the reader's own worker thread
 * (axHost.js). Built with the system C compiler; skipped where there is none.
 *
 * The tree is a browser: a Gmail window, and a window showing a Meet call
 * whose page sits beside a side panel, with tiles named by their "More
 * options for <name>" buttons — the shape the Windows reader reads, which is
 * the same Chromium tree.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const SRC = path.join(__dirname, 'fixtures', 'fakeax', 'fakeax.c');

let tmp = null, LIB = null, koffi = null, fx = null, build = 'not tried';
function compile() {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-fakeax-'));
  const out = path.join(tmp, 'libfakeax.so');
  for (const cc of ['cc', 'gcc', 'clang']) {
    try {
      execFileSync(cc, ['-shared', '-fPIC', '-O1', '-o', out, SRC], { stdio: 'pipe' });
      if (existsSync(out)) return out;
    } catch (e) { build = `${cc}: ${String(e.message).split('\n')[0]}`; }
  }
  return null;
}
try {
  koffi = req(path.join(D, 'node_modules', 'koffi'));
  LIB = process.platform === 'linux' ? compile() : null;
  if (!LIB && process.platform !== 'linux') build = 'the stand-in is built for Linux only';
} catch (e) { build = `koffi: ${e.message}`; LIB = null; }
const HAVE = !!LIB;

// One element per line: id, parent, role, title, description, value, url, classes.
function tree(rows) {
  return rows.map((r, i) => [i, ...r.map((v) => (v == null ? '' : v))].join('\t')).join('\n') + '\n';
}
const MEET = 'https://meet.google.com/abc-defg-hij?authuser=0';
const BROWSER = [
  [-1, 'AXApplication', 'Google Chrome'],                                                   // 0
  [0, 'AXWindow', 'Inbox - Gmail'],                                                         // 1
  [1, 'AXGroup'],                                                                           // 2
  [2, 'AXWebArea', 'Inbox', '', '', 'https://mail.google.com/mail/u/0/'],                   // 3
  [3, 'AXButton', '', 'More options for Not In The Call'],                                  // 4  never read
  [0, 'AXWindow', 'Meet - abc-defg-hij - Camera and microphone recording'],                 // 5
  [5, 'AXGroup'],                                                                           // 6
  [6, 'AXTabGroup'],                                                                        // 7
  [7, 'AXRadioButton', 'Meet - abc-defg-hij'],                                              // 8
  [7, 'AXRadioButton', 'Project plan - Google Docs'],                                       // 9
  [6, 'AXGroup'],                                                                           // 10
  [10, 'AXWebArea', 'Side panel', '', '', 'chrome://read-later.top-chrome/'],               // 11
  [10, 'AXWebArea', 'Meet - abc-defg-hij', '', '', MEET],                                   // 12
  [12, 'AXGroup', '', '', '', '', 'tile-grid'],                                             // 13
  [13, 'AXGroup', '', '', '', '', 'tile lit'],                                              // 14  Dana, speaking
  [14, 'AXStaticText', '', '', 'Dana Ruiz'],                                                // 15
  [14, 'AXButton', '', 'More options for Dana Ruiz', '', '', 'btn'],                        // 16
  [13, 'AXGroup', '', '', '', '', 'tile'],                                                  // 17
  [17, 'AXStaticText', '', '', '#num:3'],                                                   // 18  a number, not a string
  [17, 'AXButton', '', 'More options for Sami Eskirjeh', '', '', 'btn'],                    // 19
  [13, 'AXGroup', '', '', '', '', 'tile'],                                                  // 20
  [20, 'AXButton', '', 'More options for Priya Patel’s presentation', '', '', 'btn'],       // 21
];

let core, markers, parse;
function load(rows, pid = 4242) {
  const f = path.join(tmp, `tree-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(f, tree(rows));
  expect(fx.load(f, pid)).toBe(rows.length);
}

beforeAll(() => {
  if (!HAVE) return;
  const lib = koffi.load(LIB);
  fx = {
    load: lib.func('fakeax_load', 'int', ['str', 'int']),
    live: lib.func('fakeax_live', 'long', []),
    calls: lib.func('fakeax_calls', 'long', []),
    multi: lib.func('fakeax_multi_calls', 'long', []),
    timeouts: lib.func('fakeax_timeouts', 'long', []),
    lastTimeout: lib.func('fakeax_last_timeout', 'double', []),
    reset: lib.func('fakeax_reset_stats', 'void', []),
    noMulti: lib.func('fakeax_set_no_multi', 'void', ['int']),
    trusted: lib.func('fakeax_set_trusted', 'void', ['int']),
  };
  core = req(path.join(D, 'lib/speakerDrivers/axCore.js'));
  core.configure({ libs: { ax: LIB, cf: LIB }, platform: 'darwin' });
  markers = req(path.join(D, 'lib/speakerMarkers.js')).DEFAULT_MARKERS;
  parse = req(path.join(D, 'lib/speakerDrivers/parse.js'));
  expect(core.init()).toBe(true);
});
afterAll(() => { if (tmp) try { rmSync(tmp, { recursive: true, force: true }); } catch { /* a temp dir */ } });

const meetCfg = () => ({ ...markers.meet.mac, speakingClasses: ['lit'] });

describe.skipIf(!HAVE)(`axCore through a stand-in for the macOS C API${HAVE ? '' : ` (skipped: ${build})`}`, () => {
  it('finds the Meet page by its window title, picks it over a side panel, and names who is there and who is talking', () => {
    load(BROWSER);
    const res = core.read(4242, meetCfg(), { sample: true }, 'meet_mac');
    expect(res).toMatchObject({ found: true, kind: 'page', url: MEET, partial: false });
    expect(res.title).toMatch(/^Meet - abc-defg-hij/);
    expect(res.nodes).toBeUndefined();   // the thread hands back the sample, not the tree
    expect(res.sample.participants.map((p) => p.name)).toEqual(['Dana Ruiz', 'Sami Eskirjeh', 'Priya Patel']);
    expect(res.sample.speaking).toEqual(['Dana Ruiz']);
    expect(res.sample.participants.map((p) => p.name)).not.toContain('Not In The Call');
    // Classes came through AXDOMClassList for the discovery of the indicator.
    expect(res.sample.tiles.find((t) => t.name === 'Sami Eskirjeh').classes).toContain('tile');
  });

  it('leaves nothing behind: every object a walk copies is released, nothing twice', () => {
    load(BROWSER);
    core.read(4242, meetCfg(), { sample: true }, 'meet_mac');   // the attribute names and lists are made once, on the first read
    const before = fx.live();
    for (let i = 0; i < 5; i++) core.read(4242, meetCfg(), { sample: true }, 'meet_mac');
    core.read(4242, meetCfg(), { full: true, sample: true }, 'meet_mac');
    core.scanBrowser(4242);
    expect(fx.live()).toBe(before);
  });

  it('reads each element in one request, and still reads them one by one when the app refuses that', () => {
    load(BROWSER);
    fx.reset();
    const a = core.read(4242, meetCfg(), { sample: true }, 'meet_mac');
    const batched = fx.calls();
    expect(fx.multi()).toBeGreaterThan(0);
    expect(a.batched).toBe(true);
    fx.noMulti(1);
    fx.reset();
    const b = core.read(4242, meetCfg(), { sample: true }, 'meet_mac');
    const single = fx.calls();
    fx.noMulti(0);
    expect(b.sample).toEqual(a.sample);
    expect(b.batched).toBe(false);
    expect(single).toBeGreaterThan(batched * 3);
  });

  it('bounds every request: the messaging timeout is set on the elements it reads', () => {
    load(BROWSER);
    fx.reset();
    core.read(4242, meetCfg(), { sample: true }, 'meet_mac');
    expect(fx.timeouts()).toBeGreaterThan(10);
    expect(fx.lastTimeout()).toBeCloseTo(core.AX_TIMEOUT_SEC, 5);
  });

  it('a Safari window titled after its profile is found by the address of the page it shows', () => {
    load([
      [-1, 'AXApplication', 'Safari'],
      [0, 'AXWindow', 'Ahmad Al-Essawy US'],
      [1, 'AXGroup'],
      [2, 'AXWebArea', 'Meet', '', '', MEET],
      [3, 'AXButton', '', 'More options for Dana Ruiz'],
    ], 77);
    const res = core.read(77, meetCfg(), { sample: true }, 'meet_mac');
    expect(res).toMatchObject({ found: true, kind: 'page', title: 'Ahmad Al-Essawy US', url: MEET });
    expect(res.sample.participants.map((p) => p.name)).toEqual(['Dana Ruiz']);
  });

  it('the call in a tab behind another one: nothing is read, and it says which tab', () => {
    load([
      [-1, 'AXApplication', 'Google Chrome'],
      [0, 'AXWindow', 'Project plan - Google Docs'],
      [1, 'AXTabGroup'],
      [2, 'AXRadioButton', 'Project plan - Google Docs'],
      [2, 'AXRadioButton', 'Meet - abc-defg-hij'],
      [1, 'AXWebArea', 'Project plan', '', '', 'https://docs.google.com/document/d/x'],
      [5, 'AXButton', '', 'More options for Someone Else'],
    ]);
    expect(core.read(4242, meetCfg(), { sample: true }, 'meet_mac')).toEqual(expect.objectContaining({ found: false, why: 'tab-hidden', tab: 'Meet - abc-defg-hij', windows: 1 }));
  });

  it('no call anywhere, no window at all, and a process that is not the app each say so', () => {
    load([[-1, 'AXApplication', 'Google Chrome'], [0, 'AXWindow', 'Inbox - Gmail'], [1, 'AXWebArea', 'Inbox', '', '', 'https://mail.google.com/']]);
    expect(core.read(4242, meetCfg(), { sample: true }, 'meet_mac')).toMatchObject({ found: false, why: 'no-call', windows: 1 });
    load([[-1, 'AXApplication', 'Google Chrome']]);
    expect(core.read(4242, meetCfg(), { sample: true }, 'meet_mac')).toMatchObject({ found: false, why: 'no-window', windows: 0 });
    expect(core.read(999, meetCfg(), { sample: true }, 'meet_mac')).toMatchObject({ found: false });
    expect(core.read(-1, meetCfg(), { sample: true }, 'meet_mac')).toBeNull();
    expect(core.read(4242, meetCfg(), { sample: true }, 'no_such_target')).toBeNull();
  });

  it('an app\'s call window is picked by its in-call title, else its main window', () => {
    load([
      [-1, 'AXApplication', 'zoom.us'],
      [0, 'AXWindow', 'Zoom Workplace'],
      [0, 'AXWindow', 'Zoom Meeting'],
      [2, 'AXRow', 'Priya Patel'],
    ], 5);
    const res = core.read(5, markers.zoom.mac, { sample: true }, 'zoom_mac');
    expect(res).toMatchObject({ found: true, kind: 'window', title: 'Zoom Meeting' });
    expect(res.sample.participants.map((p) => p.name)).toEqual(['Priya Patel']);
    load([[-1, 'AXApplication', 'zoom.us'], [0, 'AXWindow', 'Zoom Workplace']], 5);
    expect(core.read(5, markers.zoom.mac, { sample: true }, 'zoom_mac')).toMatchObject({ found: true, title: 'Zoom Workplace' });
  });

  it('a dump keeps the whole tree, with role descriptions', () => {
    load(BROWSER);
    const res = core.read(4242, meetCfg(), { full: true, sample: true }, 'meet_mac');
    expect(res.nodes.length).toBe(10);
    expect(res.nodes[0]).toMatchObject({ role: 'AXWebArea', roleDescription: 'AXWebArea', depth: 0, parent: -1 });
    expect(parse.sampleFromAxNodes(res.nodes, meetCfg())).toEqual(res.sample);
  });

  it('scans a browser\'s windows — titles, page addresses, tab strips — without walking a page', () => {
    load(BROWSER);
    const s = core.scanBrowser(4242);
    expect(s.windows).toEqual([
      { title: 'Inbox - Gmail', urls: ['https://mail.google.com/mail/u/0/'], tabs: [] },
      { title: 'Meet - abc-defg-hij - Camera and microphone recording', urls: ['chrome://read-later.top-chrome/', MEET], tabs: ['Meet - abc-defg-hij', 'Project plan - Google Docs'] },
    ]);
    const { callFromWindows } = req(path.join(D, 'lib/browserCallTabs.js'));
    expect(callFromWindows(s.windows)).toBe('Google Meet');
  });

  it('asks whether QuickMind is trusted for Accessibility', () => {
    fx.trusted(0);
    expect(core.trusted()).toBe(false);
    fx.trusted(1);
    expect(core.trusted()).toBe(true);
  });

  it('runs the same walk on the reader\'s own thread (axHost.js → axWorker.js), in this process', async () => {
    load(BROWSER);
    const { createAxHost } = req(path.join(D, 'lib/speakerDrivers/axHost.js'));
    const { Worker } = await import('node:worker_threads');
    const logs = [];
    const host = createAxHost({
      workerPath: path.join(D, 'lib/speakerDrivers/axWorker.js'),
      workerData: { libs: { ax: LIB, cf: LIB }, platform: 'darwin' },
      spawn: (file, data) => new Worker(file, { workerData: data }),
      runInProcess: () => { throw new Error('the thread should have answered'); },
      log: { log: (m) => logs.push(m), warn: (m) => logs.push(m) },
    });
    try {
      const res = await host.probe(4242, meetCfg(), { sample: true }, 'meet_mac');
      expect(res.sample.speaking).toEqual(['Dana Ruiz']);
      expect(res.sample.participants.map((p) => p.name)).toEqual(['Dana Ruiz', 'Sami Eskirjeh', 'Priya Patel']);
      const scan = await host.scan(4242);
      expect(scan.windows.length).toBe(2);
      expect(host._state().running).toBe(true);
    } finally {
      host.stop('test over');
    }
    expect(logs).toContain('[mac-ax] thread started');
  });
});
