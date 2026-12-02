import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const { boundSpeakers, rosterFromParticipants, MIN_SEC, MIN_TURNS, MIN_SOLO_SEC, STRONG_SEC } =
  createRequire(import.meta.url)(path.join(DESKTOP, 'lib', 'speakerBounds.js'));


const R = (rows) => rows.map(([start, end, speaker]) => ({ start, end, speaker }));
const ids = (out) => [...new Set(out.regions.map((r) => r.speaker))];

describe('the evidence floor', () => {
  it('absorbs a one-second phantom into the voice talking around it', () => {
    const out = boundSpeakers(R([
      [0, 20, 0], [21, 21.8, 7], [22, 40, 1], [41, 60, 0], [61, 80, 1],
    ]));
    expect(out.speakers).toBe(2);
    expect(out.merges).toEqual([expect.objectContaining({ from: 7, reason: 'floor', sec: 0.8, turns: 1, how: 'by time' })]);
    expect(out.merges[0].to).toBe(1);
    expect(out.regions[1].speaker).toBe(out.regions[2].speaker);
    expect(out.receipt).toContain('3 → 2 voice(s)');
  });

  it('twelve labels with nine under the floor come back as the real voices', () => {
    const rows = [[0, 30, 0], [31, 60, 1], [61, 90, 2]];
    for (let i = 0; i < 9; i++) rows.push([100 + i * 5, 100 + i * 5 + 1.2, 3 + i]);
    const out = boundSpeakers(R(rows));
    expect(out.speakers).toBe(3);
    expect(out.merges.filter((m) => m.reason === 'floor').length).toBe(9);
    expect(ids(out).sort()).toEqual([0, 1, 2]);
  });

  it('a phantom never joins another phantom — nine fragments cannot grow into a tenth person', () => {
    const rows = [[0, 30, 0]];
    for (let i = 0; i < 9; i++) rows.push([40 + i * 2, 40 + i * 2 + 1.2, 1 + i]);
    const out = boundSpeakers(R(rows));
    expect(out.speakers).toBe(1);
    expect(out.merges.every((m) => m.to === 0 && m.reason === 'floor')).toBe(true);
  });

  it('keeps an interjector who cleared the floor, and a presenter who spoke once', () => {
    const out = boundSpeakers(R([
      [0, 40, 0],
      [41, 44, 1], [50, 53.5, 1],
      [60, 80, 2],
      [81, 82, 3], [83, 83.5, 3],
    ]));
    expect(out.speakers).toBe(3);
    expect(out.merges).toEqual([expect.objectContaining({ from: 3, reason: 'floor' })]);
  });

  it('when nobody clears the floor, the strongest voice stands and the rest join it', () => {
    const out = boundSpeakers(R([[0, 2, 0], [3, 4, 1], [5, 5.5, 2]]));
    expect(out.speakers).toBe(1);
    expect(out.merges.map((m) => m.from).sort()).toEqual([1, 2]);
    expect(out.merges.every((m) => m.to === 0)).toBe(true);
  });

  it('a single voice, or nothing, passes through untouched', () => {
    expect(boundSpeakers(R([[0, 1, 0], [2, 3, 0]]))).toMatchObject({ speakers: 1, merges: [], receipt: null });
    expect(boundSpeakers([])).toMatchObject({ speakers: 0, merges: [], receipt: null });
    expect(boundSpeakers(null).regions).toEqual([]);
  });

  it('the constants are the documented evidence rules', () => {
    expect({ MIN_SEC, MIN_TURNS, MIN_SOLO_SEC, STRONG_SEC }).toEqual({ MIN_SEC: 6, MIN_TURNS: 2, MIN_SOLO_SEC: 10, STRONG_SEC: 30 });
  });
});

describe('the roster cap', () => {
  it('two people on screen: a 10 s third voice is merged, weakest first', () => {
    const out = boundSpeakers(R([
      [0, 40, 0], [41, 80, 1], [81, 86, 2], [90, 95, 2],
    ]), { maxSpeakers: 1 });
    expect(out.capped).toBe(true);
    expect(out.merges).toEqual([expect.objectContaining({ from: 2, reason: 'roster' })]);
    expect(out.speakers).toBe(2);
    expect(out.overRoster).toBe(1);
    expect(out.receipt).toContain('1 strong voice(s) over the roster kept');
  });

  it('never merges two strong voices, even when the roster says one', () => {
    const out = boundSpeakers(R([[0, 60, 0], [61, 120, 1]]), { maxSpeakers: 1 });
    expect(out.speakers).toBe(2);
    expect(out.merges).toEqual([]);
    expect(out.overRoster).toBe(1);
    expect(out.receipt).toContain('participant list may be incomplete');
  });

  it('merges by voiceprint when centroids are given: the fragment joins the voice it sounds like', () => {
    const out = boundSpeakers(R([[0, 40, 0], [41, 80, 1], [80.5, 84, 2], [85, 89, 2]]), {
      maxSpeakers: 2,
      centroids: { 0: [1, 0, 0], 1: [0, 1, 0], 2: [0.95, 0.05, 0] },
    });
    expect(out.merges).toEqual([expect.objectContaining({ from: 2, to: 0, reason: 'roster' })]);
    expect(out.merges[0].how).toMatch(/^d0\.0\d$/);
    expect(out.regions[2].speaker).toBe(0);
    expect(out.regions[3].speaker).toBe(0);
  });

  it('no roster (null or 0) means no cap; the floor still applies', () => {
    const rows = R([[0, 40, 0], [41, 80, 1], [81, 86, 2], [87, 91, 2], [92, 92.5, 3]]);
    for (const maxSpeakers of [null, undefined, 0, NaN]) {
      const out = boundSpeakers(rows, { maxSpeakers });
      expect(out.capped).toBe(false);
      expect(out.speakers).toBe(3);
      expect(out.merges).toEqual([expect.objectContaining({ from: 3, reason: 'floor' })]);
    }
  });

  it('ids come back compact, numbered by first appearance in time, and unknown regions pass through', () => {
    const out = boundSpeakers(R([[17, 40, 5], [0, 16, 9], [41, 41.5, 2]]).concat([{ start: NaN, end: NaN, speaker: 4 }]));
    expect(out.regions.slice(0, 3).map((r) => r.speaker)).toEqual([1, 0, 1]);
    expect(out.regions[3].speaker).toBe(4);
  });
});

describe('rosterFromParticipants', () => {
  it('counts everyone who is not the user; null when nothing was observed', () => {
    expect(rosterFromParticipants([{ name: 'Sami', self: true }, { name: 'John' }, { name: 'Martin', self: false }])).toBe(2);
    expect(rosterFromParticipants([{ name: 'Sami', self: true }])).toBe(0);
    expect(rosterFromParticipants([])).toBeNull();
    expect(rosterFromParticipants(null)).toBeNull();
    expect(rosterFromParticipants([{ name: '' }, { name: 'John' }])).toBe(1);
  });
});
