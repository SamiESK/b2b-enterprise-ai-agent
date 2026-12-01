import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');
const stripComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');

/**
 * WHERE THE OBSERVATIONS ENTER AND WHERE THE NAMES COME OUT (ADR 0012).
 *
 * The behaviour lives in pure modules with their own tests (speakerObservations,
 * speakerNaming, speakerPoller). What those cannot see is the wiring through
 * the two recorders and the IPC layer, which need a live engine to run. These
 * pins hold the ORDER that matters:
 *   · the poller is stopped before the recorder at every stop site, so its last
 *     sample is voted and its driver dies with the meeting;
 *   · at stop, names go on after the mic-founder rule and before the fragments
 *     merge (the merge keys off the final labels);
 *   · live and stop take their intervals from the one anchored path;
 *   · the anchors are re-stamped where the capture clock is known.
 */

const LMS = read('lib', 'localMeetingStream.js');
const MS = read('lib', 'meetingStream.js');
const IPC = read('ipc', 'meeting.js');

// The recorders' naming methods need no engine: they read instance fields the
// engine would have set. So the anchored path is run for REAL on instances
// here, on top of the source pins below.
describe('the anchored path, run on real recorder instances', () => {
  const { LocalMeetingStream } = require_(path.join(DESKTOP, 'lib', 'localMeetingStream.js'));
  const { MeetingRecorder } = require_(path.join(DESKTOP, 'lib', 'meetingStream.js'));
  const { createObservationLog } = require_(path.join(DESKTOP, 'lib', 'speakerObservations.js'));
  const T0 = 1_700_000_000_000;
  const P = [{ name: 'Sami', self: true }, { name: 'Alice' }, { name: 'Bob' }];
  // Alice shown 0–10 s and Bob 20–22 s on the WALL clock.
  const build = () => {
    const log = createObservationLog();
    for (let t = 0; t <= 24; t++) {
      log.add({ tMs: t * 1000, wallMs: T0 + t * 1000, participants: P, speaking: t < 10 ? ['Alice'] : (t >= 20 && t < 22) ? ['Bob'] : [] });
    }
    return log;
  };

  it('whisper: the far-end tee anchor moves the observations onto the segment clock, at stop and live', () => {
    const lms = new LocalMeetingStream();
    lms._engine = 'whisper';
    lms._observations = build();
    expect(lms._anchorName()).toBe('none(tMs)');
    expect(lms._segSecFromWall(T0)).toBeNull();
    // At wall T0+10 s the tee had 8 s of audio: the far-end clock runs 2 s behind.
    lms._farClock = { wallMs: T0 + 10000, segSec: 8 };
    expect(lms._anchorName()).toBe('far-pcm');
    expect(lms._segSecFromWall(T0 + 10000)).toBe(8);
    expect(lms._segSecFromWall(T0)).toBe(-2);
    expect(lms._observationIntervals().slice(0, 2)).toEqual([
      { startSec: -2, endSec: 8, name: 'Alice', self: false },
      { startSec: 18, endSec: 20, name: 'Bob', self: false },
    ]);
    // Segments on the far-end clock: Alice's turn is -2–8 there, not 0–10.
    const segs = [
      { speaker: 'Speaker 1', text: 'a', start: -2, end: 8 },
      { speaker: 'Me', text: 'c', start: 10, end: 13 },
      { speaker: 'Speaker 2', text: 'b', start: 18, end: 19.1 },
    ];
    const r = lms._nameSpeakersFromObservations(segs);
    expect(r.names).toEqual({ 'Speaker 1': 'Alice' });
    expect(r.segments.map((s) => s.speaker)).toEqual(['Alice', 'Me', 'Speaker 2']);
    expect(r.receipt).toBe('speaker names from the meeting UI (25 sample(s), anchor=far-pcm): Speaker 1→"Alice" (10.0s/10.0s), Speaker 2→unnamed (1.1s under 2.0s)');
    // Without the anchor the same evidence misses: 8 s of overlap becomes 8.3 of a 10 s label… on a shifted window
    lms._farClock = null;
    expect(lms._nameSpeakersFromObservations([{ speaker: 'Speaker 1', text: 'a', start: -2, end: 8 }]).receipt).toMatch(/anchor=none\(tMs\)\): Speaker 1→"Alice" \(8\.3s\/8\.3s\)/);

    // LIVE: the same anchor names the relabel payload the renderer draws.
    lms._farClock = { wallMs: T0 + 10000, segSec: 8 };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const others = [{ speaker: 'others', text: 'hello there', start: -2, end: 8 }, { speaker: 'others', text: 'yes', start: 18, end: 19.1 }];
      const regions = [{ start: -2, end: 8, speaker: 0 }, { start: 18, end: 19.1, speaker: 1 }];
      const live = lms._labelFromRegions(others, regions);
      expect(live).toEqual({ labels: { '-2': 'Alice', '18': 'Speaker 2' }, splits: {}, speakers: 2, names: { 'Speaker 1': 'Alice' } });
      lms._labelFromRegions(others, regions);
      expect(logSpy.mock.calls.map((c) => c.join(' '))).toEqual(['[localMeeting] live speaker names: Speaker 1→"Alice"']);   // once per change, not per tick
      expect(others[0].speaker, 'stored segments are never touched live').toBe('others');
    } finally { logSpy.mockRestore(); }
  });

  it('whisper: a capture stall does not slide the observations taken BEFORE it', () => {
    // The anchor is kept as a history: the tee ran in step with the wall for
    // 10 s, then capture stalled for 5 s (audio stopped arriving), then ran on.
    // A sample from the healthy stretch must map through the anchor that was
    // true THEN — mapping it through the latest one would put it 5 s early.
    const lms = new LocalMeetingStream();
    lms._engine = 'whisper';
    lms._farClocks = [
      { wallMs: T0 + 5000, segSec: 5 },
      { wallMs: T0 + 10000, segSec: 10 },
      { wallMs: T0 + 20000, segSec: 15 },   // 5 s of wall passed with no audio
    ];
    lms._farClock = lms._farClocks[2];
    expect(lms._segSecFromWall(T0 + 7000)).toBe(7);     // through the T0+5s anchor
    expect(lms._segSecFromWall(T0 + 12000)).toBe(12);   // through the T0+10s anchor: still healthy then
    expect(lms._segSecFromWall(T0 + 22000)).toBe(17);   // after the stall: the latest anchor
    expect(lms._segSecFromWall(T0 + 1000)).toBe(1);     // older than the history: its first entry
    // The live anchor alone (no history yet) still answers.
    lms._farClocks = [];
    expect(lms._segSecFromWall(T0 + 22000)).toBe(17);
  });

  it('mac-native: the helper epoch is the anchor', () => {
    const lms = new LocalMeetingStream();
    lms._engine = 'mac-native';
    expect(lms._anchorName()).toBe('none(tMs)');
    lms._helperEpochWallMs = T0 + 1500;
    expect(lms._anchorName()).toBe('helper-epoch');
    expect(lms._segSecFromWall(T0 + 2500)).toBe(1);
    lms._farClock = { wallMs: T0, segSec: 99 };   // a stale whisper anchor is not consulted
    expect(lms._segSecFromWall(T0 + 2500)).toBe(1);
  });

  it('no poller ran: stop-time naming is a no-op with no receipt', () => {
    const lms = new LocalMeetingStream();
    const segs = [{ speaker: 'Speaker 1', text: 'a', start: 0, end: 10 }];
    expect(lms._nameSpeakersFromObservations(segs)).toEqual({ segments: segs, names: {}, evidence: {}, receipt: null });
    expect(lms._observationIntervals()).toEqual([]);
  });

  it('cloud: startedAt anchors the samples; Deepgram\'s "Speaker 0" is a candidate too', () => {
    const mr = new MeetingRecorder();
    mr.startedAt = new Date(T0 - 2000);   // the recorder started 2 s before the first sample
    mr._observations = build();
    const r = mr._nameSpeakersFromObservations([{ speaker: 'Speaker 0', text: 'x', start: 2, end: 12 }, { speaker: 'Me', text: 'y', start: 12, end: 14 }]);
    expect(r.names).toEqual({ 'Speaker 0': 'Alice' });
    expect(r.segments.map((s) => s.speaker)).toEqual(['Alice', 'Me']);
    expect(r.receipt).toBe('speaker names from the meeting UI (25 sample(s), anchor=wall-startedAt): Speaker 0→"Alice" (10.0s/10.0s)');
    const none = new MeetingRecorder();
    expect(none._nameSpeakersFromObservations([]).receipt).toBeNull();
  });
});

describe('localMeetingStream: observations in, names out', () => {
  it('stores the log handed in at start and resets it with the anchors', () => {
    expect(LMS).toMatch(/this\._observations = opts\.speakerObservations \|\| null;/);
    const ctor = LMS.slice(LMS.indexOf('constructor() {'), LMS.indexOf('get isRecording()'));
    expect(ctor).toMatch(/this\._observations = null;/);
    expect(ctor).toMatch(/this\._farClock = null;/);
    expect(ctor).toMatch(/this\._helperEpochWallMs = null;/);
    const start = LMS.slice(LMS.indexOf('async start(opts = {}) {'), LMS.indexOf('async _startWhisperChannels() {'));
    expect(start).toMatch(/this\._farClock = null;/);
    expect(start).toMatch(/this\._helperEpochWallMs = null;/);
  });

  it('whisper anchor: _feed re-stamps {wallMs, segSec} right after the far-end tee write', () => {
    const feed = LMS.slice(LMS.indexOf('_feed(speaker, chunk) {'), LMS.indexOf('setMicActivity() {'));
    const write = feed.indexOf('this._pcmWriteStream.write(chunk);');
    const count = feed.indexOf('this._pcmBytesWritten = (this._pcmBytesWritten || 0) + chunk.length;');
    const anchor = feed.indexOf('this._farClock = { wallMs: Date.now(), segSec: this._pcmBytesWritten / ((this._pcmRate || 16000) * 2) };');
    expect(write).toBeGreaterThan(-1);
    expect(count).toBeGreaterThan(write);
    expect(anchor, 'the anchor follows the byte count it reads').toBeGreaterThan(count);
    // inside the far-end branch, under the same try
    const branch = feed.slice(feed.indexOf("if (speaker === 'others' && this._pcmWriteStream) {"), anchor);
    expect(branch).not.toMatch(/catch/);
  });

  it('mac-native anchor: the helper epoch is taken at spawn; a fresh tee drops the whisper anchor', () => {
    const spawnAt = LMS.indexOf("const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });");
    const epochAt = LMS.indexOf('this._helperEpochWallMs = Date.now();');
    expect(spawnAt).toBeGreaterThan(-1);
    expect(epochAt).toBeGreaterThan(spawnAt);
    expect(epochAt - spawnAt).toBeLessThan(400);
    const tee = LMS.slice(LMS.indexOf('_openFarEndTee() {'), LMS.indexOf('_closeFarEndTee() {'));
    expect(tee).toMatch(/this\._pcmBytesWritten = 0;\s*this\._pcmStartOffset = 0;\s*this\._farClock = null;/);
  });

  it('_segSecFromWall picks the anchor by engine and answers null without one', () => {
    const fn = LMS.slice(LMS.indexOf('_segSecFromWall(wallMs) {'), LMS.indexOf('_anchorName() {'));
    expect(fn).toMatch(/if \(this\._engine === 'mac-native'\)/);
    expect(fn).toMatch(/\(wallMs - this\._helperEpochWallMs\) \/ 1000 : null/);
    expect(fn).toMatch(/c\.segSec \+ \(wallMs - c\.wallMs\) \/ 1000 : null/);
    expect(fn, '_pcmStartOffset is a file-clock quantity; the vote is against segments').not.toMatch(/_pcmStartOffset/);
    const anchor = LMS.slice(LMS.indexOf('_anchorName() {'), LMS.indexOf('_observationIntervals() {'));
    for (const name of ['helper-epoch', 'far-pcm', 'none(tMs)']) expect(anchor).toContain(`'${name}'`);
  });

  it('the live tick and stop() both take their intervals from _observationIntervals(), never the log\'s own clock', () => {
    const lfr = LMS.slice(LMS.indexOf('_labelFromRegions(others, regions) {'), LMS.indexOf('_startLiveDiarization() {'));
    expect(lfr).toMatch(/if \(this\._observations && this\._observations\.size > 0\)/);
    expect(lfr).toMatch(/names = withSoleRemoteName\(all, nameSpeakers\(all, this\._observationIntervals\(\)\)\.names, this\._observations\)\.names;/);
    expect(lfr).toMatch(/labels\[k\] = names\[labels\[k\]\] \|\| labels\[k\];/);
    expect(lfr).toMatch(/speaker: names\[p\.speaker\] \|\| p\.speaker/);
    expect(lfr).toMatch(/return \{ labels, splits, speakers, names \};/);
    const naming = LMS.slice(LMS.indexOf('_nameSpeakersFromObservations(segments) {'), LMS.indexOf('async _diarizeFromDump('));
    expect(naming).toMatch(/nameFromObservations\(segments, this\._observations, \{ intervals: this\._observationIntervals\(\), anchor: this\._anchorName\(\) \}\)/);
    const oi = LMS.slice(LMS.indexOf('_observationIntervals() {'), LMS.indexOf('_nameSpeakersFromObservations(segments) {'));
    expect(oi).toMatch(/observationIntervals\(this\._observations, \(wallMs\) => this\._segSecFromWall\(wallMs\)\)/);
    expect(LMS).not.toMatch(/this\._observations\.intervals\(\)/);
  });

  it('stop(): names go on AFTER the mic-founder rule and BEFORE the embeddings go and the fragments merge', () => {
    const stop = LMS.slice(LMS.indexOf('async stop() {'), LMS.indexOf('_segSecFromWall(wallMs) {'));
    const mic = stop.indexOf('unfoundedMic(segments, this._founderSec)');
    const named = stop.indexOf("const named = this._step('screen naming', () => this._nameSpeakersFromObservations(segments),");
    const applied = stop.indexOf('segments = named.segments;');
    const embeddings = stop.indexOf('delete s.embedding');
    const merge = stop.indexOf("segments = this._step('merge', () => _mergeFragments(segments), segments);");
    expect(mic).toBeGreaterThan(-1);
    expect(named).toBeGreaterThan(mic);
    expect(applied).toBeGreaterThan(named);
    expect(embeddings).toBeGreaterThan(applied);
    expect(merge).toBeGreaterThan(embeddings);
    expect(stop).toMatch(/if \(named\.receipt\) console\.log\(`\[localMeeting\] \$\{named\.receipt\}`\);/);
    expect(stop).toMatch(/speakerNames: named\.names,/);
    // An empty log reports as "no poller ran" (null), not as zero samples.
    expect(stop).toMatch(/observations: \(this\._observations && this\._observations\.size\) \? \{ samples: this\._observations\.size, anchor: this\._anchorName\(\) \} : null,/);
  });

  it('the payload the live tick sends is unchanged — the renderer draws the string it is given', () => {
    const tick = LMS.slice(LMS.indexOf('async _liveDiarTick('), LMS.indexOf('getStats()'));
    expect(tick).toMatch(/this\._onRelabel\(\{ labels, splits, speakers \}\)/);
    const renderer = read('src', 'shared', 'liveRelabel.js');
    expect(renderer).not.toMatch(/speakerObservations|nameSpeakers/);
  });
});

describe('meetingStream (cloud): the same naming in BOTH stop branches', () => {
  it('stores the log at start and resets it in the constructor', () => {
    expect(MS).toMatch(/this\._observations = opts\.speakerObservations \|\| null;/);
    const ctor = MS.slice(MS.indexOf('class MeetingRecorder {'), MS.indexOf('get isRecording() { return this._recording; }', MS.indexOf('class MeetingRecorder {')));
    expect(ctor).toMatch(/this\._observations = null;/);
  });

  it('single-stream and dual-stream both name before returning and report speakerNames', () => {
    const stop = MS.slice(MS.indexOf('Stop recording and return combined results'), MS.indexOf('_nameSpeakersFromObservations(segments) {'));
    const single = stop.slice(stop.indexOf('if (this.singleStream) {'), stop.indexOf('const [sysResult, micResult]'));
    const dual = stop.slice(stop.indexOf('const [sysResult, micResult]'));
    for (const [name, branch] of [['single', single], ['dual', dual]]) {
      expect(branch, name).toMatch(/const named = this\._nameSpeakersFromObservations\(allSegments\);/);
      expect(branch, name).toMatch(/if \(named\.receipt\) console\.log\(`\[meetingRecorder\] \$\{named\.receipt\}`\);/);
      // The transcript audit runs after the naming and is what is returned (audit.segments).
      expect(branch, name).toMatch(/const audit = this\._audit\(named\.segments\);/);
      expect(branch, name).toMatch(/segments: audit\.segments,/);
      expect(branch, name).toMatch(/speakerNames: named\.names/);
      expect(branch, name).not.toMatch(/segments: allSegments,/);
    }
  });

  it('anchors the samples on startedAt — the Deepgram timeline is wall-anchored', () => {
    const fn = MS.slice(MS.indexOf('_nameSpeakersFromObservations(segments) {'), MS.lastIndexOf('getStats() {'));
    expect(fn).toMatch(/observationIntervals\(this\._observations, \(wallMs\) => \(anchored \? \(wallMs - t0\) \/ 1000 : null\)\)/);
    expect(fn).toMatch(/anchor: anchored \? 'wall-startedAt' : 'none\(tMs\)'/);
    expect(fn).toMatch(/if \(!this\._observations\) return \{ segments, names: \{\}, evidence: \{\}, receipt: null \};/);
  });
});

describe('ipc/meeting.js: the poller lives exactly as long as the recording', () => {
  const CODE = stripComments(IPC);

  it('creates the log before the recorder starts, hands it in, and starts the poller only after ok', () => {
    const start = CODE.slice(CODE.indexOf("ipcMain.handle('meeting:start'"), CODE.indexOf("ipcMain.on('meeting:renderer-log'"));
    const logAt = start.indexOf('const obsLog = createObservationLog();');
    const startAt = start.indexOf('_recorder.start({');
    const okAt = start.indexOf('if (!ok) {');
    const pollerAt = start.indexOf('_startSpeakerEyes(appContext, { startedAtMs: _recorder.startedAt.getTime(), obsLog, discovery });');
    expect(logAt).toBeGreaterThan(-1);
    expect(startAt).toBeGreaterThan(logAt);
    expect(okAt).toBeGreaterThan(startAt);
    expect(pollerAt).toBeGreaterThan(okAt);
    expect(start).toMatch(/_recorder\.start\(\{[^\n]*speakerObservations: obsLog\b[^\n]*\}\)/);
    // One place makes a poller, for the app known at Record or found later.
    const make = CODE.slice(CODE.indexOf('function _startSpeakerPollerFor('), CODE.indexOf('function _startSpeakerEyes('));
    expect(make).toMatch(/_speakerPoller = createSpeakerPoller\(\{ app, startedAtMs: ctx\.startedAtMs, userDataDir: require\('electron'\)\.app\.getPath\('userData'\), log: ctx\.obsLog, discovery: ctx\.discovery, selfNames: _accountNames\(\), onEyes: _sendEyes \}\);/);
    expect(make).toMatch(/if \(!_speakerPoller\.start\(\)\) \{ _speakerPoller = null; return false; \}/);
    expect(make).toMatch(/\} catch \(e\) \{\s*_speakerPoller = null;/);
  });

  it('every recorder stop (await _stopRecorder()) is immediately preceded by await _stopSpeakerPoller()', () => {
    // Every stop goes through _stopRecorder(), the one helper that also keeps
    // what only the recorder object holds (its voiceprints for this session).
    const sites = [...CODE.matchAll(/await _stopRecorder\(\)/g)].map((m) => m.index);
    expect(sites, 'watcher auto-stop, _autoStopAndFinish, meeting:stop, abortRecording').toHaveLength(4);
    let prev = 0;
    for (const at of sites) {
      const before = CODE.slice(prev, at);
      const call = before.lastIndexOf('await _stopSpeakerPoller();');
      expect(call, `stop site at ${at} has no poller stop before it`).toBeGreaterThan(-1);
      expect(before.length - call, `poller stop is not right before the stop site at ${at}`).toBeLessThan(200);
      prev = at;
    }
  });

  it('_stopSpeakerPoller nulls the ref first, awaits stop(), and swallows errors', () => {
    const fn = CODE.slice(CODE.indexOf('async function _stopSpeakerPoller()'), CODE.indexOf('async function _autoStopAndFinish'));
    expect(fn).toMatch(/const poller = _speakerPoller;\s*_speakerPoller = null;\s*if \(!poller\) return;/);
    expect(fn).toMatch(/const s = await poller\.stop\(\);/);
    expect(fn).toMatch(/\} catch \(e\) \{/);
  });

  it('meeting_stopped carries named_speakers in both track calls', () => {
    const tracks = CODE.split('\n').filter((l) => l.includes("track('meeting_stopped'"));
    expect(tracks).toHaveLength(2);
    for (const t of tracks) expect(t).toMatch(/named_speakers: Object\.keys\(result\?\.stats\?\.speakerNames \|\| \{\}\)\.length/);
  });
});
