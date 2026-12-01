import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── The busy phase glyph ─────────────────────────────────────────────────────
//
// One vocabulary, TWO COPIES, and that is deliberate: `src/shared/status-line.js`
// publishes `window._qmPhaseVocab` for the strip and the overlay, and
// `floating-btn.js` keeps a fallback because it is a CLASSIC script in the same
// document and cannot import an ES module — if the bundle has not run yet, the
// pill still has to draw something.
//
// Two copies of a table is exactly the shape that drifts silently (it is the
// same failure the waveform had), so the drift is what these test.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const read = (rel) => readFileSync(path.resolve(DESKTOP, rel), 'utf8');

const SHARED = read(path.join('src', 'shared', 'status-line.js'));
const PILL = read('floating-btn.js');
const PILLCSS = read(path.join('css', 'collapsed-pill.css'));
const CARDS = read(path.join('css', 'action-cards.css'));

/** icon key → the phases that use it, from either table's source text. */
function phaseIcon(src, phase) {
  const m = src.match(new RegExp(`${phase}:\\s*\\{[^}]*icon:\\s*'([^']+)'`));
  return m ? m[1] : null;
}
function phaseRings(src, phase) {
  const m = src.match(new RegExp(`${phase}:\\s*\\{[^}]*\\}`));
  return !!(m && /ring:\s*true/.test(m[0]));
}

describe('the two ring phases depict the ACT, not the place', () => {
  // `globe` said "the internet" while the label already said "Searching the
  // web" — the glyph added nothing. And `file_gen` shared the plain `doc` with
  // the `file` phase, which is READING one, so at 13px the two were the same
  // picture for opposite jobs. A magnifier and a doc-with-a-plus each say what
  // is actually happening.
  it('search is a magnifier and file_gen is a doc-with-a-plus, in BOTH tables', () => {
    expect(phaseIcon(SHARED, 'search')).toBe('magnifier');
    expect(phaseIcon(SHARED, 'file_gen')).toBe('docPlus');
    expect(phaseIcon(PILL, 'search')).toBe('magnifier');
    expect(phaseIcon(PILL, 'file_gen')).toBe('docPlus');
  });

  it('the icons they point at actually exist in both tables', () => {
    // A phase naming an icon key that is not in `ICONS` renders an EMPTY glyph
    // — a tinted, orbiting, empty box — because both call sites do
    // `ICONS[p.icon] || ''`.
    ['magnifier', 'docPlus'].forEach((k) => {
      expect(SHARED, `shared defines ${k}`).toMatch(new RegExp(`${k}:\\s*'<svg`));
      expect(PILL, `the pill's fallback defines ${k}`).toMatch(new RegExp(`${k}:\\s*'<svg`));
    });
  });

  it('the two copies draw the SAME artwork', () => {
    // The whole hazard of a duplicated table. Compare the markup itself, not
    // just the key.
    ['magnifier', 'docPlus'].forEach((k) => {
      const a = SHARED.match(new RegExp(`${k}:\\s*'(<svg[\\s\\S]*?)',\\n`));
      const b = PILL.match(new RegExp(`${k}:\\s*'(<svg[\\s\\S]*?)',\\n`));
      expect(a, `shared ${k}`).toBeTruthy();
      expect(b, `pill ${k}`).toBeTruthy();
      expect(b[1], `${k} must be identical in both`).toBe(a[1]);
    });
  });

  it('the icons the OTHER phases use are untouched', () => {
    // `globe` still serves the model-handoff web mark, and `doc` still serves
    // the `file` phase — repointing search/file_gen must not delete either.
    expect(SHARED).toMatch(/globe:\s*'<svg/);
    expect(SHARED).toMatch(/doc:\s*'<svg/);
    expect(phaseIcon(SHARED, 'file'), 'reading a file keeps the plain doc').toBe('doc');
    expect(SHARED, 'the web handoff still reaches the globe').toContain('I.globe');
  });

  it('both are still the network-wait phases, so they keep the arc', () => {
    ['search', 'file_gen'].forEach((p) => {
      expect(phaseRings(SHARED, p), `${p} rings in the shared table`).toBe(true);
      expect(phaseRings(PILL, p), `${p} rings in the pill's table`).toBe(true);
    });
  });

  it('the arc is the same treatment on both surfaces', () => {
    // Two stylesheets, one look. The tile sizes differ on purpose (30px in the
    // pill, 22px in the status line) so the radii differ, but the mask, the
    // taper and the period must not.
    const arc = 'conic-gradient(from 0deg, transparent 0deg, transparent 170deg, currentColor 340deg, currentColor 360deg)';
    expect(PILLCSS).toContain(arc);
    expect(CARDS).toContain(arc);
    [PILLCSS, CARDS].forEach((css) => {
      expect(css).toContain('mask-composite: exclude;');
      expect(css).toContain('inset: -3.5px;');
      expect(css).toMatch(/padding: 1\.5px/);
      expect(css).toMatch(/1\.15s linear infinite/);
      expect(css, 'a faint full-circumference track').toMatch(/::before\s*\{\s*background: currentColor; opacity: \.14;/);
    });
  });

  it('reduced motion parks the arc rather than hiding it', () => {
    // The tint and the track still say "waiting"; only the travel stops.
    [PILLCSS, CARDS].forEach((css) => {
      expect(css, 'the surface has a reduced-motion block')
        .toContain('@media (prefers-reduced-motion: reduce)');
      expect(css, 'the travel stops').toMatch(/ring::after[^;{]*\{[^}]*animation: none/);
      expect(css, '…and the arc stays visible as a full ring')
        .toMatch(/ring::after \{ background: currentColor; opacity: \.4; \}/);
    });
  });
});
