import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const RUNNER = path.join(D, 'scripts', 'eval-speakers.js');
const lib = req(RUNNER);
const { chunkConfig } = req(path.join(D, 'lib', 'localMeetingStream.js'));
const SIDECAR = readFileSync(path.join(D, 'native', 'whisper-transcriber', 'diarize-audio.js'), 'utf8');
const LMS = readFileSync(path.join(D, 'lib', 'localMeetingStream.js'), 'utf8');

/**
 * THE CHUNKED PATH'S TARGETS, CHECKED IN ONE COMMAND (Phase 5, docs/adr/0026).
 *
 * `eval-speakers.js accept` runs the chunked path on synthetic meetings of each
 * length the way a meeting runs it (a chunk per 90 s, on the efficiency cores on
 * a Mac, then End), and holds it to what "out of the user's way" was agreed to
 * mean: a chunk ≤ 450 MB, End ≤ 20 s, ≤ 15% of a core over the meeting, every
 * chunk inside its 90 s, and the whole-file pass's voice count.
 */

describe('the targets', () => {
  it('are the agreed ones', () => {
    expect(lib.ACCEPT).toEqual({ chunkPeakMB: 450, endSec: 20, coreShare: 0.15 });
  });

  it('label agreement: the share of speech time whose label maps to the same voice', () => {
    const A = [{ start: 0, end: 10, speaker: 0 }, { start: 10, end: 20, speaker: 1 }];
    expect(lib.labelAgreement(A, [{ start: 0, end: 10, speaker: 5 }, { start: 10, end: 20, speaker: 7 }])).toBe(1);   // names do not matter
    expect(lib.labelAgreement(A, [{ start: 0, end: 15, speaker: 5 }, { start: 15, end: 20, speaker: 7 }])).toBe(0.75);
    expect(lib.labelAgreement(A, [])).toBe(null);
  });
});

describe('threads: one each while the meeting runs, more at End', () => {
  // Measured, the same labels every time: a second voiceprint thread in a chunk that keeps up cost
  // 7% more CPU on conversation and 17% on monologues (voiceprints within 1e-7); at End, four
  // threads for the boundary model and the voiceprints took a third off the wait.
  it('one each while the chunks keep up; two voiceprint threads catching up; half the cores at End', () => {
    const c = { storePath: '/x.units', frontier: 90, pending: null };
    expect(chunkConfig.chunkRequest(c, { qos: 'background' })).toEqual({ mode: 'chunk', storePath: '/x.units', ownFrom: 90, ownTo: 180, overlapSec: 10, pending: null, final: false, boundaryThreads: 1, embedThreads: 1 });
    expect(chunkConfig.chunkRequest(c, { qos: 'normal' })).toMatchObject({ boundaryThreads: 1, embedThreads: 2 });
    const end = chunkConfig.endThreads();
    expect(chunkConfig.chunkRequest(c, { final: true })).toMatchObject({ ownTo: null, final: true, boundaryThreads: end, embedThreads: end });
    expect(end).toBe(Math.max(2, Math.min(4, Math.floor(os.cpus().length / 2))));
  });

  it('the recorder asks by where the chunk runs; the sidecar takes 1–8 and otherwise keeps a chunk\'s old threads', () => {
    expect(LMS).toContain("'chunk', this._chunkRequest(false, qos), { qos });");
    expect(SIDECAR).toContain('const threads = (n, dflt) => (Number.isInteger(n) && n >= 1 && n <= 8 ? n : dflt);');
    expect(SIDECAR).toContain('const boundaryThreads = threads(req.boundaryThreads, 1);');
    expect(SIDECAR).toContain('const embedThreads = threads(req.embedThreads, 2);');
    expect(SIDECAR).toContain('segmentation: { pyannote: { model: segModel, ...(SHIFT ? { windowShiftRatio: SHIFT } : {}) }, numThreads: boundaryThreads, provider: p },');
    expect(SIDECAR).toContain('embedding: { model: embModel, numThreads: boundaryThreads, provider: p },');
    expect(SIDECAR).toContain('new sherpa.SpeakerEmbeddingExtractor({ model: embModel, numThreads: embedThreads, provider: p })');
    expect(SIDECAR).toMatch(/mode: 'chunk', provider, boundaryThreads, embedThreads,/);   // the stats say which
  });
});

describe('eval-speakers accept', () => {
  // The sidecar, faked: a chunk answers with its stretch; QM_FAKE_PEAK sets the memory it reports.
  const FAKE = `
const fs = require('fs'); let b = '';
process.stdin.on('data', (d) => { b += d; });
process.stdin.on('end', () => {
  const q = JSON.parse(b); const sec = fs.statSync(q.pcmPath).size / 32000;
  if (process.env.QM_FAKE_LOG) fs.appendFileSync(process.env.QM_FAKE_LOG, JSON.stringify(q) + '\\n');
  const to = q.mode === 'chunk' ? (q.final ? sec : Math.min(sec, q.ownTo)) : sec;
  const regions = []; for (let t = 0, i = 0; t < to; t += 10, i++) regions.push({ start: t, end: Math.min(to, t + 10), speaker: i % 2 });
  const msg = { type: 'regions', regions, speakers: 2, usage: { wallMs: 5, cpuMs: q.mode === 'chunk' ? 6000 : 30000, maxRssMB: Number(process.env.QM_FAKE_PEAK || 300) } };
  if (q.mode === 'chunk') {
    msg.chunk = { ownFrom: q.ownFrom, ownTo: to, pending: null, coveredSec: to, committed: 1, final: !!q.final };
    msg.stats = { boundariesMs: 3000, embedMs: 1000, piecesMs: 0, clusterMs: 0 };
  }
  process.stdout.write(JSON.stringify(msg) + '\\n');
});`;

  function fixture() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-accept-'));
    const models = path.join(dir, 'models');
    mkdirSync(models);
    writeFileSync(path.join(models, 'sherpa-pyannote-segmentation-3-0.onnx'), 'x');
    writeFileSync(path.join(models, 'nemo_en_titanet_small.onnx'), 'x');
    writeFileSync(path.join(dir, 'fake.js'), FAKE);
    writeFileSync(path.join(dir, 'clip.pcm'), Buffer.alloc(10 * 32000));   // a 10 s clip, raw s16le
    return { dir, models };
  }
  const run = (f, extraEnv = {}) => execFileSync(process.execPath, [RUNNER, 'accept', '--minutes', '3', '--clip', path.join(f.dir, 'clip.pcm'), '--models', f.models, '--sidecar', path.join(f.dir, 'fake.js'), '--out', path.join(f.dir, 'a.json')],
    { encoding: 'utf8', env: { ...process.env, ...extraEnv } });

  it('a meeting run the way the app runs it: a chunk per 90 s, then End, against every target', () => {
    const f = fixture();
    try {
      const log = path.join(f.dir, 'requests.ndjson');
      const text = run(f, { QM_FAKE_LOG: log });
      // The app's own requests: a meeting chunk that keeps up, the final chunk, End at its worst (the
      // last chunk cancelled, so the final reads again from where it started), the whole-file pass.
      const q = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const end = chunkConfig.endThreads();
      expect(q.map((r) => [r.mode, r.ownFrom, r.ownTo, r.final, r.boundaryThreads, r.embedThreads])).toEqual([['chunk', 0, 90, false, 1, 1], ['chunk', 90, null, true, end, end], ['chunk', 0, null, true, end, end], [undefined, undefined, undefined, undefined, undefined, undefined]]);
      // the worst case's audio: the chunk's stretch, the overlap after it, the recorder's 5 s wait, and what came in while it ran
      expect(q[2].pcmPath).not.toBe(q[1].pcmPath);
      expect(statSync(q[2].pcmPath, { throwIfNoEntry: false })).toBeUndefined();   // removed afterwards
      expect(text).toMatch(/chunks: 90s \+ 10s either side/);
      expect(text).toMatch(/targets: a chunk ≤ 450 MB, End ≤ 20s at worst, ≤ 15% of a core over the meeting/);
      expect(text).toMatch(/End: [\d.]+s as this meeting ended; [\d.]+s at worst \(End as a chunk was finishing: it is cancelled, 10\d(\.\d)?s read again\)/);
      expect(text).toMatch(/every target met/);
      const rep = JSON.parse(readFileSync(path.join(f.dir, 'a.json'), 'utf8'));
      expect(rep.rows[0]).toMatchObject({ minutes: 3, chunks: 1, chunkPeakMB: 300, coreShare: 0.067, speakers: 2, wholeSpeakers: 2, agree: 1 });
      expect(rep.rows[0].endWorstReadSec).toBeGreaterThanOrEqual(105);   // 90 + 10 + 5, plus the chunk's own time
      expect(rep.rows[0].endWorstReadSec).toBeLessThan(115);
      expect(rep.rows[0].checks).toEqual({ memory: true, end: true, cpu: true, keepsUp: true, count: true });
      // where the chunks' time went, over the meeting (the chunk and the final one)
      expect(rep.rows[0].stepsSec).toEqual({ boundaries: 6, voiceprints: 2, pieces: 0, grouping: 0 });
      expect(text).toMatch(/time in: boundaries 75%, voiceprints 25%, turn pieces 0%, grouping 0%/);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  }, 60000);

  it('a target missed is said, and --strict makes it a failure', () => {
    const f = fixture();
    try {
      expect(run(f, { QM_FAKE_PEAK: '900' })).toMatch(/1 length\(s\) miss a target/);
      let code = 0;
      try { execFileSync(process.execPath, [RUNNER, 'accept', '--minutes', '3', '--strict', '--clip', path.join(f.dir, 'clip.pcm'), '--models', f.models, '--sidecar', path.join(f.dir, 'fake.js'), '--out', path.join(f.dir, 'b.json')], { stdio: 'pipe', env: { ...process.env, QM_FAKE_PEAK: '900' } }); } catch (e) { code = e.status; }
      expect(code).toBe(1);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  }, 60000);
});
