import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { changedRuns, createWriteOut, CARET_CLASS, PENDING_ATTR, WRITING_CLASS, BEFORE_INSERT_EVENT } from '../../shared/write-out.js';

// What the AI wrote into an open note types itself in, as the meeting page's
// live notes do (2026-11-05: "the same design we have for meeting notes in live
// mode, where it writes out the words"). Only what changed is typed.

describe('changedRuns: only what changed is typed', () => {
  it('an append types the new runs at the end', () => {
    expect(changedRuns(['one'], ['one', 'two', 'three'])).toEqual({ from: 1, to: 3, keep: 0 });
  });
  it('an edit in the middle types in place; the runs around it stay', () => {
    expect(changedRuns(['A', 'B', 'C'], ['A', 'X', 'C'])).toEqual({ from: 1, to: 2, keep: 0 });
    expect(changedRuns(['A', 'C'], ['A', 'B', 'C'])).toEqual({ from: 1, to: 2, keep: 0 });
  });
  it('a run that only grew keeps its old part', () => {
    expect(changedRuns(['one'], ['one two'])).toEqual({ from: 0, to: 1, keep: 3 });
  });
  it('a rewrite types it all; the same text types nothing; a removal types nothing', () => {
    expect(changedRuns(['old'], ['new', 'words'])).toEqual({ from: 0, to: 2, keep: 0 });
    expect(changedRuns(['a', 'b'], ['a', 'b'])).toEqual({ from: 2, to: 2, keep: 0 });
    expect(changedRuns(['x', 'y', 'z'], ['x', 'z'])).toEqual({ from: 1, to: 1, keep: 0 });
    expect(changedRuns([], ['x'])).toEqual({ from: 0, to: 1, keep: 0 });
  });
  it('never counts a run twice as start and end', () => {
    // "a" is both the common start and a candidate end: the end may only use
    // what the start left.
    expect(changedRuns(['a'], ['a', 'b', 'a'])).toEqual({ from: 1, to: 3, keep: 0 });
  });
});

describe('createWriteOut', () => {
  let root;
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="ed" contenteditable="true"></div>';
    root = document.getElementById('ed');
  });
  afterEach(() => { vi.useRealTimers(); });

  const visibleText = () => {
    // What a reader sees: text outside hidden (pending) blocks.
    const clone = root.cloneNode(true);
    clone.querySelectorAll(`[${PENDING_ATTR}]`).forEach((el) => el.remove());
    return clone.textContent;
  };

  it('types the appended lines behind the caret, and ends on exactly the new markup', () => {
    root.innerHTML = '<p>Groceries</p>';
    const w = createWriteOut(root, { hidden: () => false });
    const html = '<p>Groceries</p><ul><li>Milk and bread</li><li>Call Bob about the lease</li></ul>';
    expect(w.write(html)).toBe(true);
    expect(w.active).toBe(true);
    expect(root.classList.contains(WRITING_CLASS)).toBe(true);
    expect(root.querySelector(`.${CARET_CLASS}`)).not.toBeNull();
    // Nothing new shows yet; the old line never left.
    expect(visibleText()).toBe('Groceries');
    // The second bullet waits hidden while the first types: no empty markers.
    const lis = root.querySelectorAll('li');
    expect(lis[1].hasAttribute(PENDING_ATTR)).toBe(true);

    vi.advanceTimersByTime(16 * 3);
    const mid = visibleText();
    expect(mid.startsWith('GroceriesMi')).toBe(true);
    expect(mid.length).toBeLessThan('GroceriesMilk and breadCall Bob about the lease'.length);

    vi.advanceTimersByTime(2500);
    expect(w.active).toBe(false);
    expect(root.innerHTML).toBe(html);   // no caret, no marks, no split text left behind
  });

  it('final() is the whole new content while it is still typing (what a save reads)', () => {
    root.innerHTML = '<p>a</p>';
    const w = createWriteOut(root, { hidden: () => false });
    w.write('<p>a</p><p>brand new paragraph</p>');
    expect(w.final()).not.toBe(root);
    expect(w.final().innerHTML).toBe('<p>a</p><p>brand new paragraph</p>');
    vi.advanceTimersByTime(3000);
    expect(w.final()).toBe(root);
  });

  it('a run that only grew keeps its old words on screen and types the rest', () => {
    root.innerHTML = '<p>Call Bob</p>';
    const w = createWriteOut(root, { hidden: () => false });
    w.write('<p>Call Bob tomorrow at noon</p>');
    expect(visibleText()).toBe('Call Bob');
    vi.advanceTimersByTime(16);
    expect(visibleText().startsWith('Call Bob')).toBe(true);
    vi.advanceTimersByTime(3000);
    expect(root.innerHTML).toBe('<p>Call Bob tomorrow at noon</p>');
    expect(root.querySelector('p').childNodes.length).toBe(1);   // the split is joined again
  });

  it('an edit in the middle types in place; the paragraphs around it never blink', () => {
    root.innerHTML = '<p>First</p><p>Second</p><p>Third</p>';
    const w = createWriteOut(root, { hidden: () => false });
    w.write('<p>First</p><p>A new second line</p><p>Third</p>');
    expect(visibleText()).toBe('FirstThird');
    vi.advanceTimersByTime(16);
    expect(visibleText().startsWith('First')).toBe(true);
    expect(visibleText().endsWith('Third')).toBe(true);
    vi.advanceTimersByTime(3000);
    expect(root.innerHTML).toBe('<p>First</p><p>A new second line</p><p>Third</p>');
  });

  it('a key, a click, a paste or an insert finishes it first, so the edit lands on the whole text', () => {
    for (const ev of [new KeyboardEvent('keydown', { key: 'a', bubbles: true }), new MouseEvent('mousedown', { bubbles: true }),
      new Event('paste', { bubbles: true }), new Event(BEFORE_INSERT_EVENT, { bubbles: true })]) {
      root.innerHTML = '<p>x</p>';
      const w = createWriteOut(root, { hidden: () => false });
      w.write('<p>x</p><p>the rest of it</p>');
      expect(w.active).toBe(true);
      root.dispatchEvent(ev);
      expect(w.active, ev.type).toBe(false);
      expect(root.innerHTML, ev.type).toBe('<p>x</p><p>the rest of it</p>');
    }
  });

  it('animate:false, a hidden window, or no change: the text at once, nothing typing', () => {
    root.innerHTML = '<p>x</p>';
    const w = createWriteOut(root, { hidden: () => false });
    expect(w.write('<p>x</p><p>y</p>', { animate: false })).toBe(false);
    expect(root.innerHTML).toBe('<p>x</p><p>y</p>');
    expect(w.write('<p>x</p><p>y</p>')).toBe(false);   // nothing changed
    const hiddenW = createWriteOut(root, { hidden: () => true });
    expect(hiddenW.write('<p>x</p><p>y</p><p>z</p>')).toBe(false);
    expect(root.innerHTML).toBe('<p>x</p><p>y</p><p>z</p>');
    expect(root.querySelector(`.${CARET_CLASS}`)).toBeNull();
  });

  it('a second write while the first types lands the first, then types only its own change', () => {
    root.innerHTML = '<p>a</p>';
    const w = createWriteOut(root, { hidden: () => false });
    w.write('<p>a</p><p>bee</p>');
    w.write('<p>a</p><p>bee</p><p>sea</p>');
    expect(visibleText()).toBe('abee');
    vi.advanceTimersByTime(3000);
    expect(root.innerHTML).toBe('<p>a</p><p>bee</p><p>sea</p>');
  });

  it('the user’s caret comes back: at the end when it was at the end', () => {
    root.innerHTML = '<p>one</p>';
    root.focus();
    const sel = document.getSelection();
    const r = document.createRange();
    r.setStart(root.querySelector('p').firstChild, 3);
    r.collapse(true);
    sel.removeAllRanges(); sel.addRange(r);
    const w = createWriteOut(root, { hidden: () => false });
    w.write('<p>one</p><p>two</p>');
    vi.advanceTimersByTime(3000);
    expect(document.activeElement).toBe(root);
    const after = document.getSelection().getRangeAt(0);
    expect(after.startContainer.nodeValue).toBe('two');
    expect(after.startOffset).toBe(3);
  });

  it('…and as many characters in when it was inside the old text', () => {
    root.innerHTML = '<p>one</p><p>three</p>';
    root.focus();
    const sel = document.getSelection();
    const r = document.createRange();
    r.setStart(root.querySelector('p').firstChild, 2);   // "on|e"
    r.collapse(true);
    sel.removeAllRanges(); sel.addRange(r);
    const w = createWriteOut(root, { hidden: () => false });
    w.write('<p>one</p><p>three</p><p>four</p>');
    vi.advanceTimersByTime(3000);
    const after = document.getSelection().getRangeAt(0);
    expect(after.startContainer.nodeValue).toBe('one');
    expect(after.startOffset).toBe(2);
  });

  it('a missing element gives a writer that does nothing', () => {
    const w = createWriteOut(null);
    expect(w.write('<p>x</p>')).toBe(false);
    expect(w.active).toBe(false);
    expect(w.finish()).toBe(false);
  });
});
