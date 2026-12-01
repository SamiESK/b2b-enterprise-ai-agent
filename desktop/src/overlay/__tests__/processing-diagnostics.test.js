import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const mon = req(path.join(D, 'lib/resourceMonitor.js'));
const { describeProcessing } = req(path.join(D, 'lib/processingReceipt.js'));
const { LocalMeetingStream } = req(path.join(D, 'lib/localMeetingStream.js'));
const diag = req(path.join(D, 'lib/meetingDiagnostics.js'));

/**
 * WHAT THE TIME AFTER END COST, ON RECORD.
 *
 * A 38-minute meeting left a Mac "super slow" and freezing while it processed,
 * and its diagnostic bundle could not say why: it held what the pipeline
 * decided, not what it cost. Now the bundle holds the processing timeline
 * (each step after End), every diarizer pass with its own CPU time and peak
 * memory, the machine's memory headroom and the helpers' memory from Record
 * to the saved notes, and the clock anchors a replay needs.
 */

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('resourceMonitor', () => {
  it('reads ps, sysctl and /proc/meminfo', () => {
    expect(mon.parsePs('  4211  982341  97.4\n 4212 10240 0.0\njunk\n')).toEqual([{ pid: 4211, rssMB: 959, cpuPct: 97 }, { pid: 4212, rssMB: 10, cpuPct: 0 }]);
    expect(mon.parseDarwinSysctl('31\ntotal = 4096.00M  used = 2150.25M  free = 1945.75M  (encrypted)\n')).toEqual({ memAvailablePct: 31, swapUsedMB: 2150 });
    expect(mon.parseDarwinSysctl('7\ntotal = 8.00G  used = 2.50G  free = 5.50G')).toEqual({ memAvailablePct: 7, swapUsedMB: 2560 });
    expect(mon.parseDarwinSysctl('')).toEqual({});
    expect(mon.parseMeminfo('MemTotal: 16000000 kB\nMemAvailable:  4096000 kB\nSwapTotal: 2097152 kB\nSwapFree: 1048576 kB\n')).toEqual({ availMB: 4000, swapUsedMB: 1024 });
  });

  function fakes() {
    let t = 0;
    const kids = [{ role: 'transcriber', pid: 11 }];
    return {
      now: () => t,
      advance: async (ms) => { t += ms; await vi.advanceTimersByTimeAsync(ms); },
      kids,
      opts: {
        system: async () => ({ freeMB: 900 - t / 1000, totalMB: 16384, memAvailablePct: 40 - Math.floor(t / 10000), swapUsedMB: t > 20000 ? 512 : 0 }),
        app: () => ({ mb: 700 + t / 1000, cpuPct: 20, processes: 6 }),
        children: async (pids) => pids.map((pid) => ({ pid, rssMB: pid === 22 ? 957 : 120, cpuPct: pid === 22 ? 99 : 30 })),
        getChildren: () => kids,
      },
    };
  }

  it('samples now, every 15 s while recording, every 3 s from End, and stops clean', async () => {
    vi.useFakeTimers();
    const f = fakes();
    const m = mon.createResourceMonitor({ ...f.opts, now: f.now });
    m.start('recording');
    await vi.advanceTimersByTimeAsync(0);
    expect(m.size).toBe(1);
    await f.advance(15000);
    expect(m.size).toBe(2);
    // End: a diarizer pass appears, the pace quickens
    f.kids.push({ role: 'diarizer:final', pid: 22 });
    m.setPhase('processing');
    await vi.advanceTimersByTimeAsync(0);
    expect(m.size).toBe(3);
    await f.advance(9000);
    expect(m.size).toBe(6);
    const { samples, summary } = m.stop();
    expect(samples.map((s) => s.phase)).toEqual(['recording', 'recording', 'processing', 'processing', 'processing', 'processing']);
    expect(samples[2]).toMatchObject({ t: 15000, freeMB: 885, memAvailablePct: 39, app: { mb: 715 }, children: [{ role: 'transcriber', pid: 11, rssMB: 120 }, { role: 'diarizer:final', pid: 22, rssMB: 957, cpuPct: 99 }] });
    expect(summary.totalMB).toBe(16384);
    expect(summary.recording).toMatchObject({ samples: 2, minFreeMB: 885, peakAppMB: 715, peakChildMB: { transcriber: 120 } });
    expect(summary.processing).toMatchObject({ samples: 4, minMemAvailablePct: 38, maxSwapUsedMB: 512, peakChildMB: { transcriber: 120, 'diarizer:final': 957 } });
    // stopped means stopped
    await f.advance(60000);
    expect(m.size).toBe(6);
  });

  it('a sampler that throws costs its field, never the sample or the meeting', async () => {
    vi.useFakeTimers();
    const m = mon.createResourceMonitor({
      system: async () => { throw new Error('sysctl gone'); },
      app: () => { throw new Error('no app'); },
      children: async () => { throw new Error('ps gone'); },
      getChildren: () => [{ role: 'transcriber', pid: 1 }],
    });
    m.start();
    await vi.advanceTimersByTimeAsync(0);
    const { samples, summary } = m.stop();
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ phase: 'recording' });
    expect(samples[0].children).toBeUndefined();
    expect(summary.recording.peakChildMB).toEqual({});
  });

  it('is bounded, and the defaults are sparse while recording and dense after End', async () => {
    vi.useFakeTimers();
    const m = mon.createResourceMonitor({ system: () => ({ freeMB: 1 }), maxSamples: 3, intervals: { recording: 10, processing: 10 } });
    m.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(m.stop().samples).toHaveLength(3);
    expect(mon.INTERVALS).toEqual({ recording: 15000, processing: 3000 });
    expect(mon.MAX_SAMPLES).toBe(2000);
  });
});

describe('the processing receipt', () => {
  const processing = { totalMs: 368200, pollerMs: 200, recorderMs: 355000, summaryMs: 12400,
    steps: { drainMs: 3100, drains: [{ who: 'mac', ms: 3100, forced: false }], prepMs: 20, diarizationMs: 352000, namingMs: 100, voiceProfilesMs: 0, auditMs: 100, totalMs: 355000 } };
  const runs = { live: { passes: 7, cpuMs: 400000, longestMs: 120000, maxRssMB: 900, timedOut: 0, killedAtStop: true },
    final: { kind: 'final', audioMin: 38, ms: 352000, cpuMs: 396000, maxRssMB: 957, regions: 574, killed: null, stats: { timedOut: false } } };
  const resources = { totalMB: 16384, processing: { samples: 120, minMemAvailablePct: 31, maxSwapUsedMB: 2150, peakAppMB: 850, peakChildMB: { 'diarizer:final': 957, transcriber: 120 } } };

  it('says where the time after End went, and how much memory there was', () => {
    expect(describeProcessing({ processing, runs, resources })).toBe(
      'processing took 368.2s: speaker poller 0.2s, transcriber drain 3.1s, diarization 352.0s (final pass: 38 min of audio, cpu 396.0s, peak 957 MB; 7 live passes, longest 120.0s, peak 900 MB), naming 0.1s, audit 0.1s, notes 12.4s'
      + ' · after End: memory available 31% at lowest, swap 2.1 GB, QuickMind 850 MB, diarizer (final) 957 MB, transcriber 120 MB');
  });

  it('names a killed pass, a count out of time and a forced drain', () => {
    const line = describeProcessing({
      processing: { ...processing, steps: { ...processing.steps, drains: [{ who: 'mac', ms: 180000, forced: true }] } },
      runs: { live: { passes: 0 }, final: { ...runs.final, killed: 'timeout', regions: null, stats: { timedOut: true } } },
    });
    expect(line).toContain('transcriber drain 3.1s (force-stopped: mac)');
    expect(line).toContain('final pass: 38 min of audio, cpu 396.0s, peak 957 MB, count out of time, killed (timeout)');
  });

  it('works with what there is: a Windows machine (no helpers sampled), a cloud meeting (no diarizer)', () => {
    expect(describeProcessing({ processing: { totalMs: 5000, recorderMs: 4000, summaryMs: 900 }, resources: { totalMB: 8192, recording: { minFreeMB: 2048, peakChildMB: {} } } }))
      .toBe('processing took 5.0s: recorder 4.0s, notes 0.9s · while recording: 2.0 GB free at lowest of 8.0 GB');
    expect(describeProcessing({})).toBeNull();
  });
});

describe('the diarizer sidecar reports what each pass cost', () => {
  it('every regions message carries the OS\'s count of CPU time and peak memory — run for real on its no-models path', () => {
    const script = path.join(D, 'native/whisper-transcriber/diarize-audio.js');
    const out = execFileSync(process.execPath, [script], { input: JSON.stringify({ pcmPath: '/nope.pcm', segModel: '/nope', embModel: '/nope' }), encoding: 'utf8' });
    const regions = out.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.type === 'regions');
    expect(regions.regions).toEqual([]);
    expect(regions.usage).toMatchObject({ wallMs: expect.any(Number), cpuMs: expect.any(Number), maxRssMB: expect.any(Number) });
    expect(regions.usage.maxRssMB).toBeGreaterThan(5);   // a real Node process, in MB
  });

  it('the self-calibrated path adds where its time went', () => {
    const src = read('native/whisper-transcriber/diarize-audio.js');
    expect(src).toMatch(/const stats = \{ audioSec: \+audioSec, boundariesMs: t1 - t0, splitMs: r\.splitMs \?\? 0, embedMs: r\.embedMs \?\? 0, clusterMs: r\.clusterMs \?\? 0, sherpaRegions: segs\.length, founders: r\.founders \?\? 0, eligible: r\.eligible \?\? r\.founders \?\? 0, timedOut: !!r\.timedOut, peakMB: \{ audio: peakAudio, boundaries: peakBoundaries, \.\.\.\(r\.peakMB \|\| \{\}\) \}, provider: sdProvider \};/);
    expect(src).toMatch(/emit\(\{ type: 'regions', regions: r\.regions, speakers: r\.k, founderSec: MIN_FOUNDER_SEC, centroids: r\.centroids \|\| null, stats \}\);/);
    expect(src).toMatch(/out\.maxRssMB = Math\.round\(u\.maxRSS \/ 1024\);/);
  });
});

describe('the recorder keeps every pass, the timeline after End, and its clocks', () => {
  const FAKE = `
const fs = require('fs'); let b = '';
process.stdin.on('data', (d) => { b += d; });
process.stdin.on('end', () => {
  const q = JSON.parse(b); const sec = fs.statSync(q.pcmPath).size / 32000; const regions = [];
  for (let t = 0, i = 0; t < sec; t += 10, i++) regions.push({ start: t, end: Math.min(sec, t + 10), speaker: i % 2 });
  process.stdout.write(JSON.stringify({ type: 'regions', regions, speakers: 2, founderSec: 1.5, stats: { audioSec: sec, boundariesMs: 7 }, usage: { wallMs: 9, cpuMs: 3100, maxRssMB: 444 } }) + '\\n');
});`;

  function env(dir) {
    const models = path.join(dir, 'models');
    mkdirSync(models);
    writeFileSync(path.join(models, 'sherpa-pyannote-segmentation-3-0.onnx'), 'x');
    writeFileSync(path.join(models, 'nemo_en_titanet_small.onnx'), 'x');
    writeFileSync(path.join(dir, 'fake.js'), FAKE);
    const saved = { QM_MODEL_DIR: process.env.QM_MODEL_DIR, QM_DIARIZE_SCRIPT: process.env.QM_DIARIZE_SCRIPT, QM_NODE_BIN: process.env.QM_NODE_BIN };
    Object.assign(process.env, { QM_MODEL_DIR: models, QM_DIARIZE_SCRIPT: path.join(dir, 'fake.js'), QM_NODE_BIN: process.execPath });
    return () => { for (const [k, v] of Object.entries(saved)) { if (v == null) delete process.env[k]; else process.env[k] = v; } };
  }

  it('stop() records each step after End, the final pass\'s cost and the clock anchors', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-proc-'));
    const restore = env(dir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const pcm = path.join(dir, 'far.pcm');
      writeFileSync(pcm, Buffer.alloc(30 * 32000));
      const T0 = 1_760_000_000_000;
      const res = await LocalMeetingStream.replay({
        segments: [{ speaker: 'others', text: 'one', start: 1, end: 8 }, { speaker: 'others', text: 'two', start: 11, end: 18 }, { speaker: 'Me', text: 'me', start: 20, end: 22 }],
        pcmPath: pcm, clock: { engine: 'mac-native', startedAtMs: T0, helperEpochWallMs: T0 + 5, pcmStartOffset: 0.25 },
      });
      const st = res.stats;
      expect(Object.keys(st.timeline)).toEqual(['drains', 'drainMs', 'prepMs', 'diarizationMs', 'namingMs', 'voiceProfilesMs', 'auditMs', 'totalMs']);
      for (const k of ['drainMs', 'prepMs', 'diarizationMs', 'namingMs', 'voiceProfilesMs', 'auditMs', 'totalMs']) expect(Number.isFinite(st.timeline[k]), k).toBe(true);
      expect(st.diarizationRuns.final).toMatchObject({ kind: 'final', audioMin: 0.5, cpuMs: 3100, maxRssMB: 444, regions: 3, killed: null, exit: 0, stats: { boundariesMs: 7 } });
      expect(st.diarizationRuns.live).toMatchObject({ passes: 0, killedAtStop: false });
      expect(st.clock).toEqual({ engine: 'mac-native', startedAtMs: T0, helperEpochWallMs: T0 + 5, pcmStartOffset: 0.25, pcmRate: 16000 });
      // and the pass's own line, with its cost
      expect(console.log.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/\[localMeeting\] diarizer final pass: 0\.5 min of audio in [\d.]+s, cpu 3\.1s, peak 444 MB, 3 regions/);
    } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
  }, 30000);

  it('a pass killed by its time limit, or by End, says so; the live passes are summed', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const m = new LocalMeetingStream();
    m._recordDiarizeRun({ kind: 'live', audioSec: 600, ms: 90000, exit: 0, killed: null, regions: [1, 2], usage: { cpuMs: 88000, maxRssMB: 450 } });
    m._recordDiarizeRun({ kind: 'live', audioSec: 1800, ms: 30000, exit: 'SIGKILL', killed: 'stop', regions: null, usage: null });
    m._recordDiarizeRun({ kind: 'final', audioSec: 2280, ms: 1428000, exit: 'SIGKILL', killed: 'timeout', regions: null, usage: null });
    expect(console.log.mock.calls.map((c) => c.join(' '))).toEqual([
      '[localMeeting] diarizer live pass: 10 min of audio in 90.0s, cpu 88.0s, peak 450 MB, 2 regions',
      '[localMeeting] diarizer live pass: 30 min of audio in 30.0s, no regions — killed (stop)',
      '[localMeeting] diarizer final pass: 38 min of audio in 1428.0s, no regions — killed (timeout)',
    ]);
    expect(m._diarizeRunsSummary()).toEqual({
      live: { passes: 2, cpuMs: 88000, longestMs: 90000, maxRssMB: 450, timedOut: 0, killedAtStop: true },
      final: { kind: 'final', audioMin: 38, ms: 1428000, exit: 'SIGKILL', killed: 'timeout', regions: null, cpuMs: null, maxRssMB: null },
    });
    // stop() marks the live child it kills, before it kills it
    const stop = read('lib/localMeetingStream.js');
    expect(stop).toContain("if (this._liveDiarChild) { this._liveDiarKilledAtStop = true; try { this._liveDiarChild.kill('SIGKILL'); } catch {} this._liveDiarChild = null; }");
    // a chunk running when End comes is stopped the same way (docs/adr/0026)
    expect(stop).toContain("const killed = timedOut ? 'timeout' : (kind !== 'final' && this._liveDiarKilledAtStop ? 'stop' : null);");
  });

  it('names the helpers running now, and hands its clock history to the bundle only', () => {
    const m = new LocalMeetingStream();
    m._procs = [{ speaker: 'Me', child: { pid: 11 } }, { speaker: null, child: { pid: 12 } }];
    m._sidecars.set({ pid: 22 }, 'live');
    expect(m.childPids()).toEqual([{ role: 'transcriber:Me', pid: 11 }, { role: 'transcriber', pid: 12 }, { role: 'diarizer:live', pid: 22 }]);
    m._engine = 'whisper'; m.startedAt = new Date(1000); m._farClocks = [{ wallMs: 2000, segSec: 0.5004 }, { wallMs: 3000, segSec: 1.5 }];
    expect(m.replayClock()).toEqual({ engine: 'whisper', startedAtMs: 1000, helperEpochWallMs: null, pcmStartOffset: null, pcmRate: 16000, farClocks: [[2000, 0.5], [3000, 1.5]] });
    // the history is NOT in the stats (they go to the server with the transcript)
    expect(read('lib/localMeetingStream.js')).toContain('clock: this._clockInfo(),');
  });

  it('a replay finds the models where it is told (QM_MODEL_DIR) and logs the audio file\'s offset', () => {
    const src = read('lib/localMeetingStream.js');
    expect(src).toContain('if (process.env.QM_MODEL_DIR) return process.env.QM_MODEL_DIR;');
    expect(src).toContain("console.log(`[localMeeting:mac] far-end audio file starts at ${this._pcmStartOffset}s on the helper clock (${this._pcmRate} Hz)`);");
  });
});

describe('main keeps it for every stop path', () => {
  const ipc = read('ipc/meeting.js');
  it('samples from Record (after the recorder starts) to the saved notes, denser from End', () => {
    expect(ipc).toMatch(/_resources = createResourceMonitor\(\{ app: _appMetrics, getChildren: \(\) => \(_recorder && typeof _recorder\.childPids === 'function' \? _recorder\.childPids\(\) : \[\]\) \}\);\s*_resources\.start\('recording'\);/);
    expect(ipc.indexOf("_resources.start('recording')")).toBeGreaterThan(ipc.indexOf('const ok = await _recorder.start('));
    const track = ipc.slice(ipc.indexOf('function _trackProcessing('), ipc.indexOf('function _broadcastMeeting('));
    expect(track).toContain("_proc = { startedAtMs: _processingSince, pollerMs: null, recorderMs: null, summaryMs: null };");
    expect(track).toContain("if (_resources) _resources.setPhase('processing');");
  });

  it('times the four shared steps: poller, recorder, notes; and keeps the recorder\'s clock', () => {
    expect(ipc).toMatch(/const s = await poller\.stop\(\);\s*if \(_proc\) _proc\.pollerMs = Date\.now\(\) - t0;/);
    expect(ipc).toMatch(/const result = await r\.stop\(\);\s*if \(_proc\) _proc\.recorderMs = Date\.now\(\) - t0;/);
    expect(ipc).toContain("_lastReplayClock = r && typeof r.replayClock === 'function' ? r.replayClock() : null;");
    expect(ipc).toContain('try { return await _summarizeCounted(result); } finally { if (proc) proc.summaryMs = Date.now() - t0; }');
  });

  it('the finish stops the samples even with no bundle, writes the files, and logs the receipt before the tap closes', () => {
    const fin = ipc.slice(ipc.indexOf('function _finishDiagnostics('), ipc.indexOf('// ── WHEN THE MEETING IS OVER'));
    expect(fin.indexOf('_resources.stop()')).toBeLessThan(fin.indexOf('if (!d) return;'));
    expect(fin).toContain('if (res && res.samples.length) d.writeJson(RESOURCES_FILE, res.samples);');
    expect(fin).toContain('if (replayClock) d.writeJson(CLOCK_FILE, replayClock);');
    expect(fin).toContain('const receipt = describeProcessing({ processing, runs: result?.stats?.diarizationRuns, resources: res && res.summary });');
    expect(fin.indexOf("console.log(`[meeting] ${receipt}`)")).toBeLessThan(fin.indexOf('d.finalize('));
    expect(fin).toContain('if (processing || res) d.note({ processing, resources: res ? res.summary : null });');
    expect(diag.RESOURCES_FILE).toBe('resources.json');
    expect(diag.CLOCK_FILE).toBe('clock.json');
  });
});
