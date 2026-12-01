import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');
const { restampSamples, observationIntervals, nameFromObservations, describeEvidence, THRESHOLDS } =
  require_(path.join(DESKTOP, 'lib', 'speakerNaming.js'));
const { createObservationLog } = require_(path.join(DESKTOP, 'lib', 'speakerObservations.js'));

/**
 * ONE NAMING PASS FOR BOTH RECORDERS — AND ON THE RIGHT CLOCK.
 *
 * speakerNaming.js is what LocalMeetingStream and the cloud MeetingRecorder
 * both call at stop to put the observed names on their "Speaker N" labels. The
 * poller can only stamp samples on the wall clock; a recorder's segments are on
 * its own capture clock (whisper: audio consumed; mac-native: the helper's
 * process clock). restampSamples is the bridge; these tests pin that the
 * bridge is applied exactly when an anchor exists, that the vote sees the
 * user's own rows as such, and the receipt line a person reads afterwards.
 */

const T0 = 1_700_000_000_000;
const P = [{ name: 'Sami', self: true }, { name: 'Alice' }, { name: 'Bob' }];
const seg = (speaker, start, end) => ({ speaker, text: 'x', start, end, confidence: 0.9 });
const iv = (name, startSec, endSec, self = false) => ({ name, startSec, endSec, self });

describe('THRESHOLDS mirror the vote\'s own defaults (the receipt explains the same rule the vote applied)', () => {
  it('equal the nameSpeakers signature in speakerObservations.js', () => {
    const src = read('lib', 'speakerObservations.js');
    const m = /function nameSpeakers\(segments, intervals, \{ minSec = ([\d.]+), ratio = ([\d.]+), margin = ([\d.]+), padSec = [\d.]+ \} = \{\}\)/.exec(src);
    expect(m).toBeTruthy();
    expect(THRESHOLDS).toEqual({ minSec: Number(m[1]), ratio: Number(m[2]), margin: Number(m[3]) });
    // and the vote is always called with those defaults — one policy, not two
    const naming = read('lib', 'speakerNaming.js');
    expect(naming).toMatch(/nameSpeakers\(segs, ivs\)/);
    expect(naming).not.toMatch(/nameSpeakers\([^)]*THRESHOLDS/);
  });
});

describe('restampSamples: wall clock → the recorder\'s segment clock', () => {
  const samples = [
    { tMs: 1000, wallMs: T0 + 1000, speaking: ['A'] },
    { tMs: 2000, speaking: ['A'] },                     // no wall stamp: keeps its tMs
    { tMs: 3000, wallMs: T0 + 3000, speaking: ['A'] },
  ];

  it('re-stamps every sample that carries wallMs, and nothing else', () => {
    // The engine's clock is 2.5 s ahead of the poller's guess (a slow start).
    const out = restampSamples(samples, (w) => (w - T0) / 1000 + 2.5);
    expect(out.map((s) => s.tMs)).toEqual([3500, 2000, 5500]);
    expect(out[1], 'untouched → the same object').toBe(samples[1]);
    expect(out[0]).not.toBe(samples[0]);
    expect(out[0]).toMatchObject({ wallMs: T0 + 1000, speaking: ['A'] });
    expect(samples[0].tMs, 'input not mutated').toBe(1000);
  });

  it('keeps tMs when the anchor answers null, NaN, or throws — and when there is no anchor at all', () => {
    for (const fn of [() => null, () => NaN, () => Infinity, () => { throw new Error('x'); }, undefined, null, 'nope']) {
      expect(restampSamples(samples, fn).map((s) => s.tMs), String(fn)).toEqual([1000, 2000, 3000]);
    }
  });

  it('tolerates garbage', () => {
    expect(restampSamples(null, () => 1)).toEqual([]);
    expect(restampSamples([null, 'x', 5, { tMs: 1, wallMs: 'no' }], () => 1)).toEqual([null, 'x', 5, { tMs: 1, wallMs: 'no' }]);
  });
});

describe('observationIntervals: the log\'s samples, on the caller\'s clock, self rows flagged', () => {
  it('re-stamps through the anchor and marks the user from the registry', () => {
    const log = createObservationLog();
    log.add({ tMs: 0, wallMs: T0, participants: P, speaking: ['Alice', 'Sami'] });
    log.add({ tMs: 1000, wallMs: T0 + 1000, participants: [], speaking: [] });
    expect(observationIntervals(log, (w) => (w - T0) / 1000 + 2)).toEqual([iv('Alice', 2, 3), iv('Sami', 2, 3, true)]);
  });

  it('without an anchor it is the log\'s own view (tMs)', () => {
    const log = createObservationLog();
    log.add({ tMs: 500, wallMs: T0 + 500, participants: P, speaking: ['Bob'] });
    log.add({ tMs: 1500, wallMs: T0 + 1500, participants: P, speaking: [] });
    expect(observationIntervals(log)).toEqual(log.intervals());
    expect(observationIntervals(log)).toEqual([iv('Bob', 0.5, 1.5)]);
  });

  it('is empty for no log', () => {
    expect(observationIntervals(null, () => 1)).toEqual([]);
    expect(observationIntervals({}, () => 1)).toEqual([]);
  });
});

describe('nameFromObservations: the stop-time pass both recorders call', () => {
  // Alice shown speaking 0–10 s, Bob for two ticks at 20–22 s, the user in between.
  const build = () => {
    const log = createObservationLog();
    for (let t = 0; t <= 24; t++) {
      const speaking = t < 10 ? ['Alice'] : (t >= 12 && t < 15) ? ['Sami'] : (t >= 20 && t < 22) ? ['Bob'] : [];
      log.add({ tMs: t * 1000, wallMs: T0 + t * 1000, participants: P, speaking });
    }
    return log;
  };
  const segs = () => [seg('Speaker 1', 0, 10), seg('Me', 12, 15), seg('Speaker 2', 20, 21.1)];

  it('no poller ran (null log): the same segments back, no names, no receipt', () => {
    const s = segs();
    const r = nameFromObservations(s, null);
    expect(r).toEqual({ segments: s, names: {}, evidence: {}, receipt: null });
    expect(r.segments).toBe(s);
  });

  it('names what the evidence supports, applies it, and explains the rest in one receipt line', () => {
    const s = segs();
    const r = nameFromObservations(s, build(), { anchor: 'helper-epoch' });
    expect(r.names).toEqual({ 'Speaker 1': 'Alice' });
    expect(r.segments.map((x) => x.speaker)).toEqual(['Alice', 'Me', 'Speaker 2']);
    expect(r.segments).not.toBe(s);
    expect(s[0].speaker, 'input not mutated').toBe('Speaker 1');
    expect(r.evidence['Speaker 2']).toMatchObject({ winner: 'Bob' });
    expect(r.receipt).toBe('speaker names from the meeting UI (25 sample(s), anchor=helper-epoch): Speaker 1→"Alice" (10.0s/10.0s), Speaker 2→unnamed (1.1s under 2.0s)');
  });

  it('the user\'s own rows never name a far-end label', () => {
    const r = nameFromObservations([seg('Speaker 1', 12, 15)], build());
    expect(r.names).toEqual({});
    expect(r.evidence['Speaker 1'].byName).not.toHaveProperty('Sami');
  });

  it('an empty log, or one with nothing that overlaps, says so — with the sample count and the anchor', () => {
    // An EMPTY log is a poller that never produced a sample (no driver for the
    // app, no helper, no permission) — the same as no poller: no receipt, so a
    // Teams call does not log "no UI speaker evidence" on every stop.
    expect(nameFromObservations(segs(), createObservationLog()).receipt).toBeNull();
    expect(nameFromObservations(segs(), createObservationLog(), { anchor: 'far-pcm' })).toEqual({ segments: segs(), names: {}, evidence: {}, receipt: null });
    const r = nameFromObservations([seg('Speaker 1', 100, 110)], build(), { anchor: 'far-pcm' });
    expect(r.names).toEqual({});
    expect(r.receipt).toBe('no UI speaker evidence (25 sample(s), anchor=far-pcm) — labels stay anonymous');
    expect(nameFromObservations([seg('Me', 0, 10)], build()).receipt).toMatch(/^no UI speaker evidence/);
  });

  it('re-stamps through segSecFromWall when given one, and the answer changes with the clock', () => {
    // The far-end clock runs 2 s ahead of the poller's guess. A segment at
    // 9.5–12 s overlaps Alice only once the samples are on that clock.
    const s = [seg('Speaker 1', 9.5, 12)];
    const wrong = nameFromObservations(s, build());
    expect(wrong.names).toEqual({});
    const right = nameFromObservations(s, build(), { segSecFromWall: (w) => (w - T0) / 1000 + 2, anchor: 'far-pcm' });
    expect(right.names).toEqual({ 'Speaker 1': 'Alice' });
    expect(right.receipt).toMatch(/anchor=far-pcm\): Speaker 1→"Alice" \(2\.5s\/2\.5s\)/);
    // pre-computed intervals win over the anchor (the local engine passes its own)
    const given = nameFromObservations(s, build(), { intervals: [iv('Bob', 9, 13)], segSecFromWall: () => 0 });
    expect(given.names).toEqual({ 'Speaker 1': 'Bob' });
  });

  it('is safe on garbage', () => {
    expect(nameFromObservations(null, build()).segments).toEqual([]);
    expect(nameFromObservations(undefined, null)).toEqual({ segments: [], names: {}, evidence: {}, receipt: null });
    expect(nameFromObservations(segs(), { size: 3 }).receipt).toBeNull();
  });
});

describe('describeEvidence: the reason a label stayed anonymous, in label order', () => {
  it('names, no overlap, under minSec, under ratio', () => {
    const evidence = {
      'Speaker 10': { total: 0, byName: {}, winner: null, runnerUp: null },
      'Speaker 2': { total: 1.4, byName: { Bob: 1.4 }, winner: 'Bob', runnerUp: null },
      'Speaker 1': { total: 13, byName: { Alice: 12.3, Bob: 0.7 }, winner: 'Alice', runnerUp: 'Bob' },
      'Speaker 3': { total: 12, byName: { Alice: 6, Bob: 3.5, Carol: 2.5 }, winner: 'Alice', runnerUp: 'Bob' },
    };
    expect(describeEvidence({ 'Speaker 1': 'Alice' }, evidence)).toBe(
      'Speaker 1→"Alice" (12.3s/13.0s), Speaker 2→unnamed (1.4s under 2.0s), Speaker 3→unnamed ("Alice" 6.0s of 12.0s, under 60%), Speaker 10→unnamed (no overlap)'
    );
  });

  it('the margin backstop reads correctly when a caller loosens ratio', () => {
    // Unreachable at the defaults (0.6 of two already is 1.5×) — the clause is
    // for a caller that loosens ratio, and its text is pinned here.
    const evidence = { 'Speaker 1': { total: 9, byName: { Alice: 5, Bob: 4 }, winner: 'Alice', runnerUp: 'Bob' } };
    const saved = THRESHOLDS.ratio;
    THRESHOLDS.ratio = 0;
    try {
      expect(describeEvidence({}, evidence)).toBe('Speaker 1→unnamed ("Alice" 5.0s vs "Bob" 4.0s, under 1.5×)');
    } finally { THRESHOLDS.ratio = saved; }
  });

  it('a reserved winner is explained as such, before the threshold clauses, and never applied end to end', () => {
    const evidence = { 'Speaker 1': { total: 10, byName: { 'Speaker 2': 10 }, winner: 'Speaker 2', runnerUp: null, reserved: true } };
    expect(describeEvidence({}, evidence)).toBe('Speaker 1→unnamed ("Speaker 2" is a reserved label)');
    // Through the stop-time pass: a Zoom roster where one entry is named "Me"
    // (a self tag the driver could not strip) and another "Speaker 2".
    const log = createObservationLog();
    for (let t = 0; t <= 12; t++) {
      log.add({ tMs: t * 1000, participants: [{ name: 'Me' }, { name: 'Speaker 2' }, { name: 'Dana' }], speaking: t < 6 ? ['Speaker 2'] : ['Me'] });
    }
    const segs = [{ speaker: 'Speaker 1', text: 'a', start: 0, end: 6 }, { speaker: 'Speaker 2', text: 'b', start: 6, end: 12 }];
    const r = nameFromObservations(segs, log);
    expect(r.names).toEqual({});
    expect(r.segments.map((s) => s.speaker)).toEqual(['Speaker 1', 'Speaker 2']);
    expect(r.receipt).toBe('speaker names from the meeting UI (13 sample(s)): Speaker 1→unnamed ("Speaker 2" is a reserved label), Speaker 2→unnamed ("Me" is a reserved label)');
  });

  it('is empty for no evidence', () => {
    expect(describeEvidence({}, {})).toBe('');
  });
});
