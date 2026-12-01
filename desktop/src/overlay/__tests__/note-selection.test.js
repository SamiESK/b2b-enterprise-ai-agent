import { describe, it, expect } from 'vitest';
import { selectionPiece } from '../note-selection.js';
import { notesHtmlToMd, notesMdToHtml } from '../../shared/notes-md.js';

/**
 * What a transform on a selection sends, and how its answer goes back
 * (src/overlay/note-selection.js). Found on the real page by
 * scripts/notes-page-probe.js: two bullets selected went to the model as two
 * plain lines (Range.cloneContents gives <li>s with no list), and the answer
 * came back as loose text inside the <ul>, its items gone.
 */

function note(html) {
  document.body.innerHTML = `<div id="ed" contenteditable="true">${html}</div>`;
  return document.getElementById('ed');
}
function rangeFrom(startNode, startOff, endNode, endOff) {
  const r = document.createRange();
  r.setStart(startNode, startOff);
  r.setEnd(endNode, endOff);
  return r;
}
const text = (el) => el.firstChild;   // the element's text node
const sent = (piece) => notesHtmlToMd(piece.holder);

describe('inside one block: the characters selected, replaced in place', () => {
  it('part of a paragraph', () => {
    const ed = note('<p>The launch is on Friday morning.</p>');
    const t = text(ed.querySelector('p'));
    const piece = selectionPiece(rangeFrom(t, 17, t, 23), ed);   // "Friday"
    expect(piece.kind).toBe('inline');
    expect(sent(piece)).toBe('Friday');
    piece.replace(notesMdToHtml('Thursday'));
    expect(ed.innerHTML).toBe('<p>The launch is on Thursday morning.</p>');
  });

  it('one list item\'s text stays that item', () => {
    const ed = note('<ul><li>eggs</li><li>oat milk</li></ul>');
    const li = ed.querySelectorAll('li')[1];
    const piece = selectionPiece(rangeFrom(text(li), 0, text(li), 8), ed);
    expect(piece.kind).toBe('inline');
    piece.replace(notesMdToHtml('leche de avena'));
    expect([...ed.querySelectorAll('li')].map((l) => l.textContent)).toEqual(['eggs', 'leche de avena']);
  });
});

describe('across items of one list: those items, as a list', () => {
  const html = '<ul><li>Two engineers</li><li>Budget sign-off</li><li>Pricing copy</li><li>Comparison table</li></ul>';

  it('a drag from the second bullet into the third sends both as bullets, and only they change', () => {
    const ed = note(html);
    const lis = ed.querySelectorAll('li');
    const piece = selectionPiece(rangeFrom(text(lis[1]), 3, text(lis[2]), 5), ed);
    expect(piece.kind).toBe('items');
    expect(sent(piece)).toBe('- Budget sign-off\n- Pricing copy');
    piece.replace(notesMdToHtml('- BUDGET SIGN-OFF\n- PRICING COPY'));
    expect(ed.querySelectorAll('ul').length).toBe(1);
    expect([...ed.querySelectorAll('li')].map((l) => l.textContent)).toEqual(['Two engineers', 'BUDGET SIGN-OFF', 'PRICING COPY', 'Comparison table']);
  });

  it('the whole list selected (as the probe does it) is still a list after', () => {
    const ed = note(html);
    const r = document.createRange();
    r.selectNodeContents(ed.querySelector('ul'));
    const piece = selectionPiece(r, ed);
    expect(piece.kind).toBe('items');
    expect(sent(piece).split('\n')).toHaveLength(4);
    piece.replace(notesMdToHtml('- a\n- b'));
    expect(ed.innerHTML).toBe('<ul><li>a</li><li>b</li></ul>');
  });

  it('an answer that is not a list still lands as items', () => {
    const ed = note(html);
    const lis = ed.querySelectorAll('li');
    const piece = selectionPiece(rangeFrom(text(lis[0]), 0, text(lis[1]), 4), ed);
    piece.replace(notesMdToHtml('Hire two engineers.\n\nGet the budget signed.'));
    expect(ed.querySelectorAll('ul > li').length).toBe(4);
    expect([...ed.querySelectorAll('li')].map((l) => l.textContent).slice(0, 2)).toEqual(['Hire two engineers.', 'Get the budget signed.']);
    expect(ed.querySelectorAll('ul > p').length).toBe(0);
  });

  it('a numbered list goes as a numbered list', () => {
    const ed = note('<ol><li>one</li><li>two</li></ol>');
    const lis = ed.querySelectorAll('li');
    const piece = selectionPiece(rangeFrom(text(lis[0]), 0, text(lis[1]), 3), ed);
    expect(sent(piece)).toBe('1. one\n2. two');
  });
});

describe('anything else: the whole blocks it touches', () => {
  it('across two paragraphs: both, replaced by what came back', () => {
    const ed = note('<p>Keep this.</p><p>First half here.</p><p>Second half there.</p><p>Keep that.</p>');
    const ps = ed.querySelectorAll('p');
    const piece = selectionPiece(rangeFrom(text(ps[1]), 6, text(ps[2]), 6), ed);
    expect(piece.kind).toBe('blocks');
    expect(sent(piece)).toBe('First half here.\nSecond half there.');
    piece.replace(notesMdToHtml('One paragraph now.'));
    expect([...ed.children].map((c) => c.textContent)).toEqual(['Keep this.', 'One paragraph now.', 'Keep that.']);
  });

  it('a heading into a list: the heading and the whole list', () => {
    const ed = note('<h2>Hiring</h2><ul><li>Two engineers</li><li>Budget</li></ul><p>Other.</p>');
    const piece = selectionPiece(rangeFrom(text(ed.querySelector('h2')), 0, text(ed.querySelectorAll('li')[0]), 3), ed);
    expect(piece.kind).toBe('blocks');
    expect(sent(piece)).toBe('## Hiring\n\n- Two engineers\n- Budget');
    piece.replace(notesMdToHtml('## Hires\n\n- Two engineers by March'));
    expect(ed.innerHTML).toBe('<h2>Hires</h2><ul><li>Two engineers by March</li></ul><p>Other.</p>');
  });
});

describe('valid(): the nodes are still the note\'s', () => {
  it('false once the note was redrawn (an AI change, the other editor)', () => {
    const ed = note('<ul><li>a</li><li>b</li></ul><p>c</p><p>d</p>');
    const lis = ed.querySelectorAll('li');
    const items = selectionPiece(rangeFrom(text(lis[0]), 0, text(lis[1]), 1), ed);
    const ps = ed.querySelectorAll('p');
    const blocks = selectionPiece(rangeFrom(text(ps[0]), 0, text(ps[1]), 1), ed);
    expect(items.valid()).toBe(true);
    expect(blocks.valid()).toBe(true);
    const same = ed.innerHTML;
    ed.innerHTML = same;           // the same text, new nodes
    expect(items.valid()).toBe(false);
    expect(blocks.valid()).toBe(false);
  });
});
