import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const { boundSpeakers } = require_(path.join(DESKTOP, 'lib', 'speakerBounds.js'));
const { repairByScreen } = require_(path.join(DESKTOP, 'lib', 'speakerFusion.js'));
const { evaluate, summarize } = require_(path.join(DESKTOP, 'lib', 'speakerMetrics.js'));

/**
 * THE PIPELINE AFTER THE CLUSTERER IS MEASURED IN CI, ON EVERY CHANGE.
 *
 * The audio models cannot run here (no sherpa, no models). What CAN run is
 * everything the parent does with the clusterer's regions: the screen repair
 * and the bounds. So this test generates meetings with known truth, corrupts
 * the clusterer's answer the ways ADR 0009's field reports describe —
 * phantom fragments, one person split across labels, two people merged —
 * runs the pipeline, and asserts the metrics. The thresholds are the floor:
 * a change that drops below them fails the build. The numbers themselves are
 * printed so a change that RAISES them can raise the floor.
 */

function lcg(seed) { let s = seed; return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; }; }

/** A meeting: N people take turns of 5–25 s with 0.5 s gaps, for `minutes`. */
function makeTruth(rnd, people, minutes) {
  const names = ['John', 'Martin', 'Dana', 'Priya', 'Alex', 'Wei'].slice(0, people);
  const turns = [];
  let t = 0, last = -1;
  while (t < minutes * 60) {
    let who = Math.floor(rnd() * people); if (who === last) who = (who + 1) % people; last = who;
    const d = 5 + rnd() * 20;
    turns.push({ start: t, end: t + d, speaker: names[who] });
    t += d + 0.5;
  }
  return turns;
}

/** The clusterer's answer, corrupted. */
function corrupt(rnd, truth, { phantoms = 0, splitPerson = null, mergePair = null }) {
  const names = [...new Set(truth.map((t) => t.speaker))];
  const idOf = new Map(names.map((n, i) => [n, i]));
  let next = names.length;
  const regions = [];
  for (const t of truth) {
    let id = idOf.get(t.speaker);
    if (mergePair && mergePair.includes(t.speaker)) id = idOf.get(mergePair[0]);
    // a person split across two labels: every other turn of theirs gets a second id
    if (splitPerson && t.speaker === splitPerson && rnd() < 0.5) { if (!idOf.has(`${splitPerson}#2`)) idOf.set(`${splitPerson}#2`, next++); id = idOf.get(`${splitPerson}#2`); }
    // the boundary pass over-cuts: 1–3 pieces per turn
    const pieces = 1 + Math.floor(rnd() * 3);
    const d = (t.end - t.start) / pieces;
    for (let i = 0; i < pieces; i++) regions.push({ start: t.start + i * d, end: t.start + (i + 1) * d, speaker: id });
  }
  for (let i = 0; i < phantoms; i++) {
    const t = truth[Math.floor(rnd() * truth.length)];
    const at = t.start + rnd() * Math.max(0.1, t.end - t.start - 1);
    regions.push({ start: at, end: at + 0.6 + rnd() * 0.8, speaker: next++ });   // 0.6–1.4 s, its own label
  }
  return regions.sort((a, b) => a.start - b.start);
}

/** What the screen saw: every truth turn lit under its name (the ideal witness). */
const intervalsFrom = (truth) => truth.map((t) => ({ startSec: t.start, endSec: t.end, name: t.speaker, self: false }));
const roster = (truth) => new Set(truth.map((t) => t.speaker)).size;

function run(regions, truth, { screen = true, cap = true } = {}) {
  let r = regions;
  if (screen) r = repairByScreen(r, intervalsFrom(truth)).regions;
  r = boundSpeakers(r, { maxSpeakers: cap ? roster(truth) : null }).regions;
  return evaluate(r, truth);
}

const CASES = [];
const rnd = lcg(2026);
for (const people of [2, 3, 5]) for (let rep = 0; rep < 4; rep++) {
  const truth = makeTruth(rnd, people, 8);
  CASES.push({ name: `${people}p phantoms`, truth, regions: corrupt(rnd, truth, { phantoms: 10 }) });
  CASES.push({ name: `${people}p split`, truth, regions: corrupt(rnd, truth, { splitPerson: 'John', phantoms: 3 }) });
  if (people >= 3) CASES.push({ name: `${people}p merged`, truth, regions: corrupt(rnd, truth, { mergePair: ['Martin', 'Dana'], phantoms: 3 }) });
}

describe('the pipeline after the clusterer, measured', () => {
  const raw = summarize(CASES.map((c) => evaluate(c.regions, c.truth)));
  const boundsOnly = summarize(CASES.map((c) => run(c.regions, c.truth, { screen: false })));
  const full = summarize(CASES.map((c) => run(c.regions, c.truth)));

  it('prints the numbers (raise the floors below when they improve)', () => {
    console.log(`[speaker-eval] ${CASES.length} synthetic meetings\n  raw clusterer : ${JSON.stringify(raw)}\n  bounds only   : ${JSON.stringify(boundsOnly)}\n  screen+bounds : ${JSON.stringify(full)}`);
    expect(raw.recordings).toBe(CASES.length);
  });

  it('the raw clusterer output is badly over-counted (this is the problem being solved)', () => {
    expect(raw.countExact).toBeLessThan(CASES.length / 4);
    expect(raw.countErrorSum).toBeGreaterThan(CASES.length * 5);
  });

  it('the bounds alone remove every phantom: count exact wherever nobody was split or merged', () => {
    const phantomOnly = CASES.filter((c) => c.name.endsWith('phantoms')).map((c) => run(c.regions, c.truth, { screen: false }));
    expect(phantomOnly.every((r) => r.countError === 0)).toBe(true);
    expect(summarize(phantomOnly).purity).toBe(1);
    expect(boundsOnly.countErrorSum).toBeLessThan(raw.countErrorSum / 5);
  });

  it('the screen repair fixes the splits and the merges the bounds cannot know about', () => {
    expect(full.countExact).toBe(CASES.length);          // every meeting: the right number of people
    expect(full.purity).toBeGreaterThanOrEqual(0.99);
    expect(full.attributionError).toBeLessThanOrEqual(0.01);
    // and it never makes a phantom-only case worse than the bounds did
    const phantomFull = CASES.filter((c) => c.name.endsWith('phantoms')).map((c) => run(c.regions, c.truth));
    expect(phantomFull.every((r) => r.countError === 0)).toBe(true);
  });

  it('floors: bounds-only purity ≥ 0.9 and attribution error ≤ 0.2 on this corpus', () => {
    expect(boundsOnly.purity).toBeGreaterThanOrEqual(0.9);
    expect(boundsOnly.attributionError).toBeLessThanOrEqual(0.2);
  });
});
