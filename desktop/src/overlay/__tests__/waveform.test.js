import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const W = require_(path.join(DESKTOP, 'lib', 'waveform.js'));
const squeeze = (t) => t
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const bars = (n) => Array.from({ length: n }, () => ({ style: {} }));

describe('the envelope is the pill’s own table, resampled', () => {
  const ORIGINAL = [0.2, 0.45, 0.7, 0.85, 0.95, 1.0, 0.95, 0.85, 0.7, 0.45, 0.2];

  it('is EXACT for the pill’s eleven bars', () => {
    ORIGINAL.forEach((want, i) => {
      expect(W.envelopeAt(i, 11), `bar ${i}`).toBeCloseTo(want, 10);
    });
    expect(W.ENVELOPE).toEqual(ORIGINAL);
  });

  it('is a shape at any bar count, not a slice of an eleven-bar one', () => {
    const four = [0, 1, 2, 3].map((i) => W.envelopeAt(i, 4));
    expect(four[0]).toBeCloseTo(0.2, 6);
    expect(four[3]).toBeCloseTo(0.2, 6);
    expect(four[1], 'symmetric about the middle').toBeCloseTo(four[2], 6);
    expect(four[1]).toBeGreaterThan(four[0]);
    expect(four[1]).toBeLessThan(1);
  });

  it('a single bar is full height rather than an end of the curve', () => {
    expect(W.envelopeAt(0, 1)).toBe(1);
  });
});

describe('the wobble never lets the bars march in step', () => {
  it('the speeds are non-harmonic and wrap, so four bars get four of them', () => {
    const four = [0, 1, 2, 3].map((i) => W.speedAt(i));
    expect(new Set(four).size, 'all distinct').toBe(4);
    expect(W.speedAt(11)).toBe(W.speedAt(0));
    expect(Number.isFinite(W.speedAt(50))).toBe(true);
  });
});

describe('the level is RMS, gained so speech reaches full scale', () => {
  it('silence is nothing', () => {
    expect(W.levelFrom(new Uint8Array(64).fill(128))).toBe(0);
  });

  it('an empty or missing buffer is nothing, not NaN', () => {
    expect(W.levelFrom(null)).toBe(0);
    expect(W.levelFrom(new Uint8Array(0))).toBe(0);
  });

  it('a loud signal clamps at 1 instead of running away', () => {
    const full = new Uint8Array(64);
    for (let i = 0; i < full.length; i++) full[i] = i % 2 ? 255 : 0;
    expect(W.levelFrom(full)).toBe(1);
  });

  it('ordinary speech-level RMS reaches most of the scale', () => {
    const q = new Uint8Array(64);
    for (let i = 0; i < q.length; i++) q[i] = i % 2 ? 128 + 10 : 128 - 10;
    const lvl = W.levelFrom(q);
    expect(lvl).toBeGreaterThan(0.9);
    expect(lvl).toBeLessThanOrEqual(1);
  });
});

describe('heights rest, and never collapse to nothing', () => {
  it('silence parks every bar on its resting height', () => {
    for (let i = 0; i < 11; i++) {
      expect(W.heightFor(i, 11, 0, 12.34, 4, 22)).toBe(4);
    }
  });

  it('the loudest bar cannot exceed min + span', () => {
    for (let t = 0; t < 40; t++) {
      for (let i = 0; i < 11; i++) {
        const h = W.heightFor(i, 11, 1, t * 0.137, 4, 22);
        expect(h).toBeGreaterThanOrEqual(4);
        expect(h).toBeLessThanOrEqual(26.0001);
      }
    }
  });

  it('the two rows the app has are declared here, not at the call sites', () => {
    expect(W.PILL).toEqual({ min: 4, span: 22 });
    expect(W.STRIP).toEqual({ min: 3, span: 15 });
  });
});

describe('the shared loop', () => {
  beforeEach(() => { W.release(); });

  it('binding suppresses the CSS keyframes, unbinding hands them back', () => {
    const row = bars(4);
    W.bind(row, W.STRIP);
    expect(row.every((b) => b.style.animation === 'none')).toBe(true);
    W.unbind(row);
    expect(row.every((b) => b.style.animation === '')).toBe(true);
    expect(row.every((b) => b.style.height === '')).toBe(true);
  });

  it('a row cannot be bound twice and paint over itself', () => {
    const row = bars(4);
    W.bind(row, W.STRIP);
    W.bind(row, W.STRIP);
    W.unbind(row);
    W.paint(row, 1, 0, 3, 15);
    expect(row[0].style.height).not.toBe('');
    W.unbind(row);
  });

  it('paint writes every bar of the row it is given', () => {
    const row = bars(4);
    W.paint(row, 1, 0, 3, 15);
    row.forEach((b) => expect(b.style.height).toMatch(/px$/));
  });

  it('ONLY THE CURRENT DRIVER MAY STOP THE LOOP', () => {
    const mine = { fftSize: 64, getByteTimeDomainData() {} };
    const theirs = { fftSize: 64, getByteTimeDomainData() {} };
    const row = bars(4);
    W.bind(row, W.STRIP);
    W.drive(mine);
    W.release(theirs);
    W.paint(row, 1, 0, 3, 15);
    expect(row[0].style.height).toMatch(/px$/);
    W.release(mine);
    expect(row[0].style.height).toBe('');
    W.unbind(row);
  });

  it('driving without a real analyser does not throw', () => {
    expect(() => W.drive(null)).not.toThrow();
    expect(() => W.release()).not.toThrow();
  });
});

describe('every surface is wired to it — and none keeps a private copy', () => {
  const FB = readFileSync(path.resolve(DESKTOP, 'floating-btn.js'), 'utf8');
  const fb = squeeze(FB);
  const MIC = readFileSync(path.resolve(DESKTOP, 'src', 'strip', 'mic.js'), 'utf8');
  const mic = squeeze(MIC);
  const HTML = readFileSync(path.resolve(DESKTOP, 'mini-strip.html'), 'utf8');

  it('the pill drives it from the one analyser it already had', () => {
    expect(fb).toContain('W.bind(document.querySelectorAll(\'.wave-bar\'),W.PILL);');
    expect(fb).toContain('window.QMWave&&window.QMWave.drive(analyserNode);');
    expect(fb).toContain('W.release(analyserNode);');
  });

  it('the strip’s listening capsule binds wherever that capsule is shown', () => {
    expect(mic).toContain('W.bind(_bars,W.STRIP);');
    const show = mic.slice(mic.indexOf('function_showListeningPill()'), mic.indexOf('function_showProcessingPill()'));
    expect(show, 'bound when the capsule appears').toContain('_bindBars();');
    const proc = mic.slice(mic.indexOf('function_showProcessingPill()'), mic.indexOf('function_hideListeningPill()'));
    expect(proc, 'released for the processing animation').toContain('_unbindBars();');
    expect(mic.slice(mic.indexOf('function_hideListeningPill()'))).toContain('_unbindBars();');
    expect(mic).toContain('window.QMWave&&window.QMWave.drive(analyser);');
    expect(mic).toContain('window.QMWave&&window.QMWave.release(cmdVadAnalyser);');
  });

  it('the four-band spectrum version is gone', () => {
    expect(mic, 'no per-band scaling').not.toContain('getByteFrequencyData(freqData);bands');
    expect(mic, 'and no scaleY row').not.toContain('scaleY(${scale');
  });

  it('neither file keeps its own envelope or speed table', () => {
    expect(fb, 'the pill no longer owns a table').not.toContain('const_barEnvelope=');
    expect(fb).not.toContain('const_barSpeeds=');
    expect(mic).not.toContain('_barEnvelope');
  });

  it('it loads before both consumers', () => {
    expect(HTML).toContain('<script src="lib/waveform.js"></script>');
    expect(HTML.indexOf('<script src="lib/waveform.js"'))
      .toBeLessThan(HTML.indexOf('<script src="floating-btn.js"'));
  });
});
