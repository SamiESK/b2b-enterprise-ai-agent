import { describe, it, expect, vi, afterEach } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';

// ── lib/speakerMarkers.js — speaker markers are configuration, not code ──────
//
// The class/regex that identifies Zoom's active-speaker tile changes with
// releases, so it lives in DEFAULT_MARKERS (honest, empty, "TODO discover")
// plus an optional per-user JSON override. These tests pin the shape the
// drivers rely on, the merge semantics, and that a broken override can only
// ever cost the override — never the feature.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const markers = require_(path.join(D, 'lib/speakerMarkers.js'));
const { DEFAULT_MARKERS, loadMarkers, MARKERS_FILENAME, deepMerge } = markers;

// The four apps whose call UI is embedded Chromium and is read the same way.
const APPS = ['zoom', 'teams', 'slack', 'meet'];
const NATIVE_WIN = APPS.map((a) => DEFAULT_MARKERS[a].win);                       // all four win entries are UIA targets
const NATIVE_MAC = APPS.map((a) => DEFAULT_MARKERS[a].mac);                       // all four mac entries are AX targets (Meet's is the browser page)

const tmpDirs = [];
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-speaker-markers-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
});

describe('DEFAULT_MARKERS — the shape the drivers read', () => {
  it('has one entry per app — Zoom, Teams, Slack, Meet — each with win and mac', () => {
    // Was { zoom: {win, mac}, meet: {mac} } before Teams, Slack huddles and
    // Meet-on-Windows got drivers (see speaker-targets.test.js for the table).
    expect(Object.keys(DEFAULT_MARKERS).sort()).toEqual(['meet', 'slack', 'teams', 'zoom']);
    for (const a of APPS) expect(Object.keys(DEFAULT_MARKERS[a]).sort(), a).toEqual(['mac', 'win']);
  });

  it('asserts nothing app-specific about the speaking indicator, for any app (TODO discover, not guessed)', () => {
    for (const t of [...NATIVE_WIN, ...NATIVE_MAC]) {
      expect(t.speakingClasses).toEqual([]);
      expect(t.speakingNameRegex).toBeNull();
      expect(t.mutedNameRegex).toBeNull();
      // Who is ON the call is known for one app: Meet, on both platforms, from
      // the per-tile "More options for <name>" button (meet-windows-names.test.js).
      if (t === DEFAULT_MARKERS.meet.win || t === DEFAULT_MARKERS.meet.mac) expect(t.participantNameRegex).toMatch(/^\^More options for /);
      else expect(t.participantNameRegex).toBeNull();
    }
    // One rule for Meet, whichever platform reads the page.
    expect(DEFAULT_MARKERS.meet.mac.participantNameRegex).toBe(DEFAULT_MARKERS.meet.win.participantNameRegex);
    // The page-script selectors are gone with the page script.
    for (const k of ['participantSelector', 'nameAttrs', 'speakingSelector', 'mutedSelector', 'selfSelector', 'browsers']) {
      expect(DEFAULT_MARKERS.meet.mac, k).not.toHaveProperty(k);
    }
  });

  it('gives each driver a safe heuristic to run on, and the same self-suffix list', () => {
    for (const t of NATIVE_WIN) {
      expect(t.participantControlTypes).toEqual(['ListItem']);
      expect(t.intervalMs).toBeGreaterThan(0);
      expect(t.staleMs).toBeGreaterThan(0);
    }
    for (const t of NATIVE_MAC) {
      expect(t.participantRoles).toEqual(['AXRow', 'AXCell']);
      expect(t.enableManualAccessibility).toBe(true);
    }
    for (const t of [...NATIVE_WIN, ...NATIVE_MAC]) {
      expect(t.maxNodes).toBeGreaterThan(0);
      expect(t.maxDepth).toBeGreaterThan(0);
      expect(t.budgetMs).toBeGreaterThan(0);
      expect(t.selfMarkers).toEqual(['me', 'you', 'myself']);
    }
  });

  it('where to find the app is NOT here: title and process rules are override-only, the target table decides', () => {
    // Was a copied windowTitleRegex + a `processName: 'zoom.us'` default; both
    // now come from lib/speakerDrivers/targets.js (isInCallTitle + processNames)
    // so the in-call test cannot drift from meetingCapture's again.
    for (const t of NATIVE_WIN) expect(t.windowTitleRegex).toBeNull();
    for (const t of NATIVE_MAC) {
      expect(t.windowTitleRegex).toBeNull();
      expect(t.processNames).toBeNull();
      expect(t).not.toHaveProperty('processName');
    }
  });

  it('the browser target walks a bigger, deeper, but still bounded tree', () => {
    const b = DEFAULT_MARKERS.meet.win;
    expect([b.maxNodes, b.maxDepth, b.budgetMs]).toEqual([2500, 20, 700]);
    for (const a of ['zoom', 'teams', 'slack']) {
      const t = DEFAULT_MARKERS[a].win;
      expect([t.maxNodes, t.maxDepth, t.budgetMs], a).toEqual([1500, 12, 600]);
    }
    expect(b.budgetMs).toBeLessThan(b.intervalMs);   // a walk fits inside one watch tick
    // On the Mac every element is a round trip to the browser, walked on the
    // reader's own thread: more time, more depth below the page.
    const m = DEFAULT_MARKERS.meet.mac;
    expect([m.maxNodes, m.maxDepth, m.budgetMs]).toEqual([3000, 28, 1500]);
    for (const a of ['zoom', 'teams', 'slack']) {
      const t = DEFAULT_MARKERS[a].mac;
      expect([t.maxNodes, t.maxDepth, t.budgetMs], a).toEqual([1500, 14, 700]);
    }
  });

  it('the two native shapes are built once and cloned per app (a per-app override never bleeds across apps)', () => {
    expect(DEFAULT_MARKERS.zoom.win).not.toBe(DEFAULT_MARKERS.teams.win);
    expect(DEFAULT_MARKERS.zoom.win.participantControlTypes).not.toBe(DEFAULT_MARKERS.teams.win.participantControlTypes);
    expect(markers.nativeWinDefaults({ maxNodes: 9 }).maxNodes).toBe(9);
    expect(markers.nativeMacDefaults().participantRoles).toEqual(['AXRow', 'AXCell']);
  });

  it('every *Regex key is null or a source that compiles in JavaScript (the C# helper receives the same string)', () => {
    const keys = [];
    const walk = (o) => { for (const [k, v] of Object.entries(o)) { if (v && typeof v === 'object' && !Array.isArray(v)) walk(v); else if (/Regex$/.test(k)) keys.push([k, v]); } };
    walk(DEFAULT_MARKERS);
    expect(keys.length).toBeGreaterThan(0);
    for (const [k, v] of keys) {
      if (v === null) continue;
      expect(typeof v, k).toBe('string');
      expect(() => new RegExp(v, 'i'), k).not.toThrow();
    }
  });
});

describe('loadMarkers', () => {
  it('returns a deep copy of the defaults when there is no directory or no file', () => {
    const a = loadMarkers();
    expect(a).toEqual(DEFAULT_MARKERS);
    a.zoom.win.speakingClasses.push('mutated');
    expect(DEFAULT_MARKERS.zoom.win.speakingClasses).toEqual([]);
    expect(loadMarkers({ userDataDir: tmpDir() })).toEqual(DEFAULT_MARKERS);
    expect(loadMarkers({ userDataDir: 42 })).toEqual(DEFAULT_MARKERS);
  });

  it('deep-merges the override file per app/platform: objects merge, arrays and scalars replace, null clears', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, MARKERS_FILENAME), JSON.stringify({
      zoom: { win: { speakingClasses: ['kssMZb'], speakingNameRegex: '^(.+?) is speaking$', participantControlTypes: null, extra: 'kept' } },
      meet: { mac: { speakingClasses: ['lit'], selfMarkers: ['you', 'moi'] } },
      teams: { win: { speakingClasses: ['tm-active'], windowTitleRegex: 'besprechung' }, mac: { processNames: ['MSTeams'] } },
      slack: { win: { future: true } },
      webex: { win: { anything: 1 } },
    }));
    const m = loadMarkers({ userDataDir: dir });
    expect(m.zoom.win.speakingClasses).toEqual(['kssMZb']);
    expect(m.zoom.win.speakingNameRegex).toBe('^(.+?) is speaking$');
    expect(m.zoom.win.participantControlTypes).toBeNull();
    expect(m.zoom.win.extra).toBe('kept');
    // untouched siblings keep their defaults
    expect(m.zoom.win.windowTitleRegex).toBe(DEFAULT_MARKERS.zoom.win.windowTitleRegex);
    expect(m.zoom.win.maxNodes).toBe(DEFAULT_MARKERS.zoom.win.maxNodes);
    expect(m.zoom.mac).toEqual(DEFAULT_MARKERS.zoom.mac);
    expect(m.meet.mac.speakingClasses).toEqual(['lit']);
    expect(m.meet.mac.selfMarkers).toEqual(['you', 'moi']);
    expect(m.meet.mac.participantNameRegex).toBe(DEFAULT_MARKERS.meet.mac.participantNameRegex);
    expect(m.meet.win).toEqual(DEFAULT_MARKERS.meet.win);
    // a per-app override lands on that app only, on top of its defaults
    expect(m.teams.win.speakingClasses).toEqual(['tm-active']);
    expect(m.teams.win.windowTitleRegex).toBe('besprechung');
    expect(m.teams.win.maxNodes).toBe(DEFAULT_MARKERS.teams.win.maxNodes);
    expect(m.teams.mac.processNames).toEqual(['MSTeams']);
    expect(m.slack.win.future).toBe(true);
    expect(m.slack.win.participantControlTypes).toEqual(['ListItem']);
    expect(m.slack.mac).toEqual(DEFAULT_MARKERS.slack.mac);
    // an app this build does not know is kept, harmlessly
    expect(m.webex).toEqual({ win: { anything: 1 } });
    // the defaults themselves are never mutated by a merge
    expect(DEFAULT_MARKERS.zoom.win.speakingClasses).toEqual([]);
    expect(DEFAULT_MARKERS.teams.win.speakingClasses).toEqual([]);
  });

  it('logs a malformed file ONCE and falls back to the defaults', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, MARKERS_FILENAME), '{ not json');
    expect(loadMarkers({ userDataDir: dir })).toEqual(DEFAULT_MARKERS);
    expect(loadMarkers({ userDataDir: dir })).toEqual(DEFAULT_MARKERS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/malformed/);
  });

  it('ignores a file whose top level is not an object', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, MARKERS_FILENAME), '[1,2,3]');
    expect(loadMarkers({ userDataDir: dir })).toEqual(DEFAULT_MARKERS);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('deepMerge', () => {
  it('never returns the base or override objects themselves', () => {
    const base = { a: { b: [1] } };
    const over = { a: { c: { d: 1 } } };
    const out = deepMerge(base, over);
    expect(out).toEqual({ a: { b: [1], c: { d: 1 } } });
    expect(out.a).not.toBe(base.a);
    expect(out.a.c).not.toBe(over.a.c);
    out.a.b.push(2);
    expect(base.a.b).toEqual([1]);
  });
  it('a non-object override is a no-op', () => {
    expect(deepMerge({ a: 1 }, null)).toEqual({ a: 1 });
    expect(deepMerge({ a: 1 }, [1])).toEqual({ a: 1 });
  });
});
