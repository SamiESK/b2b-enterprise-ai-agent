import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const RUNNER = path.join(DESKTOP, 'scripts', 'eval-speakers.js');

/**
 * THE CORPUS RUNNER IS USABLE WITHOUT THE MODELS, UP TO THE POINT IT NEEDS THEM.
 *
 * `init` builds a truth skeleton from a bundle's segments.json (far-end lines
 * only, roster from the observations); `run` refuses clearly without models
 * or truth. The diarizer itself cannot run here. The bundle writes
 * segments.json so init has something to read.
 */

describe('the bundle', () => {
  it('writes segments.json at finalize (speaker, times, text, confidence, flags)', () => {
    expect(read('ipc/meeting.js')).toContain("d.writeJson(SEGMENTS_FILE, segs.map((s) => ({ speaker: s.speaker, start: s.start, end: s.end, text: s.text, confidence: s.confidence, flags: s.flags })));");
    expect(read('lib/meetingDiagnostics.js')).toContain("const SEGMENTS_FILE = 'segments.json';");
  });
});

describe('eval-speakers init', () => {
  it('makes a truth.json skeleton: far-end lines only, roster from the observations, refuses to overwrite', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-eval-'));
    try {
      writeFileSync(path.join(dir, 'far-end.pcm'), Buffer.alloc(32000));
      writeFileSync(path.join(dir, 'segments.json'), JSON.stringify([
        { speaker: 'Me', start: 0, end: 3, text: 'hi' },
        { speaker: 'Speaker 1', start: 3.123, end: 9.5, text: 'hello back', confidence: 0.85 },
        { speaker: 'Speaker 2', start: 10, end: 14, text: 'and me' },
      ]));
      writeFileSync(path.join(dir, 'observations.ndjson'), [
        JSON.stringify({ meta: { v: 1 } }),
        JSON.stringify({ participant: { pid: 'p1', name: 'Sami', self: true } }),
        JSON.stringify({ participant: { pid: 'p2', name: 'John Smith', self: false } }),
        JSON.stringify({ obs: { tMs: 1000, speaking: ['p2'], muted: [] } }),
      ].join('\n') + '\n');
      const out = execFileSync(process.execPath, [RUNNER, 'init', dir], { encoding: 'utf8' });
      expect(out).toContain('2 turn(s), roster John Smith');
      const truth = JSON.parse(readFileSync(path.join(dir, 'truth.json'), 'utf8'));
      expect(truth.roster).toEqual(['John Smith']);
      expect(truth.turns).toEqual([
        { start: 3.12, end: 9.5, speaker: 'Speaker 1', text: 'hello back' },
        { start: 10, end: 14, speaker: 'Speaker 2', text: 'and me' },
      ]);
      // refuses to overwrite a truth someone has corrected
      let code = 0; try { execFileSync(process.execPath, [RUNNER, 'init', dir], { stdio: 'pipe' }); } catch (e) { code = e.status; }
      expect(code).toBe(2);
      expect(existsSync(path.join(dir, 'truth.json'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('run without models explains what to do; bad usage exits 2', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-eval-'));
    try {
      writeFileSync(path.join(dir, 'far-end.pcm'), Buffer.alloc(32000));
      let err = '';
      try { execFileSync(process.execPath, [RUNNER, 'run', dir, '--models', path.join(dir, 'nowhere')], { stdio: 'pipe', env: { ...process.env, HOME: dir, APPDATA: dir } }); }
      catch (e) { err = String(e.stderr || ''); expect(e.status).toBe(2); }
      expect(err).toMatch(/models not found/);
      let usage = 0; try { execFileSync(process.execPath, [RUNNER, 'bogus'], { stdio: 'pipe' }); } catch (e) { usage = e.status; }
      expect(usage).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ── replay and bench (the long-meeting work's Phase 0) ───────────────────────
//
// A fake sidecar stands in for the speech models: it answers like
// diarize-audio.js, with two voices taking 10 s turns over whatever audio it is
// given, and reports the cost a real pass would.
const FAKE_SIDECAR = `
const fs = require('fs');
let buf = '';
process.stdin.on('data', (d) => { buf += d; });
process.stdin.on('end', () => {
  const req = JSON.parse(buf);
  const sec = fs.statSync(req.pcmPath).size / 32000;
  const regions = [];
  for (let t = 0, i = 0; t < sec; t += 10, i++) regions.push({ start: t, end: Math.min(sec, t + 10), speaker: i % 2 });
  process.stdout.write(JSON.stringify({ type: 'regions', regions, speakers: 2, founderSec: 1.5, centroids: null,
    stats: { audioSec: sec, boundariesMs: 5, splitMs: 1, embedMs: 2, clusterMs: 3, sherpaRegions: regions.length, founders: regions.length, eligible: regions.length, timedOut: false, budgetMs: req.budgetMs },
    usage: { wallMs: 10, cpuMs: 4200, maxRssMB: 123 } }) + '\\n');
});`;

const lib = createRequire(import.meta.url)(RUNNER);

function fixtureDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-eval-'));
  const models = path.join(dir, 'models');
  mkdirSync(models);
  writeFileSync(path.join(models, 'sherpa-pyannote-segmentation-3-0.onnx'), 'x');
  writeFileSync(path.join(models, 'nemo_en_titanet_small.onnx'), 'x');
  writeFileSync(path.join(dir, 'fake-sidecar.js'), FAKE_SIDECAR);
  return { dir, models, sidecar: path.join(dir, 'fake-sidecar.js') };
}

/** A 60 s meeting: Dana speaks [0,10) [20,30) [40,50), Lee the other tens; the saved transcript has
 *  names on some lines, "others" on the rest, and one WRONG name (52–58 s is Lee, saved as Dana). */
function makeBundle(dir) {
  const b = path.join(dir, '2026-10-18T16-16-51-706Z');
  mkdirSync(b);
  writeFileSync(path.join(b, 'far-end.pcm'), Buffer.alloc(60 * 32000));
  const T0 = 1_760_000_000_000;
  writeFileSync(path.join(b, 'segments.json'), JSON.stringify([
    { speaker: 'Me', start: 0.5, end: 1.5, text: 'hi all' },
    { speaker: 'others', start: 2, end: 8, text: 'Dana talks first' },
    { speaker: 'Lee Park', start: 12, end: 18, text: 'Lee answers' },
    { speaker: 'others', start: 22, end: 28, text: 'Dana again' },
    { speaker: 'Lee Park', start: 32, end: 38, text: 'Lee again' },
    { speaker: 'Dana Ruiz', start: 42, end: 48, text: 'Dana a third time' },
    { speaker: 'Dana Ruiz', start: 52, end: 58, text: 'actually Lee' },
  ]));
  const rows = [{ meta: { v: 1, app: 'Google Meet', source: 'meet_mac', startedAtEpochMs: T0 } },
    { participant: { pid: 'p1', name: 'Sami Eskirjeh', self: true } },
    { participant: { pid: 'p2', name: 'Dana Ruiz', self: false } },
    { participant: { pid: 'p3', name: 'Lee Park', self: false } }];
  for (let t = 0; t < 60; t++) rows.push({ obs: { tMs: t * 1000, wallMs: T0 + t * 1000, speaking: [Math.floor(t / 10) % 2 === 0 ? 'p2' : 'p3'], muted: [] } });
  writeFileSync(path.join(b, 'observations.ndjson'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(b, 'meta.json'), JSON.stringify({ startedAt: new Date(T0).toISOString(),
    stats: { engine: 'mac-native', clock: { engine: 'mac-native', startedAtMs: T0, helperEpochWallMs: T0, pcmStartOffset: 0, pcmRate: 16000 } } }));
  return b;
}

describe('eval-speakers replay: a saved meeting through the app\'s own stop pipeline', () => {
  it('names the lines the screen and the voices agree on, reports a changed name, and never touches the bundle\'s audio', () => {
    const { dir, models, sidecar } = fixtureDir();
    try {
      const b = makeBundle(dir);
      const out = path.join(dir, 'replay.json');
      const text = execFileSync(process.execPath, [RUNNER, 'replay', b, '--models', models, '--sidecar', sidecar, '--out', out], { encoding: 'utf8', env: { ...process.env, QM_DIARIZE: '1' } });
      expect(text).toMatch(/clock: as recorded/);
      expect(text).toMatch(/diarization: 2 speaker\(s\) from 6 regions in [\d.]+s \(cpu 4\.2s, peak 123 MB\)/);
      expect(text).toMatch(/far-end lines: 6 — same 3, newly named 2, unnamed 0, CHANGED 1, LOST 0/);
      expect(text).toMatch(/CHANGED 0:52 "actually Lee" — Dana Ruiz → Lee Park/);
      const rep = JSON.parse(readFileSync(out, 'utf8'));
      expect(rep.results[0].counts).toEqual({ same: 3, named: 2, unnamed: 0, changed: 1, lost: 0 });
      expect(rep.results[0].finalPass).toMatchObject({ kind: 'final', cpuMs: 4200, maxRssMB: 123, regions: 6 });
      expect(Object.keys(rep.results[0].timeline)).toEqual(expect.arrayContaining(['drainMs', 'prepMs', 'diarizationMs', 'namingMs', 'voiceProfilesMs', 'auditMs', 'totalMs']));
      // The bundle keeps its audio: the pipeline consumed a copy.
      expect(existsSync(path.join(b, 'far-end.pcm'))).toBe(true);
      expect(readFileSync(path.join(b, 'far-end.pcm')).length).toBe(60 * 32000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  it('a bundle older than clock.json gets its clock rebuilt, the audio offset estimated from the audio itself', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-eval-'));
    try {
      // Voice (a 300 Hz tone) on the FILE clock at [3,9) and [20,26); the lines say [3.8,9.8) and [20.8,26.8):
      // the file starts 0.8 s into the segment clock.
      const pcm = Buffer.alloc(40 * 32000);
      for (const [a, b] of [[3, 9], [20, 26]]) for (let i = a * 16000; i < b * 16000; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 300 * i / 16000)), i * 2);
      const f = path.join(dir, 'far.pcm');
      writeFileSync(f, pcm);
      const lines = [{ speaker: 'others', start: 3.8, end: 9.8 }, { speaker: 'Dana', start: 20.8, end: 26.8 }, { speaker: 'Me', start: 0, end: 30 }];
      const est = lib.estimatePcmOffset(f, lines.filter((s) => s.speaker !== 'Me'));
      expect(est.offset).toBeCloseTo(0.8, 5);
      expect(est.match).toBeGreaterThan(0.95);
      const clock = lib.replayClockFor({ meta: { startedAt: '2026-10-18T16:16:51.706Z', stats: { engine: 'mac-native' } }, obs: { meta: { startedAtEpochMs: 1760804211706 } }, pcmPath: f, saved: lines });
      expect(clock).toMatchObject({ engine: 'mac-native', exact: false, startedAtMs: 1760804211706, helperEpochWallMs: 1760804211706, pcmStartOffset: 0.8 });
      // clock.json, when there, is taken as recorded
      expect(lib.replayClockFor({ clockJson: { engine: 'whisper', farClocks: [[1, 0]] } })).toMatchObject({ engine: 'whisper', exact: true });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('compares by time, not by line: a saved line takes the replay speaker covering most of it', () => {
    const saved = [{ speaker: 'Dana', start: 0, end: 4, text: 'a' }, { speaker: 'others', start: 4, end: 8, text: 'b' }, { speaker: 'Lee', start: 8, end: 12, text: 'c' }, { speaker: 'Me', start: 0, end: 12 }];
    const replayed = [{ speaker: 'dana', start: 0, end: 3 }, { speaker: 'Lee', start: 3, end: 4.2 }, { speaker: 'Speaker 2', start: 4, end: 12 }];
    const { lines, counts } = lib.compareLines(saved, replayed);
    expect(lines.map((l) => l.change)).toEqual(['same', 'unnamed', 'lost']);   // names compare without case
    expect(counts).toEqual({ same: 1, named: 0, unnamed: 1, changed: 0, lost: 1 });
  });
});

describe('eval-speakers bench: what the sidecar costs at each meeting length', () => {
  it('tiles the clip to each length, runs the sidecar with the app\'s time budget, and records the cost', () => {
    const { dir, models, sidecar } = fixtureDir();
    try {
      // a 2 s, 16 kHz mono 16-bit WAV
      const data = Buffer.alloc(2 * 32000);
      const hdr = Buffer.alloc(44);
      hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12);
      hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(16000, 24);
      hdr.writeUInt32LE(32000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(data.length, 40);
      const clip = path.join(dir, 'clip.wav');
      writeFileSync(clip, Buffer.concat([hdr, data]));
      expect(lib.readClipPcm(clip).length).toBe(data.length);
      const out = path.join(dir, 'bench.json');
      const text = execFileSync(process.execPath, [RUNNER, 'bench', '--minutes', '0.5,1', '--clip', clip, '--models', models, '--sidecar', sidecar, '--out', out], { encoding: 'utf8' });
      expect(text).toMatch(/clip: .*clip\.wav \(2\.0s, tiled\)/);
      const res = JSON.parse(readFileSync(out, 'utf8'));
      expect(res.machine).toMatchObject({ platform: process.platform, cores: expect.any(Number) });
      expect(res.rows.map((r) => [r.minutes, r.regions, r.speakers, r.cpuSec, r.peakMB])).toEqual([[0.5, 3, 2, 4.2, 123], [1, 6, 2, 4.2, 123]]);
      // a baseline that was cheaper is a regression; the same numbers are not
      const base = path.join(dir, 'base.json');
      writeFileSync(base, JSON.stringify({ rows: res.rows.map((r) => ({ ...r, peakMB: 50 })) }));
      let code = 0; try { execFileSync(process.execPath, [RUNNER, 'bench', '--minutes', '0.5', '--clip', clip, '--models', models, '--sidecar', sidecar, '--out', out, '--baseline', base], { stdio: 'pipe' }); } catch (e) { code = e.status; }
      expect(code).toBe(1);
      expect(lib.benchRegressions(res.rows, res.rows)).toEqual([]);
      expect(lib.benchRegressions([{ minutes: 1, speakers: 3, wallSec: 1 }], [{ minutes: 1, speakers: 2, wallSec: 1 }])).toEqual(['1 min: 3 speaker(s), baseline 2']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60000);

  it('a clip in the wrong format is refused with the command that converts it', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qm-eval-'));
    try {
      const hdr = Buffer.alloc(44);
      hdr.write('RIFF', 0); hdr.write('WAVE', 8); hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20);
      hdr.writeUInt16LE(2, 22); hdr.writeUInt32LE(44100, 24); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(0, 40);
      writeFileSync(path.join(dir, 'stereo.wav'), hdr);
      expect(() => lib.readClipPcm(path.join(dir, 'stereo.wav'))).toThrow(/ffmpeg -i in -ac 1 -ar 16000/);
      // tilePcm writes exactly the asked length
      const out = path.join(dir, 't.pcm');
      expect(lib.tilePcm(Buffer.alloc(3200), 1.5, out)).toBe(48000);
      expect(readFileSync(out).length).toBe(48000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
