import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const D = require('../canvas/document');
const { generateFile } = require('../fileGenerator');

const DOC = [
  '# Travel policy',
  '',
  'Who this covers.',
  '',
  '## Booking',
  '',
  'Book through the travel desk at least two weeks ahead.',
  '',
  '### Hotels',
  '',
  '- Up to four nights',
  '- Breakfast included',
  '',
  '## Expenses',
  '',
  '| Item | Limit |',
  '| --- | --- |',
  '| Meals | 40 |',
  '',
  '## Approval',
  '',
  'Your manager approves each trip.',
].join('\n');

describe('canvas document: sections', () => {
  it('finds headings, and a section runs to the next heading of the same or a higher level', () => {
    const s = D.sections(DOC);
    expect(s.map((x) => [x.heading, x.level])).toEqual([['Travel policy', 1], ['Booking', 2], ['Hotels', 3], ['Expenses', 2], ['Approval', 2]]);
    const booking = s.find((x) => x.heading === 'Booking');
    const expenses = s.find((x) => x.heading === 'Expenses');
    expect(booking.end).toBe(expenses.start);
  });

  it('ignores # lines inside code fences', () => {
    expect(D.headings('# A\n```\n# not a heading\n```\n## B').map((h) => h.text)).toEqual(['A', 'B']);
  });
});

describe('canvas document: applying a change', () => {
  it('replaces one section and leaves every other line as it was', () => {
    const r = D.applyChange(DOC, { note: 'Shorter booking section', edits: [{ heading: 'Booking', text: '## Booking\n\nUse the travel desk.' }] });
    expect(r.ok).toBe(true);
    expect(r.note).toBe('Shorter booking section');
    expect(r.content).toContain('## Booking\n\nUse the travel desk.\n\n## Expenses');
    expect(r.content).not.toContain('Hotels');
    expect(r.content.split('## Expenses')[1]).toBe(DOC.split('## Expenses')[1]);
    expect(r.content.startsWith('# Travel policy\n\nWho this covers.\n\n## Booking')).toBe(true);
  });

  it('matches headings without case, spaces or bold marks mattering', () => {
    const r = D.applyChange('## **Approval** step\n\nold', { edits: [{ heading: 'approval   STEP', text: '## Approval step\n\nnew' }] });
    expect(r.content).toBe('## Approval step\n\nnew');
  });

  it('adds a section after another one, and at the end', () => {
    const r = D.applyChange(DOC, { edits: [
      { after: 'Expenses', text: '## Receipts\n\nKeep them.' },
      { end: true, text: '## Contacts\n\nThe travel desk.' },
    ] });
    expect(r.ok).toBe(true);
    expect(D.sections(r.content).map((s) => s.heading)).toEqual(['Travel policy', 'Booking', 'Hotels', 'Expenses', 'Receipts', 'Approval', 'Contacts']);
  });

  it('removes a section when the new text is empty', () => {
    const r = D.applyChange(DOC, { edits: [{ heading: 'Approval', text: '' }] });
    expect(r.ok).toBe(true);
    expect(r.content).not.toContain('Approval');
    expect(r.content.endsWith('| Meals | 40 |')).toBe(true);
  });

  it('takes a whole new document', () => {
    const r = D.applyChange(DOC, { note: 'Rewritten', document: '# Travel\n\nAsk first.\n' });
    expect(r).toMatchObject({ ok: true, content: '# Travel\n\nAsk first.', note: 'Rewritten', same: false });
  });

  it('refuses a section that is not there, or named twice, and says why', () => {
    expect(D.applyChange(DOC, { edits: [{ heading: 'Visas', text: 'x' }] })).toEqual({ ok: false, why: 'there is no section called "Visas"' });
    const twice = '## A\n\none\n\n## A\n\ntwo';
    expect(D.applyChange(twice, { edits: [{ heading: 'A', text: '## A\n\nthree' }] })).toEqual({ ok: false, why: 'more than one section is called "A"' });
  });

  it('refuses the whole change when one edit fails: nothing half applied', () => {
    const r = D.applyChange(DOC, { edits: [{ heading: 'Booking', text: '## Booking\n\nx' }, { heading: 'Nope', text: 'y' }] });
    expect(r.ok).toBe(false);
    expect(r.content).toBeUndefined();
  });

  it('refuses changes that are malformed, empty, or over the size limit', () => {
    expect(D.applyChange(DOC, null).ok).toBe(false);
    expect(D.applyChange(DOC, { edits: [] }).ok).toBe(false);
    expect(D.applyChange(DOC, { something: 1 }).why).toBe('the change has neither edits nor a document');
    expect(D.applyChange(DOC, { document: '   ' }).why).toBe('the change would leave the document empty');
    expect(D.applyChange('', { edits: [{ heading: 'A', text: 'b' }] }).ok).toBe(false);
    const big = D.applyChange(DOC, { document: 'x'.repeat(2001) }, { maxChars: 2000 });
    expect(big).toEqual({ ok: false, why: 'the changed document would have 2001 characters, over the limit of 2000' });
    expect(D.applyChange(DOC, { edits: Array.from({ length: D.MAX_EDITS + 1 }, () => ({ heading: 'Booking', text: 'x' })) }).ok).toBe(false);
  });

  it('says when nothing changed', () => {
    expect(D.applyChange('# A\n\nb', { document: '# A\n\nb' }).same).toBe(true);
  });
});

describe('canvas document: files', () => {
  it('maps the document onto a Word file spec: title, sections, and the rest kept as Markdown body', () => {
    const spec = D.toSpec(DOC, 'docx');
    expect(spec.type).toBe('docx');
    expect(spec.filename).toBe('Travel policy.docx');
    expect(spec.title).toBe('Travel policy');
    expect(spec.sections.map((s) => s.heading)).toEqual(['', 'Booking', 'Expenses', 'Approval']);
    expect(spec.sections[0].body).toBe('Who this covers.');
    expect(spec.sections[1].body).toContain('### Hotels');
    expect(spec.sections[1].body).toContain('- Up to four nights');
    expect(spec.sections[2].body).toContain('| Meals | 40 |');
  });

  it('a document with no title takes its file name from the first heading, made safe', () => {
    const spec = D.toSpec('## Plan: Q1/Q2\n\ntext', 'pdf');
    expect(spec).toMatchObject({ type: 'pdf', filename: 'Plan Q1 Q2.pdf' });
    expect(spec.title).toBeUndefined();
  });

  it('builds real Word and PDF files from the document through the file builders', async () => {
    const docx = await generateFile(D.toSpec(DOC, 'docx'), []);
    expect(docx.filename).toBe('Travel policy.docx');
    expect(docx.buffer.slice(0, 2).toString()).toBe('PK');
    const pdf = await generateFile(D.toSpec(DOC, 'pdf'), []);
    expect(pdf.buffer.slice(0, 5).toString()).toBe('%PDF-');
  });

  it('opens a made file spec as Markdown: documents, decks and tables', () => {
    const fromDoc = D.fromSpec({ type: 'docx', filename: 'a.docx', title: 'Report', sections: [{ heading: 'Intro', body: 'Hello' }, { heading: 'Data', table: { headers: ['A'], rows: [['1']] } }] });
    expect(fromDoc).toBe('# Report\n\n## Intro\n\nHello\n\n## Data\n\n| A |\n| --- |\n| 1 |');
    const fromDeck = D.fromSpec({ type: 'pptx', title: 'Deck', slides: [{ title: 'One', bullets: ['a', 'b'] }] });
    expect(fromDeck).toBe('# Deck\n\n## One\n\n- a\n- b');
    expect(D.fromSpec({ type: 'md', content: '# X\n\ny' })).toBe('# X\n\ny');
    expect(D.fromSpec(null)).toBe('');
  });

  it('a document opened from a file and exported again keeps its sections', () => {
    const spec = { type: 'docx', filename: 'r.docx', title: 'Report', sections: [{ heading: 'Intro', body: 'Hello' }, { heading: 'End', body: '- one\n- two' }] };
    const back = D.toSpec(D.fromSpec(spec), 'docx');
    expect(back).toEqual({ type: 'docx', filename: 'Report.docx', title: 'Report', sections: spec.sections });
  });
});
