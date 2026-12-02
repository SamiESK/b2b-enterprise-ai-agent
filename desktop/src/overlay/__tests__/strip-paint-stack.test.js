import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');

const PAINT_PROPS = ['background', 'background-color', 'border', 'border-color', 'border-style', 'box-shadow', 'opacity'];

function expectOwnEdgeIsLightOnly(value, label) {
  if (!value || value.trim() === 'none') return;
  const layers = value.split(/,(?![^(]*\))/).map((l) => l.trim()).filter(Boolean);
  for (const layer of layers) {
    expect(layer, `${label}: only WHITE light may be painted — "${layer}"`)
      .toMatch(/rgba\(255,\s*255,\s*255/);
    const offsets = layer.replace(/^inset\s+/, '').match(/^(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?/);
    expect(offsets, `${label}: unparseable shadow layer "${layer}"`).toBeTruthy();
    expect(Number(offsets[1]), `${label}: light is centred, not offset — "${layer}"`).toBe(0);
    expect(Number(offsets[2]), `${label}: that is a drop shadow, not a glow — "${layer}"`).toBe(0);
  }
}

function importChain() {
  const entry = path.join(DESKTOP, 'mini-strip.css');
  const src = readFileSync(entry, 'utf8');
  const files = [];
  const re = /@import\s+url\(['"]([^'"]+)['"]\)/g;
  let m;
  while ((m = re.exec(src))) {
    if (/^https?:/.test(m[1])) continue;
    files.push(path.join(path.dirname(entry), m[1]));
  }
  return files;
}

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
    } else return false;
    i--;
  }
  return true;
}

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

const GLASS_SHADE_UNSET = /^var\(--qm-glass-shade,\s*transparent\)$/;

function paintsFill(el) {
  const bg = computed(el)['background'] || computed(el)['background-color'];
  if (!bg) return null;
  const v = bg.value.trim();
  if (/^(transparent|none)$/i.test(v) || /rgba\([^)]*,\s*0\s*\)/.test(v)) return null;
  if (GLASS_SHADE_UNSET.test(v)) return null;
  return { value: v, from: bg.sel };
}

const STATES = {
  'settled expanded':  [['qm-expanded', 'qm-winmorph', 'qm-glass'], ['pill', 'surface', 'is-panel']],
  'mid-expand':        [['qm-expanded', 'qm-winmorph', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-panel']],
  'mid-collapse':      [['qm-winmorph', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-bar', 'collapsed']],
  'mid-expand (mercury)':   [['qm-expanded', 'qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-panel']],
  'mid-collapse (mercury)': [['qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-bar', 'collapsed']],
  'settled expanded (native)': [['qm-expanded', 'qm-native', 'qm-glass'], ['pill', 'surface', 'is-panel']],
  'mid-collapse busy (mercury)': [['qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-busy', 'state-busy']],
  'mid-collapse hovered (mercury)': [['qm-mercury', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-pill']],
};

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
    for (const label of ['settled expanded', 'settled expanded (native)', 'mid-expand', 'mid-expand (mercury)']) {
      const s = stack(...STATES[label]);
      const op = computed(s.surface)['opacity'];
      expect(Number(op ? op.value : 1), `${label}: surface opacity is ${op && op.value} (from \`${op && op.sel}\`)`).toBe(1);
    }
  });

  it('no collapsed rung is a translucency group mid-Mercury either', () => {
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

describe('collapsed pill paint — acrylic only when the glass is actually there', () => {
  const surfaceOf = (bodyClasses, surfaceClasses) =>
    stack(bodyClasses, ['pill', 'surface', ...surfaceClasses]).surface;
  const alphaOf = (v) => {
    const m = /rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/.exec(String(v));
    return m ? Number(m[1]) : 1;
  };

  const RUNGS = {
    'resting bar':  ['is-bar', 'collapsed'],
    'hovered pill': ['is-pill'],
    'busy':         ['is-busy', 'state-busy'],
  };

  for (const [label, classes] of Object.entries(RUNGS)) {
    it(`${label}: paints NOTHING over the glass — the glass IS the pill`, () => {
      const surface = surfaceOf(['qm-glass'], classes);
      const fill = paintsFill(surface);
      const a = fill ? (fill.value === 'var(--bg)' ? 0.3 : alphaOf(fill.value)) : 0;
      if (a > 0) {
        expect(fill.value, `${label}: may only paint the white veil`).toMatch(/rgba\(255,\s*255,\s*255/);
        expect(a, `${label}: veil must stay translucent light`).toBeLessThanOrEqual(0.22);
      }
      const bc = computed(surface)['border-color'];
      if (bc) expect(bc.value, `${label} still outlines itself`).toMatch(/transparent/);
      const sh = computed(surface)['box-shadow'];
      if (sh) expectOwnEdgeIsLightOnly(sh.value, `${label} (own shadow)`);
    });

    it(`${label}: OPAQUE without it — the no-glass fallback is intact`, () => {
      const fill = paintsFill(surfaceOf([], classes));
      expect(fill, `${label} must paint its own chrome with no glass`).toBeTruthy();
      expect(alphaOf(fill.value), `${label}: ${fill.value} is see-through with no glass behind it`)
        .toBeGreaterThanOrEqual(0.8);
    });
  }

  it('the 46x7 resting sliver keeps its OPAQUE chrome when there is no glass', () => {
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
    for (const classes of [
      ['is-command', 'state-listening', 'mode-command'],
      ['is-dictation', 'state-listening', 'mode-dictation'],
      ['is-processing', 'state-processing'],
      ['is-processing', 'state-error'],
    ]) {
      const fill = paintsFill(surfaceOf(['qm-glass'], classes));
      const a = fill ? alphaOf(fill.value) : 0;
      if (a > 0) {
        expect(fill.value, `${classes.join('.')} may only paint the white veil`).toMatch(/rgba\(255,\s*255,\s*255/);
        expect(a, `${classes.join('.')} veil must stay translucent light`).toBeLessThanOrEqual(0.22);
      }
    }
  });

  it('…but every signal state KEEPS its fill with no glass behind it', () => {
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
    for (const classes of Object.values(RUNGS)) {
      const op = computed(surfaceOf(['qm-glass'], classes))['opacity'];
      expect(Number(op ? op.value : 1), `${classes.join('.')} is a translucency group over glass`).toBe(1);
    }
    const op = computed(surfaceOf([], ['is-pill']))['opacity'];
    expect(Number(op.value)).toBeLessThan(1);
  });

  it('nothing collapsed-on-glass leaks onto the panel or into the morph', () => {
    expect(paintsFill(stack(['qm-expanded', 'qm-winmorph', 'qm-glass'], ['pill', 'surface', 'is-panel']).surface)).toBeNull();
    expect(paintsFill(stack(['qm-winmorph', 'qm-morphing', 'qm-glass'], ['pill', 'surface', 'is-bar', 'collapsed']).surface)).toBeNull();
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
  const morphCss = readFileSync(path.join(DESKTOP, 'css', 'surface-morph.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  it('is gated on :not(.qm-glass)', () => {
    expect(morphCss).toMatch(/body:not\(\.qm-glass\)\s+\.surface\s*>\s*\.strip\.layer\s*\{[^}]*background\s*:/);
  });

  it('lifts once qm-glass is set — and now lifts ALL the way to the glass', () => {
    const withGlass = stack(...STATES['settled expanded']);
    expect(paintsFill(withGlass.strip), 'the panel still paints over the glass').toBeNull();
    const withoutGlass = stack(['qm-expanded', 'qm-winmorph'], ['pill', 'surface', 'is-panel']);
    const fill = paintsFill(withoutGlass.strip);
    expect(fill, 'the no-glass panel must paint something').toBeTruthy();
    expect(fill.value).not.toBe('var(--bg)');
  });
});

describe('one surface in every state — the glass, never the DOM', () => {
  const surfaceOf = (bodyClasses, surfaceClasses) =>
    stack(bodyClasses, ['pill', 'surface', ...surfaceClasses]).surface;
  const alphaOf = (v) => {
    const m = /rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/.exec(String(v));
    return m ? Number(m[1]) : 1;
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
