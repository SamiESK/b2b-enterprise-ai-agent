import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const CD = req(path.join(D, 'native/whisper-transcriber/chunk-diarize.js'));
const { splitRegions, cutsFromCurves, contrastCurve } = req(path.join(D, 'native/whisper-transcriber/region-split.js'));
const { LocalMeetingStream, chunkConfig } = req(path.join(D, 'lib/localMeetingStream.js'));

/**
 * CHUNKED DIARIZATION (docs/adr/0026).
 *
 * The speaker pass read the whole meeting after End, and the live view re-ran
 * it on the whole recording so far, again and again. In chunks, each stretch is
 * read once, as it arrives, by a short-lived process; the meeting's store keeps
 * a few kB per region; End has the last stretch and the grouping left. On by
 * default since the user's own 38-minute meeting replayed the same names
 * (2026-10-20); QM_DIARIZE_CHUNKED=0 turns it off.
 */

afterEach(() => { vi.restoreAllMocks(); });

describe('a chunk keeps the regions it owns', () => {
  it('on the file clock, clipped to its stretch, without the slivers clipping leaves', () => {
    // window [80, 190) for a chunk owning [90, 180): sherpa's times are window-relative
    const segs = [{ start: 2, end: 9 }, { start: 9.5, end: 10.1 }, { start: 12, end: 30 }, { start: 99.9, end: 100.2 }, { start: 95, end: 110 }];
    expect(CD.clipToOwn(segs, 80, 90, 180)).toEqual([{ start: 90, end: 90.1 + 0 }].filter(() => false).concat([
      { start: 92, end: 110 }, { start: 175, end: 180 },
    ]));
  });
});

describe('a region across a chunk edge stays one region', () => {
  it('the pending region continues into the region that starts at the edge', () => {
    const r = CD.stitch([{ start: 90, end: 93.5 }, { start: 94, end: 120 }], { start: 71.2, end: 90 }, { ownFrom: 90, ownTo: 180 });
    expect(r.commit).toEqual([{ start: 71.2, end: 93.5 }, { start: 94, end: 120 }]);
    expect(r.pending).toBe(null);
  });

  it('a pending region the next chunk saw end before the edge is kept as it was clipped', () => {
    const r = CD.stitch([{ start: 91.4, end: 99 }], { start: 85, end: 90 }, { ownFrom: 90, ownTo: 180 });
    expect(r.commit).toEqual([{ start: 85, end: 90 }, { start: 91.4, end: 99 }]);
  });

  it('the region still running at the end of the stretch waits for the next chunk', () => {
    const r = CD.stitch([{ start: 100, end: 120 }, { start: 150, end: 180 }], null, { ownFrom: 90, ownTo: 180 });
    expect(r.commit).toEqual([{ start: 100, end: 120 }]);
    expect(r.pending).toEqual({ start: 150, end: 180 });
  });

  it('a monologue across a whole stretch stays pending, with its own start', () => {
    const r = CD.stitch([{ start: 90, end: 180 }], { start: 60, end: 90 }, { ownFrom: 90, ownTo: 180 });
    expect(r).toEqual({ commit: [], pending: { start: 60, end: 180 } });
  });

  it('the final chunk leaves nothing pending, and a silent stretch commits what was pending', () => {
    expect(CD.stitch([{ start: 190, end: 200 }], null, { ownFrom: 180, ownTo: 200, final: true })).toEqual({ commit: [{ start: 190, end: 200 }], pending: null });
    expect(CD.stitch([], { start: 170, end: 180 }, { ownFrom: 180, ownTo: 270 })).toEqual({ commit: [{ start: 170, end: 180 }], pending: null });
  });
});

describe('the meeting\'s store', () => {
  const tmp = () => path.join(mkdtempSync(path.join(os.tmpdir(), 'qm-store-')), 'm.units');

  it('voiceprints come back exactly as they went in', () => {
    const v = Float32Array.from([0.1, -2.5, 3.25e-7, 1e10]);
    expect(CD.decodeVec(CD.encodeVec(v))).toEqual(v);
    expect(CD.decodeVec(CD.encodeVec([0.5, 0.25]))).toEqual(Float32Array.from([0.5, 0.25]));
    expect(CD.encodeVec(null)).toBe(null);
    expect(CD.decodeVec('abc')).toBe(null);   // not a whole number of floats
  });

  it('regions in time order with their curves; a line torn by a killed chunk is skipped', () => {
    const f = tmp();
    CD.appendStore(f, [CD.regionLine(90, { start: 95, end: 99, emb: [1, 0], embA: null, embB: null, curve: [{ t: 96.5, d: 0.2 }] })]);
    CD.appendStore(f, [CD.regionLine(0, { start: 3, end: 7, emb: [0, 1], embA: [0, 1], embB: [0, 1], curve: [] }), CD.pieceLine({ start: 95, end: 97, emb: [1, 1] })]);
    appendFileSync(f, '{"t":"r","c":180,"s":181');   // torn
    const st = CD.readStore(f);
    expect(st.regions.map((r) => [r.start, r.end, r.chunk])).toEqual([[3, 7, 0], [95, 99, 90]]);
    expect(st.regions[1].curve).toEqual([{ t: 96.5, d: 0.2 }]);
    expect(Array.from(st.regions[0].embA)).toEqual([0, 1]);
    expect(st.pieces.get(CD.pieceKey(95, 97)).emb).toEqual(Float32Array.from([1, 1]));
  });

  it('a retried chunk first drops what its killed attempt wrote; earlier chunks and pieces stay', () => {
    const f = tmp();
    CD.appendStore(f, [CD.regionLine(0, { start: 1, end: 2, emb: [1] }), CD.regionLine(90, { start: 91, end: 92, emb: [1] }), CD.pieceLine({ start: 1, end: 1.5, emb: [1] })]);
    expect(CD.pruneStore(f, 90)).toBe(1);
    const st = CD.readStore(f);
    expect(st.regions.map((r) => r.chunk)).toEqual([0]);
    expect(st.pieces.size).toBe(1);
    expect(CD.pruneStore(f, 90)).toBe(0);
  });
});

describe('turn cuts from curves measured earlier are the cuts of the whole-file split', () => {
  it('cutsFromCurves on the curves splitRegions would measure gives splitRegions\'s answer', () => {
    // Noise that depends on the window alone, so both runs measure the same vectors.
    const noise = (a, b, i) => 0.05 * Math.abs(Math.sin(a * 12.9898 + b * 78.233 + i * 3.7) * 43758.5453 % 1);
    const voice = (k, a, b) => Array.from({ length: 6 }, (_, i) => (i === k ? 1 : noise(a, b, i)));
    const regions = [{ start: 0, end: 9 }, { start: 10, end: 11 }, { start: 12, end: 40 }, { start: 41, end: 44 }];
    // two voices inside the third region: a turn at 25 s
    const embed = (a, b) => { const v = voice((a + b) / 2 < 25 && a >= 12 ? 0 : 1, a, b); const n = Math.hypot(...v); return v.map((x) => x / n); };
    const o = { W: 1.5, H: 0.25, lambda: 2 };
    const curves = regions.map((r) => (r.end - r.start >= 2 * o.W - 1e-9 ? contrastCurve(r, embed, o.W, o.H) : []));
    const a = splitRegions(regions, embed, o), b = cutsFromCurves(regions, curves, o);
    expect(b).toEqual(a);
    expect(a.cuts.some((c) => Math.abs(c.t - 25) <= 0.5)).toBe(true);   // the turn was found
  });
});

describe('the recorder runs the chunks as the audio arrives, and only the last one at End', () => {
  // The sidecar, faked: logs every request, answers a chunk with a region per 10 s of what it owns.
  const FAKE = `
const fs = require('fs'); let b = '';
process.stdin.on('data', (d) => { b += d; });
process.stdin.on('end', () => {
  const q = JSON.parse(b);
  fs.appendFileSync(process.env.QM_FAKE_LOG, JSON.stringify(q) + '\\n');
  const sec = fs.statSync(q.pcmPath).size / 32000;
  if (process.env.QM_FAKE_HANG === '1') setInterval(() => {}, 1000);   // answers, then never exits
  if (q.mode === 'chunk') {
    if (process.env.QM_FAKE_FAIL === '1') { process.stdout.write(JSON.stringify({ type: 'regions', regions: [], speakers: 0 }) + '\\n'); return; }
    // QM_FAKE_FAIL_ONCE=<ownFrom>: that stretch fails the first time it is asked for
    const once = process.env.QM_FAKE_FAIL_ONCE, mark = process.env.QM_FAKE_LOG + '.failed';
    if (once && Number(once) === q.ownFrom && !q.final && !fs.existsSync(mark)) { fs.writeFileSync(mark, ''); process.stdout.write(JSON.stringify({ type: 'regions', regions: [], speakers: 0 }) + '\\n'); return; }
    const to = q.final ? sec : Math.min(sec, q.ownTo);
    fs.appendFileSync(q.storePath, JSON.stringify({ t: 'r', c: q.ownFrom, s: q.ownFrom, e: to }) + '\\n');
    const regions = []; for (let t = 0, i = 0; t < to; t += 10, i++) regions.push({ start: t, end: Math.min(to, t + 10), speaker: i % 2 });
    process.stdout.write(JSON.stringify({ type: 'regions', regions, speakers: 2, centroids: [[1, 0], [0, 1]], chunk: { ownFrom: q.ownFrom, ownTo: to, pending: null, coveredSec: to, committed: 1, final: !!q.final } }) + '\\n');
    return;
  }
  const regions = []; for (let t = 0, i = 0; t < sec; t += 10, i++) regions.push({ start: t, end: Math.min(sec, t + 10), speaker: i % 2 });
  process.stdout.write(JSON.stringify({ type: 'regions', regions, speakers: 2, centroids: [[1, 0], [0, 1]] }) + '\\n');
});`;

  function sandbox(fail = false) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-chunked-'));
    const models = path.join(dir, 'models');
    mkdirSync(models);
    writeFileSync(path.join(models, 'sherpa-pyannote-segmentation-3-0.onnx'), 'x');
    writeFileSync(path.join(models, 'nemo_en_titanet_small.onnx'), 'x');
    writeFileSync(path.join(dir, 'fake.js'), FAKE);
    const keys = ['QM_MODEL_DIR', 'QM_DIARIZE_SCRIPT', 'QM_NODE_BIN', 'QM_FAKE_LOG', 'QM_FAKE_FAIL', 'QM_FAKE_HANG', 'QM_FAKE_FAIL_ONCE'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, { QM_MODEL_DIR: models, QM_DIARIZE_SCRIPT: path.join(dir, 'fake.js'), QM_NODE_BIN: process.execPath, QM_FAKE_LOG: path.join(dir, 'requests.ndjson'), QM_FAKE_FAIL: fail ? '1' : '0' });
    const pcm = path.join(dir, 'far.pcm');
    writeFileSync(pcm, Buffer.alloc(250 * 32000));   // 250 s: two whole chunks, then End
    const requests = () => readFileSync(path.join(dir, 'requests.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const done = () => { for (const [k, v] of Object.entries(saved)) { if (v == null) delete process.env[k]; else process.env[k] = v; } rmSync(dir, { recursive: true, force: true }); };
    return { pcm, requests, done };
  }
  const segments = [{ speaker: 'others', text: 'a', start: 2, end: 8 }, { speaker: 'others', text: 'b', start: 12, end: 18 }, { speaker: 'others', text: 'c', start: 200, end: 205 }];
  const quiet = () => { for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {}); };

  it('a chunk per whole stretch (90 s + 10 s of overlap ahead), then End reads only the rest', async () => {
    const box = sandbox();
    quiet();
    try {
      const res = await LocalMeetingStream.replay({ segments, pcmPath: box.pcm, clock: { engine: 'mac-native' }, chunked: true });
      const q = box.requests();
      expect(q.map((r) => [r.mode, r.ownFrom, r.ownTo, r.final])).toEqual([['chunk', 0, 90, false], ['chunk', 90, 180, false], ['chunk', 180, null, true]]);
      expect(q.every((r) => r.overlapSec === 10 && r.storePath === `${box.pcm}.units`)).toBe(true);
      // The first chunk starts behind (the whole recording is there) and catches up on two
      // voiceprint threads; the second keeps up on one of each; End, which the user waits on, has
      // half the cores (two to four) for both.
      const end = chunkConfig.endThreads();
      expect(q.map((r) => [r.boundaryThreads, r.embedThreads])).toEqual([[1, 2], [1, 1], [end, end]]);
      expect(res.stats.diarizationRuns.live.passes).toBe(2);
      expect(res.stats.diarizationRuns.final).toMatchObject({ kind: 'final', regions: 25 });
      expect(new Set(res.segments.map((s) => s.speaker))).toEqual(new Set(['Speaker 1', 'Speaker 2']));
      expect(existsSync(`${box.pcm}.units`)).toBe(false);   // the store never outlives the meeting
    } finally { box.done(); }
  }, 30000);

  it('a stretch that keeps failing stops the chunks, and End reads the meeting whole, as before', async () => {
    const box = sandbox(true);
    quiet();
    try {
      const m = new LocalMeetingStream();
      Object.assign(m, { startedAt: new Date(), _recording: true, _procs: [], _diarize: true, _segments: segments.map((s) => ({ ...s })), _pcmPath: box.pcm, _pcmRate: 16000, _engine: 'mac-native', _chunkedOn: true });
      m._chunked = m._newChunkState();
      for (let i = 0; i < 3; i++) expect(await m._chunkStep()).toBe(false);
      expect(m._chunked).toMatchObject({ frontier: 0, failures: 3, disabled: true });
      expect(console.warn.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/chunks stopped: the stretch from 0s failed 3 times — End reads the meeting whole/);
      process.env.QM_FAKE_FAIL = '0';
      await m.stop();
      const q = box.requests();
      expect(q.slice(0, 3).every((r) => r.mode === 'chunk' && r.ownFrom === 0)).toBe(true);
      expect(q[3].mode).toBeUndefined();   // the whole-file pass
    } finally { box.done(); }
  }, 30000);

  // The user's replay of a 38-minute meeting: the chunk at 1440 s finished its work in 19 s, then sat
  // until its time limit killed it with its answer unread, and End had to read the last 14 minutes.
  it('a pass that answers and then does not exit keeps its answer, and is stopped 3 s later', async () => {
    const box = sandbox();
    quiet();
    process.env.QM_FAKE_HANG = '1';
    try {
      const m = new LocalMeetingStream();
      m._pcmRate = 16000;
      const t0 = Date.now();
      const raw = await m._runDiarizeSidecar(box.pcm, { segModel: 's', embModel: 'e' }, null, 'chunk', { mode: 'chunk', storePath: `${box.pcm}.units`, ownFrom: 0, ownTo: 90, overlapSec: 10, pending: null }, { qos: 'normal' });
      expect(raw.length).toBe(9);   // a region per 10 s of the 90 s it owns
      expect(m._lastChunk).toMatchObject({ ownFrom: 0, ownTo: 90 });
      expect(Date.now() - t0).toBeLessThan(10000);   // not the 180 s time limit
      expect(m._diarRuns[0]).toMatchObject({ kind: 'chunk', killed: null, exit: 'SIGKILL', regions: 9 });
      expect(console.warn.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/diarizer chunk pass answered but had not exited 3s later — stopped it, its answer kept/);
    } finally { box.done(); }
  }, 30000);

  it('a replay tries a failed stretch again, as a meeting does, instead of handing End the rest', async () => {
    const box = sandbox();
    quiet();
    process.env.QM_FAKE_FAIL_ONCE = '90';
    try {
      const res = await LocalMeetingStream.replay({ segments, pcmPath: box.pcm, clock: { engine: 'mac-native' }, chunked: true });
      const q = box.requests();
      expect(q.map((r) => [r.ownFrom, r.ownTo, r.final])).toEqual([[0, 90, false], [90, 180, false], [90, 180, false], [180, null, true]]);
      expect(res.stats.diarizationRuns.live.passes).toBe(3);
    } finally { box.done(); }
  }, 30000);

  it('a fresh far-end file (the whisper fallback) starts the chunks over on it', async () => {
    const box = sandbox();
    quiet();
    try {
      const m = new LocalMeetingStream();
      Object.assign(m, { startedAt: new Date(), _recording: true, _procs: [], _diarize: true, _segments: [], _pcmPath: box.pcm, _pcmRate: 16000, _engine: 'whisper', _chunkedOn: true });
      m._chunked = m._newChunkState();
      expect(await m._chunkStep()).toBe(true);
      expect(m._chunked.frontier).toBe(90);
      const fresh = `${box.pcm}.2`;
      writeFileSync(fresh, Buffer.alloc(150 * 32000));
      m._pcmPath = fresh;
      expect(await m._chunkStep()).toBe(true);
      expect(m._chunked).toMatchObject({ pcmPath: fresh, storePath: `${fresh}.units`, frontier: 90 });
      expect(existsSync(`${box.pcm}.units`)).toBe(false);
      m._recording = false;
    } finally { box.done(); }
  }, 30000);
});

describe('wiring', () => {
  const lms = read('lib/localMeetingStream.js');
  it('on unless switched off, and then the live tick is the chunk tick', () => {
    expect(lms).toContain("this._chunkedOn = process.env.QM_DIARIZE_CHUNKED !== '0';");
    const saved = process.env.QM_DIARIZE_CHUNKED;
    try {
      delete process.env.QM_DIARIZE_CHUNKED;
      expect(new LocalMeetingStream()._chunkedOn).toBe(true);
      process.env.QM_DIARIZE_CHUNKED = '0';
      expect(new LocalMeetingStream()._chunkedOn).toBe(false);
    } finally { if (saved == null) delete process.env.QM_DIARIZE_CHUNKED; else process.env.QM_DIARIZE_CHUNKED = saved; }
    expect(lms).toMatch(/if \(this\._chunkedOn\) \{ this\._chunked = this\._newChunkState\(\); this\._scheduleLiveDiar\(CHUNK_POLL_MS\); return; \}/);
    expect(lms).toMatch(/async _liveDiarTick\(\) \{\s*if \(this\._chunked\) return this\._chunkTick\(\);/);
    expect(lms).toContain('this._chunked = null; this._lastChunk = null;');   // per meeting
  });

  it('the chunk module ships with the helper bundle', () => {
    const m = read('scripts/stage-whisper-helper.js').match(/const HELPER_FILES = \[([^\]]*)\]/);
    expect(m[1]).toContain("'chunk-diarize.js'");
  });

  it('the sidecar never reads the whole file in chunk mode', () => {
    const side = read('native/whisper-transcriber/diarize-audio.js');
    const branch = side.indexOf("if (mode === 'chunk') {");
    const whole = side.indexOf('samples = readPcmFloat(pcmPath)');
    expect(branch).toBeGreaterThan(0);
    expect(whole).toBeGreaterThan(branch);
  });
});
