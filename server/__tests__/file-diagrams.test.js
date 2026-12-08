import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const { generateFile } = require_(path.resolve(SERVER, 'fileGenerator.js'));
const Guard = require_(path.resolve(SERVER, 'fileSpecGuard.js'));
const D = require_(path.resolve(SERVER, 'diagramLayout.js'));
const JSZip = require_('jszip');

const EMU = 914400;
const long = (i) => `Step ${i} with a label that is long enough to wrap`.slice(0, 40).trim();

const SAMPLES = {
  flow: { kind: 'flow', nodes: [{ id: 's', label: 'Request in', type: 'start' }, { id: 'c', label: 'Budget ok?', type: 'decision' }, { id: 'a', label: 'Approve' }, { id: 'r', label: 'Revise' }], edges: [{ from: 's', to: 'c' }, { from: 'c', to: 'a', label: 'Yes' }, { from: 'c', to: 'r', label: 'No' }, { from: 'r', to: 'c' }] },
  org: { kind: 'org', nodes: [{ id: 'ceo', label: 'Chief executive' }, { id: 'ops', label: 'Operations', parent: 'ceo' }, { id: 'fin', label: 'Finance', parent: 'ceo' }, { id: 'it', label: 'IT support', parent: 'ops' }] },
  timeline: { kind: 'timeline', nodes: [{ label: 'Kick-off', date: 'Jan 2027' }, { label: 'Pilot', date: 'Mar 2027' }, { label: 'Go live', date: 'Jun 2027' }] },
  cycle: { kind: 'cycle', nodes: ['Plan', 'Do', 'Check', 'Act'] },
  layers: { kind: 'layers', nodes: ['Users', 'Apps', 'Data', 'Network'] },
  matrix: { kind: 'matrix', nodes: ['Quick wins', 'Big bets', 'Fill-ins', 'Money pits'], axes: { x: 'Effort', y: 'Value' } },
};
const labelsOf = (d) => d.nodes.map((n) => (typeof n === 'string' ? n : n.label));

function maxOf(kind) {
  const n = D.LIMITS[kind].max;
  if (kind === 'org') {
    const nodes = [{ id: 'r', label: long(0) }, ...['a', 'b', 'c'].map((x, i) => ({ id: x, label: long(i + 1), parent: 'r' }))];
    ['a1', 'a2', 'b1', 'b2', 'c1', 'c2'].forEach((x, i) => nodes.push({ id: x, label: long(i + 4), parent: x[0] }));
    ['a1', 'a2', 'b1', 'b2', 'c1'].forEach((x, i) => nodes.push({ id: `${x}x`, label: long(i + 10), parent: x }));
    expect(nodes).toHaveLength(n);
    return { kind, nodes };
  }
  const nodes = Array.from({ length: n }, (_, i) => ({ id: `n${i}`, label: long(i), ...(kind === 'timeline' ? { date: `Q${(i % 4) + 1} 2027` } : {}), ...(kind === 'flow' && i === 2 ? { type: 'decision', label: 'Is the budget approved?' } : {}) }));
  if (kind === 'flow') {
    const edges = [];
    for (let i = 1; i < n; i++) edges.push({ from: `n${i - 1}`, to: `n${i}` });
    edges.push({ from: 'n2', to: 'n4', label: 'Skip' }, { from: 'n5', to: 'n1', label: 'Again' });
    return { kind, nodes, edges, groups: [{ label: 'Review', nodes: ['n1', 'n2'] }] };
  }
  return { kind, nodes, ...(kind === 'matrix' ? { axes: { x: 'Effort', y: 'Value' } } : {}) };
}

const { loadTheme } = require_(path.resolve(SERVER, 'pptxTheme.js'));

async function deck(spec, layout) {
  const file = await generateFile({ type: 'pptx', filename: 'd', ...spec }, [], layout ? { theme: { ...loadTheme(), layout } } : {});
  const zip = await JSZip.loadAsync(file.buffer);
  const names = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  const slides = await Promise.all(names.map((n) => zip.file(n).async('string')));
  const pres = await zip.file('ppt/presentation.xml').async('string');
  const sz = pres.match(/<p:sldSz cx="(\d+)" cy="(\d+)"/);
  return { file, slides, W: Number(sz[1]), H: Number(sz[2]) };
}

async function word(spec) {
  const file = await generateFile({ type: 'docx', filename: 'w', ...spec });
  const zip = await JSZip.loadAsync(file.buffer);
  const xml = await zip.file('word/document.xml').async('string');
  const texts = (xml.match(/<w:t[^>]*>[^<]*/g) || []).map((t) => t.replace(/<w:t[^>]*>/, ''));
  return { file, xml, texts, names: Object.keys(zip.files) };
}

const spsOf = (xml) => xml.match(/<p:sp>[\s\S]*?<\/p:sp>/g) || [];
const linesOf = (xml) => spsOf(xml).filter((s) => s.includes('prst="line"'));
const arrowsOf = (xml) => linesOf(xml).filter((s) => s.includes('<a:tailEnd type="triangle"/>'));
const textOf = (sp) => (sp.match(/<a:t>[^<]*/g) || []).map((t) => t.slice(5)).join('');
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

describe('editable diagrams in PowerPoint (#173)', () => {
  for (const kind of D.KINDS) {
    it(`${kind}: native shapes carry the labels and arrows join them`, async () => {
      const { slides } = await deck({ title: 'T', slides: [{ title: `A ${kind}`, layout: 'diagram', diagram: SAMPLES[kind] }] });
      const xml = slides[1];
      expect(xml).not.toContain('<p:pic>');
      const shapeTexts = spsOf(xml).map((s) => decode(textOf(s)));
      for (const l of labelsOf(SAMPLES[kind])) expect(shapeTexts).toContain(l);
      const labelled = spsOf(xml).filter((s) => labelsOf(SAMPLES[kind]).includes(decode(textOf(s))));
      for (const s of labelled) expect(s).toMatch(/prst="(rect|roundRect|ellipse|diamond)"/);
      if (kind === 'layers') expect(linesOf(xml)).toHaveLength(0);
      else expect(arrowsOf(xml).length).toBeGreaterThan(0);
    });
  }

  it('flow uses a diamond for a decision, labels its lines, and loops back with an arrow', async () => {
    const { slides } = await deck({ slides: [{ title: 'Approval', diagram: SAMPLES.flow }] });
    const xml = slides[0];
    expect(spsOf(xml).find((s) => textOf(s) === 'Budget ok?')).toContain('prst="diamond"');
    expect(spsOf(xml).map(textOf)).toEqual(expect.arrayContaining(['Yes', 'No']));
    expect(arrowsOf(xml)).toHaveLength(4);
    expect(linesOf(xml)).toHaveLength(6);
  });

  it('uses the deck theme colours, including colours from the spec theme', async () => {
    const { slides } = await deck({ theme: { colors: { accent: 'AA3300' } }, slides: [{ title: 'Cycle', diagram: SAMPLES.cycle }] });
    expect(spsOf(slides[0]).find((s) => textOf(s) === 'Do')).toContain('<a:srgbClr val="AA3300"/>');
  });

  for (const kind of D.KINDS) {
    it(`${kind}: the largest allowed diagram stays inside the slide, boxes do not overlap, text fits`, async () => {
      const d = maxOf(kind);
      expect(Guard.cleanSpec({ type: 'pptx', slides: [{ diagram: d }] }).slides[0].diagram).toBeTruthy();
      for (const layout of ['LAYOUT_WIDE', 'LAYOUT_16x9', 'LAYOUT_4x3']) {
        const { slides, W, H } = await deck({ slides: [{ title: 'Big', diagram: d }] }, layout);
        expect(Math.abs(W - EMU * { LAYOUT_WIDE: 13.333, LAYOUT_16x9: 10, LAYOUT_4x3: 10 }[layout])).toBeLessThan(EMU / 100);
        const xml = slides[0];
        for (const s of spsOf(xml)) {
          const off = s.match(/<a:off x="(-?\d+)" y="(-?\d+)"\/>/), ext = s.match(/<a:ext cx="(\d+)" cy="(\d+)"\/>/);
          if (!off || !ext) continue;
          const [x, y, w, h] = [off[1], off[2], ext[1], ext[2]].map(Number);
          expect(x).toBeGreaterThanOrEqual(0); expect(y).toBeGreaterThanOrEqual(0);
          expect(x + w).toBeLessThanOrEqual(W); expect(y + h).toBeLessThanOrEqual(H);
        }
        expect(labelsOf(d).every((l) => xml.includes(l))).toBe(true);
      }
      for (const area of [{ x: 0.6, y: 1.45, w: 12.133, h: 5.4 }, { x: 0.45, y: 1.45, w: 9.1, h: 3.525 }]) {
        const L = D.layoutDiagram(Guard.cleanSpec({ type: 'pptx', slides: [{ diagram: d }] }).slides[0].diagram, area);
        const inside = (b) => b.x >= area.x - 1e-6 && b.y >= area.y - 1e-6 && b.x + b.w <= area.x + area.w + 1e-6 && b.y + b.h <= area.y + area.h + 1e-6;
        for (const b of [...L.boxes, ...L.texts, ...L.groups]) expect(inside(b)).toBe(true);
        for (const l of L.lines) expect(inside({ x: Math.min(l.x1, l.x2), y: Math.min(l.y1, l.y2), w: Math.abs(l.x2 - l.x1), h: Math.abs(l.y2 - l.y1) })).toBe(true);
        const real = L.boxes.filter((b) => b.label);
        for (const b of real) {
          expect(b.size).toBeGreaterThanOrEqual(area.w > 10 ? 9 : 8);
          expect(D.fitFont(b.label, D.textRoom(b).w, D.textRoom(b).h, b.size, b.size - 1)).toBe(b.size);
        }
        for (let i = 0; i < real.length; i++) for (let j = i + 1; j < real.length; j++) {
          const a = real[i], b = real[j];
          const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
          expect(apart).toBe(true);
        }
      }
    });
  }

  it('a flow that runs down holds 6 steps in a line, fits both slide sizes, and refuses 7 with a word', () => {
    const nodes = (n) => Array.from({ length: n }, (_, i) => (i === 1 ? { id: `n${i}`, label: 'Is the budget approved?', type: 'decision' } : { id: `n${i}`, label: long(i) }));
    const six = D.checkDiagram({ kind: 'flow', direction: 'down', nodes: nodes(6) });
    expect(six.ok).toBe(true);
    for (const area of [{ x: 0.6, y: 1.45, w: 12.133, h: 5.4 }, { x: 0.45, y: 1.45, w: 9.1, h: 3.525 }]) {
      const L = D.layoutDiagram(six.diagram, area);
      for (const b of L.boxes) {
        expect(b.y + b.h).toBeLessThanOrEqual(area.y + area.h + 1e-6);
        expect(D.fitFont(b.label, D.textRoom(b).w, D.textRoom(b).h, b.size, b.size - 1)).toBe(b.size);
      }
    }
    expect(D.checkDiagram({ kind: 'flow', direction: 'down', nodes: nodes(7) }).reason).toBe('a flow diagram that runs down holds at most 6 steps in a line and this one needs 7');
    expect(D.checkDiagram({ kind: 'flow', nodes: [{ label: 'A' }, { label: 'Is this a very long question here?', type: 'decision' }] }).reason).toBe('the decision "Is this a very long question h..." is longer than 24 characters');
  });

  it('a slide with text and a diagram puts the text under the diagram', async () => {
    const { slides } = await deck({ slides: [{ title: 'Loop', bullets: ['We run this every month'], diagram: SAMPLES.cycle }] });
    const sps = spsOf(slides[0]);
    const y = (s) => Number(s.match(/<a:off x="-?\d+" y="(\d+)"/)[1]);
    const note = sps.find((s) => textOf(s).includes('We run this every month'));
    const box = sps.find((s) => textOf(s) === 'Plan');
    expect(y(note)).toBeGreaterThan(y(box));
  });

  it('a deck built from sections draws a section diagram', async () => {
    const { slides } = await deck({ sections: [{ heading: 'Layers', diagram: SAMPLES.layers }] });
    expect(spsOf(slides[0]).map(textOf)).toEqual(expect.arrayContaining(labelsOf(SAMPLES.layers)));
  });
});

describe('diagrams in Word (#173)', () => {
  for (const kind of D.KINDS) {
    it(`${kind}: a native Word table holds every label, with no picture`, async () => {
      const { xml, texts, names, file } = await word({ title: 'Report', sections: [{ heading: `The ${kind}`, body: 'Intro.', diagram: SAMPLES[kind] }] });
      expect(xml).toContain('<w:tbl>');
      expect(xml).not.toContain('<w:drawing>');
      expect(names.some((n) => n.startsWith('word/media/'))).toBe(false);
      for (const l of labelsOf(SAMPLES[kind])) expect(texts.map(decode)).toContain(l);
      expect(Guard.madeNote(file.buffer)).toBe('');
    });
  }

  it('flow shows decisions with their branch labels, cycle says where it goes back to, timeline keeps dates', async () => {
    const flow = await word({ sections: [{ heading: 'F', diagram: SAMPLES.flow }] });
    expect(flow.texts.map(decode)).toEqual(expect.arrayContaining(['↓', '→ Yes: Approve     → No: Revise', '→ Budget ok?']));
    const cycle = await word({ sections: [{ heading: 'C', diagram: SAMPLES.cycle }] });
    expect(cycle.texts).toContain('↻ back to Plan');
    const tl = await word({ sections: [{ heading: 'T', diagram: SAMPLES.timeline }] });
    expect(tl.texts).toEqual(expect.arrayContaining(['Jan 2027', 'Mar 2027', 'Jun 2027']));
  });

  it('org puts each box over the boxes below it', async () => {
    const { xml } = await word({ sections: [{ heading: 'O', diagram: SAMPLES.org }] });
    expect(xml).toMatch(/<w:gridSpan w:val="2"\/>[\s\S]*?Chief executive/);
  });
});

describe('the guard and the fallback (#173)', () => {
  const bad = [
    [{ kind: 'cycle', nodes: ['A', 'B'] }, 'a cycle holds 3 to 8 steps and 2 were given'],
    [{ kind: 'flow', nodes: Array.from({ length: 9 }, (_, i) => `S${i}`) }, 'a flow diagram holds 2 to 8 steps and 9 were given'],
    [{ kind: 'venn', nodes: ['A', 'B'] }, '"venn" is not one of the diagram kinds (flow, org, timeline, cycle, layers, matrix)'],
    [{ kind: 'flow', nodes: ['A', 'B'], edges: [{ from: 'A', to: 'Z' }] }, 'a line points to "Z", which is not one of its boxes'],
    [{ kind: 'layers', nodes: ['A', 'x'.repeat(41)] }, `the label "${'x'.repeat(30)}..." is longer than 40 characters`],
    [{ kind: 'org', nodes: [{ id: 'a', label: 'A', parent: 'b' }, { id: 'b', label: 'B', parent: 'a' }] }, 'its lines go round in a loop'],
    [{ kind: 'matrix', nodes: ['A', 'B', 'C'] }, 'a 2x2 matrix holds exactly 4 quadrants and 3 were given'],
  ];

  for (const [d, reason] of bad) {
    it(`refuses with a word: ${reason}`, async () => {
      const r = D.checkDiagram(d);
      expect(r.ok).toBe(false);
      expect(r.reason).toBe(reason);
      const { slides, file } = await deck({ slides: [{ title: 'Plan', layout: 'diagram', bullets: ['First'], diagram: d }] });
      expect(linesOf(slides[0])).toHaveLength(0);
      const text = spsOf(slides[0]).map((s) => decode(textOf(s))).join('|');
      expect(text).toContain('First');
      for (const l of r.labels) expect(text).toContain(l);
      expect(Guard.madeNote(file.buffer)).toBe(`The diagram on the slide "Plan" is a plain list in the file, because ${reason}.`);
    });
  }

  it('an invalid Word diagram becomes a bulleted list and a sentence, not an error', async () => {
    const { xml, texts, file } = await word({ sections: [{ heading: 'Steps', diagram: { kind: 'cycle', nodes: ['A', 'B'] } }] });
    expect(xml).not.toContain('<w:tbl>');
    expect(texts).toEqual(expect.arrayContaining(['A', 'B']));
    expect(Guard.madeNote(file.buffer)).toBe('The diagram in "Steps" is a plain list in the file, because a cycle holds 3 to 8 steps and 2 were given.');
  });

  it('a PDF or Markdown file lists the labels and says why', async () => {
    const pdf = await generateFile({ type: 'pdf', sections: [{ heading: 'Loop', diagram: SAMPLES.cycle }] });
    expect(Guard.madeNote(pdf.buffer)).toBe('The diagram in "Loop" is a plain list in the file, because PDF files hold no editable shapes.');
    const md = await generateFile({ type: 'md', sections: [{ heading: 'Loop', diagram: SAMPLES.cycle }] });
    expect(md.buffer.toString()).toContain('- Plan');
    expect(Guard.madeNote(md.buffer)).toBe('The diagram in "Loop" is a plain list in the file, because Markdown files hold no editable shapes.');
  });

  it('keeps valid data, reads parents and string nodes, ignores unknown fields', () => {
    const r = D.checkDiagram({ kind: 'Org-Chart', colour: 'red', nodes: ['Boss', { label: 'Helper', parent: 'Boss', shape: 'star' }] });
    expect(r).toEqual({ ok: true, labels: ['Boss', 'Helper'], diagram: { kind: 'org', nodes: [{ id: 'Boss', label: 'Boss' }, { id: 'Helper', label: 'Helper' }], edges: [{ from: 'Boss', to: 'Helper' }] } });
    const f = D.checkDiagram({ kind: 'flow', direction: 'down', nodes: ['A', 'B', 'C'] });
    expect(f.diagram.edges).toEqual([{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }]);
    expect(f.diagram.direction).toBe('down');
    const spec = Guard.cleanSpec({ type: 'pptx', slides: [{ title: 'X', diagram: SAMPLES.cycle }] });
    expect(spec.slides[0].layout).toBe('diagram');
    expect(Guard.specNotes(spec)).toEqual([]);
  });

  it('leaves old specs as they were', async () => {
    const old = { type: 'pptx', title: 'Q3', slides: [{ title: 'A', bullets: ['x'], layout: 'two-columns', left: ['l'], right: ['r'] }], sections: [{ heading: 'H', body: 'b' }] };
    expect(Guard.cleanSpec(old)).toEqual(old);
    const f = await generateFile(old);
    expect(Guard.madeNote(f.buffer)).toBe('');
  });

  it('the prompt names the field and the kinds in one static line', () => {
    const src = readFileSync(path.resolve(SERVER, 'actionEngine.js'), 'utf8');
    const line = src.split('\n').find((l) => l.startsWith('- DIAGRAM:'));
    expect(line).toContain('"kind":"flow|org|timeline|cycle|layers|matrix"');
    expect(line.length).toBeLessThan(800);
    expect(line).not.toMatch(/\$\{/);
  });
});
