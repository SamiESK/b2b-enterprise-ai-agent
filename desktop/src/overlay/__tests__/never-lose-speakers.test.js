import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const { LocalMeetingStream } = req(path.join(D, 'lib/localMeetingStream.js'));
const { nameFromObservations, othersFromSoleRemote } = req(path.join(D, 'lib/speakerNaming.js'));
const { createObservationLog } = req(path.join(D, 'lib/speakerObservations.js'));

/**
 * NEVER LOSE THE SPEAKERS (Phase 2 of the long-meeting work, ADR 0009).
 *
 * A 38-minute, five-person meeting: the speaker pass after End ran into its
 * 23-minute limit and was killed, and every line from the far end was saved as
 * "Others", although a live pass 25 minutes in had already told those voices
 * apart. Three rules now:
 *
 *   1. A final pass that comes back empty falls back to the last live pass,
 *      for the lines inside the audio that pass read. Never past it.
 *   2. In a 1:1 call, "others" lines get the one other person's name.
 *   3. A step after End that throws is skipped, and the meeting goes on with
 *      what the step before it had, instead of the whole meeting being lost.
 */

afterEach(() => { vi.restoreAllMocks(); });

const T0 = 1_760_000_000_000;

// The sidecar, faked: QM_FAKE_MODE picks what the final pass does.
const FAKE = `
const fs = require('fs'); let b = '';
process.stdin.on('data', (d) => { b += d; });
process.stdin.on('end', () => {
  const q = JSON.parse(b); const mode = process.env.QM_FAKE_MODE || 'two';
  if (mode === 'crash') process.exit(3);
  if (mode === 'empty') { process.stdout.write(JSON.stringify({ type: 'regions', regions: [], speakers: 0 }) + '\\n'); return; }
  const sec = fs.statSync(q.pcmPath).size / 32000; const regions = [];
  for (let t = 0, i = 0; t < sec; t += 10, i++) regions.push({ start: t, end: Math.min(sec, t + 10), speaker: i % 2 });
  process.stdout.write(JSON.stringify({ type: 'regions', regions, speakers: 2, founderSec: 1.5, centroids: [[1, 0, 0, 0], [0, 1, 0, 0]] }) + '\\n');
});`;

function sandbox(mode) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-never-lose-'));
  const models = path.join(dir, 'models');
  mkdirSync(models);
  writeFileSync(path.join(models, 'sherpa-pyannote-segmentation-3-0.onnx'), 'x');
  writeFileSync(path.join(models, 'nemo_en_titanet_small.onnx'), 'x');
  writeFileSync(path.join(dir, 'fake.js'), FAKE);
  const keys = ['QM_MODEL_DIR', 'QM_DIARIZE_SCRIPT', 'QM_NODE_BIN', 'QM_FAKE_MODE'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { QM_MODEL_DIR: models, QM_DIARIZE_SCRIPT: path.join(dir, 'fake.js'), QM_NODE_BIN: process.execPath, QM_FAKE_MODE: mode });
  const pcm = (sec) => { const p = path.join(dir, 'far.pcm'); writeFileSync(p, Buffer.alloc(Math.round(sec * 32000))); return p; };
  const done = () => {
    for (const [k, v] of Object.entries(saved)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, pcm, done };
}

// A recorder at the moment End is pressed, set up the way replay() sets one up.
function atEnd({ segments, pcmPath, liveAnswer = null, observations = null }) {
  const m = new LocalMeetingStream();
  m.startedAt = new Date(T0);
  m._recording = true;
  m._procs = [];
  m._diarize = true;
  m._segments = segments.map((s) => ({ ...s }));
  m._pcmPath = pcmPath;
  m._pcmRate = 16000;
  m._engine = 'mac-native';
  m._helperEpochWallMs = T0;
  m._pcmStartOffset = 0;
  m._observations = observations;
  m._liveAnswer = liveAnswer;
  return m;
}

const quiet = () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
};
const said = (method) => console[method].mock.calls.map((c) => c.join(' ')).join('\n');
const who = (res) => Object.fromEntries(res.segments.map((s) => [s.text, s.speaker]));

const MEETING = [
  { speaker: 'others', text: 'alpha', start: 2, end: 8 },
  { speaker: 'Me', text: 'mine', start: 20, end: 22 },
  { speaker: 'others', text: 'bravo', start: 35, end: 40 },
  { speaker: 'others', text: 'charlie', start: 50, end: 56 },
  { speaker: 'others', text: 'delta', start: 59.5, end: 62 },  // runs past the live pass's minute
  { speaker: 'others', text: 'echo', start: 70, end: 78 },     // after it
];
// What the last live pass found: two voices in the first minute of audio.
const LIVE = () => ({
  raw: [{ start: 0, end: 30, speaker: 0 }, { start: 30, end: 60, speaker: 1 }],
  coveredSec: 60,
  centroids: [[0, 0, 1, 0], [0, 0, 0, 1]],
});

describe('a final pass that comes back empty falls back to the last live pass', () => {
  for (const mode of ['empty', 'crash']) {
    it(`(${mode}) the lines inside the audio it read get its voices; the lines after it stay "others"`, async () => {
      const box = sandbox(mode);
      quiet();
      try {
        const m = atEnd({ segments: MEETING, pcmPath: box.pcm(80), liveAnswer: LIVE() });
        const res = await m.stop();
        expect(who(res)).toEqual({ alpha: 'Speaker 1', mine: 'Me', bravo: 'Speaker 2', charlie: 'Speaker 2', delta: 'others', echo: 'others' });
        expect(res.stats.diarization).toMatchObject({ speakers: 2, regions: 2, source: 'live', coveredSec: 60, uncovered: 2 });
        expect(said('log')).toMatch(/diarization → 2 far-end speaker\(s\) from 2 regions, 3→3 far-end segments in \d+ms — the final pass returned nothing, so from the last live pass, which read the first 1\.0 min; 2 far-end line\(s\) after that stay "others"/);
        // The final pass is still on record, as the failure it was.
        expect(res.stats.diarizationRuns.final).toMatchObject({ kind: 'final' });
        expect(res.stats.diarizationRuns.final.regions || 0).toBe(0);
      } finally { box.done(); }
    }, 30000);
  }

  it('its voiceprints are the live pass\'s own, so voice profiles still work', async () => {
    const box = sandbox('empty');
    quiet();
    try {
      const m = atEnd({ segments: MEETING, pcmPath: box.pcm(80), liveAnswer: LIVE() });
      await m.stop();
      expect(m.lastVoiceprints['Speaker 1'].centroid).toEqual([0, 0, 1, 0]);
      expect(m.lastVoiceprints['Speaker 2'].centroid).toEqual([0, 0, 0, 1]);
    } finally { box.done(); }
  }, 30000);

  it('also when the audio file is gone at End', async () => {
    const box = sandbox('two');
    quiet();
    try {
      const m = atEnd({ segments: MEETING, pcmPath: path.join(box.dir, 'missing.pcm'), liveAnswer: LIVE() });
      const res = await m.stop();
      expect(who(res).alpha).toBe('Speaker 1');
      expect(res.stats.diarization.source).toBe('live');
      expect(res.stats.diarizationRuns.final).toBe(null);   // no final pass was attempted
    } finally { box.done(); }
  }, 30000);

  it('without a live answer it is what it was: every far-end line stays "others"', async () => {
    const box = sandbox('empty');
    quiet();
    try {
      const res = await atEnd({ segments: MEETING, pcmPath: box.pcm(80) }).stop();
      expect(new Set(res.segments.filter((s) => s.speaker !== 'Me').map((s) => s.speaker))).toEqual(new Set(['others']));
      expect(res.stats.diarization).toBe(null);
      expect(said('warn')).toMatch(/diarization produced no regions — keeping "others"/);
    } finally { box.done(); }
  }, 30000);

  it('a final pass that works is the answer, and the live one is not consulted', async () => {
    const box = sandbox('two');
    quiet();
    try {
      const live = { raw: [{ start: 0, end: 80, speaker: 0 }], coveredSec: 80, centroids: [[0, 0, 1, 0]] };
      const res = await atEnd({ segments: MEETING, pcmPath: box.pcm(80), liveAnswer: live }).stop();
      // the final pass's 10-second turns, not the live pass's one voice
      expect(who(res)).toEqual({ alpha: 'Speaker 1', mine: 'Me', bravo: 'Speaker 2', charlie: 'Speaker 2', delta: 'Speaker 1', echo: 'Speaker 2' });
      expect(res.stats.diarization.source).toBeUndefined();
      expect(said('log')).not.toMatch(/from the last live pass/);
    } finally { box.done(); }
  }, 30000);

  it('a live answer that covers no line is not used', async () => {
    const box = sandbox('empty');
    quiet();
    try {
      const live = { raw: [{ start: 0, end: 1, speaker: 0 }], coveredSec: 1, centroids: [[0, 0, 1, 0]] };
      const res = await atEnd({ segments: MEETING, pcmPath: box.pcm(80), liveAnswer: live }).stop();
      expect(res.stats.diarization).toBe(null);
      expect(said('warn')).toMatch(/no far-end line ended inside the last live pass's 0\.0 min — keeping "others"/);
    } finally { box.done(); }
  }, 30000);
});

describe('the live tick keeps its answer for End', () => {
  it('the raw regions, the audio they cover, and the centroids their ids index', async () => {
    const box = sandbox('two');
    quiet();
    try {
      const m = atEnd({ segments: MEETING, pcmPath: box.pcm(30) });
      m._onRelabel = () => {};
      m._diarModels = { segModel: 'x', embModel: 'y' };
      await m._liveDiarTick();
      m._recording = false;
      clearTimeout(m._liveDiarTimer);
      expect(m._liveAnswer.coveredSec).toBe(30);
      expect(m._liveAnswer.raw).toEqual([{ start: 0, end: 10, speaker: 0 }, { start: 10, end: 20, speaker: 1 }, { start: 20, end: 30, speaker: 0 }]);
      expect(m._liveAnswer.centroids).toEqual([[1, 0, 0, 0], [0, 1, 0, 0]]);
    } finally { box.done(); }
  }, 30000);

  it('is cleared with every new meeting', () => {
    const lms = read('lib/localMeetingStream.js');
    const start = lms.slice(lms.indexOf('async start(opts = {}) {'), lms.indexOf('async _startWhisperChannels() {'));
    expect(start).toContain('this._liveAnswer = null; this._stepFailures = [];');
  });
});

describe('a 1:1 call names its "others" lines from the participant list', () => {
  const log = (people) => ({ size: 5, samples: () => [{ tMs: 0, participants: [] }], participants: () => people });
  const you = { name: 'You', self: true };
  const dana = { name: 'Dana Ruiz' };

  it('every far-end line "others" (no voices found) → that person', () => {
    const segs = [{ speaker: 'Me', start: 0, end: 2, text: 'hi' }, { speaker: 'others', start: 3, end: 6, text: 'hello' }, { speaker: 'others', start: 7, end: 9, text: 'how are you' }];
    const r = nameFromObservations(segs, log([you, dana]), { intervals: [] });
    expect(r.segments.map((s) => s.speaker)).toEqual(['Me', 'Dana Ruiz', 'Dana Ruiz']);
    expect(r.othersName).toBe('Dana Ruiz');
    expect(r.names).toEqual({});   // label → name only; "others" is not a label
    expect(r.receipt).toMatch(/: "others" \(2 lines\)→"Dana Ruiz" \(the only other participant listed\)$/);
  });

  it('beside the one voice the rule already named → the same person', () => {
    const segs = [{ speaker: 'Speaker 1', start: 3, end: 6, text: 'a' }, { speaker: 'others', start: 70, end: 75, text: 'b' }];
    const r = nameFromObservations(segs, log([you, dana]), { intervals: [] });
    expect(r.segments.map((s) => s.speaker)).toEqual(['Dana Ruiz', 'Dana Ruiz']);
    expect(r.receipt).toBe('speaker names from the meeting UI (5 sample(s)): Speaker 1→"Dana Ruiz" (the only other participant listed); "others" (1 line)→"Dana Ruiz" (the only other participant listed)');
  });

  it('beside a voice the screen named that person → the same person', () => {
    const segs = [{ speaker: 'Speaker 1', start: 0, end: 10, text: 'a' }, { speaker: 'others', start: 70, end: 75, text: 'b' }];
    const r = nameFromObservations(segs, log([you, dana]), { intervals: [{ startSec: 0, endSec: 10, name: 'Dana Ruiz' }] });
    expect(r.segments.map((s) => s.speaker)).toEqual(['Dana Ruiz', 'Dana Ruiz']);
  });

  it('no guess beside a voice nobody named, beside another name, or with two people listed', () => {
    const anon = [{ speaker: 'Speaker 1', start: 0, end: 5, text: 'a' }, { speaker: 'Speaker 2', start: 6, end: 9, text: 'b' }, { speaker: 'others', start: 70, end: 75, text: 'c' }];
    expect(othersFromSoleRemote(anon, {}, log([you, dana]))).toBe(null);
    const other = [{ speaker: 'Lee Park', start: 0, end: 5, text: 'a' }, { speaker: 'others', start: 70, end: 75, text: 'c' }];
    expect(othersFromSoleRemote(other, {}, log([you, dana]))).toBe(null);
    const segs = [{ speaker: 'others', start: 70, end: 75, text: 'c' }];
    expect(othersFromSoleRemote(segs, {}, log([you, dana, { name: 'Lee Park' }]))).toBe(null);
    expect(othersFromSoleRemote(segs, {}, log([you]))).toBe(null);
    expect(othersFromSoleRemote([{ speaker: 'Speaker 1', start: 0, end: 5, text: 'a' }], {}, log([you, dana]))).toBe(null);   // nothing to name
  });

  it('end to end: a killed final pass in a 1:1 call is all one name, the live minute and after it', async () => {
    const box = sandbox('crash');
    quiet();
    try {
      const obs = createObservationLog();
      obs.add({ tMs: 0, participants: [{ name: 'You', self: true }, { name: 'Dana Ruiz' }], speaking: [] });
      const one = { raw: [{ start: 0, end: 60, speaker: 0 }], coveredSec: 60, centroids: [[0, 0, 1, 0]] };   // a 1:1 call's one voice
      const res = await atEnd({ segments: MEETING, pcmPath: box.pcm(80), liveAnswer: one, observations: obs }).stop();
      expect(who(res)).toEqual({ alpha: 'Dana Ruiz', mine: 'Me', bravo: 'Dana Ruiz', charlie: 'Dana Ruiz', delta: 'Dana Ruiz', echo: 'Dana Ruiz' });
    } finally { box.done(); }
  }, 30000);
});

describe('a step after End that throws is skipped, and the meeting is kept', () => {
  const plain = () => {
    const m = atEnd({ segments: MEETING, pcmPath: null });
    m._diarize = false;
    return m;
  };

  it('the naming throws: the transcript goes on without it, and says so once', async () => {
    quiet();
    const m = plain();
    m._nameSpeakersFromObservations = () => { throw new Error('vote broke'); };
    const res = await m.stop();
    expect(res.segments.map((s) => s.text)).toEqual(['alpha', 'mine', 'bravo', 'charlie', 'delta', 'echo']);
    expect(res.stats.stepFailures).toEqual([{ step: 'screen naming', error: 'vote broke', count: 1 }]);
    expect(said('warn')).toContain('[localMeeting] screen naming failed — kept what the step before it had: vote broke');
    // the steps after it still ran: the audit gave every line its confidence
    expect(res.segments.every((s) => Number.isFinite(s.confidence))).toBe(true);
  });

  it('the voice profiles throw (a store that will not read): the names the screen gave stay', async () => {
    quiet();
    const m = plain();
    m._applyVoiceProfiles = () => { throw new Error('profiles unreadable'); };
    const res = await m.stop();
    expect(res.stats.stepFailures).toEqual([{ step: 'voice profiles', error: 'profiles unreadable', count: 1 }]);
    expect(res.stats.voiceProfiles).toEqual({ matched: {}, learned: [], conflicts: [], known: 0 });
  });

  it('nothing failed → no failures on record', async () => {
    quiet();
    const res = await plain().stop();
    expect(res.stats.stepFailures).toBe(null);
  });

  it('the same failure twice is counted, and said once', () => {
    quiet();
    const m = new LocalMeetingStream();
    const boom = () => { throw new Error('same'); };
    expect(m._step('merge', boom, 'kept')).toBe('kept');
    expect(m._step('merge', boom, 'kept')).toBe('kept');
    expect(m._stepFailures).toEqual([{ step: 'merge', error: 'same', count: 2 }]);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('the screen repair or the bounds throwing leaves the regions as they came in', () => {
    quiet();
    const m = new LocalMeetingStream();
    m._observations = { size: 3, samples: () => [], participants: () => { throw new Error('roster unreadable'); } };
    m._observationIntervals = () => { throw new Error('clock unreadable'); };
    const out = m._boundRegions([{ start: 0, end: 5, speaker: 0 }, { start: 5, end: 9, speaker: 1 }]);
    expect(out.map((r) => [r.start, r.end, r.speaker])).toEqual([[0, 5, 0], [5, 9, 1]]);
    expect(m._stepFailures.map((f) => f.step)).toEqual(['screen repair', 'speaker bounds']);
  });

  it('every step after End goes through the guard', () => {
    const lms = read('lib/localMeetingStream.js');
    const stop = lms.slice(lms.indexOf('async stop() {'), lms.indexOf('_segSecFromWall(wallMs) {'));
    for (const step of ['echo dedupe', 'mic founder rule', 'screen naming', 'voice profiles', 'transcript audit', 'merge', 'clock receipt']) {
      expect(stop, step).toContain(`this._step('${step}', `);
    }
    expect(stop).toContain('stepFailures: this._stepFailures.length ? this._stepFailures.map((f) => ({ ...f })) : null,');
  });
});
