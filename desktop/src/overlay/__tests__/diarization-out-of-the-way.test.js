import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const { LocalMeetingStream } = req(path.join(D, 'lib/localMeetingStream.js'));
const SIDE = req(path.join(D, 'native/whisper-transcriber/diarize-audio.js'))._internal;

/**
 * KEEP THE SPEAKER WORK OUT OF THE USER'S WAY (Phase 4, docs/adr/0026).
 *
 *   1. A chunk while the meeting runs goes to the Mac's efficiency cores
 *      (background QoS): it keeps up with the audio there and never competes
 *      with the meeting app or the user's work. Behind, it catches up at full
 *      speed; the final chunk, which the user waits on, runs at full speed.
 *   2. The chunks measure a long turn in pieces of 10 s at most, so a chunk's
 *      memory does not depend on the meeting's longest monologue.
 *   3. The models can be tried on Apple's ML hardware (QM_DIARIZE_PROVIDER),
 *      with the CPU as the fallback, and the replay compares the two.
 */

afterEach(() => { vi.restoreAllMocks(); });

describe('where a chunk runs', () => {
  function recorder(seconds) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-qos-'));
    const pcm = path.join(dir, 'far.pcm');
    writeFileSync(pcm, Buffer.alloc(seconds * 32000));
    const m = new LocalMeetingStream();
    Object.assign(m, { startedAt: new Date(), _recording: true, _procs: [], _diarize: true, _segments: [], _pcmPath: pcm, _pcmRate: 16000, _engine: 'mac-native', _chunkedOn: true, _diarModels: { segModel: 's', embModel: 'e' } });
    m._chunked = m._newChunkState();
    const calls = [];
    m._runDiarizeSidecar = async (p, models, onSpawn, kind, extra, opts) => {
      calls.push({ kind, ownFrom: extra && extra.ownFrom, final: extra && extra.final, qos: opts && opts.qos });
      m._lastChunk = { ownFrom: extra.ownFrom, ownTo: extra.final ? seconds : extra.ownTo, pending: null, coveredSec: extra.ownTo, final: !!extra.final };
      return [];
    };
    return { m, calls, done: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('keeping up with the meeting: the efficiency cores', async () => {
    const r = recorder(105);   // one whole stretch (90 s + 10 s ahead), nothing waiting behind it
    try {
      expect(await r.m._chunkStep()).toBe(true);
      expect(r.calls).toEqual([{ kind: 'chunk', ownFrom: 0, final: false, qos: 'background' }]);
    } finally { r.done(); }
  });

  it('fallen behind (more than two stretches waiting): full speed until it has caught up', async () => {
    const r = recorder(250);
    try {
      await r.m._chunkStep();   // 250 s waiting: behind
      await r.m._chunkStep();   // 160 s waiting: keeping up again
      expect(r.calls.map((c) => c.qos)).toEqual(['normal', 'background']);
    } finally { r.done(); }
  });

  it('the final chunk, which the user waits on, runs at full speed', () => {
    const lms = read('lib/localMeetingStream.js');
    expect(lms).toContain("const raw = await this._runDiarizeSidecar(pcmPath, models, null, 'final', this._chunkRequest(true), { qos: 'normal' });");
    // the whole-file pass keeps the priority it always had
    expect(lms).toContain("const raw = await this._runDiarizeSidecar(pcmPath, models, null, 'final');");
  });

  it('background is taskpolicy -b on macOS, with the binary resolved; full speed is not deprioritised', () => {
    const lms = read('lib/localMeetingStream.js');
    expect(lms).toContain("const TASKPOLICY = '/usr/sbin/taskpolicy';");
    expect(lms).toContain("const bgBin = qos === 'background' && _hasTaskpolicy() ? _resolveBin(nodeBin) : null;");
    expect(lms).toContain("const child = bgBin ? spawn(TASKPOLICY, ['-b', bgBin, script], opts) : spawn(nodeBin, [script], opts);");
    expect(lms).toContain("if (qos !== 'normal') _deprioritize(child);");
    expect(lms).toMatch(/_taskpolicy = process\.platform === 'darwin' && fs\.existsSync\(TASKPOLICY\)/);
  });

  it('each pass says where it ran', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const m = new LocalMeetingStream();
    m._recordDiarizeRun({ kind: 'chunk', audioSec: 110, ms: 41000, exit: 0, killed: null, regions: [1, 2], usage: null, qos: 'background' });
    m._recordDiarizeRun({ kind: 'final', audioSec: 40, ms: 6000, exit: 0, killed: null, regions: [1], usage: null, qos: 'normal' });
    expect(console.log.mock.calls.map((c) => c.join(' '))).toEqual([
      '[localMeeting] diarizer chunk pass: 1.8 min of audio in 41.0s, 2 regions (efficiency cores)',
      '[localMeeting] diarizer final pass: 0.7 min of audio in 6.0s, 1 regions (full speed)',
    ]);
    expect(m._diarRuns[0]).toMatchObject({ kind: 'chunk', qos: 'background' });
  });

  it('off the Mac a chunk that keeps up runs below normal priority, and says so, not "efficiency cores"', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-ran-'));
    const keys = ['QM_DIARIZE_SCRIPT', 'QM_NODE_BIN'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      const pcm = path.join(dir, 'far.pcm');
      writeFileSync(pcm, Buffer.alloc(10 * 32000));
      writeFileSync(path.join(dir, 'fake.js'), "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'regions', regions: [] }) + '\\n'));");
      Object.assign(process.env, { QM_DIARIZE_SCRIPT: path.join(dir, 'fake.js'), QM_NODE_BIN: process.execPath });
      const m = new LocalMeetingStream();
      await m._runDiarizeSidecar(pcm, { segModel: 's', embModel: 'e' }, null, 'chunk', { mode: 'chunk', ownFrom: 0, ownTo: 90, overlapSec: 10 }, { qos: 'background' });
      const onMac = process.platform === 'darwin' && existsSync('/usr/sbin/taskpolicy');
      expect(m._diarRuns[0].qos).toBe(onMac ? 'background' : 'low');
      if (!onMac) expect(console.log.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/diarizer chunk pass: .*\(below normal priority\)/);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a long turn is measured in pieces', () => {
  // An extractor, faked: a voiceprint that says how many samples it was given.
  function extractor() {
    const sizes = [];
    return {
      sizes,
      ext: {
        createStream: () => { const st = { n: 0, acceptWaveform({ samples }) { st.n = samples.length; }, inputFinished() {} }; return st; },
        isReady: () => true,
        compute: (st) => { sizes.push(st.n); return Float32Array.from([st.n, 1, 0]); },
      },
    };
  }
  const SR = 16000;
  const samples = new Float32Array(SR * 100);

  it('a 50 s span with 20 s pieces: three equal pieces, and the mean of their unit voiceprints', () => {
    const { ext, sizes } = extractor();
    const r = SIDE.embedSpan(ext, samples, SR, 0, 0, 50, 20);
    expect(sizes).toEqual([266666, 266666, 266668]);
    expect(r.sec).toBe(50);
    const unit = (n) => { const l = Math.hypot(n, 1); return [n / l, 1 / l, 0]; };
    const want = [0, 1, 2].map((i) => (unit(266666)[i] * 2 + unit(266668)[i]) / 3);
    Array.from(r.v).forEach((x, i) => expect(x).toBeCloseTo(want[i], 6));
  });

  it('whole (no pieces, the whole-file pass): one input, its middle 60 s past a minute', () => {
    const { ext, sizes } = extractor();
    SIDE.embedSpan(ext, samples, SR, 0, 0, 50);
    SIDE.embedSpan(ext, samples, SR, 0, 0, 90);
    expect(sizes).toEqual([50 * SR, 60 * SR]);
  });

  it('past a minute in pieces: the middle minute, in three', () => {
    const { ext, sizes } = extractor();
    SIDE.embedSpan(ext, samples, SR, 0, 0, 90, 20);
    expect(sizes).toEqual([320000, 320000, 320000]);
  });

  it('the boundary model has one reference, so dropping it frees it', () => {
    // A `const made = onProvider(...)` holder kept the model alive after `sd = null`: a chunk on
    // real speech peaked at 378 MB instead of 279 until the holder went.
    const src = read('native/whisper-transcriber/diarize-audio.js');
    expect(src).not.toMatch(/const \w+ = onProvider\(\(\w+\) => new sherpa\.OfflineSpeakerDiarization/);
    expect(src.match(/\(\{ obj: sd, provider(: sdProvider)? \} = onProvider\(/g)).toHaveLength(2);
  });

  it('the chunks use 10 s pieces; the whole-file pass does not', () => {
    expect(SIDE.CHUNK_PIECE_SEC).toBe(10);
    const src = read('native/whisper-transcriber/diarize-audio.js');
    expect(src).toContain('const r = embedSpan(ext, span.samples, sampleRate, span.baseSample, a, b, CHUNK_PIECE_SEC);');
    expect(src).toContain('const r = embedSpan(ext, samples, sampleRate, 0, a, b);');
  });
});

describe('the models on another provider, on trial', () => {
  it('the CPU unless asked; a provider that will not load falls back to the CPU and says so', () => {
    expect(SIDE.PROVIDER).toBe('cpu');
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const made = [];
    const r = SIDE.onProvider((p) => { made.push(p); return { p }; });
    expect(r).toEqual({ obj: { p: 'cpu' }, provider: 'cpu' });
    expect(made).toEqual(['cpu']);
    err.mockRestore();
  });

  it('only cpu or coreml is taken from the environment', () => {
    const out = (v) => execFileSync(process.execPath, ['-e', `process.env.QM_DIARIZE_PROVIDER=${JSON.stringify(v)}; process.stdout.write(require(${JSON.stringify(path.join(D, 'native/whisper-transcriber/diarize-audio.js'))})._internal.PROVIDER)`], { encoding: 'utf8' });
    expect(out('coreml')).toBe('coreml');
    expect(out('CoreML')).toBe('coreml');
    expect(out('cuda')).toBe('cpu');
  });

  it('the replay runs the CPU and the provider side by side and lists the lines they disagree on', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-prov-'));
    try {
      const models = path.join(dir, 'models');
      mkdirSync(models);
      writeFileSync(path.join(models, 'sherpa-pyannote-segmentation-3-0.onnx'), 'x');
      writeFileSync(path.join(models, 'nemo_en_titanet_small.onnx'), 'x');
      // On coreml, the last ten seconds go to the other voice.
      writeFileSync(path.join(dir, 'fake.js'), `
const fs = require('fs'); let b = '';
process.stdin.on('data', (d) => { b += d; });
process.stdin.on('end', () => {
  const q = JSON.parse(b); const sec = fs.statSync(q.pcmPath).size / 32000; const prov = process.env.QM_DIARIZE_PROVIDER || 'cpu';
  const regions = []; for (let t = 0, i = 0; t < sec; t += 10, i++) regions.push({ start: t, end: Math.min(sec, t + 10), speaker: (prov === 'coreml' && t >= 50) ? 0 : i % 2 });
  process.stdout.write(JSON.stringify({ type: 'regions', regions, speakers: 2, stats: { provider: prov }, usage: { wallMs: 5, cpuMs: prov === 'coreml' ? 900 : 4000, maxRssMB: 200 } }) + '\\n');
});`);
      const b = path.join(dir, '2026-10-18T16-16-51-706Z');
      mkdirSync(b);
      writeFileSync(path.join(b, 'far-end.pcm'), Buffer.alloc(60 * 32000));
      writeFileSync(path.join(b, 'segments.json'), JSON.stringify([
        { speaker: 'others', start: 2, end: 8, text: 'one' }, { speaker: 'others', start: 12, end: 18, text: 'two' },
        { speaker: 'others', start: 22, end: 28, text: 'three' }, { speaker: 'others', start: 52, end: 58, text: 'six' },
      ]));
      writeFileSync(path.join(b, 'meta.json'), JSON.stringify({ stats: { engine: 'mac-native', clock: { engine: 'mac-native', startedAtMs: 1, helperEpochWallMs: 1, pcmStartOffset: 0, pcmRate: 16000 } } }));
      const out = path.join(dir, 'r.json');
      const text = execFileSync(process.execPath, [path.join(D, 'scripts/eval-speakers.js'), 'replay', b, '--compare-provider', 'coreml', '--models', models, '--sidecar', path.join(dir, 'fake.js'), '--out', out], { encoding: 'utf8', env: { ...process.env, QM_DIARIZE: '1' } });
      expect(text).toMatch(/\[whole-file, cpu\]/);
      expect(text).toMatch(/\[whole-file, coreml\]/);
      expect(text).toMatch(/models ran on: coreml/);
      expect(text).toMatch(/whole-file, coreml vs whole-file, cpu: 4 far-end lines — the same speaker on 3, a different one on 1/);
      expect(text).toMatch(/DIFFER 0:52 \(6\.0s\) "six" — whole-file, cpu Speaker 2, whole-file, coreml Speaker 1/);
      const rep = JSON.parse(readFileSync(out, 'utf8'));
      expect(rep.results[0].cpu.finalPass).toMatchObject({ cpuMs: 4000 });
      expect(rep.results[0].coreml.finalPass).toMatchObject({ cpuMs: 900 });
      expect(rep.results[0].compare).toMatchObject({ same: 3, differ: 1 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);
});
