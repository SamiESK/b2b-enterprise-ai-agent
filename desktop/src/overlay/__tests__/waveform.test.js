import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

// ── The app's one live-audio look ─────────────────────────────────────────────
//
// There were THREE waveforms for ONE microphone: the pill's eleven bars on
// time-domain RMS through a fixed envelope, the strip's four bars on four
// independent frequency bands, and the dictation relay on nothing at all — just
// CSS keyframes, moving identically whether or not anyone was speaking.
//
// These pin the shared character and the one loop that paints it.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const W = require_(path.join(DESKTOP, 'lib', 'waveform.js'));
const squeeze = (t) => t
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const bars = (n) => Array.from({ length: n }, () => ({ style: {} }));

describe('the envelope is the pill’s own table, resampled', () => {
  // THE PILL'S SHAPE IS NOT UP FOR RENEGOTIATION. It shipped
  // `[0.2, .45, .7, .85, .95, 1, .95, .85, .7, .45, .2]`, drawn by hand for
  // eleven bars — but read straight it cannot serve the strip's four: bar 3 of
  // 4 would take index 3 (0.85, near the peak) instead of its own position in
  // the shape, and the row would come out lopsided. Sampling by normalised
  // position lands exactly on the stored points at eleven bars.
  const ORIGINAL = [0.2, 0.45, 0.7, 0.85, 0.95, 1.0, 0.95, 0.85, 0.7, 0.45, 0.2];

  it('is EXACT for the pill’s eleven bars', () => {
    ORIGINAL.forEach((want, i) => {
      expect(W.envelopeAt(i, 11), `bar ${i}`).toBeCloseTo(want, 10);
    });
    expect(W.ENVELOPE).toEqual(ORIGINAL);
  });

  it('is a shape at any bar count, not a slice of an eleven-bar one', () => {
    // Four bars: short, tall, tall, short — symmetric about the middle, which
    // is the whole point of an envelope.
    const four = [0, 1, 2, 3].map((i) => W.envelopeAt(i, 4));
    expect(four[0]).toBeCloseTo(0.2, 6);
    expect(four[3]).toBeCloseTo(0.2, 6);
    expect(four[1], 'symmetric about the middle').toBeCloseTo(four[2], 6);
    expect(four[1]).toBeGreaterThan(four[0]);
    // …and the interior bars sit near the top of the shape, not at its peak.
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
    // …and past the table's end it wraps rather than going undefined, which is
    // what the pill's `_barSpeeds[i]` would have done for a longer row.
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
    // ~0.08 RMS is a normal speaking voice. Without the ×14 gain the bars would
    // barely leave their resting height — that gain is the difference between
    // "it can hear me" and "it looks broken".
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
    // The wobble multiplies by at most 1 and the envelope by at most 1, so the
    // ceiling is the declared span — a row that overflowed its container would
    // be clipped by `.waveform`/`.listen-bars` rather than scaled.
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
    // Two animators for one property. The row's own `listen-bar` /
    // `listen-proc` keyframes must be off while the loop owns the height, and
    // ON again afterwards or the resting shimmer never comes back.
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
    // One unbind is enough to fully release it — proof there was one entry.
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
    // Command mode and the dictation relay both tear down their own analyser.
    // A stale `release` from the one that already finished must not silence a
    // row the other is driving — the two surfaces share this loop precisely so
    // the pill's mic can paint the strip's bars.
    const mine = { fftSize: 64, getByteTimeDomainData() {} };
    const theirs = { fftSize: 64, getByteTimeDomainData() {} };
    const row = bars(4);
    W.bind(row, W.STRIP);
    W.drive(mine);
    W.release(theirs);            // not the driver — must be ignored
    W.paint(row, 1, 0, 3, 15);
    expect(row[0].style.height).toMatch(/px$/);
    W.release(mine);              // the real driver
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
    // Not in the command path — in `_showListeningPill`, which is also how the
    // DICTATION RELAY puts the capsule up. That is the whole fix for the relay:
    // its bars had no driver at all and just ran the CSS keyframes.
    expect(mic).toContain('W.bind(_bars,W.STRIP);');
    const show = mic.slice(mic.indexOf('function_showListeningPill()'), mic.indexOf('function_showProcessingPill()'));
    expect(show, 'bound when the capsule appears').toContain('_bindBars();');
    const proc = mic.slice(mic.indexOf('function_showProcessingPill()'), mic.indexOf('function_hideListeningPill()'));
    expect(proc, 'released for the processing animation').toContain('_unbindBars();');
    expect(mic.slice(mic.indexOf('function_hideListeningPill()'))).toContain('_unbindBars();');
    // …and command mode drives it from the VAD's own analyser.
    expect(mic).toContain('window.QMWave&&window.QMWave.drive(analyser);');
    expect(mic).toContain('window.QMWave&&window.QMWave.release(cmdVadAnalyser);');
  });

  it('the four-band spectrum version is gone', () => {
    expect(mic, 'no per-band scaling').not.toContain('getByteFrequencyData(freqData);bands');
    expect(mic, 'and no scaleY row').not.toContain('scaleY(${scale');
  });

  it('neither file keeps its own envelope or speed table', () => {
    // The duplicate tables ARE the bug: one microphone rendered two ways.
    expect(fb, 'the pill no longer owns a table').not.toContain('const_barEnvelope=');
    expect(fb).not.toContain('const_barSpeeds=');
    expect(mic).not.toContain('_barEnvelope');
  });

  it('it loads before both consumers', () => {
    // A classic script, like lib/uiSound.js: floating-btn.js is classic and
    // cannot import the strip's ES modules, and the strip bundle is deferred so
    // it sees `window.QMWave` either way.
    expect(HTML).toContain('<script src="lib/waveform.js"></script>');
    // `<script src=` matched, not the bare filename — the comments above the
    // script block mention floating-btn.js first and would pass this trivially.
    expect(HTML.indexOf('<script src="lib/waveform.js"'))
      .toBeLessThan(HTML.indexOf('<script src="floating-btn.js"'));
  });
});
