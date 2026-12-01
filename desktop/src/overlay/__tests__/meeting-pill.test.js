import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const require_ = createRequire(import.meta.url);
const { MeetingLevels, dbToLevel, pcmDb, lnAmpToDb } = require_(path.join(D, 'lib/meetingLevels.js'));

/**
 * The pill during a meeting: the app icon in the middle stays; the dictation
 * and command flanks become the others' live waveform and Stop.
 */
describe('meeting levels', () => {
  it('maps loudness to 0..1: a noise floor is flat, a voice fills the bar', () => {
    expect(dbToLevel(-70)).toBe(0);
    expect(dbToLevel(-60)).toBe(0);
    expect(dbToLevel(-15)).toBe(1);
    expect(dbToLevel(-37.5)).toBeCloseTo(0.5, 5);
    expect(dbToLevel(NaN)).toBe(0);
  });

  it('reads 16-bit PCM from a Buffer, a Uint8Array or an ArrayBuffer', () => {
    const b = Buffer.alloc(3200);
    for (let i = 0; i < 1600; i++) b.writeInt16LE(i % 2 ? 16384 : -16384, i * 2);   // half-scale square: −6 dBFS
    expect(pcmDb(b)).toBeCloseTo(-6.02, 1);
    expect(pcmDb(new Uint8Array(b))).toBeCloseTo(-6.02, 1);
    expect(pcmDb(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))).toBeCloseTo(-6.02, 1);
    expect(pcmDb(Buffer.alloc(3200))).toBe(-Infinity);
  });

  it('reports each side at most 12 times a second, as the peak since last time', () => {
    let t = 0; const out = [];
    const m = new MeetingLevels({ onLevel: (ch, v) => out.push([ch, v]), now: () => t });
    m.feedDb('far', [-60]); t = 40; m.feedDb('far', [-15]); t = 80; m.feedDb('far', [-60]);
    t = 100; m.feedDb('far', [-60]);
    m.feedDb('mic', [-37.5]);
    expect(out).toEqual([['far', 1], ['mic', 0.5]]);
  });

  /**
   * "The waveform is not moving based on audio." The Mac engine's envelope is
   * 0.5·ln(mean square), not dBFS; read as dBFS every frame was far above the
   * loud end, so the wave sat pinned at full. Converted, silence is flat and
   * speech moves it.
   */
  it('reads the Mac engine\'s envelope in its own unit, not as dBFS', () => {
    expect(lnAmpToDb(-9.21)).toBeCloseTo(-80, 0);    // digital silence
    expect(lnAmpToDb(-6.9)).toBeCloseTo(-60, 0);     // a room
    const out = [];
    const m = new MeetingLevels({ onLevel: (ch, v, seq) => out.push({ ch, v, seq }) });
    m.feedEnvelope('far', [-9.2, -9.2, -6.9, -6.9, -3.5, -3, -2.5, -4, -6, -9]);
    expect(out).toHaveLength(1);
    // one level per 40 ms, silence at 0, speech well up but not all pinned at 1
    expect(out[0].seq).toEqual([0, 0, 0.75, 0.85, 0.18]);
    expect(out[0].v).toBe(0.85);
  });

  it('a pill that throws never stops the recording', () => {
    const m = new MeetingLevels({ onLevel: () => { throw new Error('gone'); }, now: () => 1000 });
    expect(() => m.feedDb('far', [-20])).not.toThrow();
  });
});

describe('wiring', () => {
  it('the recorder measures both engines', () => {
    const r = read('lib/localMeetingStream.js');
    expect(r).toMatch(/this\._levels = typeof opts\.onLevel === 'function' \? new MeetingLevels/);
    expect(r).toMatch(/this\._levels\.feedEnvelope\(msg\.channel === 'mic' \? 'mic' : 'far', msg\.e\)/);
    expect(r).toMatch(/this\._levels\.feedPcm\(speaker === 'Me' \? 'mic' : 'far', chunk\)/);
  });

  it('main sends the levels to the pill window only', () => {
    const m = read('ipc/meeting.js');
    expect(m).toMatch(/onLevel: _sendMeetingLevel/);
    expect(m).toMatch(/const d = seq \? \{ ch, v, seq, ms: 40 \} : \{ ch, v \};/);
    expect(m).toMatch(/state\.sendToWindow\(state\.miniStripWindow, 'meeting:level', d\)/);
    expect(read('preload-strip.js')).toMatch(/const onMeetingLevel = \(cb\) => ipcRenderer\.on\('meeting:level'/);
  });

  it('while recording, the flanks are the waveform and Stop, and the annex pill stays away', () => {
    const f = read('floating-btn.js');
    expect(f).toMatch(/pill\.classList\.toggle\('mtg-controls', s === 'recording'\)/);
    expect(f).toMatch(/if \(s === 'recording'\) return false;/);
    expect(f).toMatch(/if \(pill\.classList\.contains\('mtg-controls'\)\) \{ if \(_mpState === 'recording'\) \{ try \{ window\.floatAPI\.meetingStop\(\); \} catch \{\} \} return; \}/);
    // BOTH sides drive it — alone and talking, it has to move
    expect(f).toMatch(/if \(!d \|\| \(d\.ch !== 'far' && d\.ch !== 'mic'\) \|\| !pill\.classList\.contains\('mtg-controls'\)\) return;/);
    expect(f).toMatch(/function _mtgDrawBoth\(\) \{ _mtgWaveDraw\(Math\.max\(_mtgNow\.far, _mtgNow\.mic\)\); \}/);
    // a batch is replayed at its own pace, not drawn once
    expect(f).toMatch(/if \(Array\.isArray\(d\.seq\) && d\.seq\.length\) \{ _mtgPlaySeq\(d\.ch, /);
    // no badge over the waveform during a meeting
    expect(f).toMatch(/btnDictation\.addEventListener\('mouseenter', \(\) => \{ if \(pill\.classList\.contains\('mtg-controls'\)\) return; _requestBadge\('dict'\); \}\);/);
    const html = read('mini-strip.html');
    expect(html).toMatch(/<span class="mtg-wave" id="mtgWave" aria-hidden="true">/);
    expect(html).toMatch(/<span class="mtg-stop" aria-hidden="true"><\/span>/);
    // Stop is the ONE stop button (css/stop-button.css), not its own red.
    const stop = read('css/stop-button.css');
    expect(stop).toMatch(/\.pill\.mtg-controls \.btn-ai,\s*\n\.cmd-send-btn\.stop-mode,\s*\n\.chats-input-stop \{\s*background: var\(--qm-stop-bg\);\s*border: 1px solid var\(--qm-stop-border\);/);
    expect(read('css/collapsed-pill.css')).not.toMatch(/background: #dc2626/);
    for (const f of ['mini-strip.css', 'overlay.css']) {
      const imports = read(f).split('\n').filter((l) => l.startsWith('@import'));
      expect(imports[imports.length - 1], f).toContain("css/stop-button.css");   // loaded last, so it wins
    }
  });
});
