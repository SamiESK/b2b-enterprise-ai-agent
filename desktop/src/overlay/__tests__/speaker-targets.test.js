import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

// ── lib/speakerDrivers/targets.js — one target table, two generic drivers ────
//
// Zoom, Teams (WebView2 / Electron), Slack (Electron) and a Chromium browser
// showing Google Meet all render the call in embedded Chromium, so ONE UIA walk
// (Windows) and ONE AX walk (macOS) read them all; what differs per app is how
// to find the window/process and which markers to look for. These tests pin
// the table, drive its title rules through real window titles (via
// meetingCapture's isInCallTitle, which the table imports rather than copies),
// run the generic drivers against fakes for the new targets, check the
// per-app markers shape, and read the C# helper for the Chromium a11y wake-up
// and the bounded walk arguments that a browser target needs.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const targets = require_(path.join(D, 'lib/speakerDrivers/targets.js'));
const nativeWin = require_(path.join(D, 'lib/speakerDrivers/nativeWin.js'));
const nativeMac = require_(path.join(D, 'lib/speakerDrivers/nativeMac.js'));
const parse = require_(path.join(D, 'lib/speakerDrivers/parse.js'));
const index = require_(path.join(D, 'lib/speakerDrivers/index.js'));
const { detectMeetingApp, isInCallTitle } = require_(path.join(D, 'lib/meetingCapture.js'));
const { DEFAULT_MARKERS, deepMerge } = require_(path.join(D, 'lib/speakerMarkers.js'));

const { TARGETS, targetFor, exeMatches, titleMatches, markersFor, BROWSER_EXE } = targets;
const tick = () => new Promise((r) => setImmediate(r));
const withMarkers = (patch) => deepMerge(DEFAULT_MARKERS, patch);

afterEach(() => vi.restoreAllMocks());

// ── The table ────────────────────────────────────────────────────────────────
describe('TARGETS — every detectMeetingApp() value has a driver on both desktop platforms', () => {
  it('lists exactly the eight (app, platform) targets with their sources', () => {
    expect(Object.keys(TARGETS)).toEqual(['zoom_win', 'zoom_mac', 'teams_win', 'teams_mac', 'slack_win', 'slack_mac', 'meet_win', 'meet_mac']);
    for (const [key, t] of Object.entries(TARGETS)) {
      expect(t.source, key).toBe(key);
      expect(t.platform, key).toBe(key.endsWith('_win') ? 'win32' : 'darwin');
      expect(['nativeWin', 'nativeMac'], key).toContain(t.driver);
      expect(Object.isFrozen(t), key).toBe(true);
    }
  });

  it('maps app + platform to the source and driver the design calls for', () => {
    const cases = [
      ['Zoom', 'win32', 'zoom_win', 'nativeWin', 'zoom'],
      ['Zoom', 'darwin', 'zoom_mac', 'nativeMac', 'zoom'],
      ['Microsoft Teams', 'win32', 'teams_win', 'nativeWin', 'teams'],
      ['Microsoft Teams', 'darwin', 'teams_mac', 'nativeMac', 'teams'],
      ['Slack Huddle', 'win32', 'slack_win', 'nativeWin', 'slack'],
      ['Slack Huddle', 'darwin', 'slack_mac', 'nativeMac', 'slack'],
      ['Google Meet', 'win32', 'meet_win', 'nativeWin', 'meet'],
      ['Google Meet', 'darwin', 'meet_mac', 'nativeMac', 'meet'],
    ];
    for (const [app, platform, source, driver, markersKey] of cases) {
      const t = targetFor(app, platform);
      expect(t, `${app}/${platform}`).not.toBeNull();
      expect(t.source).toBe(source);
      expect(t.driver).toBe(driver);
      expect(t.markersKey).toBe(markersKey);
      expect(t.app).toBe(app);
      expect(index.selectDriver(app, platform)).toBe(source);
    }
    // case/whitespace-tolerant on the app name; strict on the platform
    expect(targetFor(' zoom ', 'win32')).toBe(TARGETS.zoom_win);
    expect(targetFor('microsoft teams', 'darwin')).toBe(TARGETS.teams_mac);
    for (const [app, platform] of [['Zoom', 'linux'], ['Google Meet', 'linux'], ['Webex', 'win32'], ['', 'win32'], [null, 'darwin'], ['Teams', 'win32']]) {
      expect(targetFor(app, platform), `${app}/${platform}`).toBeNull();
    }
  });

  it('every app detectMeetingApp() can return is in the table on win32 and darwin', () => {
    // Drive the detector with real in-call titles so the round trip is real.
    const detected = new Set();
    const state = (title, exePath) => ({ recentApps: [{ displayName: title, exePath }] });
    detected.add(detectMeetingApp(state('Zoom Meeting', 'C:\\Users\\me\\AppData\\Roaming\\Zoom\\bin\\Zoom.exe')));
    detected.add(detectMeetingApp(state('Weekly sync meeting | Microsoft Teams', 'C:\\Program Files\\WindowsApps\\MSTeams_x64\\ms-teams.exe')));
    detected.add(detectMeetingApp(state('Huddle: #design - Slack', 'C:\\Users\\me\\AppData\\Local\\slack\\slack.exe')));
    detected.add(detectMeetingApp(state('Meet - abc-defg-hij - Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')));
    expect([...detected].sort()).toEqual(['Google Meet', 'Microsoft Teams', 'Slack Huddle', 'Zoom']);
    for (const app of detected) {
      expect(targetFor(app, 'win32'), `${app}/win32`).not.toBeNull();
      expect(targetFor(app, 'darwin'), `${app}/darwin`).not.toBeNull();
    }
  });

  it('markersFor reads markers[markersKey][win|mac] and never throws on a sparse tree', () => {
    expect(markersFor(TARGETS.teams_win, DEFAULT_MARKERS)).toBe(DEFAULT_MARKERS.teams.win);
    expect(markersFor(TARGETS.slack_mac, DEFAULT_MARKERS)).toBe(DEFAULT_MARKERS.slack.mac);
    expect(markersFor(TARGETS.meet_win, DEFAULT_MARKERS)).toBe(DEFAULT_MARKERS.meet.win);
    expect(markersFor(TARGETS.meet_mac, DEFAULT_MARKERS)).toBe(DEFAULT_MARKERS.meet.mac);
    expect(markersFor(TARGETS.teams_win, {})).toEqual({});
    expect(markersFor(TARGETS.teams_win, { teams: null })).toEqual({});
    expect(markersFor(TARGETS.teams_win, { teams: { win: 'x' } })).toEqual({});
    expect(markersFor(null, DEFAULT_MARKERS)).toEqual({});
  });
});

// ── Process rules ────────────────────────────────────────────────────────────
describe('TARGETS — process images (Windows) and process names (macOS)', () => {
  const ok = (t, p) => exeMatches(t, p);

  it('Zoom: zoom.exe only', () => {
    expect(ok(TARGETS.zoom_win, 'C:\\Users\\me\\AppData\\Roaming\\Zoom\\bin\\Zoom.exe')).toBe(true);
    expect(ok(TARGETS.zoom_win, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toBe(false);
    expect(TARGETS.zoom_mac.processNames).toEqual(['zoom.us']);
  });

  it('Teams: ms-teams.exe (new) and Teams.exe (classic); MSTeams / Microsoft Teams on macOS', () => {
    expect(ok(TARGETS.teams_win, 'C:\\Program Files\\WindowsApps\\MSTeams_24000.0.0_x64__8wekyb3d8bbwe\\ms-teams.exe')).toBe(true);
    expect(ok(TARGETS.teams_win, 'C:\\Users\\me\\AppData\\Local\\Microsoft\\Teams\\current\\Teams.exe')).toBe(true);
    expect(ok(TARGETS.teams_win, 'C:\\x\\msteamsupdate.exe')).toBe(false);
    expect(ok(TARGETS.teams_win, 'C:\\x\\ms-teams.exe.bak')).toBe(false);
    expect(TARGETS.teams_mac.processNames).toEqual(['MSTeams', 'Microsoft Teams']);
  });

  it('Slack: slack.exe; Slack on macOS', () => {
    expect(ok(TARGETS.slack_win, 'C:\\Users\\me\\AppData\\Local\\slack\\app-4.39.95\\slack.exe')).toBe(true);
    expect(ok(TARGETS.slack_win, 'C:\\x\\slack-helper.exe')).toBe(false);
    expect(TARGETS.slack_mac.processNames).toEqual(['Slack']);
  });

  it('Meet on Windows: the Chromium-family browsers, and NOT Firefox (its a11y tree is Gecko, not Chromium)', () => {
    for (const exe of ['chrome.exe', 'msedge.exe', 'brave.exe', 'vivaldi.exe', 'opera.exe', 'chromium.exe', 'Chrome.EXE']) {
      expect(ok(TARGETS.meet_win, `C:\\Program Files\\X\\${exe}`), exe).toBe(true);
      expect(BROWSER_EXE.test(exe), exe).toBe(true);
    }
    for (const exe of ['firefox.exe', 'iexplore.exe', 'zoom.exe', 'ms-teams.exe', 'slack.exe', 'chrome_proxy.exe', 'notchrome.exe']) {
      expect(ok(TARGETS.meet_win, `C:\\Program Files\\X\\${exe}`), exe).toBe(false);
    }
    expect(TARGETS.meet_win.browser).toBe(true);
    for (const k of ['zoom_win', 'teams_win', 'slack_win']) expect(TARGETS[k].browser, k).toBe(false);
  });

  it('Meet on macOS: every browser that exposes its page — the Chromium family and Safari — by process name', () => {
    expect(TARGETS.meet_mac.browser).toBe(true);
    expect([...TARGETS.meet_mac.processNames]).toEqual(['Google Chrome', 'Microsoft Edge', 'Safari', 'Brave Browser', 'Arc', 'Chromium', 'Vivaldi', 'Opera']);
    expect(TARGETS.meet_mac.processNames).not.toContain('Firefox');
    for (const k of ['zoom_mac', 'teams_mac', 'slack_mac']) expect(TARGETS[k].browser, k).toBeFalsy();
  });

  it('Meet on macOS: the call\'s page is found by its address too (a Safari window titled after its profile)', () => {
    const url = TARGETS.meet_mac.url;
    expect(url('https://meet.google.com/abc-defg-hij?authuser=1')).toBe(true);
    expect(url('https://meet.google.com/')).toBe(false);
    expect(url('https://meet.google.com/landing')).toBe(false);
    expect(url('https://mail.google.com/')).toBe(false);
    expect(url(undefined)).toBe(false);
    // The pattern is meetingCapture's own, not a copy.
    expect(read('lib', 'speakerDrivers', 'targets.js')).toContain("const { isInCallTitle, MEET_URL } = require('../meetingCapture');");
  });

  it('the exe rule is a whole-basename match on either separator; a mac target has no exe rule', () => {
    expect(targets.exeBasename('C:\\a\\b\\zoom.exe')).toBe('zoom.exe');
    expect(targets.exeBasename('/opt/zoom/zoom.exe')).toBe('zoom.exe');
    expect(targets.exeBasename('')).toBe('');
    expect(exeMatches(TARGETS.zoom_mac, 'zoom.exe')).toBe(false);
    expect(exeMatches(TARGETS.meet_mac, 'chrome.exe')).toBe(false);
  });
});

// ── Title rules — through real titles, via meetingCapture's own predicate ────
describe('TARGETS — the in-call title rule IS meetingCapture.isInCallTitle (imported, not copied)', () => {
  const SRC = read('lib', 'speakerDrivers', 'targets.js');

  it('imports isInCallTitle from meetingCapture and defines no title regex of its own', () => {
    expect(SRC).toContain("const { isInCallTitle, MEET_URL } = require('../meetingCapture');");
    expect(SRC).not.toMatch(/meeting\|webinar/);   // that pattern lives in meetingCapture only
    expect(SRC).not.toMatch(/\[a-z\]\{3\}-\[a-z\]\{4\}-\[a-z\]\{3\}/);
  });

  it('agrees with isInCallTitle on every title, for every app', () => {
    const titles = [
      'Zoom Meeting', 'Zoom Webinar', 'Zoom', 'Zoom Workplace', 'zoom meeting - Weekly sync',
      'Weekly sync meeting | Microsoft Teams', 'Call with Priya Patel | Microsoft Teams', 'Chat | Microsoft Teams', 'Microsoft Teams', 'Activity | Microsoft Teams',
      'Huddle: #design - Slack', 'Slack | Huddle in #general', 'general (Channel) - Acme - Slack', 'Slack',
      'Meet - abc-defg-hij - Google Chrome', 'Meet – abc-defg-hij', 'Google Meet - Google Chrome', 'Google Meet', 'meet.google.com/abc-defg-hij',
      '', null, undefined,
    ];
    for (const [key, app] of [['zoom_win', 'Zoom'], ['teams_win', 'Microsoft Teams'], ['slack_win', 'Slack Huddle'], ['meet_win', 'Google Meet']]) {
      for (const title of titles) {
        expect(titleMatches(TARGETS[key], title), `${key}: ${JSON.stringify(title)}`).toBe(isInCallTitle(app, title));
        // the AX drivers pick the window with the same rule — Meet on macOS
        // included: a browser window whose title carries the meeting code
        expect(titleMatches(TARGETS[key.replace('_win', '_mac')], title), `${key} mac`).toBe(isInCallTitle(app, title));
      }
    }
    expect(titleMatches(TARGETS.meet_mac, 'Meet - abc-defg-hij')).toBe(true);
    expect(titleMatches(null, 'x')).toBe(false);
  });

  it('a Teams window that is NOT in a call is not in-call; one that is, is', () => {
    expect(titleMatches(TARGETS.teams_win, 'Weekly sync meeting | Microsoft Teams')).toBe(true);
    expect(titleMatches(TARGETS.teams_win, 'Call with Priya Patel | Microsoft Teams')).toBe(true);
    expect(titleMatches(TARGETS.teams_win, 'Chat | Microsoft Teams')).toBe(false);
    expect(titleMatches(TARGETS.teams_win, 'Microsoft Teams')).toBe(false);
  });

  it('a Chrome window WITHOUT the 3-4-3 meeting code is not a Meet call', () => {
    expect(titleMatches(TARGETS.meet_win, 'Meet - abc-defg-hij - Google Chrome')).toBe(true);
    expect(titleMatches(TARGETS.meet_win, 'Google Meet - Google Chrome')).toBe(false);   // the landing page: a tab that is merely open
    expect(titleMatches(TARGETS.meet_win, 'Inbox - Gmail - Google Chrome')).toBe(false);
    expect(titleMatches(TARGETS.meet_win, 'Meet the team - Google Chrome')).toBe(false);
  });
});

// ── findTargetWindow — process AND title, largest window wins ────────────────
describe('nativeWin.findTargetWindow gates on the target PROCESS and the in-call TITLE', () => {
  const W = (o) => ({ hwnd: '1', width: 1200, height: 800, ...o });
  const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const FIREFOX = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
  const MSTEAMS = 'C:\\Program Files\\WindowsApps\\MSTeams_x64\\ms-teams.exe';
  const SLACK = 'C:\\Users\\me\\AppData\\Local\\slack\\slack.exe';

  it('Teams: a Teams window not in a call is not targeted; the in-call one is', () => {
    const wins = [
      W({ hwnd: '10', exePath: MSTEAMS, title: 'Chat | Microsoft Teams' }),
      W({ hwnd: '11', exePath: MSTEAMS, title: 'Microsoft Teams' }),
    ];
    expect(nativeWin.findTargetWindow(TARGETS.teams_win, {}, wins)).toBeNull();
    wins.push(W({ hwnd: '12', exePath: MSTEAMS, title: 'Weekly sync meeting | Microsoft Teams', width: 900, height: 600 }));
    expect(nativeWin.findTargetWindow(TARGETS.teams_win, {}, wins).hwnd).toBe('12');
  });

  it("Teams: a browser tab titled like a Teams meeting is not targeted (process gate), and Teams' window is not a Zoom target", () => {
    const wins = [W({ hwnd: '20', exePath: CHROME, title: 'Weekly sync meeting | Microsoft Teams' })];
    expect(nativeWin.findTargetWindow(TARGETS.teams_win, {}, wins)).toBeNull();
    expect(nativeWin.findTargetWindow(TARGETS.zoom_win, {}, [W({ hwnd: '21', exePath: MSTEAMS, title: 'Zoom Meeting | Microsoft Teams' })])).toBeNull();
  });

  it('Slack: only slack.exe with "huddle" in the title', () => {
    expect(nativeWin.findTargetWindow(TARGETS.slack_win, {}, [W({ exePath: SLACK, title: 'general (Channel) - Acme - Slack' })])).toBeNull();
    expect(nativeWin.findTargetWindow(TARGETS.slack_win, {}, [W({ exePath: CHROME, title: 'Huddle: #design - Slack' })])).toBeNull();
    expect(nativeWin.findTargetWindow(TARGETS.slack_win, {}, [W({ hwnd: '30', exePath: SLACK, title: 'Huddle: #design - Slack' })]).hwnd).toBe('30');
  });

  it('Meet on Windows: the browser window whose title carries the meeting code — not a codeless Chrome window, not Firefox', () => {
    const wins = [
      W({ hwnd: '40', exePath: CHROME, title: 'Google Meet - Google Chrome' }),          // Meet open, no call
      W({ hwnd: '41', exePath: CHROME, title: 'Inbox - Gmail - Google Chrome' }),
      W({ hwnd: '42', exePath: FIREFOX, title: 'Meet - abc-defg-hij — Mozilla Firefox' }), // in a call, wrong engine
    ];
    expect(nativeWin.findTargetWindow(TARGETS.meet_win, {}, wins)).toBeNull();
    wins.push(W({ hwnd: '43', exePath: CHROME, title: 'Meet - abc-defg-hij - Google Chrome', width: 800, height: 600 }));
    wins.push(W({ hwnd: '44', exePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', title: 'Meet – abc-defg-hij', width: 1600, height: 900 }));
    const hit = nativeWin.findTargetWindow(TARGETS.meet_win, {}, wins);
    expect(hit.hwnd).toBe('44');   // largest in-call browser window
    expect(hit.exePath).toMatch(/msedge\.exe$/);
  });

  it('a windowTitleRegex override replaces the target rule but never the process gate', () => {
    const wins = [W({ hwnd: '50', exePath: MSTEAMS, title: 'Wöchentliche Besprechung | Microsoft Teams' }), W({ hwnd: '51', exePath: CHROME, title: 'Besprechung' })];
    expect(nativeWin.findTargetWindow(TARGETS.teams_win, {}, wins)).toBeNull();
    expect(nativeWin.findTargetWindow(TARGETS.teams_win, { windowTitleRegex: 'besprechung' }, wins).hwnd).toBe('50');
  });

  it('tolerates junk in the window list and a missing target', () => {
    expect(nativeWin.findTargetWindow(TARGETS.teams_win, {}, [null, {}, { exePath: 5, title: 7 }])).toBeNull();
    expect(nativeWin.findTargetWindow(null, {}, [W({ exePath: MSTEAMS, title: 'Weekly sync meeting | Microsoft Teams' })])).toBeNull();
  });
});

// ── The generic Windows driver, per target, through a fake helper ────────────
describe('nativeWin driver per target (fake UIA helper)', () => {
  function fakeHelper() {
    const state = { spawns: [], runs: [], handles: [] };
    return {
      state,
      available: () => true,
      spawnWatch(command, args, { onLine, onExit }) {
        state.spawns.push({ command, args });
        const h = { alive: true, onLine, onExit, stopped: false, stop() { this.stopped = true; this.alive = false; } };
        state.handles.push(h);
        return { stop: () => h.stop(), alive: () => h.alive, pid: 1 };
      },
      run(command, args) { state.runs.push({ command, args }); return Promise.resolve(null); },
    };
  }
  const teamsWindow = { hwnd: '7001', title: 'Weekly sync meeting | Microsoft Teams', exePath: 'C:\\x\\ms-teams.exe' };
  const meetWindow = { hwnd: '7002', title: 'Meet - abc-defg-hij - Google Chrome', exePath: 'C:\\x\\chrome.exe' };

  it('refuses a target that is not a Windows UIA target', () => {
    expect(() => nativeWin.createNativeWinDriver(TARGETS.zoom_mac, DEFAULT_MARKERS)).toThrow(/not a Windows UIA target/);
    expect(() => nativeWin.createNativeWinDriver(TARGETS.meet_mac, DEFAULT_MARKERS)).toThrow();
    expect(() => nativeWin.createNativeWinDriver(null, DEFAULT_MARKERS)).toThrow();
  });

  it('Teams: reads markers.teams.win, tags samples teams_win, walks with the native bounds', async () => {
    const helper = fakeHelper();
    const m = withMarkers({ teams: { win: { speakingClasses: ['tm-speaking'] } }, zoom: { win: { speakingClasses: ['NOT-THIS'] } } });
    const d = nativeWin.createNativeWinDriver(TARGETS.teams_win, m, { helper, findWindow: () => teamsWindow });
    expect(d.source).toBe('teams_win');
    expect(d.target).toBe(TARGETS.teams_win);
    expect(await d.poll()).toBeNull();
    const { command, args } = helper.state.spawns[0];
    expect(command).toBe('speakers-watch');
    expect(args[0]).toBe('7001');
    expect(args.slice(2)).toEqual(['-', '-', 'tm-speaking', '-', '1500', '12', '600', 'ListItem']);
    helper.state.handles[0].onLine({ t: 1, participants: [{ name: 'Priya Patel (Guest)', via: 'list' }], speaking: ['Sami Eskirjeh (You)'], muted: [], matched: { byClass: 1, byRegex: 0, unnamed: 0 } });
    const s = await d.poll();
    expect(s.speaking).toEqual(['Sami Eskirjeh']);
    expect(s.participants).toEqual([{ name: 'Priya Patel', self: false }, { name: 'Sami Eskirjeh', self: true }]);
    await d.close();
  });

  it('Meet on Windows: the BROWSER target walks with the tighter browser bounds from markers.meet.win', async () => {
    const helper = fakeHelper();
    const d = nativeWin.createNativeWinDriver(TARGETS.meet_win, DEFAULT_MARKERS, { helper, findWindow: () => meetWindow });
    expect(d.source).toBe('meet_win');
    await d.poll();
    // The participant rule is Meet's per-tile button, "More options for <name>".
    expect(helper.state.spawns[0].args.slice(2)).toEqual(['-', '-', '-', DEFAULT_MARKERS.meet.win.participantNameRegex, '2500', '20', '700', 'ListItem']);
    expect(DEFAULT_MARKERS.meet.win.participantNameRegex).toMatch(/^\^More options for /);
    await d.close();
  });

  it('Meet on Windows: with NO markers at all, BROWSER_WALK is the floor (a browser tree is never walked with app bounds)', async () => {
    const helper = fakeHelper();
    const d = nativeWin.createNativeWinDriver(TARGETS.meet_win, {}, { helper, findWindow: () => meetWindow });
    await d.poll();
    expect(helper.state.spawns[0].args.slice(6, 9)).toEqual([String(nativeWin.BROWSER_WALK.maxNodes), String(nativeWin.BROWSER_WALK.maxDepth), String(nativeWin.BROWSER_WALK.budgetMs)]);
    expect(nativeWin.BROWSER_WALK).toEqual({ maxNodes: 2500, maxDepth: 20, budgetMs: 700 });
    expect(nativeWin.NATIVE_WALK).toEqual({ maxNodes: 1500, maxDepth: 12, budgetMs: 600 });
    // and a native target with no markers keeps the native floor
    const h2 = fakeHelper();
    const d2 = nativeWin.createNativeWinDriver(TARGETS.slack_win, {}, { helper: h2, findWindow: () => teamsWindow });
    await d2.poll();
    expect(h2.state.spawns[0].args.slice(6, 9)).toEqual(['1500', '12', '600']);
    await d.close(); await d2.close();
  });

  it('Meet on Windows: dump() asks for at least the walk depth, so the discovery tree reaches the tiles', async () => {
    const helper = fakeHelper();
    const d = nativeWin.createNativeWinDriver(TARGETS.meet_win, DEFAULT_MARKERS, { helper, findWindow: () => meetWindow });
    const p = d.dump();
    await tick();
    expect(helper.state.spawns[0].command).toBe('ax-dump');
    expect(helper.state.spawns[0].args).toEqual(['7002', '2500', '20']);
    helper.state.handles[0].onLine({ kind: 'uia', title: 'Meet - abc-defg-hij - Google Chrome', partial: false, nodes: [{ name: 'Priya Patel', controlType: 'ListItem', depth: 0, parent: -1 }] });
    helper.state.handles[0].onExit({ code: 0, signal: null, stopped: false });
    const dump = await p;
    expect(dump.source).toBe('meet_win');
    expect(dump.app).toBe('Google Meet');
    expect(dump.sample.participants).toEqual([{ name: 'Priya Patel', self: false }]);
    // a native target keeps the dump defaults
    const h2 = fakeHelper();
    const d2 = nativeWin.createNativeWinDriver(TARGETS.teams_win, DEFAULT_MARKERS, { helper: h2, findWindow: () => teamsWindow });
    const p2 = d2.dump();
    await tick();
    expect(h2.state.spawns[0].args).toEqual(['7001', '1500', '12']);
    h2.state.handles[0].onExit({ code: 1, signal: null, stopped: false });
    expect(await p2).toBeNull();
  });

  it('createSpeakerDriver wraps each Windows target with its own source', async () => {
    for (const [app, source] of [['Microsoft Teams', 'teams_win'], ['Slack Huddle', 'slack_win'], ['Google Meet', 'meet_win']]) {
      const d = index.createSpeakerDriver({ app, platform: 'win32', userDataDir: path.join(D, 'does-not-exist') });
      expect(d.source, app).toBe(source);
      expect(await d.poll(), app).toBeNull();   // no helper here: fail open
      await d.close();
    }
  });
});

// ── The generic macOS driver, per target, through fakes ──────────────────────
describe('nativeMac driver per target (fake pgrep / AX probe)', () => {
  function fakeExec(alive) {
    const calls = [];
    const exec = (cmd, args, opts, cb) => {
      calls.push({ cmd, args });
      setImmediate(() => {
        if (cmd === 'pgrep') { const pid = alive[args[1]]; return cb(pid ? null : new Error('exit 1'), pid ? `${pid}\n` : ''); }
        cb(null, 'OK');
      });
    };
    exec.calls = calls;
    return exec;
  }
  const NODES = [
    { role: 'AXWindow', title: 'Weekly sync meeting | Microsoft Teams', description: '', value: '', domClasses: [], depth: 0, parent: -1 },
    { role: 'AXRow', title: 'Priya Patel (Guest)', description: '', value: '', domClasses: [], depth: 1, parent: 0 },
    { role: 'AXRow', title: 'Sami Eskirjeh (You)', description: '', value: '', domClasses: [], depth: 1, parent: 0 },
  ];

  it('refuses a target that is not a macOS AX target; Meet on macOS is one', () => {
    expect(() => nativeMac.createNativeMacDriver(TARGETS.zoom_win, DEFAULT_MARKERS)).toThrow(/not a macOS AX target/);
    expect(() => nativeMac.createNativeMacDriver(TARGETS.meet_win, DEFAULT_MARKERS)).toThrow(/not a macOS AX target/);
    expect(nativeMac.createNativeMacDriver(TARGETS.meet_mac, DEFAULT_MARKERS).source).toBe('meet_mac');
  });

  it('Teams: tries MSTeams (new) then Microsoft Teams (classic), reads markers.teams.mac, tags teams_mac', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exec = fakeExec({ 'Microsoft Teams': 5150 });
    const probe = vi.fn(() => ({ nodes: NODES, partial: false }));
    const d = nativeMac.createNativeMacDriver(TARGETS.teams_mac, DEFAULT_MARKERS, { exec, trusted: () => true, probe });
    expect(d.source).toBe('teams_mac');
    const s = await d.poll();
    expect(exec.calls.filter((c) => c.cmd === 'pgrep').map((c) => c.args[1])).toEqual(['MSTeams', 'Microsoft Teams']);
    expect(probe).toHaveBeenCalledWith(5150, DEFAULT_MARKERS.teams.mac, { full: false, sample: true });
    expect(s.participants).toEqual([{ name: 'Priya Patel', self: false }, { name: 'Sami Eskirjeh', self: true }]);
    expect(s.speaking).toBeNull();   // no indicator configured for Teams yet
    const dump = await d.dump();
    expect(dump.source).toBe('teams_mac');
    expect(dump.app).toBe('Microsoft Teams');
    expect(dump.processNames).toEqual(['MSTeams', 'Microsoft Teams']);
  });

  it('Slack: pgrep -x Slack; a processNames override in the markers wins over the table', async () => {
    const exec = fakeExec({ Slack: 61 });
    const d = nativeMac.createNativeMacDriver(TARGETS.slack_mac, withMarkers({ slack: { mac: { enableManualAccessibility: false } } }), { exec, trusted: () => true, probe: () => ({ nodes: NODES, partial: false }) });
    expect((await d.poll()).participants.length).toBe(2);
    expect(exec.calls.map((c) => c.args[1])).toEqual(['Slack']);
    expect(nativeMac.processNamesFor(TARGETS.slack_mac, {})).toEqual(['Slack']);
    expect(nativeMac.processNamesFor(TARGETS.slack_mac, { processNames: ['Slack Beta', ' Slack '] })).toEqual(['Slack Beta', 'Slack']);
    expect(nativeMac.processNamesFor(TARGETS.slack_mac, { processNames: [] })).toEqual(['Slack']);
    expect(nativeMac.processNamesFor(TARGETS.zoom_mac, { processName: 'zoom.us.beta' })).toEqual(['zoom.us.beta']);
    expect(nativeMac.processNamesFor(TARGETS.zoom_mac, { processNames: null })).toEqual(['zoom.us']);
  });

  it('no process under any of the names ⇒ null, one pgrep per name, not hammered', async () => {
    const exec = fakeExec({});
    const d = nativeMac.createNativeMacDriver(TARGETS.teams_mac, DEFAULT_MARKERS, { exec, trusted: () => true, probe: () => ({ nodes: NODES, partial: false }) });
    expect(await d.poll()).toBeNull();
    expect(await d.poll()).toBeNull();
    expect(exec.calls.filter((c) => c.cmd === 'pgrep').length).toBe(2);
  });

  it('the AX walk picks the window by the TARGET title rule (source shape: no Zoom regex left in the walk)', () => {
    const A = squeeze(read('lib', 'speakerDrivers', 'axCore.js'));
    expect(A).toContain('constinCall=titleRe?(t)=>titleRe.test(t):(t)=>titleMatches(target,t);');
    expect(A).toContain("if(title&&inCall(title))return{root:w,kind:'window',title,url:''};");
    expect(A).not.toContain('DEFAULT_TITLE_RE');
    expect(A).not.toMatch(/zoom\\b/);
    // the probe seam keeps its (pid, cfg, opts) shape; the target is bound in the closure (by its key: it crosses to a thread)
    const N = squeeze(read('lib', 'speakerDrivers', 'nativeMac.js'));
    expect(N).toContain("constprobe=deps.probe||((pid,c,opts)=>require('./axHost').appHost().probe(pid,c,opts,source));");
  });
});

// ── Self markers are per app, through the shared normaliser ──────────────────
describe('self-marker handling is app-aware through each app\'s selfMarkers', () => {
  it('each app\'s known self suffix is stripped and flags self; role tags come off without flagging', () => {
    const z = DEFAULT_MARKERS.zoom.win.selfMarkers, t = DEFAULT_MARKERS.teams.win.selfMarkers, s = DEFAULT_MARKERS.slack.win.selfMarkers;
    expect(parse.normalizeName('Sami Eskirjeh (Host, me)', z)).toEqual({ name: 'Sami Eskirjeh', self: true });
    expect(parse.normalizeName('Sami Eskirjeh (Me)', z)).toEqual({ name: 'Sami Eskirjeh', self: true });
    expect(parse.normalizeName('Sami Eskirjeh (You)', t)).toEqual({ name: 'Sami Eskirjeh', self: true });
    expect(parse.normalizeName('Priya Patel (Guest)', t)).toEqual({ name: 'Priya Patel', self: false });
    expect(parse.normalizeName('Priya Patel (Organizer)', t)).toEqual({ name: 'Priya Patel', self: false });
    expect(parse.normalizeName('Sami Eskirjeh (you)', s)).toEqual({ name: 'Sami Eskirjeh', self: true });
    expect(parse.normalizeName('You', DEFAULT_MARKERS.meet.win.selfMarkers)).toEqual({ name: '', self: true });
  });

  it('a localised self suffix configured for ONE app applies to that app only', () => {
    const m = withMarkers({ teams: { win: { selfMarkers: ['du'] } } });
    expect(parse.normalizeName('Sami (du)', m.teams.win.selfMarkers)).toEqual({ name: 'Sami', self: true });
    expect(parse.normalizeName('Sami (du)', m.zoom.win.selfMarkers)).toEqual({ name: 'Sami (du)', self: false });
    expect(parse.sampleFromSpeakersJson({ participants: [{ name: 'Sami (du)', via: 'regex' }], speaking: null, muted: [] }, m.teams.win).participants).toEqual([{ name: 'Sami', self: true }]);
  });
});

// ── QuickMindUIA.cs — Chromium a11y wake-up and the bounded walk ─────────────
describe('QuickMindUIA.cs wakes Chromium\'s accessibility tree before every speaker walk', () => {
  const SRC = read('native', 'uia', 'QuickMindUIA.cs');
  const S = squeeze(SRC);
  const WAKE = S.slice(S.indexOf('privatestaticvoidWakeA11y('), S.indexOf('privatestaticintAxDump('));

  it('WakeA11y touches the root element\'s Name and sleeps, the way the tabs command does', () => {
    expect(WAKE).toContain('varroot=AutomationElement.FromHandle(hwnd);');
    expect(WAKE).toContain('if(root!=null){var_=root.Current.Name;}');
    expect(WAKE).toContain('if(settleMs>0)Thread.Sleep(settleMs);');
    // the original pattern it mirrors is still in Tabs
    const tabs = S.slice(S.indexOf('privatestaticintTabs('), S.indexOf('privatestaticintOmnibox('));
    expect(tabs).toContain('try{var_=root.Current.Name;}catch{}');
  });

  it('speakers (one-shot) wakes before its walk; speakers-watch wakes once per (re)acquired window', () => {
    const one = S.slice(S.indexOf('privatestaticintSpeakers('), S.indexOf('privatestaticvolatilebool_watchStop;'));
    expect(one.indexOf('WakeA11y(hwnd,250);')).toBeGreaterThan(one.indexOf('if(hwnd==IntPtr.Zero)return0;'));
    expect(one.indexOf('WakeA11y(hwnd,250);')).toBeLessThan(one.indexOf('SpeakerSample(hwnd,op,0)'));
    const watch = S.slice(S.indexOf('privatestaticintSpeakersWatch('), S.indexOf('//──P/Invoke'));
    expect(watch).toContain('hwnd=FindTargetWindow(args[1]);refind=false;if(hwnd!=IntPtr.Zero)WakeA11y(hwnd,300);');
    // not on every tick: exactly one call site inside the watch loop
    expect(watch.split('WakeA11y(').length - 1).toBe(1);
  });

  it('ax-dump touches the root (its title read) and re-walks a thin tree after settling', () => {
    const fn = S.slice(S.indexOf('privatestaticintAxDump('), S.indexOf('privatestaticreadonlyHashSet<string>ControlKinds'));
    expect(fn).toContain('title=AutomationElement.FromHandle(hwnd).Current.Name??"";');
    expect(fn).toContain('if(uia.Count<20){Thread.Sleep(700);uia=WalkUia(hwnd,maxNodes,maxDepth,6000,true,outp1);}');
  });

  it('the walk bounds are ARGUMENTS with clamps, so a browser target can be walked tighter from the JS side', () => {
    const opts = S.slice(S.indexOf('privatestaticSpeakerOptsParseSpeakerOpts('), S.indexOf('privatestaticIntPtrFindTargetWindow('));
    expect(opts).toContain('op.MaxNodes=ClampInt(ArgInt(args,start+4,op.MaxNodes),1,20000);');
    expect(opts).toContain('op.MaxDepth=ClampInt(ArgInt(args,start+5,op.MaxDepth),0,64);');
    expect(opts).toContain('op.BudgetMs=ClampInt(ArgInt(args,start+6,op.BudgetMs),50,30000);');
    // and the JS side passes them positionally in that order
    expect(nativeWin.speakerArgs({ maxNodes: 2500, maxDepth: 20, budgetMs: 700 }).slice(4, 7)).toEqual(['2500', '20', '700']);
  });

  it('the new C# is C# 5 (csc from the .NET Framework): no interpolation, no ?., no out var, no expression-bodied members', () => {
    const src = SRC.slice(SRC.indexOf('private static void WakeA11y('), SRC.indexOf('private static int AxDump('));
    expect(src.length).toBeGreaterThan(0);
    expect(src).not.toMatch(/\$"/);
    expect(src).not.toMatch(/\?\./);
    expect(src).not.toMatch(/out var/);
    expect(src).not.toMatch(/=>/);
    expect(src).not.toMatch(/\bis not\b/);
  });
});
