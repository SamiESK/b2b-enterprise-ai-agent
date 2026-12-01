import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const { createDiscovery, voicedFromSegments, describe: describeD, MIN_TICKS } = require_(path.join(DESKTOP, 'lib', 'speakerDiscovery.js'));
const { createObservationLog } = require_(path.join(DESKTOP, 'lib', 'speakerObservations.js'));

/**
 * THE SPEAKING INDICATOR IS FOUND BY HOW IT BEHAVES, NOT BY ITS NAME.
 *
 * A synthetic two-minute call: the user (Sami) plus John and Martin. Every
 * tile carries layout classes; Martin's carries a "muted" badge throughout;
 * one class ("spk") sits on whoever is talking, on the user's own tile too;
 * one class flips at random. The discovery must pick "spk", reject the rest,
 * tell who was speaking at any earlier tick, and stay quiet without evidence.
 */

// Deterministic "random" so the flake is reproducible.
function lcg(seed) { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; }

// Who talks when: turns of 8 ticks, John / Martin / Sami / silence.
function talker(i) { return ['John', null, 'Martin', null, 'Sami', 'John', 'Martin', null, 'Sami', 'Martin'][Math.floor(i / 8) % 10]; }

function buildMeeting({ ticks = 120, spkOn = true, lag = 0 } = {}) {
  const d = createDiscovery();
  const rnd = lcg(7);
  const T0 = 1_700_000_000_000;
  for (let i = 0; i < ticks; i++) {
    const who = talker(i - lag);   // the UI may lag the audio
    const tile = (name, self, extra) => ({ name, self, classes: ['tile', 'grid', `n${name.length}`, ...extra] });
    d.add({ tMs: i * 1000, wallMs: T0 + i * 1000, tiles: [
      tile('Sami', true, [...(spkOn && who === 'Sami' ? ['spk'] : []), ...(rnd() < 0.5 ? ['rnd'] : [])]),
      tile('John', false, [...(spkOn && who === 'John' ? ['spk'] : []), ...(rnd() < 0.5 ? ['rnd'] : [])]),
      tile('Martin', false, ['muted', ...(spkOn && who === 'Martin' ? ['spk'] : []), ...(rnd() < 0.5 ? ['rnd'] : [])]),
    ] });
  }
  // The audio's view of the same call, per wall instant.
  const voiced = (wallMs) => { const i = Math.round((wallMs - T0) / 1000); const w = talker(i); return { far: w === 'John' || w === 'Martin', mic: w === 'Sami' }; };
  return { d, voiced, T0 };
}

describe('the verdict', () => {
  it('finds the class that comes and goes with the far-end voice, on one tile at a time', () => {
    const { d, voiced } = buildMeeting();
    const res = d.evaluate({ voiced });
    expect(res).not.toBeNull();
    expect(res.token).toBe('spk');
    expect(res.corr).toBeGreaterThan(0.9);
    expect(res.selfCorr).toBeGreaterThan(0.9);
    expect(res.exclusivity).toBe(1);
    expect(res.flips).toBeGreaterThanOrEqual(4);
    expect(res.ticks).toBe(120);
  });

  it('survives the UI lagging the audio by a second', () => {
    const { d, voiced } = buildMeeting({ lag: 1 });
    const res = d.evaluate({ voiced });
    expect(res && res.token).toBe('spk');
    expect(res.corr).toBeGreaterThan(0.7);
  });

  it('no verdict without the indicator: layout, muted and random classes are all rejected', () => {
    const { d, voiced } = buildMeeting({ spkOn: false });
    expect(d.evaluate({ voiced })).toBeNull();
    expect(d.last.ok).toBe(false);
    expect(describeD(d)).toMatch(/NOT found over 120 ticks/);
  });

  it('no verdict before MIN_TICKS, and none without voice activity', () => {
    const { d, voiced } = buildMeeting({ ticks: MIN_TICKS - 1 });
    expect(d.evaluate({ voiced })).toBeNull();
    expect(d.last.reason).toBe('too few ticks');
    const full = buildMeeting();
    expect(full.d.evaluate({})).toBeNull();
    expect(full.d.last.reason).toBe('no voice activity');
  });

  it('ignores ticks whose voice activity is unknown', () => {
    const { d, voiced, T0 } = buildMeeting();
    const patchy = (w) => ((Math.round((w - T0) / 1000) % 3 === 0) ? null : voiced(w));
    const res = d.evaluate({ voiced: patchy });
    expect(res && res.token).toBe('spk');
    expect(res.knownTicks).toBe(80);
  });
});

describe('after the verdict', () => {
  it('says who carried the class at any earlier tick, within 1.5 s', () => {
    const { d, voiced } = buildMeeting();
    const res = d.evaluate({ voiced });
    d.found(res);
    expect(d.speakingAt(0, 'spk')).toEqual(['John']);            // tick 0: John
    expect(d.speakingAt(16_400, 'spk')).toEqual(['Martin']);     // tick 16: Martin
    expect(d.speakingAt(8_000, 'spk')).toEqual([]);              // tick 8: silence
    expect(d.speakingAt(32_000, 'spk')).toEqual(['Sami']);       // tick 32: the user
    expect(d.speakingAt(999_999, 'spk')).toBeNull();             // no record near
    expect(d.speakingAt(0, 'nope')).toBeNull();
  });

  it('relabels the observation log\'s past ticks so the whole meeting can be named', () => {
    const { d, voiced } = buildMeeting();
    const log = createObservationLog();
    for (let i = 0; i < 120; i++) log.add({ tMs: i * 1000, participants: [{ name: 'Sami', self: true }, { name: 'John' }, { name: 'Martin' }], speaking: null });
    const res = d.evaluate({ voiced });
    d.found(res);
    const changed = log.relabelSpeaking((s) => d.speakingAt(s.tMs, res.token));
    expect(changed).toBe(120);
    const s = log.samples();
    expect(s[0].speaking).toEqual(['John']);
    expect(s[16].speaking).toEqual(['Martin']);
    expect(s[8].speaking).toEqual([]);
    // The intervals now carry the names — this is what the vote reads.
    const ivs = log.intervals();
    expect(ivs.some((iv) => iv.name === 'John')).toBe(true);
    expect(ivs.filter((iv) => iv.name === 'Sami').every((iv) => iv.self)).toBe(true);
    // A second pass with nothing new changes nothing.
    expect(log.relabelSpeaking((s2) => d.speakingAt(s2.tMs, res.token))).toBe(0);
  });

  it('found() is once; onFound fires for late subscribers too', () => {
    const d = createDiscovery();
    const seen = [];
    d.onFound((r) => seen.push(r.token));
    d.found({ token: 'a', corr: 0.9 });
    d.found({ token: 'b', corr: 0.9 });
    d.onFound((r) => seen.push('late:' + r.token));
    expect(d.result.token).toBe('a');
    expect(seen).toEqual(['a', 'late:a']);
  });
});

describe('the feed', () => {
  it('takes only samples with named tiles, interns tokens, and caps the record count', () => {
    const d = createDiscovery({ maxTicks: 5 });
    expect(d.add(null)).toBe(false);
    expect(d.add({ tMs: 0, tiles: [] })).toBe(false);
    expect(d.add({ tMs: 0, tiles: [{ name: '', classes: ['a'] }] })).toBe(false);
    for (let i = 0; i < 8; i++) expect(d.add({ tMs: i, tiles: [{ name: 'A', classes: ['x', 'y', 'x', 7, null] }] })).toBe(true);
    expect(d.size).toBe(5);
    expect(d.tokenCount).toBe(2);
  });
});

describe('voicedFromSegments', () => {
  it('reads the recorder\'s segments through its clock, mic and far end apart, with a pad', () => {
    const segs = [{ speaker: 'Me', start: 10, end: 12 }, { speaker: 'others', start: 20, end: 25 }];
    const v = voicedFromSegments(() => segs, (w) => w / 1000);
    expect(v(11_000)).toEqual({ far: false, mic: true });
    expect(v(22_000)).toEqual({ far: true, mic: false });
    expect(v(25_300)).toEqual({ far: true, mic: false });    // inside the 0.4 s pad
    expect(v(16_000)).toEqual({ far: false, mic: false });
    expect(voicedFromSegments(segs, () => null)(5)).toBeNull();
  });
});
