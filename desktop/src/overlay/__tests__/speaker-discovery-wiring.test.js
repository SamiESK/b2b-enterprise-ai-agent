import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

/**
 * DISCOVERY IS FED BY THE POLLER, JUDGED BY THE RECORDER, APPLIED BY THE
 * POLLER, AND THE SCREEN REPAIRS THE CLUSTERS BEFORE THE COUNT.
 *
 * The pure modules have their own tests. Pinned here: the hand-offs between
 * them, on both engines, and that a verdict reaches the driver, the log and
 * the marker file.
 */

describe('the poller', () => {
  const src = read('lib/speakerPoller.js');
  it('feeds tiles to the discovery and applies a verdict: driver, marker file, receipt', () => {
    expect(src).toContain("discovery.add({ tMs: sample.tMs, wallMs, tiles: raw.tiles })");
    expect(src).toContain("d.setSpeakingClasses([res.token])");
    expect(src).toContain("saveMarkerOverride({ userDataDir, key, platform: plat, patch: {");
    expect(src).toContain('speaking indicator discovered: class');
  });
});

describe('the drivers', () => {
  it('every driver takes a speaking class mid-meeting, and the wrapper passes it (and tiles) through', () => {
    for (const rel of ['lib/speakerDrivers/nativeMac.js', 'lib/speakerDrivers/nativeWin.js']) {
      expect(read(rel), rel).toContain('setSpeakingClasses(list) {');
    }
    const idx = read('lib/speakerDrivers/index.js');
    expect(idx).toContain('if (Array.isArray(s.tiles)) {');
    expect(idx).toContain('target: raw.target || null,');   // the poller reads target.markersKey to persist the class
    expect(idx).toMatch(/setSpeakingClasses\(list\) \{[\s\S]*if \(ok\) proven = true;/);
  });

  it('the Windows driver dumps the IA2 tree for tiles only while no class is configured, and stops after 8 minutes', () => {
    const win = read('lib/speakerDrivers/nativeWin.js');
    expect(win).toContain('const DISCOVERY_MAX_MS = 8 * 60 * 1000;');
    expect(win).toContain("if (t - createdAt >= DISCOVERY_MAX_MS || t - lastDumpAt < DISCOVERY_DUMP_MS) return;");
    expect(win).toContain("parse.sampleFromUiaNodes(ia2.nodes, cfg);");   // the IA2 tree alone — its parent indices are its own
    // The dump never blocks poll(): it runs in the background and its tiles ride on the next sample.
    const poll = win.slice(win.indexOf('async poll() {'), win.indexOf('async dump() {'));
    expect(poll).toContain('kickDiscovery(hwnd);');
    expect(poll).not.toContain('await runLines');
    expect(poll).toContain('return reading(withTiles(last.sample));');
  });

  it('the wrapper really passes tiles and the class through', async () => {
    const { _internal: { wrap } } = require_(path.join(DESKTOP, 'lib', 'speakerDrivers', 'index.js'));
    let classes = null;
    const raw = {
      async poll() { return { participants: [{ name: 'A' }], speaking: classes ? [] : null, muted: [], tiles: [{ name: 'A', classes: ['x', 7], junk: 1 }, { classes: ['y'] }] }; },
      async dump() { return null; }, async close() {},
      setSpeakingClasses(l) { classes = l; return true; },
    };
    const d = wrap(raw, 'zoom_mac');
    const before = await d.poll();
    expect(before.tiles).toEqual([{ name: 'A', self: false, classes: ['x'] }]);
    expect(before.speaking).toBeNull();
    expect(d.setSpeakingClasses(['kssMZb'])).toBe(true);
    expect(classes).toEqual(['kssMZb']);
    const after = await d.poll();
    expect(after.speaking).toEqual([]);   // proven: an empty match is silence now
  });
});

describe('the recorders', () => {
  const lms = read('lib/localMeetingStream.js');
  const ms = read('lib/meetingStream.js');

  it('judge the discovery on a timer and once more at stop, and relabel the log on a verdict', () => {
    for (const [src, tag] of [[lms, 'localMeeting'], [ms, 'meetingRecorder']]) {
      expect(src, tag).toContain('_discoveryTick()');
      expect(src, tag).toContain('setInterval(() => { try { this._discoveryTick(); }');
      // The timer is armed only for a recording that actually started (after
      // `this._recording = true`), so a failed start leaks nothing.
      expect(src.indexOf('setInterval(() => { try { this._discoveryTick(); }'), tag).toBeGreaterThan(src.indexOf('this._recording = true;'));
      expect(src, tag).toContain("this._observations.relabelSpeaking((s) => d.speakingAt(s.tMs, res.token))");
      expect(src, tag).toContain('d.found(res);');
    }
    // at stop, before the far end is diarized / bounded
    expect(lms.indexOf('try { this._discoveryTick(); }')).toBeLessThan(lms.indexOf('const diar = await this._diarizeFromDump(segments);'));
    expect(ms.indexOf('try { this._discoveryTick(); }')).toBeLessThan(ms.indexOf('_boundCloudSpeakers(_dedupeSegments('));
  });

  it('the on-device engine says so, once, when the window shows nobody speaking over real voice', () => {
    expect(lms).toContain('const DISCOVERY_HEALTH_SEC = 90;');
    expect(lms).toContain('d.markUnavailable(describeDiscovery(d));');
    expect(lms).toContain("speakerDiscovery: this._discovery ? { found: this._discovery.result || null, unavailable:");
  });

  it('the screen repairs the regions before the bounds, on the PCM clock', () => {
    const fn = lms.slice(lms.indexOf('_boundRegions(regions, { live = false } = {}) {'), lms.indexOf('/** The LIVE relabel payload'));
    expect(fn.indexOf('repairByScreen(regions, ivs)')).toBeLessThan(fn.indexOf('boundSpeakers(regions, {'));
    expect(fn).toContain('startSec: iv.startSec - off, endSec: iv.endSec - off');
  });
});

describe('the marker file', () => {
  it('a discovered class round-trips through saveMarkerOverride → loadMarkers, keeping other overrides', () => {
    const { saveMarkerOverride, loadMarkers } = require_(path.join(DESKTOP, 'lib', 'speakerMarkers.js'));
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-markers-'));
    try {
      expect(saveMarkerOverride({ userDataDir: dir, key: 'teams', platform: 'mac', patch: { processNames: ['MSTeams'] } })).toBeTruthy();
      const file = saveMarkerOverride({ userDataDir: dir, key: 'zoom', platform: 'mac', patch: { speakingClasses: ['kssMZb'], discovered: { at: 'now', corr: 0.93 } } });
      expect(existsSync(file)).toBe(true);
      const m = loadMarkers({ userDataDir: dir });
      expect(m.zoom.mac.speakingClasses).toEqual(['kssMZb']);
      expect(m.zoom.mac.discovered.corr).toBe(0.93);
      expect(m.teams.mac.processNames).toEqual(['MSTeams']);
      expect(m.zoom.win.speakingClasses).toEqual([]);              // untouched
      expect(saveMarkerOverride({ userDataDir: null, key: 'zoom', platform: 'mac', patch: {} })).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the meeting start', () => {
  it('creates one discovery and hands it to both the recorder and the poller', () => {
    const ipc = read('ipc/meeting.js');
    expect(ipc).toContain('const discovery = createDiscovery();');
    expect(ipc).toMatch(/_recorder\.start\(\{[^\n]*speakerDiscovery: discovery/);
    expect(ipc).toMatch(/createSpeakerPoller\(\{[^\n]*discovery: ctx\.discovery, selfNames: _accountNames\(\), onEyes: _sendEyes \}\)/);
    expect(ipc).toMatch(/_startSpeakerEyes\(appContext, \{ startedAtMs: _recorder\.startedAt\.getTime\(\), obsLog, discovery \}\);/);
  });
});
