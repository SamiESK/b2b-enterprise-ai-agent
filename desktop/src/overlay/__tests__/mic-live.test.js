import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

// ── WHO IS ON THE MIC, FROM THE AUDIO ENGINE (2026-11-16) ───────────────────
//
// "The popup that a meeting has taken place doesn't show" and "sometimes the
// meetings will just end prematurely", on Windows. The detector read the
// registry's privacy ConsentStore, and on the tester's PC it had not been
// written since 2026-10-14: during a live Google Meet in Chrome
// (`Meet - jgq-xktw-dui` on screen) the only entry "on the mic" was a Medal
// version a crash left at 0, and Chrome's said it last used the mic a month
// earlier. No browser on the mic → no meeting, and a recording's "is the call
// still going?" read no → stopped. winMicLive asks the audio engine (the
// helper's mic-watch) and winMic answers from it first.
//
// These run the real winMic, winMicLive and micUsage with the helper's output
// stood in and the platform set to win32 (koffi is absent here, so the
// registry half answers [] — on the tester's PC it answered only Medal; both
// mean "no meeting app on the mic").

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const LIB = (f) => path.resolve(DESKTOP, 'lib', f);
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const TEAMS_WEBVIEW = 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\131.0\\msedgewebview2.exe>C:\\Program Files\\WindowsApps\\MSTeams_8wekyb3d8bbwe\\ms-teams.exe';
const MEDAL = 'C:\\Users\\x\\AppData\\Local\\Medal\\recorder-3.998.0\\MedalEncoder.exe';

let platform, clock, spawned, live, winMic, micUsage, timers;

function fresh() {
  for (const f of ['winMicLive.js', 'winMic.js', 'micUsage.js']) delete req.cache[LIB(f)];
  live = req(LIB('winMicLive.js'));
  timers = [];
  live._deps = {
    now: () => clock,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
    log: () => {},
    spawnWatch: (cmd, args, opts) => {
      const w = { cmd, args, opts, stopped: false, stop() { this.stopped = true; } };
      spawned.push(w);
      return w;
    },
  };
  winMic = req(LIB('winMic.js'));
  micUsage = req(LIB('micUsage.js'));
}
const say = (apps) => { live.ensure(); spawned[spawned.length - 1].opts.onLine({ t: 0, apps }); };

beforeEach(() => {
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  clock = 1_000_000; spawned = [];
  fresh();
});
afterEach(() => {
  live._reset();
  Object.defineProperty(process, 'platform', platform);
});

describe('a call on Windows is seen from the audio engine, not the stale registry list', () => {
  it('a live Meet in Chrome is a meeting (the tester\'s call, which never prompted)', () => {
    expect(winMic.getActiveMicApps()).toEqual([]);         // first ask: the watcher has not answered yet
    expect(spawned.map((w) => [w.cmd, w.args])).toEqual([['mic-watch', ['2000']]]);
    say([CHROME, MEDAL]);
    expect(winMic.micSource()).toBe('registry');
    expect(winMic.getActiveMicApps()).toEqual([CHROME, MEDAL]);
    expect(winMic.micSource()).toBe('audio engine');
    const state = { recentApps: [{ displayName: 'Meet - jgq-xktw-dui', exePath: CHROME }] };
    expect(micUsage.detectActiveMeeting(state, { urlApp: null })).toBe('Google Meet');
  });

  it('Teams calling through its WebView is found up the process chain', () => {
    say([TEAMS_WEBVIEW]);
    expect(micUsage.getMicMeetingApp({})).toBe('Microsoft Teams');
    expect(micUsage.detectActiveMeeting({}, {})).toBe('Microsoft Teams');
  });

  it('the recording stays alive while the app holds the mic, and the watcher sees it let go', () => {
    say(['C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0.9261\\Discord.exe']);
    expect(micUsage.getMicMeetingApp({})).toBe('Discord');
    clock += 2000; say([MEDAL]);
    expect(micUsage.getMicMeetingApp({})).toBe(null);
  });

  it('QuickMind\'s own recording never counts as a meeting', () => {
    say(['C:\\Users\\x\\AppData\\Local\\Programs\\QuickMind\\QuickMind.exe']);
    expect(micUsage.getMicMeetingApp({})).toBe(null);
    expect(micUsage.isBrowserMicActive({})).toBe(false);
  });
});

describe('the watcher itself', () => {
  it('an old reading is not trusted: the registry answers again', () => {
    winMic.getActiveMicApps();
    say([CHROME]);
    clock += live.FRESH_MS + 1;
    expect(winMic.getActiveMicApps()).toEqual([]);
    expect(winMic.micSource()).toBe('registry');
  });

  it('a helper that exits is started again, then given up on after repeated exits', () => {
    live.ensure();
    for (let i = 0; i < 4; i++) {
      spawned[spawned.length - 1].opts.onExit({ code: 1, stopped: false });
      expect(timers.length).toBe(i + 1);
      timers[i].fn();
    }
    expect(timers.map((t) => t.ms)).toEqual([2000, 5000, 15000, 60000]);
    spawned[spawned.length - 1].opts.onExit({ code: 1, stopped: false });
    const n = spawned.length;
    live.ensure();
    expect(spawned.length).toBe(n);
  });

  it('no helper (a dev build without the exe): the registry only, no retry loop', () => {
    live._deps.spawnWatch = () => null;
    expect(winMic.getActiveMicApps()).toEqual([]);
    expect(timers).toEqual([]);
  });
});
