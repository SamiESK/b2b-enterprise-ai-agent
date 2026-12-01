import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { clusterSpeakers, MIN_FOUNDER_SEC, LAMBDA, _internal } =
  require_(path.resolve(DESKTOP, 'native', 'whisper-transcriber', 'speaker-cluster.js'));
const { ahcAverage, cutK, silhouette, distMatrix, l2 } = _internal;

/**
 * SELF-CALIBRATING SPEAKER COUNT (ADR 0009).
 *
 * The sidecar used to hand sherpa a fixed cosine-distance cut. No single value
 * fits every meeting: the same speaker's spread depends on the mic, the room and
 * the number of voices, so one cut over-split a noisy recording into "Speaker
 * 12" and merged a large one. speaker-cluster.js decides the count from the
 * recording's own evidence instead: each region is embedded whole and as two
 * halves, a cluster's split-half distance is how far the SAME speaker lands from
 * itself, and two clusters are different people only when they sit further
 * apart than that (× LAMBDA). These tests build embeddings with known truth and
 * check the decisions, not any threshold.
 */

const DIM = 32;
// Deterministic ISOTROPIC pseudo-noise (no Math.random: a failure must
// reproduce). A seeded PRNG per vector, not a phase-shifted sinusoid: the latter
// spans a 2-D subspace, so "noise" vectors would be correlated with each other
// and the same voice would genuinely look like two groups.
function prng(seed) {
  let s = (seed * 2654435761 + 1013904223) >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function noise(seed, scale) {
  const r = prng(seed); const v = new Array(DIM).fill(0);
  for (let i = 0; i < DIM; i++) v[i] = scale * (r() * 2 - 1);
  return v;
}
function add(a, b) { return a.map((x, i) => x + b[i]); }
function axisVec(axis) { const v = new Array(DIM).fill(0); v[axis % DIM] = 1; return v; }
/** an embedding of voice `axis`, perturbed by `spread` with the given seed */
function emb(axis, seed, spread) { return add(axisVec(axis), noise(seed, spread)); }
/**
 * One single-speaker region of voice `axis`. `spread` is how far this speaker
 * wanders from itself between utterances. Like a real pooled embedding, the
 * whole-region vector is the mean of its two halves — each half is a noisier
 * estimate of the voice than the whole, and that is the physics the split-half
 * noise test relies on.
 */
function region(axis, seed, start, dur, spread = 0.08) {
  const a = emb(axis, seed * 7 + 1, spread), b = emb(axis, seed * 7 + 2, spread);
  return {
    start, end: start + dur,
    emb: a.map((x, i) => (x + b[i]) / 2),
    embA: dur >= 1 ? a : null,
    embB: dur >= 1 ? b : null,
  };
}
/** a meeting: `turns` = [axis, dur] in order, back to back */
function meeting(turns, spread) {
  let t = 0; return turns.map(([axis, dur], i) => { const r = region(axis, i + 1, t, dur, spread); t += dur + 0.5; return r; });
}
/** true iff every unit of the same axis got the same label and different axes got different labels */
function labelsMatch(units, axes, labels) {
  const byAxis = new Map();
  for (let i = 0; i < units.length; i++) {
    const a = axes[i];
    if (byAxis.has(a) && byAxis.get(a) !== labels[i]) return false;
    byAxis.set(a, labels[i]);
  }
  return new Set(byAxis.values()).size === byAxis.size;
}

describe('speaker count is decided by evidence, not a threshold', () => {
  it('one voice arbitrarily partitioned stays ONE speaker', () => {
    // 12 regions of the same voice. The silhouette-best partition of a single
    // cloud is always some k >= 2 (it has no k=1 option); the split-half noise
    // test is what says "these are not two people".
    const turns = Array.from({ length: 12 }, () => [0, 3]);
    const res = clusterSpeakers(meeting(turns, 0.15));
    expect(res.k).toBe(1);
    expect(Array.from(res.labels).every((l) => l === 0)).toBe(true);
  });

  it('two voices → 2, three → 3, labels consistent per voice', () => {
    for (const n of [2, 3]) {
      const turns = []; for (let r = 0; r < 6; r++) for (let a = 0; a < n; a++) turns.push([a, 2 + (a % 2)]);
      const units = meeting(turns, 0.08);
      const res = clusterSpeakers(units);
      expect(res.k, `n=${n}`).toBe(n);
      expect(labelsMatch(units, turns.map((t) => t[0]), res.labels), `n=${n} labels`).toBe(true);
    }
  });

  it('a large meeting with one dominant voice still recovers the small speakers (refinement)', () => {
    // 6 voices: a host on a studio mic talks for most of the meeting; five
    // callers on similar lines say a handful of short things. The callers sit
    // close to each other (a shared channel component 8× their own) and far
    // from the host, so the global silhouette is best at k=2 (host | callers).
    // Re-clustering the caller cluster on its own evidence is what finds the
    // five. Ablation: with the refinement loop removed this returns k=2.
    const callers = (axis) => add(axisVec(10).map((x) => x * 8), axisVec(10 + axis));
    const callerRegion = (axis, seed, start, dur) => {
      const a = add(callers(axis), noise(seed * 7 + 1, 0.08)), b = add(callers(axis), noise(seed * 7 + 2, 0.08));
      return { start, end: start + dur, emb: a.map((x, i) => (x + b[i]) / 2), embA: a, embB: b };
    };
    const turns = []; const units = []; let t = 0;
    for (let r = 0; r < 8; r++) {
      turns.push(0); units.push(region(0, units.length + 1, t, 12, 0.08)); t += 12.5;
      for (let a = 1; a <= 5; a++) if ((r + a) % 2 === 0) { turns.push(a); units.push(callerRegion(a, units.length + 1, t, 2.5)); t += 3; }
    }
    const res = clusterSpeakers(units);
    expect(res.k).toBe(6);
    expect(res.trace.some((l) => l.startsWith('split m20 -> m4+m4+m4+m4+m4'))).toBe(true);
    expect(labelsMatch(units, turns, res.labels)).toBe(true);
  });

  it('a refinement that is REJECTED leaves a receipt saying which gate held', () => {
    // One voice for most of the meeting next to a clearly different second
    // voice (a podcast's two hosts merged, beside an ad narrator). The big
    // cluster is re-clustered on its own; the split-half noise test says it is
    // one person. Before this line the log said "2 speaker(s)" and nothing
    // about why the big cluster stayed whole.
    const turns = [];
    for (let r = 0; r < 12; r++) { turns.push([0, 3]); if (r % 4 === 3) turns.push([9, 4]); }
    const res = clusterSpeakers(meeting(turns, 0.15));
    expect(res.k).toBe(2);
    const keep = res.trace.find((l) => l.startsWith('keep m12 '));
    // k1: the noise test dissolved the split; the bracket carries its evidence
    // (which side, ratio, distance, noise, duration) — the numbers to read next
    // time a real recording comes back under-split.
    expect(keep, res.trace.join(' | ')).toMatch(/^keep m12 k1 s-?[\d.]+ \[(merge|demote) m\d+ r[\d.]+ \(d[\d.]+ noise /);
    expect(res.trace.some((l) => l.startsWith('split '))).toBe(false);
  });

  it('a self-inconsistent "speaker" (halves disagree) cannot found a second speaker', () => {
    // A messy source (echo, music) whose first and second halves land in
    // different places — its split-half noise is as large as its distance from
    // the real speaker, so it is not evidence of a second person.
    const good = meeting(Array.from({ length: 8 }, () => [0, 3]), 0.08);
    const messy = Array.from({ length: 6 }, (_, i) => ({
      start: 100 + i * 4, end: 103 + i * 4,
      emb: add(add(axisVec(0), axisVec(1)), noise(50 + i, 0.3)),
      embA: emb(0, 60 + i, 0.3),   // half on the real voice…
      embB: emb(1, 70 + i, 0.3),   // …half somewhere else
    }));
    const res = clusterSpeakers(good.concat(messy));
    expect(res.k).toBe(1);
  });

  it('short regions are followers: labelled by nearest speaker, never founding one', () => {
    const units = meeting([[0, 3], [1, 3], [0, 3], [1, 3], [0, 3], [1, 3], [0, 3], [1, 3]], 0.08);
    // 0.8s: below MIN_FOUNDER_SEC, no halves. Sits on voice 1 with heavy jitter.
    const short = { start: 200, end: 200.8, emb: emb(1, 99, 0.3), embA: null, embB: null };
    expect(0.8).toBeLessThan(MIN_FOUNDER_SEC);
    const res = clusterSpeakers(units.concat([short]));
    expect(res.k).toBe(2);
    expect(res.founders).toBe(units.length);
    expect(res.labels[units.length]).toBe(res.labels[1]);   // same label as the voice-1 regions
  });

  it('degenerate inputs: empty, one region, no founders', () => {
    expect(clusterSpeakers([]).k).toBe(1);
    expect(clusterSpeakers([region(0, 1, 0, 3)]).k).toBe(1);
    // Nothing long enough to found a speaker → one speaker, every unit label 0.
    const shorts = Array.from({ length: 5 }, (_, i) => ({ start: i, end: i + 0.8, emb: emb(i % 2, i, 0.05), embA: null, embB: null }));
    const res = clusterSpeakers(shorts);
    expect(res.k).toBe(1);
    expect(Array.from(res.labels)).toEqual([0, 0, 0, 0, 0]);
  });

  it('a non-finite embedding never founds a speaker and never crashes the pass', () => {
    // A degenerate frame out of the extractor (NaN) used to leave AHC with no
    // finite distance and index active[-1]. It must fall through as a follower.
    const units = meeting([[0, 3], [1, 3], [0, 3], [1, 3], [0, 3], [1, 3]], 0.08);
    const bad = { start: 50, end: 53, emb: axisVec(0).map((x, i) => (i === 0 ? NaN : x)), embA: emb(0, 5, 0.1), embB: emb(0, 6, 0.1) };
    const res = clusterSpeakers(units.concat([bad]));
    expect(res.k).toBe(2);
    expect(res.founders).toBe(units.length);
    expect(res.labels[units.length]).toBeGreaterThanOrEqual(0);
    // Every-vector-NaN input: one speaker, no throw.
    const allBad = units.map((u) => ({ ...u, emb: u.emb.map(() => NaN) }));
    expect(clusterSpeakers(allBad).k).toBe(1);
  });

  it('labels are 0-based and dense (the parent maps them to "Speaker N")', () => {
    const units = meeting([[0, 3], [1, 3], [2, 3], [0, 3], [1, 3], [2, 3], [0, 3], [1, 3], [2, 3]], 0.08);
    const res = clusterSpeakers(units);
    const set = new Set(Array.from(res.labels));
    expect(set.size).toBe(res.k);
    for (let i = 0; i < res.k; i++) expect(set.has(i)).toBe(true);
  });

  it('the constants are dimensionless evidence rules, not similarity thresholds', () => {
    // LAMBDA is a ratio (distance / own noise); a value near 1 would call every
    // pair distinct, a huge one would merge everything. The measured margin is
    // same-speaker <= ~1.2 vs different >= ~1.9 (ADR 0009).
    expect(LAMBDA).toBeGreaterThan(1.2);
    expect(LAMBDA).toBeLessThan(1.9);
    // No similarity cut is defined anywhere in the module.
    const src = read('native', 'whisper-transcriber', 'speaker-cluster.js');
    expect(src).not.toMatch(/(const|let|var)\s+\w*threshold\w*\s*=/i);
    expect(src).not.toMatch(/cosDist\([^)]*\)\s*[<>]=?\s*[0-9.]+/);   // no "distance < 0.7"
  });

  it('refinement is gated by the noise test alone — no silhouette floor on top', () => {
    // A fixed 0.5 silhouette floor used to sit on the sub-partition. On the
    // truth corpus it never rejected a wrong split and twice rejected a right
    // one (a six-voice meeting kept five at s0.48; a podcast's two hosts stayed
    // one speaker at s0.32, `keep m5 k2`). The split-half noise test is the gate.
    const src = read('native', 'whisper-transcriber', 'speaker-cluster.js');
    expect(src).not.toMatch(/SUB_MIN_SILHOUETTE/);
    expect(src).toMatch(/if \(sub\.clusters\.length >= 2\) \{/);
    expect(src).not.toMatch(/sub\.s\s*[<>]=?\s*[0-9.]+/);
  });
});

describe('clustering primitives', () => {
  it('average-linkage AHC merges the closest pair first; cutK gives k labels', () => {
    const vecs = [l2(axisVec(0)), l2(add(axisVec(0), noise(1, 0.05))), l2(axisVec(1)), l2(axisVec(2))];
    const D = distMatrix(vecs);
    const merges = ahcAverage(D, 4);
    expect(merges).toHaveLength(3);
    expect(new Set([merges[0].a, merges[0].b])).toEqual(new Set([0, 1]));   // the near-duplicates
    expect(merges.map((m) => m.dist)).toEqual(merges.map((m) => m.dist).slice().sort((a, b) => a - b));   // monotone
    expect(new Set(Array.from(cutK(merges, 4, 4))).size).toBe(4);
    expect(new Set(Array.from(cutK(merges, 4, 1))).size).toBe(1);
    const two = cutK(merges, 4, 3);
    expect(two[0]).toBe(two[1]);
    expect(new Set(Array.from(two)).size).toBe(3);
  });

  it('silhouette: perfect partition ≈ 1, singletons contribute nothing', () => {
    const vecs = [0, 0, 0, 1, 1, 1].map((a, i) => l2(emb(a, i, 0.02)));
    const D = distMatrix(vecs);
    const w = new Array(6).fill(1);
    expect(silhouette(D, 6, Int32Array.from([0, 0, 0, 1, 1, 1]), 2, w)).toBeGreaterThan(0.95);
    // Splitting one point off on its own is not "cleaner": that singleton scores 0.
    const s3 = silhouette(D, 6, Int32Array.from([0, 0, 0, 1, 1, 2]), 3, w);
    expect(s3).toBeLessThan(silhouette(D, 6, Int32Array.from([0, 0, 0, 1, 1, 1]), 2, w));
    expect(silhouette(D, 6, Int32Array.from([0, 0, 0, 0, 0, 0]), 1, w)).toBe(-1);
  });
});

describe('the sidecar wires the self-calibrated count in (source pins)', () => {
  const SIDE = read('native', 'whisper-transcriber', 'diarize-audio.js');

  it('sherpa is used for boundaries only; TitaNet embeds each region whole + halves', () => {
    expect(SIDE).toMatch(/require\('\.\/speaker-cluster'\)/);
    expect(SIDE).toMatch(/new sherpa\.SpeakerEmbeddingExtractor\(\{ model: embModel/);
    expect(SIDE).toMatch(/threshold: selfCal \? BOUNDARY_THRESHOLD : threshold/);
    // Halves: the split-half noise needs both, from the same region.
    expect(SIDE).toMatch(/embA = embed\(s\.start, mid\); embB = embed\(mid, s\.end\)/);
    expect(SIDE).toMatch(/clusterSpeakers\(units, \{ deadline \}\)/);   // long-meeting-diarization.test.js
    // The parent's contract: 0-based ids + count, plus the founder bar the
    // count was built on (the mic is held to the same one).
    expect(SIDE).toMatch(/emit\(\{ type: 'regions', regions: r\.regions, speakers: r\.k, founderSec: MIN_FOUNDER_SEC\b[^\n]*\}\)/);
  });

  it('the fixed cut survives only as an explicit escape hatch / fallback', () => {
    expect(SIDE).toMatch(/process\.env\.QM_DIARIZE_MODE \|\| 'self'/);
    expect(SIDE).toMatch(/falling back to fixed threshold/);
  });

  it('every file a sidecar requires ships with the helper bundle', () => {
    // segment-filters.js was required by transcribe.js for two releases and
    // never staged: the packaged whisper sidecar died on load and the installed
    // app had no Local engine. Walk the requires instead of hand-listing them.
    const stage = read('scripts', 'stage-whisper-helper.js');
    const m = stage.match(/const HELPER_FILES = \[([^\]]*)\]/);
    expect(m).toBeTruthy();
    const staged = new Set([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]));
    const dir = path.resolve(DESKTOP, 'native', 'whisper-transcriber');
    const seen = new Set(), queue = ['transcribe.js', 'diarize-audio.js'];
    while (queue.length) {
      const f = queue.pop();
      if (seen.has(f)) continue;
      seen.add(f);
      const src = readFileSync(path.join(dir, f), 'utf8');
      for (const [, dep] of src.matchAll(/require\('\.\/([^']+)'\)/g)) queue.push(dep.endsWith('.js') ? dep : `${dep}.js`);
    }
    for (const f of seen) expect(staged.has(f), `${f} is required by a sidecar but not staged`).toBe(true);
  });

  it('the staged node_modules is judged by npm against package.json, not by a hand list of dirs', () => {
    // A stage installed before sherpa-onnx-node was a dependency had the three
    // dirs the old list named, so `npm install` was skipped and the bundle
    // shipped with no sherpa and a second onnxruntime-node (1.29 beside
    // transformers' 1.24.3 pin — the two-ORT crash). `npm ls` reports missing,
    // invalid and extraneous packages from package.json itself, so a
    // dependency bump forces the reinstall with no list to forget to update.
    const stage = read('scripts', 'stage-whisper-helper.js');
    expect(stage).not.toMatch(/REQUIRED_MODULES/);
    expect(stage).toMatch(/\['ls', '--omit=dev', '--json'\]/);
    expect(stage).toMatch(/\.problems \|\| \[\]/);
    expect(stage).toMatch(/const before = moduleProblems\(\);\s*if \(before\.length === 0\)/);
    expect(stage).toMatch(/const after = moduleProblems\(\);\s*if \(after\.length\) throw/);
    // and a satisfied tree with an unbuilt whisper addon is still incomplete
    expect(stage).toMatch(/'smart-whisper', 'build', 'Release', 'smart-whisper\.node'\)\)\) problems\.push/);
  });

  it('a local mac build with no signing identity gets the ad-hoc seal (the mic grant depends on it)', () => {
    // adhoc-sign.js used to skip whenever CSC_IDENTITY_AUTO_DISCOVERY was not
    // 'false' — i.e. on every plain `npm run build:mac`. With no identity in the
    // keychain electron-builder skips signing too, and the bundle went out with
    // the broken seal the hook exists to fix: TCC could not hold the mic grant
    // and meetings recorded silence. The hook now asks the keychain.
    const hook = read('scripts', 'adhoc-sign.js');
    expect(hook).toMatch(/execFileSync\('security', \['find-identity', '-v', '-p', 'codesigning'\]/);
    expect(hook).toMatch(/\(process\.env\.CSC_IDENTITY_AUTO_DISCOVERY !== 'false' && hasCodesignIdentity\(\)\)/);
  });
});

describe('the parent gives the sidecar time proportional to the audio', () => {
  it('the diarizer timeout scales with the PCM length instead of a flat 180s', () => {
    // ≈0.15–0.2× real time per pass: a flat cap dropped diarization past ~20 min.
    const LMS = read('lib', 'localMeetingStream.js');
    const fn = LMS.slice(LMS.indexOf('async _runDiarizeSidecar('), LMS.indexOf('_labelFromRegions(others, regions)'));
    expect(fn).toMatch(/audioSec = fs\.statSync\(pcmPath\)\.size \/ \(\(this\._pcmRate \|\| 16000\) \* 2\)/);
    expect(fn).toMatch(/Math\.max\(180000, Math\.round\(audioSec \* 600\) \+ 60000\)/);
    expect(fn).toMatch(/\}, timeoutMs\);/);
  });
});
