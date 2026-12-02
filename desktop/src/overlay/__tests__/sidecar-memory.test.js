import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const SIDE = read('native/whisper-transcriber/diarize-audio.js');
const { splitRegions } = req(path.join(D, 'native/whisper-transcriber/region-split.js'));
const { LocalMeetingStream } = req(path.join(D, 'lib/localMeetingStream.js'));


afterEach(() => { vi.restoreAllMocks(); });

describe('the pass releases its samples as it goes', () => {
  it('gc() comes from the runtime itself, with no flag the parent would have to pass', () => {
    const out = execFileSync(process.execPath, ['-e', "require('v8').setFlagsFromString('--expose-gc'); const gc = require('vm').runInNewContext('gc'); gc(); process.stdout.write(typeof gc)"], { encoding: 'utf8' });
    expect(out).toBe('function');
    expect(SIDE).toMatch(/try \{ require\('v8'\)\.setFlagsFromString\('--expose-gc'\); collect = require\('vm'\)\.runInNewContext\('gc'\); \} catch/);
    expect(SIDE).toMatch(/function settle\(\) \{ if \(collect\) collect\(\); return new Promise\(\(resolve\) => setImmediate\(resolve\)\); \}/);
  });

  it('settles after every RELEASE_SEC of audio measured, in both loops', () => {
    expect(SIDE).toMatch(/^const RELEASE_SEC = 120;/m);
    expect(SIDE).toMatch(/async function diarizeSelfCalibrated\(/);
    expect(SIDE).toMatch(/const r = await diarizeSelfCalibrated\(/);
    expect(SIDE).toMatch(/unreleased \+= r\.sec;/);
    expect(SIDE).toMatch(/for \(const \[a, b\] of windows\) \{ await release\(\); ahead\.set\(`\$\{a\} \$\{b\}`, embed\(a, b\)\); \}/);
    expect(SIDE).toMatch(/for \(let i = 0; i < segs\.length; i\+\+\) \{\s*const s = segs\[i\];\s*await release\(\);/);
  });

  it('the boundary pass\'s models are let go once its regions are in hand', () => {
    const at = SIDE.indexOf('const segs = (sd.process(samples) || [])');
    const drop = SIDE.indexOf('if (selfCal) { sd = null; await settle(); }');
    expect(at).toBeGreaterThan(0);
    expect(drop).toBeGreaterThan(at);
  });
});

describe('measuring the split windows ahead asks for exactly the windows the split will', () => {
  const regions = [{ start: 0, end: 7.3, speaker: 0 }, { start: 8, end: 9, speaker: 1 }, { start: 10, end: 31.6, speaker: 0 }];
  const opts = { W: 1.5, H: 0.25, lambda: 1 };
  const asked = (answer) => { const w = []; splitRegions(regions, (a, b) => { w.push([a, b]); return answer(a, b); }, opts); return w; };

  it('null answers, random answers and a voice change all ask for the same windows', () => {
    const dry = asked(() => null);
    expect(dry.length).toBeGreaterThan(50);
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    expect(asked(() => Array.from({ length: 8 }, rnd))).toEqual(dry);
    expect(asked((a) => (a < 20 ? [1, 0, 0] : [0, 1, 0]))).toEqual(dry);
  });
});

describe('each pass says which step set its peak', () => {
  it('the sidecar takes the peak after every step', () => {
    expect(SIDE).toMatch(/const peakAudio = peakMB\(\);/);
    expect(SIDE).toMatch(/const peakBoundaries = peakMB\(\);/);
    expect(SIDE).toMatch(/const peaks = \{ split: peakMB\(\) \};/);
    expect(SIDE).toMatch(/peaks\.embed = peakMB\(\);/);
    expect(SIDE).toMatch(/peaks\.cluster = peakMB\(\);/);
  });

  it('the pass line in diag.log names it, step by step', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const m = new LocalMeetingStream();
    m._recordDiarizeRun({ kind: 'final', audioSec: 2268, ms: 415000, exit: 0, killed: null, regions: new Array(660), usage: { cpuMs: 507800, maxRssMB: 3363 }, stats: { peakMB: { audio: 270, boundaries: 1250, split: 1800, embed: 3363, cluster: 3363 } } });
    expect(console.log.mock.calls[0].join(' ')).toBe('[localMeeting] diarizer final pass: 37.8 min of audio in 415.0s, cpu 507.8s, peak 3363 MB (by step: audio 270, boundaries 1250, split 1800, embed 3363, cluster 3363), 660 regions');
  });

  it('the replay prints it', () => {
    expect(read('scripts/eval-speakers.js')).toMatch(/memory, peak after each step: /);
  });
});
