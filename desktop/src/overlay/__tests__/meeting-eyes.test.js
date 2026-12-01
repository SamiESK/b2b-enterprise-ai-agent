import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * "A meeting has happened, QuickMind must now take priority … all eyes are on
 * that tab." A tester's Meet call came out with a perfect summary and no
 * names, and nothing said why. Two things are pinned here:
 *
 *  1. The call is watched for the WHOLE recording. With no meeting app known at
 *     Record, the poller never started: a call recognised a few seconds later
 *     was never watched. Now the search keeps going until it is found.
 *  2. What QuickMind can see is on the meeting page while it records — who is
 *     there and who is talking, or why it cannot see and what to do — so "no
 *     names" is explained while the user can still fix it.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const { eyesFrom, eyesLine, sameEyes, displayName, lookForMeeting } = req(path.join(D, 'lib/meetingEyes.js'));
const { createSpeakerPoller, EYES_MISSES } = req(path.join(D, 'lib/speakerPoller.js'));

const sample = (people, speaking = null, selfName = null) => ({
  participants: people.map((name) => ({ name, self: name === selfName })),
  speaking, muted: [],
});

describe('the line says what QuickMind can see', () => {
  it('watching: where, how many, who is talking — or that it is still learning who is', () => {
    const st = { state: 'reading', where: 'Google Chrome', kind: 'page' };
    expect(eyesLine(eyesFrom({ app: 'Google Meet', status: st, sample: sample(['Dana Ruiz', 'Lee Park'], ['Dana Ruiz']) })))
      .toEqual({ text: 'Watching Google Meet in Chrome · 2 people · Dana Ruiz is talking', tone: 'ok', action: null });
    expect(eyesLine(eyesFrom({ app: 'Google Meet', status: st, sample: sample(['Dana Ruiz', 'Lee Park'], null) })).text)
      .toBe('Watching Google Meet in Chrome · 2 people · learning who’s talking');
    expect(eyesLine(eyesFrom({ app: 'Google Meet', status: st, sample: sample(['Dana Ruiz'], []) })).text)
      .toBe('Watching Google Meet in Chrome · 1 person');
    expect(eyesLine(eyesFrom({ app: 'Zoom', status: { state: 'reading', where: 'zoom.us', kind: 'window' }, sample: sample(['Sami Eskirjeh', 'Dana Ruiz'], ['Sami Eskirjeh'], 'Sami Eskirjeh') })).text)
      .toBe('Watching Zoom · 2 people · you’re talking');
  });

  it('the call\'s window is there but its page has not joined yet', () => {
    expect(eyesLine(eyesFrom({ app: 'Google Meet', status: { state: 'reading', where: 'Google Chrome', kind: 'window' }, sample: sample([]) })))
      .toMatchObject({ tone: 'quiet', text: 'Found the call in Chrome, waiting for its page to show who is there' });
  });

  it('cannot see: says why, and what to do', () => {
    const line = (status) => eyesLine(eyesFrom({ app: 'Google Meet', status, sample: null }));
    expect(line({ state: 'blocked', why: 'accessibility' })).toEqual({ text: 'QuickMind can’t see who’s talking: turn on Accessibility for QuickMind', tone: 'warn', action: 'accessibility' });
    expect(line({ state: 'looking', why: 'tab-hidden', where: 'Safari', tab: 'Meet - abc-defg-hij' }))
      .toEqual({ text: 'Can’t see who’s talking: the Google Meet tab is behind another tab in Safari. Click it to bring it to the front.', tone: 'warn', action: null });
    expect(line({ state: 'looking', why: 'no-window', where: 'Microsoft Edge' }).text).toBe('Can’t see Edge’s window: it may be on another desktop or in full screen. Show it on this desktop.');
    expect(line({ state: 'looking', why: 'no-call', where: 'Google Chrome' })).toMatchObject({ text: 'Looking for the Google Meet call in Chrome…', tone: 'quiet' });
    expect(line({ state: 'looking', why: 'unreadable', where: 'Google Chrome' }).text).toBe('Chrome isn’t answering QuickMind right now, still trying');
    expect(eyesLine({ state: 'searching' }).text).toBe('Looking for the meeting window…');
    expect(eyesLine({ state: 'unsupported', app: 'Webex' }).text).toBe('QuickMind can’t read Webex’s window, so speakers are told apart by voice');
  });

  it('a driver that does not say (Windows): a sample is a reading, nothing is looking', () => {
    expect(eyesFrom({ app: 'Google Meet', status: null, sample: sample(['A']) }).state).toBe('reading');
    expect(eyesFrom({ app: 'Google Meet', status: null, sample: null }).state).toBe('looking');
  });

  it('a reading whose sample never arrived is not a reading', () => {
    expect(eyesFrom({ app: 'Zoom', status: { state: 'reading', where: 'zoom.us' }, sample: null })).toMatchObject({ state: 'looking', why: 'unreadable' });
  });

  it('only what the page shows counts as a change', () => {
    const a = eyesFrom({ app: 'Zoom', status: { state: 'reading', where: 'zoom.us' }, sample: sample(['A', 'B'], ['A']) });
    const b = eyesFrom({ app: 'Zoom', status: { state: 'reading', where: 'zoom.us', ms: 999 }, sample: sample(['B', 'A'], ['A']) });
    const c = eyesFrom({ app: 'Zoom', status: { state: 'reading', where: 'zoom.us' }, sample: sample(['A', 'B'], ['B']) });
    expect(sameEyes(a, b)).toBe(true);
    expect(sameEyes(a, c)).toBe(false);
    expect(displayName('Brave Browser')).toBe('Brave');
    expect(displayName('Safari')).toBe('Safari');
  });
});

describe('Windows says what it can see too (Chrome or Edge, Zoom, Teams, Slack)', () => {
  const { createNativeWinDriver } = req(path.join(D, 'lib/speakerDrivers/nativeWin.js'));
  const { TARGETS } = req(path.join(D, 'lib/speakerDrivers/targets.js'));
  const { DEFAULT_MARKERS } = req(path.join(D, 'lib/speakerMarkers.js'));
  const LINE = JSON.stringify({ participants: [{ name: 'Dana Ruiz', via: 'regex' }, { name: 'Lee Park', via: 'regex' }], speaking: ['Lee Park'], muted: [], matched: { byClass: 1, byRegex: 0, unnamed: 0 } });
  const helper = (out = LINE) => ({ available: () => true, spawnWatch: () => null, run: async () => out });
  const edge = { hwnd: '42', title: 'Meet - abc-defg-hij - Microsoft Edge', exePath: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' };

  it('watching Meet in Edge', async () => {
    const d = createNativeWinDriver(TARGETS.meet_win, DEFAULT_MARKERS, { helper: helper(), findWindow: () => edge });
    expect(await d.poll()).not.toBeNull();
    expect(d.status()).toMatchObject({ state: 'reading', where: 'msedge.exe' });
    const s = eyesFrom({ app: 'Google Meet', status: d.status(), sample: await d.poll() });
    expect(eyesLine(s).text).toBe('Watching Google Meet in Edge · 2 people · Lee Park is talking');
  });

  it('no browser window with the call in its title: it may be in a tab behind another one', async () => {
    const d = createNativeWinDriver(TARGETS.meet_win, DEFAULT_MARKERS, { helper: helper(), findWindow: () => null });
    expect(await d.poll()).toBeNull();
    expect(eyesLine(eyesFrom({ app: 'Google Meet', status: d.status(), sample: null })).text)
      .toBe('Looking for the Google Meet call… If it’s in a tab behind another one, click that tab.');
    const z = createNativeWinDriver(TARGETS.zoom_win, DEFAULT_MARKERS, { helper: helper(), findWindow: () => null });
    await z.poll();
    expect(eyesLine(eyesFrom({ app: 'Zoom', status: z.status(), sample: null })).text).toBe('Looking for Zoom’s call window…');
  });

  it('the reader answering nothing is said as such', async () => {
    const d = createNativeWinDriver(TARGETS.meet_win, DEFAULT_MARKERS, { helper: helper(''), findWindow: () => edge });
    expect(await d.poll()).toBeNull();
    expect(d.status()).toMatchObject({ state: 'looking', why: 'unreadable', where: 'msedge.exe' });
  });
});

describe('the search for the meeting keeps going until it is found', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('finds the call late, once, and stops looking', () => {
    let tick = 0;
    const found = [];
    lookForMeeting({ detect: () => (++tick >= 4 ? 'Google Meet' : null), stillLooking: () => true, onFound: (a) => found.push(a), everyMs: 3000 });
    vi.advanceTimersByTime(9000);
    expect(found).toEqual([]);
    vi.advanceTimersByTime(3000);
    expect(found).toEqual(['Google Meet']);
    vi.advanceTimersByTime(30000);
    expect(found).toEqual(['Google Meet']);
    expect(tick).toBe(4);
  });

  it('stops when the recording ends; a detector that throws is a miss', () => {
    let recording = true, n = 0;
    const onFound = vi.fn();
    lookForMeeting({ detect: () => { n++; throw new Error('native read failed'); }, stillLooking: () => recording, onFound, everyMs: 1000 });
    vi.advanceTimersByTime(3000);
    expect(n).toBe(3);
    recording = false;
    vi.advanceTimersByTime(5000);
    expect(n).toBe(3);
    expect(onFound).not.toHaveBeenCalled();
  });

  it('stop() ends it at once', () => {
    const detect = vi.fn(() => null);
    const s = lookForMeeting({ detect, stillLooking: () => true, onFound: () => {}, everyMs: 1000 });
    vi.advanceTimersByTime(1000);
    s.stop();
    vi.advanceTimersByTime(10000);
    expect(detect).toHaveBeenCalledTimes(1);
  });
});

describe('the poller tells the page, only when the line would change, and does not flicker', () => {
  let tmp;
  beforeEach(() => { tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-eyes-')); vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });

  it('reading → three misses before it says it lost the call; a status change is sent once', async () => {
    let st = { state: 'reading', where: 'Google Chrome', kind: 'page' };
    let s = sample(['Dana Ruiz', 'Lee Park'], ['Dana Ruiz']);
    const driver = { source: 'meet_mac', poll: async () => s, dump: async () => null, close: async () => {}, status: () => st };
    const seen = [];
    const p = createSpeakerPoller({ app: 'Google Meet', startedAtMs: Date.now(), userDataDir: tmp, driverFactory: () => driver, platform: 'darwin', onEyes: (e) => seen.push(eyesLine(e).text) });
    expect(p.start()).toBe(true);
    await vi.advanceTimersByTimeAsync(3500);
    expect(seen).toEqual(['Watching Google Meet in Chrome · 2 people · Dana Ruiz is talking']);
    s = null; st = { state: 'looking', why: 'tab-hidden', where: 'Google Chrome' };
    expect(EYES_MISSES).toBe(3);
    await vi.advanceTimersByTimeAsync(1000);   // miss 1 (the poll at 4 s)
    await vi.advanceTimersByTimeAsync(1000);   // miss 2
    expect(seen.length).toBe(1);   // not yet: one slow walk is not the call going away
    await vi.advanceTimersByTimeAsync(1000);   // miss 3
    expect(seen.length).toBe(2);
    expect(seen[1]).toMatch(/behind another tab in Chrome/);
    await vi.advanceTimersByTimeAsync(5000);
    expect(seen.length).toBe(2);
    expect(eyesLine(p.eyes()).text).toBe(seen[1]);
    await p.stop();
  });
});

describe('wiring: main sends the line, the page shows it', () => {
  const ipc = read('ipc/meeting.js');

  it('with no app at Record, main keeps looking with the prompt\'s own detector, and starts the poller when it finds one', () => {
    expect(ipc).toMatch(/_startSpeakerEyes\(appContext, \{ startedAtMs: _recorder\.startedAt\.getTime\(\), obsLog, discovery \}\);/);
    const fn = ipc.slice(ipc.indexOf('function _startSpeakerEyes('), ipc.indexOf('// Stop the speaker poller BEFORE the recorder stops'));
    expect(fn).toMatch(/_sendEyes\(\{ state: 'searching' \}\);/);
    expect(fn).toMatch(/detect: \(\) => detectActiveMeeting\(state\) \|\| detectMeetingApp\(state\),/);
    expect(fn).toMatch(/stillLooking: \(\) => !!\(_recorder && _recorder\.isRecording && !_speakerPoller\),/);
    expect(fn).toMatch(/if \(!_startSpeakerPollerFor\(app, ctx\)\) _sendEyes\(\{ state: 'unsupported', app \}\);/);
    // The search ends with the recording, on every stop path.
    const stop = ipc.slice(ipc.indexOf('async function _stopSpeakerPoller()'), ipc.indexOf('// Close the meeting\'s diagnostic bundle'));
    expect(stop).toMatch(/_stopEyesLook\(\);/);
  });

  it('the line goes to the main window, and a page opened mid-meeting can ask for it', () => {
    expect(ipc).toMatch(/state\.sendToWindow\(state\.mainWindow, 'meeting:eyes', _eyes\);/);
    expect(ipc).toMatch(/eyes: _recorder\?\.isRecording \? _eyes : null,/);
    expect(read('preload.js')).toMatch(/onMeetingEyes:\s+\(cb\)\s+=> ipcRenderer\.on\('meeting:eyes'/);
  });

  it('the live page has the line, and its button opens Accessibility', () => {
    const html = read('overlay.html');
    expect(html).toMatch(/<div class="lm-eyes" id="lmEyes" data-tone="quiet" hidden>/);
    expect(html).toMatch(/id="lmEyesText"/);
    expect(html).toMatch(/<button class="lm-eyes__btn" id="lmEyesFix" type="button" hidden>Open Settings<\/button>/);
    const m = read('src/overlay/meetings.js');
    expect(m).toMatch(/if \(fix\) fix\.hidden = eyes\.action !== 'accessibility';/);
    expect(m).toMatch(/window\.electronAPI\.requestAccessibilityPermission\?\.\(\)/);
    expect(m).toMatch(/window\.electronAPI\.meetingLiveState\?\.\(\)\.then\(\(st\) => \{ if \(st && st\.eyes\) _renderEyes\(st\.eyes\); \}\)/);
    // A new meeting starts with no line from the last one.
    const reset = m.slice(m.indexOf('function _resetLiveUI()'), m.indexOf('function _appendLiveSegment('));
    expect(reset).toMatch(/_renderEyes\(null\);/);
    const css = read('css/overlay/18-meetings.css');
    expect(css).toMatch(/\.lm-eyes\[data-tone="warn"\] \{/);
    expect(css).toMatch(/\.lm-eyes\[hidden\] \{ display: none; \}/);
  });
});
