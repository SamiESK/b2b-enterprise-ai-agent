import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { createObservationLog, speakingIntervals, nameSpeakers, applySpeakerNames, recordingSecFromWall } =
  require_(path.resolve(DESKTOP, 'lib', 'speakerObservations.js'));

/**
 * NAMING THE FAR END FROM THE SCREEN, NOT FROM JOIN ORDER.
 *
 * The join-order auto-map that used to exist in server/routes/meetings.js handed
 * "Speaker 1" to whoever joined the Zoom call first. speakerObservations.js
 * replaced that guess with
 * what the meeting app displayed while we recorded: who was listed, who was
 * shown speaking, who was muted — sampled about once a second and joined to the
 * diarized segments by time. These tests pin the hold semantics of a sample, the
 * vote thresholds, the labels that may never be renamed, and immutability.
 */

const P = [{ name: 'Sami', self: true }, { name: 'Alice' }, { name: 'Bob' }];
const smp = (tMs, speaking, extra = {}) => ({ tMs, participants: P, speaking, source: 'zoom_mac', ...extra });
const seg = (speaker, start, end) => ({ speaker, text: 'x', start, end, confidence: 0.9 });
const iv = (name, startSec, endSec, self = false) => ({ name, startSec, endSec, self });

describe('speaking intervals: who the meeting app showed talking, and for how long', () => {
  it('a name speaks from its sample until the next sample, whatever that one says', () => {
    const ivs = speakingIntervals([smp(0, ['Alice']), smp(1000, ['Bob'])]);
    // Bob is the last sample, so his hold runs the full maxHoldMs (3 s).
    expect(ivs).toEqual([iv('Alice', 0, 1), iv('Bob', 1, 4)]);
  });

  it('the hold is capped at maxHoldMs when the poller stalls', () => {
    // A glimpse must not stretch across a stall: 10 s without a tick is 10 s of
    // not knowing, not 10 s of Alice.
    const s = [smp(0, ['Alice']), smp(10000, [])];
    expect(speakingIntervals(s)).toEqual([iv('Alice', 0, 3)]);
    expect(speakingIntervals(s, { maxHoldMs: 1000 })).toEqual([iv('Alice', 0, 1)]);
    expect(speakingIntervals(s, { maxHoldMs: -5 }), 'a bad cap falls back to the default').toEqual([iv('Alice', 0, 3)]);
  });

  it('an unreadable tick (speaking: null) ends the hold and adds nothing', () => {
    const ivs = speakingIntervals([smp(0, ['Alice']), smp(500, null), smp(1000, ['Alice'])]);
    expect(ivs).toEqual([iv('Alice', 0, 0.5), iv('Alice', 1, 4)]);
    // and a sample with the field missing is the same unreadable tick
    const ivs2 = speakingIntervals([smp(0, ['Alice']), { tMs: 500, participants: P }, smp(1000, [])]);
    expect(ivs2).toEqual([iv('Alice', 0, 0.5)]);
  });

  it('muted beats speaking on the same tick', () => {
    const ivs = speakingIntervals([smp(0, ['Alice', 'Bob'], { muted: ['Alice'] }), smp(1000, [])]);
    expect(ivs).toEqual([iv('Bob', 0, 1)]);
  });

  it('contiguous ticks for one name merge into one interval; a gap past the cap does not', () => {
    const run = [smp(0, ['Alice']), smp(1000, ['Alice']), smp(2000, ['Alice']), smp(3000, [])];
    expect(speakingIntervals(run)).toEqual([iv('Alice', 0, 3)]);
    const gap = [smp(0, ['Alice']), smp(5000, ['Alice']), smp(6000, [])];
    expect(speakingIntervals(gap)).toEqual([iv('Alice', 0, 3), iv('Alice', 5, 6)]);
    // interrupted by someone else: two intervals, not one bridged over Bob
    const turn = [smp(0, ['Alice']), smp(1000, ['Bob']), smp(2000, ['Alice']), smp(3000, [])];
    expect(speakingIntervals(turn)).toEqual([iv('Alice', 0, 1), iv('Bob', 1, 2), iv('Alice', 2, 3)]);
  });

  it('two people shown at once each get their own interval, in name order at equal starts', () => {
    expect(speakingIntervals([smp(0, ['Bob', 'Alice']), smp(1000, [])])).toEqual([iv('Alice', 0, 1), iv('Bob', 0, 1)]);
  });

  it('flags the user by selfNames', () => {
    const ivs = speakingIntervals([smp(0, ['Sami', 'Alice']), smp(1000, [])], { selfNames: new Set(['Sami']) });
    expect(ivs).toEqual([iv('Alice', 0, 1), iv('Sami', 0, 1, true)]);
    // an array works too
    expect(speakingIntervals([smp(0, ['Sami']), smp(1000, [])], { selfNames: ['Sami'] })).toEqual([iv('Sami', 0, 1, true)]);
  });

  it('tolerates unsorted input and drops garbage samples', () => {
    const ivs = speakingIntervals([
      smp(1000, ['Bob']), null, 'x', 7, { tMs: NaN, speaking: ['Alice'] }, { tMs: '0', speaking: ['Alice'] },
      { tMs: 0, speaking: 'Alice' }, smp(0, ['Alice']),
    ]);
    expect(ivs).toEqual([iv('Alice', 0, 1), iv('Bob', 1, 4)]);
    expect(speakingIntervals(null)).toEqual([]);
    expect(speakingIntervals([])).toEqual([]);
  });

  it('trims names and ignores empty or non-string ones', () => {
    const ivs = speakingIntervals([smp(0, [' Alice ', '', 42, null, 'Alice']), smp(1000, [])]);
    expect(ivs).toEqual([iv('Alice', 0, 1)]);
  });
});

describe('createObservationLog collects the poller\'s samples', () => {
  it('keeps samples sorted by tMs, inserting a late arrival in place', () => {
    const log = createObservationLog();
    expect(log.add(smp(2000, ['Bob']))).toBe(true);
    log.add(smp(0, ['Alice']));
    log.add(smp(1000, ['Alice']));
    expect(log.size).toBe(3);
    expect(log.samples().map((s) => s.tMs)).toEqual([0, 1000, 2000]);
    expect(log.intervals()).toEqual([iv('Alice', 0, 2), iv('Bob', 2, 5)]);
  });

  it('ignores garbage and says so; an unreadable tick is still a sample', () => {
    const log = createObservationLog();
    for (const g of [null, undefined, 'x', 42, [], { tMs: NaN }, { tMs: '5' }, { tMs: Infinity }, { tMs: 1, speaking: 'Alice' }, { tMs: 1, speaking: {} }]) {
      expect(log.add(g), `rejects ${JSON.stringify(g)}`).toBe(false);
    }
    expect(log.size).toBe(0);
    expect(log.add({ tMs: 1, speaking: null })).toBe(true);
    expect(log.size).toBe(1);
    expect(log.intervals()).toEqual([]);
  });

  it('merges participants into a registry; the latest explicit self flag wins', () => {
    const log = createObservationLog();
    log.add({ tMs: 0, participants: [{ name: ' Alice ' }, { name: '' }, { name: 'Sami', self: false }], speaking: [] });
    log.add({ tMs: 1000, participants: [{ name: 'Sami', self: true }, 'Bob', 3, null], speaking: [] });
    log.add({ tMs: 2000, participants: [{ name: 'Sami' }], speaking: [] });   // marker unreadable: keeps self
    expect(log.participants()).toEqual([
      { name: 'Alice', self: false }, { name: 'Sami', self: true }, { name: 'Bob', self: false },
    ]);
    log.add({ tMs: 3000, participants: [{ name: 'Sami', self: false }], speaking: [] });
    expect(log.participants().find((p) => p.name === 'Sami').self).toBe(false);
  });

  it('intervals() marks the user from the registry, so the vote can skip them', () => {
    const log = createObservationLog();
    log.add({ tMs: 0, participants: [{ name: 'Sami', self: true }], speaking: ['Sami', 'Alice'] });
    log.add({ tMs: 1000, participants: [], speaking: [] });
    expect(log.intervals()).toEqual([iv('Alice', 0, 1), iv('Sami', 0, 1, true)]);
  });

  it('samples() and participants() hand out copies — mutating them does not touch the log', () => {
    const log = createObservationLog();
    log.add(smp(0, ['Alice']));
    const copy = log.samples();
    copy[0].speaking.push('Bob'); copy[0].tMs = 999; copy[0].participants[0].self = false; copy.length = 0;
    expect(log.size).toBe(1);
    expect(log.samples()[0]).toMatchObject({ tMs: 0, speaking: ['Alice'], source: 'zoom_mac' });
    expect(log.samples()[0].participants[0]).toEqual({ name: 'Sami', self: true });
    log.participants()[0].self = false;
    expect(log.participants()[0].self).toBe(true);
  });

  it('honours maxHoldMs', () => {
    const log = createObservationLog({ maxHoldMs: 500 });
    log.add(smp(0, ['Alice']));
    expect(log.intervals()).toEqual([iv('Alice', 0, 0.5)]);
  });
});

describe('nameSpeakers: a majority vote over time overlap', () => {
  it('a clean majority names the label', () => {
    const segs = [seg('Speaker 1', 0, 5), seg('Speaker 1', 10, 15)];
    const ivs = [iv('Alice', 0, 5), iv('Alice', 10, 15), iv('Bob', 20, 25)];
    const { names, evidence } = nameSpeakers(segs, ivs);
    expect(names).toEqual({ 'Speaker 1': 'Alice' });
    expect(evidence['Speaker 1']).toEqual({ total: 10, byName: { Alice: 10 }, winner: 'Alice', runnerUp: null });
  });

  it('below minSec the label stays anonymous, though the evidence is reported', () => {
    const segs = [seg('Speaker 1', 0, 1)];
    const ivs = [iv('Alice', 0, 1)];
    const r = nameSpeakers(segs, ivs);
    expect(r.names).toEqual({});
    expect(r.evidence['Speaker 1']).toMatchObject({ winner: 'Alice', total: 1 });
    expect(nameSpeakers(segs, ivs, { minSec: 0.5 }).names).toEqual({ 'Speaker 1': 'Alice' });
  });

  it('below ratio the label stays anonymous — evidence spread over three people', () => {
    // Alice leads Bob by more than the margin, but holds under 60% of the total.
    const segs = [seg('Speaker 1', 0, 12.5)];
    const ivs = [iv('Alice', 0, 6), iv('Bob', 6, 9.5), iv('Carol', 9.5, 12.5)];
    const r = nameSpeakers(segs, ivs, { padSec: 0 });
    expect(r.names).toEqual({});
    expect(r.evidence['Speaker 1']).toEqual({ total: 12.5, byName: { Alice: 6, Bob: 3.5, Carol: 3 }, winner: 'Alice', runnerUp: 'Bob' });
    expect(nameSpeakers(segs, ivs, { padSec: 0, ratio: 0.4 }).names).toEqual({ 'Speaker 1': 'Alice' });
  });

  it('the margin rule refuses a close runner-up', () => {
    // At the defaults ratio already implies margin (0.6 of two ⇔ 1.5×), so the
    // margin rule is isolated with ratio off.
    const segs = [seg('Speaker 1', 0, 10)];
    const close = [iv('Alice', 0, 5), iv('Bob', 5, 9)];
    expect(nameSpeakers(segs, close, { padSec: 0 }).names).toEqual({});
    expect(nameSpeakers(segs, close, { padSec: 0, ratio: 0 }).names).toEqual({});          // 5 < 1.5 × 4
    expect(nameSpeakers(segs, close, { padSec: 0, ratio: 0, margin: 1.2 }).names).toEqual({ 'Speaker 1': 'Alice' });
    const clear = [iv('Alice', 0, 6), iv('Bob', 6, 10)];
    expect(nameSpeakers(segs, clear, { padSec: 0, ratio: 0 }).names).toEqual({ 'Speaker 1': 'Alice' });   // 6 ≥ 1.5 × 4
  });

  it('ignores the user\'s own rows: the far end never carries "Me"', () => {
    // Echo, or Zoom lighting up the user while someone else talks over them —
    // either way the user's name must never land on a far-end voice.
    const segs = [seg('Speaker 1', 0, 10)];
    const r = nameSpeakers(segs, [iv('Sami', 0, 10, true), iv('Alice', 0, 3)]);
    expect(r.names).toEqual({ 'Speaker 1': 'Alice' });
    expect(r.evidence['Speaker 1'].byName).not.toHaveProperty('Sami');
    expect(nameSpeakers(segs, [iv('Sami', 0, 10, true)]).names).toEqual({});
  });

  it('refuses a winner whose NAME is a reserved label — "Speaker 2", "Me", "others" — and still counts it in the tally', () => {
    // A participant can literally show as "Speaker 2" (a dial-in, a display
    // name) or "others"; the server reads those shapes as placeholders and the
    // user, so handing them out would merge two real voices or make a far-end
    // label the user. The label keeps its number and the receipt says why.
    const segs = [seg('Speaker 1', 0, 10)];
    for (const bad of ['Speaker 2', 'speaker  3', 'Me', 'me ', 'others', 'Others']) {
      const r = nameSpeakers(segs, [iv(bad, 0, 10)]);
      expect(r.names, bad).toEqual({});
      expect(r.evidence['Speaker 1'], bad).toMatchObject({ winner: bad, reserved: true, total: 10 });
    }
    // Still tallied: Dana's 3 s of a 10 s label is under ratio — the reserved
    // name's absence from the vote must not hand her a 100 % majority.
    const r = nameSpeakers(segs, [iv('Speaker 2', 0, 7), iv('Dana', 7, 10)]);
    expect(r.names).toEqual({});
    expect(r.evidence['Speaker 1']).toMatchObject({ winner: 'Speaker 2', runnerUp: 'Dana', reserved: true });
    // A real name that wins outright is unaffected, and the flag is absent.
    const ok = nameSpeakers(segs, [iv('Dana', 0, 9), iv('Speaker 2', 9, 10)]);
    expect(ok.names).toEqual({ 'Speaker 1': 'Dana' });
    expect(ok.evidence['Speaker 1']).not.toHaveProperty('reserved');
    // Applied to segments, nothing changes for the refused label.
    expect(applySpeakerNames(segs, r.names)[0]).toBe(segs[0]);
  });

  it('never renames "Me", "others" or any label that is not "Speaker N"', () => {
    const segs = [seg('Me', 0, 10), seg('others', 0, 10), seg('Guest', 0, 10), seg('speaker 1', 0, 10), seg('Speaker 1 ', 0, 10), seg('Speaker', 0, 10)];
    const r = nameSpeakers(segs, [iv('Alice', 0, 100)]);
    expect(r.names).toEqual({});
    expect(r.evidence).toEqual({});
  });

  it('many-to-one is allowed: an over-split voice heals to one name', () => {
    const segs = [seg('Speaker 1', 0, 5), seg('Speaker 2', 10, 15)];
    const ivs = [iv('Alice', 0, 5), iv('Alice', 10, 15)];
    expect(nameSpeakers(segs, ivs).names).toEqual({ 'Speaker 1': 'Alice', 'Speaker 2': 'Alice' });
  });

  it('the pad absorbs the UI indicator lagging the audio by 0.2 s', () => {
    const segs = [seg('Speaker 1', 10, 12.1)];
    const ivs = [iv('Alice', 10.2, 12.3)];
    expect(nameSpeakers(segs, ivs, { padSec: 0 }).names, 'raw overlap 1.9 s is under minSec').toEqual({});
    const r = nameSpeakers(segs, ivs);
    expect(r.names).toEqual({ 'Speaker 1': 'Alice' });
    expect(r.evidence['Speaker 1'].byName.Alice).toBeCloseTo(2.1, 9);
  });

  it('is deterministic on a tie: name order picks the winner, and a tie never names', () => {
    const segs = [seg('Speaker 1', 0, 6)];
    const a = nameSpeakers(segs, [iv('Bob', 3, 6), iv('Alice', 0, 3)], { padSec: 0 });
    const b = nameSpeakers(segs, [iv('Alice', 0, 3), iv('Bob', 3, 6)], { padSec: 0 });
    expect(a).toEqual(b);
    expect(a.names).toEqual({});
    expect(a.evidence['Speaker 1']).toEqual({ total: 6, byName: { Alice: 3, Bob: 3 }, winner: 'Alice', runnerUp: 'Bob' });
    // Float sums that differ by an ulp are still a tie: Bob's 0.1 + 0.2 is
    // 0.30000000000000004, strictly MORE than Alice's 0.3, so a plain `>`
    // would hand him the win and the outcome would depend on interval order.
    const c = nameSpeakers([seg('Speaker 1', 0, 1)], [iv('Bob', 0.4, 0.5), iv('Bob', 0.6, 0.8), iv('Alice', 0, 0.3)], { padSec: 0 });
    expect(c.evidence['Speaker 1'].byName.Bob).toBeGreaterThan(c.evidence['Speaker 1'].byName.Alice);
    expect(c.evidence['Speaker 1'].winner).toBe('Alice');
    expect(c.names).toEqual({});
  });

  it('a candidate label with no evidence is reported empty and left anonymous', () => {
    const r = nameSpeakers([seg('Speaker 3', 0, 5)], [iv('Alice', 50, 60)]);
    expect(r.names).toEqual({});
    expect(r.evidence).toEqual({ 'Speaker 3': { total: 0, byName: {}, winner: null, runnerUp: null } });
  });

  it('survives garbage segments and intervals', () => {
    expect(nameSpeakers(null, null)).toEqual({ names: {}, evidence: {} });
    const segs = [null, seg('Speaker 1', NaN, 5), seg('Speaker 1', 5, 5), seg('Speaker 1', 0, 5)];
    const ivs = [null, { name: 'Alice' }, iv('', 0, 5), iv('Alice', 5, 0), iv('Alice', 0, 5)];
    expect(nameSpeakers(segs, ivs).names).toEqual({ 'Speaker 1': 'Alice' });
  });
});

describe('applySpeakerNames', () => {
  it('renames matching labels in a new array and leaves the rest as the same objects', () => {
    const segs = [seg('Me', 0, 1), seg('Speaker 1', 1, 2), seg('others', 2, 3), seg('Speaker 2', 3, 4)];
    const out = applySpeakerNames(segs, { 'Speaker 1': 'Alice' });
    expect(out).not.toBe(segs);
    expect(out.map((s) => s.speaker)).toEqual(['Me', 'Alice', 'others', 'Speaker 2']);
    expect(segs[1].speaker, 'input not mutated').toBe('Speaker 1');
    expect(out[0]).toBe(segs[0]);
    expect(out[2]).toBe(segs[2]);
    expect(out[3]).toBe(segs[3]);
    expect(out[1]).not.toBe(segs[1]);
    expect(out[1]).toEqual({ speaker: 'Alice', text: 'x', start: 1, end: 2, confidence: 0.9 });
  });

  it('tolerates a missing map, non-segments, empty names and inherited keys', () => {
    const segs = [seg('Speaker 1', 0, 1), null, 'x', seg('toString', 1, 2)];
    expect(applySpeakerNames(segs, null)).toEqual(segs);
    expect(applySpeakerNames(segs, null)).not.toBe(segs);
    expect(applySpeakerNames(null, { 'Speaker 1': 'Alice' })).toEqual([]);
    const out = applySpeakerNames(segs, { 'Speaker 1': '' });
    expect(out[0]).toBe(segs[0]);
    expect(out[1]).toBeNull();
    expect(out[3].speaker).toBe('toString');
  });
});

describe('end to end: a minute of Zoom, two far-end voices, one of them over-heard', () => {
  it('names Speaker 1 and Speaker 2 from the observations, never "Me"', () => {
    // What the UI showed speaking, by 2 s tick: Alice 0–20, Bob 20–40, the
    // user 40–50, Alice 50–60 — with one unreadable tick mid-Bob, one flicker
    // of Bob during Alice's turn, and one flicker that Zoom also showed muted.
    const shown = (t) => {
      if (t === 30) return null;
      if (t < 20) return t === 8 || t === 14 ? ['Alice', 'Bob'] : ['Alice'];
      if (t < 40) return ['Bob'];
      if (t < 50) return ['Sami'];
      return ['Alice'];
    };
    const log = createObservationLog();
    for (let t = 0; t <= 60; t += 2) {
      log.add({ tMs: t * 1000, participants: P, speaking: shown(t), muted: t === 14 ? ['Bob', 'Sami'] : t < 40 ? ['Sami'] : [], source: 'zoom_mac' });
    }
    expect(log.size).toBe(31);
    expect(log.participants().map((p) => p.name)).toEqual(['Sami', 'Alice', 'Bob']);

    const segments = [
      seg('Speaker 1', 0.8, 4.1), seg('Speaker 1', 5.2, 9.6), seg('Speaker 1', 10.4, 14.9), seg('Speaker 1', 15.3, 19.4),
      seg('Speaker 2', 20.6, 24.2), seg('Speaker 2', 25.1, 29.8), seg('Speaker 2', 30.3, 34.6), seg('Speaker 2', 35.0, 39.5),
      seg('Me', 40.7, 44.9), seg('Me', 45.5, 49.2),
      seg('Speaker 1', 50.9, 54.6), seg('Speaker 1', 55.2, 59.7),
    ];
    const ivs = log.intervals();
    expect(ivs.filter((x) => x.self).map((x) => x.name)).toEqual(['Sami']);
    const { names, evidence } = nameSpeakers(segments, ivs);
    expect(names).toEqual({ 'Speaker 1': 'Alice', 'Speaker 2': 'Bob' });
    expect(Object.keys(evidence)).toEqual(['Speaker 1', 'Speaker 2']);
    expect(evidence['Speaker 1'].byName.Bob, 'the flicker was seen and outvoted').toBeGreaterThan(0);
    expect(evidence['Speaker 1'].byName.Bob).toBeLessThan(2.5);   // the muted flicker at t=14 added nothing
    expect(evidence['Speaker 1'].byName.Alice).toBeGreaterThan(20);
    expect(evidence['Speaker 2'].byName).toEqual({ Bob: evidence['Speaker 2'].total });
    expect(evidence['Speaker 2'].byName).not.toHaveProperty('Sami');

    const out = applySpeakerNames(segments, names);
    expect(out.map((s) => s.speaker)).toEqual([
      'Alice', 'Alice', 'Alice', 'Alice', 'Bob', 'Bob', 'Bob', 'Bob', 'Me', 'Me', 'Alice', 'Alice',
    ]);
    expect(segments.every((s, i) => s.speaker === ['Speaker 1', 'Speaker 1', 'Speaker 1', 'Speaker 1', 'Speaker 2', 'Speaker 2', 'Speaker 2', 'Speaker 2', 'Me', 'Me', 'Speaker 1', 'Speaker 1'][i])).toBe(true);
  });
});

describe('wallMs rides along with a sample', () => {
  it('is kept when finite, so a recorder can re-stamp tMs from its own capture clock', () => {
    const log = createObservationLog();
    log.add({ tMs: 1000, wallMs: 1_700_000_001_000, speaking: ['A'] });
    log.add({ tMs: 2000, wallMs: 'nope', speaking: ['A'] });
    log.add({ tMs: 3000, speaking: ['A'] });
    const [a, b, c] = log.samples();
    expect(a.wallMs).toBe(1_700_000_001_000);
    expect('wallMs' in b).toBe(false);
    expect('wallMs' in c).toBe(false);
  });
});

describe('recordingSecFromWall', () => {
  it('converts a wall-clock ms to seconds on the recording clock', () => {
    expect(recordingSecFromWall(1_700_000_005_250, 1_700_000_000_000)).toBe(5.25);
    expect(recordingSecFromWall(4000, 4000)).toBe(0);
    expect(recordingSecFromWall(1000, 4000), 'before the start is the caller\'s problem, not NaN').toBe(-3);
  });

  it('is NaN for anything non-finite', () => {
    for (const [a, b] of [[NaN, 0], [0, NaN], [Infinity, 0], [undefined, 0], [0, null], ['5', 0], [0, '0']]) {
      expect(Number.isNaN(recordingSecFromWall(a, b)), `${a}, ${b}`).toBe(true);
    }
  });
});

describe('the module stays pure', () => {
  it('has no requires and no console output — it runs at stop() with no I/O', () => {
    const src = read('lib', 'speakerObservations.js');
    expect(src).toMatch(/^'use strict';/);
    expect(src).not.toMatch(/require\(/);
    expect(src).not.toMatch(/console\./);
    expect(src).not.toMatch(/process\./);
  });
});
