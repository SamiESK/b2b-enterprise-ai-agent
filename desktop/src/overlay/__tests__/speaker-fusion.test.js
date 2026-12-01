import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const { repairByScreen, nameOfRegion } = createRequire(import.meta.url)(path.join(DESKTOP, 'lib', 'speakerFusion.js'));

/**
 * THE SCREEN CORRECTS THE AUDIO'S GROUPING BEFORE THE COUNT IS DECIDED.
 *
 * Regions are the clusterer's; intervals say whose tile was lit. A cluster lit
 * under two names is two people; two clusters lit under one name are one.
 * Unnamed regions stay where the audio put them; the user's own intervals are
 * never evidence about the far end.
 */

const R = (rows) => rows.map(([start, end, speaker]) => ({ start, end, speaker }));
const IV = (rows) => rows.map(([startSec, endSec, name, self]) => ({ startSec, endSec, name, self: !!self }));

describe('split', () => {
  it('a cluster lit under John and Martin becomes two voices', () => {
    // Cluster 0 holds both hosts (close voices); cluster 1 is a narrator.
    const regions = R([[0, 20, 0], [21, 40, 0], [41, 60, 0], [61, 80, 0], [81, 100, 1]]);
    const ivs = IV([[0, 40, 'John'], [41, 80, 'Martin'], [81, 100, 'Narrator']]);
    const out = repairByScreen(regions, ivs);
    expect(out.splits).toEqual([expect.objectContaining({ from: 0, name: 'Martin', kept: 'John', sec: 38 })]);
    expect(out.merges).toEqual([]);
    // ids compact by first appearance: John's regions 0, Martin's 1, narrator 2
    expect(out.regions.map((r) => r.speaker)).toEqual([0, 0, 1, 1, 2]);
    expect(out.receipt).toContain('split #0: "Martin" (38s) off "John"');
  });

  it('does not split on a sliver: a name under MIN_SEC or MIN_SHARE stays put', () => {
    const regions = R([[0, 20, 0], [21, 40, 0], [41, 60, 0], [61, 66, 0]]);
    const ivs = IV([[0, 60, 'John'], [61, 66, 'Martin']]);   // Martin 5 s — under the 8 s floor
    const out = repairByScreen(regions, ivs);
    expect(out.splits).toEqual([]);
    expect(out.receipt).toBeNull();
  });
});

describe('merge', () => {
  it('two clusters lit under the same name become one voice', () => {
    const regions = R([[0, 20, 0], [21, 40, 1], [41, 60, 0], [61, 80, 1], [81, 100, 2]]);
    const ivs = IV([[0, 80, 'John'], [81, 100, 'Martin']]);
    const out = repairByScreen(regions, ivs);
    expect(out.merges).toEqual([expect.objectContaining({ from: 1, into: 0, name: 'John' })]);
    expect(out.regions.map((r) => r.speaker)).toEqual([0, 0, 0, 0, 1]);
    expect(out.receipt).toContain('merged #1 into #0 (both "John"');
  });

  it('a mixed cluster is split first, and its remainder then merges with the other cluster of that name', () => {
    const regions = R([[0, 20, 0], [21, 40, 1], [41, 60, 1]]);
    const ivs = IV([[0, 20, 'John'], [21, 40, 'John'], [41, 60, 'Martin']]);   // cluster 1: John 19 s / Martin 19 s
    const out = repairByScreen(regions, ivs);
    expect(out.splits.length).toBe(1);                                  // Martin off cluster 1
    expect(out.merges).toEqual([expect.objectContaining({ from: 1, into: 0, name: 'John' })]);
    expect(out.regions.map((r) => r.speaker)).toEqual([0, 0, 1]);      // John, John, Martin
  });
});

describe('what is left alone', () => {
  it('no intervals, one region, or nothing named → the regions come back unchanged', () => {
    const regions = R([[0, 20, 0], [21, 40, 1]]);
    expect(repairByScreen(regions, []).regions).toEqual(regions);
    expect(repairByScreen(regions, null).receipt).toBeNull();
    expect(repairByScreen(R([[0, 20, 0]]), IV([[0, 20, 'John']])).regions.length).toBe(1);
    // Lit for 20 % of the region only: not "under" that name
    expect(repairByScreen(regions, IV([[0, 4, 'John'], [21, 25, 'Martin']])).receipt).toBeNull();
  });

  it('the user\'s own intervals are not evidence about the far end', () => {
    const regions = R([[0, 20, 0], [21, 40, 0]]);
    const out = repairByScreen(regions, IV([[0, 20, 'John'], [21, 40, 'Sami', true]]));
    expect(out.splits).toEqual([]);
    expect(out.regions.map((r) => r.speaker)).toEqual([0, 0]);
  });

  it('unnamed regions keep their cluster through a split', () => {
    const regions = R([[0, 20, 0], [21, 40, 0], [41, 60, 0], [61, 80, 0], [80.5, 81, 0]]);
    const ivs = IV([[0, 40, 'John'], [41, 80, 'Martin']]);   // the 0.5 s tail is lit for nobody
    const out = repairByScreen(regions, ivs);
    expect(out.regions[4].speaker).toBe(0);   // stays with John's (the kept) id
  });
});

describe('nameOfRegion', () => {
  it('needs 60 % of the region lit for one name, with a 0.3 s pad', () => {
    const far = IV([[10, 20, 'John'], [20, 30, 'Martin']]);
    expect(nameOfRegion({ start: 10, end: 19, speaker: 0 }, far, { padSec: 0.3, minOverlap: 0.6 })).toBe('John');
    expect(nameOfRegion({ start: 15, end: 25, speaker: 0 }, far, { padSec: 0.3, minOverlap: 0.6 })).toBeNull();   // 50/50
    expect(nameOfRegion({ start: 30, end: 30.5, speaker: 0 }, far, { padSec: 0.3, minOverlap: 0.6 })).toBe('Martin'); // inside the pad
    expect(nameOfRegion({ start: 40, end: 50, speaker: 0 }, far, { padSec: 0.3, minOverlap: 0.6 })).toBeNull();
  });
});
