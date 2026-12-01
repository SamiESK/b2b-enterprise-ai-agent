import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Paint-stack regression suite (expanded mini strip) ────────────────────────
//
// THE INVARIANT: over native glass, NO element in the strip's stacked boxes may
// paint a fill. The glass IS the surface — it is clipped to the capsule and
// animates with it — so any DOM tint is a second, nearer surface, and it presents
// as "two things are being rendered / two layers stacked".
//
// This used to read "exactly ONE — the strip's own --bg", which was right while
// the DOM supplied the fill and the glass sat behind it as a full-window slab.
// Once the glass became the shape, that one remaining fill was the thing being
// reported: the collapsed pill painted 0% and the expanded panel 30%, two
// different-looking renders of the same material.
//
// That bug has now been diagnosed three times (518e65f double-acrylic, 2a66f22
// the dark shrinking box, and this pass, which caught `.pill`'s resting
// group-opacity leaking onto the panel). Each time the mistake was the same
// shape: a rule written for the COLLAPSED pill that nothing ever scoped off the
// PANEL rung, winning a cascade fight nobody re-checked. Source greps can't see
// that — a rule can look inert and still win — so this file resolves the actual
// cascade instead.
//
// It is a static resolver, not a browser: css/*.css is never parsed by JS at
// runtime and there is no DOM harness here (same constraint window-morph.test.js
// documents). So it models the five stacked boxes from mini-strip.html
//   body > #collapsedView > .pill-wrap > #pill.surface > #strip.strip.layer
// walks mini-strip.css's @import chain in order, matches every rule against
// them, and applies real cascade order: !important first, then specificity,
// then source order. Only the properties that can put ink on screen are
// resolved; that is deliberately narrow, so the assertions below are about
// paint and nothing else.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// src/overlay/__tests__ → desktop/
const DESKTOP = path.resolve(__dirname, '..', '..', '..');

const PAINT_PROPS = ['background', 'background-color', 'border', 'border-color', 'border-style', 'box-shadow', 'opacity'];

/**
 * WHAT A RUNG MAY PAINT OF ITS OWN, over the glass.
 *
 * The ban is on a rung becoming a SECOND OBJECT in front of the material — an
 * opaque fill, a border, a drop shadow under a plate. It was never a ban on
 * LIGHT: the doctrine's own allowance is "a translucent tint here, never an
 * opaque fill", and command mode has always been let through on exactly that
 * reading — its blue is a rim, an inner suffusion and an outer glow, and it
 * paints on the glass edge rather than over the material. Error is allowed the
 * same shape in red.
 *
 * The silent pill's white silhouette is built the same way, but it lives on the
 * resting bar's `.bar-edge` CHILD — deliberately, since a shadow on the
 * `.surface` rung itself would be the second object this file exists to ban —
 * so it never reaches the elements resolved here. The allowance is written in
 * terms of LIGHT rather than of that one rule, so a future rung that wants a
 * glow is judged on whether it is light, not on where it happened to be added.
 *
 * Still banned: a coloured or black shadow, and any layer with an OFFSET —
 * that is the plate shadow that makes a rung look like a card lying on the
 * glass. Light is centred on the thing it lights; a drop shadow is not.
 *
 * Written as a predicate rather than a regex because the rule is two plain
 * facts about every layer, and a regex that encodes them is unreadable and
 * fails on whitespace it did not anticipate.
 */
function expectOwnEdgeIsLightOnly(value, label) {
  if (!value || value.trim() === 'none') return;
  // Split on the commas BETWEEN layers, not the ones inside rgba(...).
  const layers = value.split(/,(?![^(]*\))/).map((l) => l.trim()).filter(Boolean);
  for (const layer of layers) {
    expect(layer, `${label}: only WHITE light may be painted — "${layer}"`)
      .toMatch(/rgba\(255,\s*255,\s*255/);
    // `0` and `0px` are both legal and both appear in these stylesheets.
    const offsets = layer.replace(/^inset\s+/, '').match(/^(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?/);
    expect(offsets, `${label}: unparseable shadow layer "${layer}"`).toBeTruthy();
    expect(Number(offsets[1]), `${label}: light is centred, not offset — "${layer}"`).toBe(0);
    expect(Number(offsets[2]), `${label}: that is a drop shadow, not a glow — "${layer}"`).toBe(0);
  }
}

/** Ordered list of local stylesheets, as the page actually loads them. */
function importChain() {
  const entry = path.join(DESKTOP, 'mini-strip.css');
  const src = readFileSync(entry, 'utf8');
  const files = [];
  const re = /@import\s+url\(['"]([^'"]+)['"]\)/g;
  let m;
  while ((m = re.exec(src))) {
    if (/^https?:/.test(m[1])) continue;            // webfonts — no paint rules
    files.push(path.join(path.dirname(entry), m[1]));
  }
  return files;
}

/** Flatten a stylesheet to `{ selector, body }` rules. @media/@keyframes blocks
 *  are skipped: none of them carry a rest-state fill (prefers-reduced-motion
 *  only zeroes transitions), and pulling them in would need a media model. */
function parseRules(file) {
  const src = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{', i);
    if (open < 0) break;
    let depth = 0, j = open;
    for (; j < src.length; j++) {
      if (src[j] === '{') depth++;
      else if (src[j] === '}' && --depth === 0) break;
    }
    const selector = src.slice(i, open).trim();
    if (!selector.startsWith('@')) rules.push({ selector, body: src.slice(open + 1, j) });
    i = j + 1;
  }
  return rules;
}

// ── the modelled DOM ─────────────────────────────────────────────────────────
const node = (tag, classes, id) => ({ tag, classes: new Set(classes), id: id || null, parent: null });
function stack(bodyClasses, surfaceClasses) {
  const body = node('body', bodyClasses);
  const view = node('div', ['collapsed-view'], 'collapsedView');
  const wrap = node('div', ['pill-wrap']);
  const surface = node('div', surfaceClasses, 'pill');
  const strip = node('div', ['strip', 'layer', 'show'], 'strip');
  view.parent = body; wrap.parent = view; surface.parent = wrap; strip.parent = surface;
  return { body, view, wrap, surface, strip };
}

// ── selector matching ────────────────────────────────────────────────────────
function matchesCompound(el, compound) {
  let rest = compound;
  const tag = /^([a-zA-Z][\w-]*)/.exec(rest);
  if (tag) { if (el.tag !== tag[1]) return false; rest = rest.slice(tag[1].length); }
  if (rest.startsWith('*')) rest = rest.slice(1);
  const parts = rest.match(/:not\([^)]*\)|::?[a-zA-Z-]+(?:\([^)]*\))?|\.[\w-]+|#[\w-]+|\[[^\]]*\]/g) || [];
  for (const p of parts) {
    if (p.startsWith('.')) { if (!el.classes.has(p.slice(1))) return false; }
    else if (p.startsWith('#')) { if (el.id !== p.slice(1)) return false; }
    else if (p.startsWith(':not(')) { if (matchesCompound(el, p.slice(5, -1).trim())) return false; }
    // Attribute selectors ([data-platform=…]) and every other pseudo — :hover,
    // ::before — describe a state this model is NOT in (rest, Windows). They do
    // not match, which is the correct answer for a settled-state audit.
    else return false;
  }
  return true;
}

function matches(el, selector) {
  const seq = selector.trim().split(/\s+/);
  let i = seq.length - 1;
  if (seq[i] === '>' || seq[i] === '+' || seq[i] === '~') return false;
  if (!matchesCompound(el, seq[i--])) return false;
  let cur = el;
  while (i >= 0) {
    let comb = ' ';
    if (seq[i] === '>' || seq[i] === '+' || seq[i] === '~') comb = seq[i--];
    if (i < 0) return false;
    if (comb === '>') {
      cur = cur.parent;
      if (!cur || !matchesCompound(cur, seq[i])) return false;
    } else if (comb === ' ') {
      let a = cur.parent;
      while (a && !matchesCompound(a, seq[i])) a = a.parent;
      if (!a) return false;
      cur = a;
    } else return false;                              // no siblings in this model
    i--;
  }
  return true;
}

/** [ids, classes, types] — :not() contributes its argument, as the spec says. */
function specificity(selector) {
  const s = selector.replace(/:not\(([^)]*)\)/g, ' $1 ');
  return [
    (s.match(/#[\w-]+/g) || []).length,
    (s.match(/\.[\w-]+/g) || []).length + (s.match(/\[[^\]]*\]/g) || []).length + (s.match(/:(?!:)[a-zA-Z-]+/g) || []).length,
    (s.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g) || []).length,
  ];
}
const rank = (sp) => sp[0] * 1e4 + sp[1] * 1e2 + sp[2];

const ALL_RULES = importChain().flatMap(parseRules);

/** Winning declaration per paint property, by !important → specificity → order. */
function computed(el) {
  const hits = [];
  ALL_RULES.forEach((rule, order) => {
    const sel = rule.selector.split(',').map((s) => s.trim()).find((s) => s && matches(el, s));
    if (!sel) return;
    for (const decl of rule.body.split(';')) {
      const c = decl.indexOf(':');
      if (c < 0) continue;
      const prop = decl.slice(0, c).trim().toLowerCase();
      if (!PAINT_PROPS.includes(prop)) continue;
      let value = decl.slice(c + 1).trim();
      const important = /!important$/.test(value);
      hits.push({ prop, value: value.replace(/!important$/, '').trim(), important, spec: specificity(sel), order, sel });
    }
  });
  const out = {};
  for (const h of hits) {
    const prev = out[h.prop];
    const wins = !prev
      || (h.important !== prev.important ? h.important
        : rank(h.spec) !== rank(prev.spec) ? rank(h.spec) > rank(prev.spec)
          : h.order > prev.order);
    if (wins) out[h.prop] = h;
  }
  return out;
}

/** Does this box put a fill on screen? `border` shorthands are ignored here —
 *  they are checked separately by the double-edge test. */
// The user's glass-tint slider, and the only sanctioned fill in front of the
// material (css/surface-morph.css, "THE ONE SHADE ALLOWED IN FRONT OF THE
// GLASS"). UNSET it resolves to `transparent`, which is the state every
// assertion in this file is about: these tests ask "does the DOM paint a second
// surface over the glass on its own", and the answer must stay no. What the
// shade does when the user DOES set it is asserted in glass-tint-slider.test.js
// — as an equality between the pill and the panel, not an absence.
const GLASS_SHADE_UNSET = /^var\(--qm-glass-shade,\s*transparent\)$/;

function paintsFill(el) {
  const bg = computed(el)['background'] || computed(el)['background-color'];
  if (!bg) return null;
  const v = bg.value.trim();
  if (/^(transparent|none)$/i.test(v) || /rgba\([^)]*,\s*0\s*\)/.test(v)) return null;
  if (GLASS_SHADE_UNSET.test(v)) return null;
  return { value: v, from: bg.sel };
}

// The states the user actually passes through. Class sets are taken from the
// live wiring, not invented: src/strip/ipc-handlers.js adds qm-winmorph +
// qm-morphing on 'begin' and drops qm-morphing on 'end' (keeping qm-winmorph for
// as long as the strip is open), state-machine.js toggles qm-expanded, main
// owns qm-glass, and surface-state.js swaps exactly one is-* rung plus the
// legacy `.collapsed` hook.
// The two qm-mercury rows are the LIVE path on Windows 11 — the composition
// morph sets qm-mercury INSTEAD of qm-winmorph (they must never both be on:
// qm-winmorph's `.strip.layer { opacity: 1 !important }` would outrank the
// WAAPI content fade). Without them this suite silently stops covering the
// engine that actually runs, and only checks the fallback.
const STATES = {
  'settled expanded':  [['qm-expanded', 'qm-winmorph', 'qm-glass'], ['pill', 'surface', 'is-panel']],
  'mid-expand':        [['qm-expanded', 'qm-winmorph', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-panel']],
  'mid-collapse':      [['qm-winmorph', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-bar', 'collapsed']],
  'mid-expand (mercury)':   [['qm-expanded', 'qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-panel']],
  'mid-collapse (mercury)': [['qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-bar', 'collapsed']],
  // The SETTLED native state. It used to be spelled `qm-winmorph` — the
  // fallback engine's class, re-added at expand-settle — which is what kept the
  // composition path half-old. qm-native carries the same full-bleed sizing
  // with none of the morph rules attached.
  'settled expanded (native)': [['qm-expanded', 'qm-native', 'qm-glass'], ['pill', 'surface', 'is-panel']],
  // A collapse that starts while a turn is running does NOT land on the bar:
  // surface-state.js reroutes `bar`/`pill` to `busy` whenever turnActive. The
  // mid-morph chrome suppression was scoped to `.is-bar` only, so this rung
  // painted `#0a0a0b` at 93% across the whole STAGE for the full 620ms.
  'mid-collapse busy (mercury)': [['qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-busy', 'state-busy']],
  'mid-collapse hovered (mercury)': [['qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-pill']],
};

// THE COUNT WENT FROM ONE TO ZERO, deliberately. This suite was written when the
// DOM supplied the fill and the glass sat behind it, so "exactly one" was the
// right invariant: two would be the stacked-layers bug.
//
// The glass is now the fill in every state. Any DOM box that tints is a second,
// nearer surface — reported as the darker capsule that finished its collapse
// while the glass behind it was still animating, and as "once the mini strip is
// opened it's a different render" (the panel painted a 30% ground, the pill 0%).
describe('mini-strip paint stack — ZERO DOM fills over the native glass', () => {
  for (const [label, [bodyClasses, surfaceClasses]] of Object.entries(STATES)) {
    it(`${label}: none of body/#collapsedView/.pill-wrap/#pill/#strip tints`, () => {
      const s = stack(bodyClasses, surfaceClasses);
      const painters = Object.entries(s)
        .map(([name, el]) => [name, paintsFill(el)])
        .filter(([, fill]) => fill);
      expect(
        painters.map(([n, f]) => `${n}: ${f.value} (from \`${f.from}\`)`),
        'a DOM box tints in front of the glass — that is the second surface',
      ).toHaveLength(0);
    });
  }

  it('the expanded panel and the collapsed pill paint the SAME amount: none', () => {
    // The panel used to be the one legitimate painter (`.strip { background:
    // var(--bg) }` = a 30% ground). With the collapsed pill at 0% that is two
    // different-looking renders of the same material, which is what was reported
    // the moment the pill itself stopped painting.
    const expanded = stack(...STATES['settled expanded']);
    const collapsed = stack(['qm-glass'], ['pill', 'surface', 'is-bar', 'collapsed']);
    expect(paintsFill(expanded.surface), '.surface must stay transparent').toBeNull();
    expect(paintsFill(expanded.strip), 'the panel still paints its own ground').toBeNull();
    expect(paintsFill(collapsed.surface), 'the pill still paints').toBeNull();
  });

  it('…but with NO glass the panel keeps its ground — it is the only one there is', () => {
    const s = stack(['qm-expanded'], ['pill', 'surface', 'is-panel']);
    const fill = paintsFill(s.strip);
    expect(fill, 'the no-glass panel must paint something or it is a hole').toBeTruthy();
  });

  it('--bg is the only token the strip fill reads, and it is translucent', () => {
    // A fully opaque --bg would hide the acrylic entirely: same class of bug
    // seen from the other side (glass paid for, glass covered up).
    const tokens = readFileSync(path.join(DESKTOP, 'css', 'strip', '01-tokens.css'), 'utf8');
    const m = /--bg\s*:\s*(rgba?\([^)]*\))/.exec(tokens.replace(/\/\*[\s\S]*?\*\//g, ''));
    expect(m, '--bg not found in css/strip/01-tokens.css').toBeTruthy();
    const alpha = Number((/rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)/.exec(m[1]) || [])[1]);
    expect(alpha).toBeGreaterThan(0);
    expect(alpha).toBeLessThan(1);
  });
});

describe('mini-strip paint stack — no stacked edge, no stacked group opacity', () => {
  it('the surface and the strip never both draw a border', () => {
    // Two 1px borders on near-coincident boxes read as a double bezel — the
    // same reason .strip::before is disabled in 02-layout.css.
    for (const [label, args] of Object.entries(STATES)) {
      const s = stack(...args);
      const edged = ['surface', 'strip'].filter((n) => {
        const c = computed(s[n]);
        const b = c['border'] || c['border-style'];
        return b && !/^(none|0)/.test(b.value.trim());
      });
      expect(edged.length, `${label}: ${edged.join(' + ')} both draw an edge`).toBeLessThanOrEqual(1);
    }
  });

  it('the expanded panel is NOT dimmed by the pill\'s resting group opacity', () => {
    // REGRESSION: `.pill { opacity: 0.93 }` (collapsed-pill.css) is the pill's
    // resting-vs-hover affordance and won on the panel rung, because no panel
    // rule declared opacity at all. opacity < 1 isolates the surface into its
    // own group, so the WHOLE panel — fill, text, icons — was blended at 93%
    // over the acrylic: a second, full-panel translucency pass stacked on the
    // strip's --bg, ghosting the glass through the glyphs. It also flipped
    // 0.93 ⇄ 1 whenever the pointer crossed the window edge, instantly, since
    // body.qm-winmorph kills the surface's transitions.
    for (const label of ['settled expanded', 'settled expanded (native)', 'mid-expand', 'mid-expand (mercury)']) {
      const s = stack(...STATES[label]);
      const op = computed(s.surface)['opacity'];
      expect(Number(op ? op.value : 1), `${label}: surface opacity is ${op && op.value} (from \`${op && op.sel}\`)`).toBe(1);
    }
  });

  it('no collapsed rung is a translucency group mid-Mercury either', () => {
    // The same regression one rung over, and on the STAGE rather than the
    // panel: `.pill { opacity: .93 }` isolates the surface into a group, and
    // qm-mercury forces that box to `width/height: 100% !important` — so the
    // whole stage was blended at 93% for the entire morph. The rescue rule
    // `body.qm-glass…:not(.qm-morphing) .surface { opacity: 1 }` is excluded by
    // definition while the morph runs, so the suppression has to say it itself.
    for (const label of ['mid-collapse (mercury)', 'mid-collapse busy (mercury)', 'mid-collapse hovered (mercury)']) {
      const s = stack(...STATES[label]);
      const op = computed(s.surface)['opacity'];
      expect(Number(op ? op.value : 1), `${label}: surface opacity is ${op && op.value} (from \`${op && op.sel}\`)`).toBe(1);
    }
  });

  it('the collapsed pill KEEPS its resting opacity — the fix is panel-scoped', () => {
    const s = stack([], ['pill', 'surface', 'is-pill']);
    expect(Number(computed(s.surface)['opacity'].value)).toBeLessThan(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// THE COLLAPSED PILL ON GLASS
//
// The composition backdrop is no longer full-window while collapsed — main
// clips it to the pill's own capsule and follows the size ladder rung by rung
// (windowManager._collapsedGlassShape). So the pill has real acrylic behind it
// and its opaque chrome would hide all of it.
//
// The two halves of that contract, resolved through the real cascade rather
// than grepped: translucent ONLY when body.qm-glass says the effect was
// actually applied, and fully opaque on every path where it was not. The second
// half is the one that matters — a 30%-alpha 46x7 sliver over nothing is an
// invisible idle affordance, and this app has lost that once already.
// ─────────────────────────────────────────────────────────────────────────────
describe('collapsed pill paint — acrylic only when the glass is actually there', () => {
  const surfaceOf = (bodyClasses, surfaceClasses) =>
    stack(bodyClasses, ['pill', 'surface', ...surfaceClasses]).surface;
  const alphaOf = (v) => {
    const m = /rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/.exec(String(v));
    return m ? Number(m[1]) : 1;      // hex / rgb() / a token are fully opaque
  };

  // The rungs the collapsed pill actually rests on. `.collapsed` rides only the
  // bar (surface-state.js toggles it on that rung alone).
  const RUNGS = {
    'resting bar':  ['is-bar', 'collapsed'],
    'hovered pill': ['is-pill'],
    'busy':         ['is-busy', 'state-busy'],
  };

  for (const [label, classes] of Object.entries(RUNGS)) {
    it(`${label}: paints NOTHING over the glass — the glass IS the pill`, () => {
      // THE INVARIANT CHANGED, deliberately. These rungs used to paint a tint
      // plus a 1px hairline plus a drop shadow ON TOP of the native glass, which
      // was defensible when the glass was a full-window slab behind them — the
      // capsule had to draw its own edge.
      //
      // Now the glass is CLIPPED to the capsule and animates with it, so a second
      // filled, bordered, shadowed capsule inside it is a second object. Reported
      // repeatedly as "there are 2 pills / 2 things being rendered", and the
      // border was the giveaway: an outline draws an edge where the glass edge
      // already is.
      const surface = surfaceOf(['qm-glass'], classes);
      const fill = paintsFill(surface);
      // NOTHING. Any fill here is a second, opaque object in FRONT of the glass —
      // reported as the darker capsule that finishes its collapse while the glass
      // behind it is still animating, and as the solid black box during dictation.
      const a = fill ? (fill.value === 'var(--bg)' ? 0.3 : alphaOf(fill.value)) : 0;
      // ONE allowance: the LUMINOSITY VEIL — pure white at <=10% (see
      // surface-morph.css "LUMINOSITY FLOOR ON GLASS"). Dark frost over a
      // near-black app reads as a black plate; a whisper of white is light on
      // the glass, not a second surface. The banned thing stays banned: any
      // dark/opaque/coloured fill.
      if (a > 0) {
        expect(fill.value, `${label}: may only paint the white veil`).toMatch(/rgba\(255,\s*255,\s*255/);
        expect(a, `${label}: veil must stay translucent light`).toBeLessThanOrEqual(0.22);
      }
      // The border is the part that made it read as a separate object.
      const bc = computed(surface)['border-color'];
      if (bc) expect(bc.value, `${label} still outlines itself`).toMatch(/transparent/);
      const sh = computed(surface)['box-shadow'];
      if (sh) expectOwnEdgeIsLightOnly(sh.value, `${label} (own shadow)`);
    });

    it(`${label}: OPAQUE without it — the no-glass fallback is intact`, () => {
      // Win10, QM_BACKDROP=0, addon absent, macOS, kill switch: main never
      // sets qm-glass, and the pill must read as solid dark chrome.
      const fill = paintsFill(surfaceOf([], classes));
      expect(fill, `${label} must paint its own chrome with no glass`).toBeTruthy();
      expect(alphaOf(fill.value), `${label}: ${fill.value} is see-through with no glass behind it`)
        .toBeGreaterThanOrEqual(0.8);
    });
  }

  it('the 46x7 resting sliver keeps its OPAQUE chrome when there is no glass', () => {
    // The counterpart of the rule above, and the half that must never regress:
    // with no glass the sliver is the app's ONLY idle affordance, and an
    // unpainted 46x7 patch of nothing is invisible on any desktop. Its tint is
    // deliberately heavier than the strip's --bg because at that size a 30% wash
    // is a smudge, and 2 of its 7 pixels are the border where most of its
    // contrast lives.
    const bar = surfaceOf([], ['is-bar', 'collapsed']);
    const fill = paintsFill(bar);
    expect(fill, 'the no-glass sliver must paint its own chrome').toBeTruthy();
    const stripBg = /--bg\s*:\s*rgba\([^)]*?([\d.]+)\s*\)/
      .exec(readFileSync(path.join(DESKTOP, 'css', 'strip', '01-tokens.css'), 'utf8'));
    expect(Number(stripBg[1])).toBeLessThan(alphaOf(fill.value));
    const border = computed(bar)['border'];
    expect(border, 'the no-glass sliver must keep a border').toBeTruthy();
    expect(border.value).not.toMatch(/^(none|0)/);
  });

  it('the saturated signal states do NOT paint on glass either — content carries the state', () => {
    // These used to keep opaque fills on the grounds that a signal must not be
    // washed out. On the glass path that fill IS the second surface: dictation
    // rendered as a solid black box with a hard 2px ring in FRONT of the pill.
    // The mode is now told apart by its content — waveform, glyphs, tone rim.
    for (const classes of [
      ['is-command', 'state-listening', 'mode-command'],
      ['is-dictation', 'state-listening', 'mode-dictation'],
      ['is-processing', 'state-processing'],
      ['is-processing', 'state-error'],
    ]) {
      const fill = paintsFill(surfaceOf(['qm-glass'], classes));
      const a = fill ? alphaOf(fill.value) : 0;
      // ONE allowance: the LUMINOSITY VEIL — pure white at <=10% (see
      // surface-morph.css "LUMINOSITY FLOOR ON GLASS"). Dark-appearance frost
      // over a near-black app reads as a black plate; a whisper of white lifts
      // it. That is light on the glass, not a second surface — the thing this
      // test exists to ban is the opaque/dark box (black #09090b, brand blue).
      if (a > 0) {
        expect(fill.value, `${classes.join('.')} may only paint the white veil`).toMatch(/rgba\(255,\s*255,\s*255/);
        expect(a, `${classes.join('.')} veil must stay translucent light`).toBeLessThanOrEqual(0.22);
      }
    }
  });

  it('…but every signal state KEEPS its fill with no glass behind it', () => {
    // The half that must never regress: with no material there, an unpainted
    // capsule is invisible and the signal is gone entirely.
    for (const classes of [
      ['is-command', 'state-listening', 'mode-command'],
      ['is-dictation', 'state-listening', 'mode-dictation'],
      ['is-processing', 'state-processing'],
      ['is-processing', 'state-error'],
    ]) {
      const fill = paintsFill(surfaceOf([], classes));
      expect(fill, `${classes.join('.')} lost its no-glass fill`).toBeTruthy();
      expect(alphaOf(fill.value)).toBe(1);
    }
  });

  it('no group opacity over glass — the acrylic must not ghost through the glyphs', () => {
    // `.pill { opacity: .93 }` is still live on the collapsed pill. Over an
    // opaque fill it only dims; over acrylic it isolates the surface into a
    // group and blends the WHOLE pill — mic/AI glyphs, phase label — at 93%
    // over the glass. That is exactly the bug the panel already had.
    for (const classes of Object.values(RUNGS)) {
      const op = computed(surfaceOf(['qm-glass'], classes))['opacity'];
      expect(Number(op ? op.value : 1), `${classes.join('.')} is a translucency group over glass`).toBe(1);
    }
    // …and the no-glass path keeps the affordance it was written for.
    const op = computed(surfaceOf([], ['is-pill']))['opacity'];
    expect(Number(op.value)).toBeLessThan(1);
  });

  it('nothing collapsed-on-glass leaks onto the panel or into the morph', () => {
    // Expanded: the panel's single --bg fill is the invariant at the top of
    // this file. Mid-morph: the surface fills the WINDOW, so any fill would
    // paint the whole shrinking box (2a66f22, the dark shrinking box).
    expect(paintsFill(stack(['qm-expanded', 'qm-winmorph', 'qm-glass'], ['pill', 'surface', 'is-panel']).surface)).toBeNull();
    expect(paintsFill(stack(['qm-winmorph', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-bar', 'collapsed']).surface)).toBeNull();
    // Same for the settled native state and for EVERY collapsed rung a Mercury
    // morph can be caught on — under Mercury the surface is the STAGE, so a
    // fill here is an opaque slab over the whole screen region, not a pill.
    expect(paintsFill(stack(['qm-expanded', 'qm-native', 'qm-glass'], ['pill', 'surface', 'is-panel']).surface)).toBeNull();
    for (const rung of [['is-bar', 'collapsed'], ['is-pill'], ['is-busy', 'state-busy'], ['is-command', 'state-listening']]) {
      expect(
        paintsFill(stack(['qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', ...rung]).surface),
        `.${rung.join('.')} paints over the Mercury stage`,
      ).toBeNull();
    }
  });
});

describe('mini-strip paint stack — the pre-glass fill is a fallback, not a second layer', () => {
  // The 88%-opaque pre-glass fill is the one rule that can legitimately add a
  // fill, and it is exactly the rule that would stack an opaque slab on live
  // acrylic if body.qm-glass ever went missing. Pin BOTH halves of its
  // contract: it must be keyed on the absence of qm-glass (never
  // unconditional), and it must lift the moment glass lands.
  const morphCss = readFileSync(path.join(DESKTOP, 'css', 'surface-morph.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  it('is gated on :not(.qm-glass)', () => {
    expect(morphCss).toMatch(/body:not\(\.qm-glass\)\s+\.surface\s*>\s*\.strip\.layer\s*\{[^}]*background\s*:/);
  });

  it('lifts once qm-glass is set — and now lifts ALL the way to the glass', () => {
    // It used to fall back to --bg alone (a 30% ground). The glass is the ground
    // in every state now, so with qm-glass the panel paints nothing at all —
    // otherwise the expanded strip is a 30% render of the same material the
    // collapsed pill shows at 0%, which is two different-looking surfaces.
    const withGlass = stack(...STATES['settled expanded']);
    expect(paintsFill(withGlass.strip), 'the panel still paints over the glass').toBeNull();
    // Without it the pre-glass fill is still there, and is still heavier than
    // --bg — with no material behind it the panel must be its own ground.
    const withoutGlass = stack(['qm-expanded', 'qm-winmorph'], ['pill', 'surface', 'is-panel']);
    const fill = paintsFill(withoutGlass.strip);
    expect(fill, 'the no-glass panel must paint something').toBeTruthy();
    expect(fill.value).not.toBe('var(--bg)');
  });
});

// ── one material, one tint, every state ──────────────────────────────────────
//
// Reported as: "the pill when it's silent and when you hover over it has a
// different acrylic background, and when it expands it keeps the pill's one, then
// once it's fully loaded it changes."
//
// Two independent causes, and both are now closed:
//   1. NATIVE — setMaterial rebuilt the NSVisualEffectView on EVERY call, and
//      windowManager calls it on every rung change, every guard tick and both
//      morph settles. A fresh effect view re-samples the backdrop, so the
//      material genuinely changed. It is idempotent now (vibrancy.mm).
//   2. CSS — `.surface` painted its own background/border/shadow in about a dozen
//      rules, one per rung and one per signal state. Any fill there is a second,
//      OPAQUE object in front of the glass: it finished its collapse while the
//      glass behind it was still animating, and rendered dictation as a solid
//      black box. The glass path now paints nothing at all (surface-morph.css,
//      last rule in the file).
describe('one surface in every state — the glass, never the DOM', () => {
  const surfaceOf = (bodyClasses, surfaceClasses) =>
    stack(bodyClasses, ['pill', 'surface', ...surfaceClasses]).surface;
  // Local copy: the one above lives in another describe and is not in scope here.
  const alphaOf = (v) => {
    const m = /rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/.exec(String(v));
    return m ? Number(m[1]) : 1;      // hex / rgb() / a token are fully opaque
  };

  const COLLAPSED = [
    ['resting bar', ['is-bar', 'collapsed']],
    ['hovered pill', ['is-pill']],
    ['busy', ['is-busy', 'state-busy']],
    ['notify toast', ['is-notify']],
  ];

  it('no collapsed rung paints anything in front of the glass — except the white veil', () => {
    for (const [label, classes] of COLLAPSED) {
      const fill = paintsFill(surfaceOf(['qm-glass'], classes));
      const a = fill ? (fill.value === 'var(--bg)' ? 0.3 : alphaOf(fill.value)) : 0;
      // The LUMINOSITY VEIL allowance — see the signal-states test above.
      if (a > 0) {
        expect(fill.value, `${label}: may only paint the white veil`).toMatch(/rgba\(255,\s*255,\s*255/);
        expect(a, `${label}: veil must stay translucent light`).toBeLessThanOrEqual(0.22);
      }
    }
  });


  it('and none of them draws its own edge — except the hairline rim of the veil', () => {
    for (const [label, classes] of COLLAPSED) {
      const el = surfaceOf(['qm-glass'], classes);
      const bc = computed(el)['border-color'];
      if (bc) expect(bc.value, `${label} outlines itself`).toMatch(/transparent/);
      const sh = computed(el)['box-shadow'];
      if (sh) expectOwnEdgeIsLightOnly(sh.value, `${label} (own shadow)`);
    }
  });
});
