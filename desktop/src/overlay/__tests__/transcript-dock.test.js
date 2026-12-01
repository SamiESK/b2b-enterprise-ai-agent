import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { atBottom, withFollow, jumpToNewest, wireTranscriptDock, MIN_TRANSCRIPT_PX, MIN_NOTES_PX, HEIGHT_KEY } from '../../shared/transcriptDock.js';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');

/**
 * THE LIVE TRANSCRIPT DOCK.
 *
 * Two complaints from a real meeting: scrolling up to re-read a line got the
 * reader yanked back to the bottom on the next line, and the transcript strip
 * was too short to read. jsdom has no layout, so the scroller's geometry is
 * stubbed: scrollHeight/clientHeight are set by the test and scrollTop is a
 * real property, which is all the follow rule reads.
 */
function scroller(doc, { content, view, top }) {
  const el = doc.createElement('div');
  Object.defineProperty(el, 'scrollHeight', { get: () => content, configurable: true });
  Object.defineProperty(el, 'clientHeight', { get: () => view, configurable: true });
  let st = top;
  Object.defineProperty(el, 'scrollTop', { get: () => st, set: (v) => { st = Math.max(0, Math.min(v, content - view)); }, configurable: true });
  const grow = (by) => { content += by; };
  return { el, grow };
}
const dom = () => new JSDOM('<!doctype html><body></body>').window.document;

describe('follow the newest line only while the reader is at the bottom', () => {
  it('at the bottom: a new line keeps the bottom in view', () => {
    const doc = dom();
    const { el, grow } = scroller(doc, { content: 1000, view: 200, top: 800 });
    const newer = doc.createElement('button'); newer.hidden = true;
    const followed = withFollow(el, () => grow(40), { newer });
    expect(followed).toBe(true);
    expect(el.scrollTop).toBe(840);
    expect(newer.hidden).toBe(true);
  });

  it('scrolled up: a new line leaves the reader where they are and shows the pill', () => {
    const doc = dom();
    const { el, grow } = scroller(doc, { content: 1000, view: 200, top: 300 });
    const newer = doc.createElement('button'); newer.hidden = true;
    const followed = withFollow(el, () => grow(40), { newer });
    expect(followed).toBe(false);
    expect(el.scrollTop).toBe(300);
    expect(newer.hidden).toBe(false);
  });

  it('the decision is made BEFORE the change — a line growing under the reader does not count as scrolling up', () => {
    // At the bottom; the mutation makes the content taller (a streaming partial
    // filling in). Checking after the change would read "not at bottom" and stop.
    const doc = dom();
    const { el, grow } = scroller(doc, { content: 1000, view: 200, top: 800 });
    expect(withFollow(el, () => grow(300))).toBe(true);
    expect(el.scrollTop).toBe(1100);
  });

  it('a hair of drift is still "at the bottom"; a real scroll up is not', () => {
    const doc = dom();
    expect(atBottom(scroller(doc, { content: 1000, view: 200, top: 795 }).el)).toBe(true);
    expect(atBottom(scroller(doc, { content: 1000, view: 200, top: 760 }).el)).toBe(false);
  });

  it('back at the bottom, following resumes on its own and the pill goes', () => {
    const doc = dom();
    const { el, grow } = scroller(doc, { content: 1000, view: 200, top: 300 });
    const newer = doc.createElement('button'); newer.hidden = true;
    wireTranscriptDock({ dock: doc.createElement('div'), wrap: el, newer, storage: null, win: {} });
    withFollow(el, () => grow(40), { newer });
    expect(newer.hidden).toBe(false);
    el.scrollTop = 840;                              // the reader scrolls down
    el.dispatchEvent(new (doc.defaultView.Event)('scroll'));
    expect(newer.hidden).toBe(true);
    expect(withFollow(el, () => grow(40), { newer })).toBe(true);
    expect(el.scrollTop).toBe(880);
  });

  it('clicking the pill jumps to the newest line', () => {
    const doc = dom();
    const { el } = scroller(doc, { content: 1000, view: 200, top: 300 });
    const newer = doc.createElement('button'); newer.hidden = false;
    wireTranscriptDock({ dock: doc.createElement('div'), wrap: el, newer, storage: null, win: {} });
    newer.dispatchEvent(new (doc.defaultView.Event)('click'));
    expect(el.scrollTop).toBe(800);
    expect(newer.hidden).toBe(true);
    jumpToNewest(el, newer);
    expect(el.scrollTop).toBe(800);
  });
});

describe('the dock\'s top edge drags the transcript height', () => {
  function build(doc, { column = 600, transcript = 168, chrome = 60, saved = null } = {}) {
    const dock = doc.createElement('div'), wrap = doc.createElement('div'), grip = doc.createElement('div'), notes = doc.createElement('div');
    let h = transcript;
    Object.defineProperty(wrap, 'offsetHeight', { get: () => h });
    Object.defineProperty(dock, 'offsetHeight', { get: () => h + chrome });
    Object.defineProperty(notes, 'clientHeight', { get: () => column });
    Object.defineProperty(wrap, 'scrollHeight', { get: () => 2000 });
    Object.defineProperty(wrap, 'clientHeight', { get: () => h });
    let st = 2000 - h;
    Object.defineProperty(wrap, 'scrollTop', { get: () => st, set: (v) => { st = Math.min(v, 2000 - h); } });   // a browser clamps
    // layout follows the variable, as the CSS rule does
    const obs = new doc.defaultView.MutationObserver(() => { const v = parseFloat(dock.style.getPropertyValue('--lm-tx-h')); if (Number.isFinite(v)) h = v; });
    obs.observe(dock, { attributes: true, attributeFilter: ['style'] });
    const store = new Map(); if (saved != null) store.set(HEIGHT_KEY, String(saved));
    const storage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
    const listeners = {};
    const win = { addEventListener: (t, f) => { listeners[t] = f; } };
    wireTranscriptDock({ dock, wrap, grip, newer: null, notes, storage, win });
    const ev = (type, y, extra = {}) => { const e = new doc.defaultView.Event(type, { bubbles: true }); Object.assign(e, { clientY: y, button: 0, pointerId: 1 }, extra); grip.dispatchEvent(e); };
    const height = () => parseFloat(dock.style.getPropertyValue('--lm-tx-h'));
    return { dock, wrap, grip, store, ev, height, listeners, flush: () => obs.takeRecords().length };
  }

  it('dragging the grip up makes the transcript taller by that much; letting go remembers it', () => {
    const doc = dom();
    const { dock, ev, height, store, wrap } = build(doc);
    ev('pointerdown', 500);
    ev('pointermove', 400);
    expect(dock.classList.contains('is-sized')).toBe(true);
    expect(dock.classList.contains('is-resizing')).toBe(true);
    expect(height()).toBe(268);
    expect(wrap.scrollTop).toBe(2000 - 168);        // was at the bottom → kept at the bottom
    ev('pointerup', 400);
    expect(dock.classList.contains('is-resizing')).toBe(false);
    expect(store.get(HEIGHT_KEY)).toBeDefined();
  });

  it('the notes above always keep their strip, however far the drag goes', () => {
    const doc = dom();
    const { ev, height } = build(doc, { column: 600, chrome: 60 });
    ev('pointerdown', 500);
    ev('pointermove', -2000);
    expect(height()).toBe(600 - 60 - MIN_NOTES_PX);
    ev('pointermove', 5000);
    expect(height()).toBe(MIN_TRANSCRIPT_PX);
  });

  it('a remembered height comes back, clamped to the window it is in now', () => {
    const doc = dom();
    const { dock, height } = build(doc, { column: 400, chrome: 60, saved: 900 });
    expect(dock.classList.contains('is-sized')).toBe(true);
    expect(height()).toBe(400 - 60 - MIN_NOTES_PX);
  });

  it('double-click puts the default back and forgets the saved height', () => {
    const doc = dom();
    const { dock, ev, store, grip } = build(doc, { saved: 300 });
    expect(dock.classList.contains('is-sized')).toBe(true);
    grip.dispatchEvent(new (doc.defaultView.Event)('dblclick'));
    expect(dock.classList.contains('is-sized')).toBe(false);
    expect(dock.style.getPropertyValue('--lm-tx-h')).toBe('');
    expect(store.has(HEIGHT_KEY)).toBe(false);
    ev('pointerdown', 100); ev('pointerup', 100);   // a click without a move is not a resize
    expect(dock.classList.contains('is-sized')).toBe(false);
  });

  it('a right-button press is not a drag', () => {
    const doc = dom();
    const { dock, ev } = build(doc);
    ev('pointerdown', 500, { button: 2 });
    ev('pointermove', 100);
    expect(dock.classList.contains('is-sized')).toBe(false);
  });
});

describe('the live page is wired to the dock', () => {
  const HTML = read('overlay.html'), CSS = read('css', 'overlay', '18-meetings.css'), MTG = read('src', 'overlay', 'meetings.js');

  it('grip, pill and dock ids exist in the markup and the CSS honours the sized height', () => {
    expect(HTML).toMatch(/id="lmTranscriptDock"/);
    expect(HTML).toMatch(/class="lm-dock-grip" id="lmDockGrip"/);
    expect(HTML).toMatch(/id="lmTxNewer" hidden/);
    expect(CSS).toMatch(/\.lm-transcript-dock\.is-sized \.lm-transcript \{ height: var\(--lm-tx-h\); max-height: none; \}/);
    expect(CSS).toMatch(/\.lm-dock-grip \{[^}]*cursor: row-resize/);
  });

  it('a new line and a relabel both go through the follow rule — no unconditional scroll-to-bottom is left', () => {
    const live = MTG.slice(MTG.indexOf('function _appendLiveSegment'), MTG.indexOf('// ── Typewriter caret'));
    expect(live).toMatch(/withFollow\(wrap, \(\) => \{/);
    expect(live).toMatch(/\}, \{ newer: \$\('lmTxNewer'\) \}\);/);
    expect(live).toMatch(/withFollow\(wrap, \(\) => applyLiveRelabel\(/);
    expect(live).not.toMatch(/wrap\.scrollTop = wrap\.scrollHeight/);
    expect(MTG).toMatch(/wireTranscriptDock\(\{\s*dock: \$\('lmTranscriptDock'\), wrap: \$\('lmTranscript'\), grip: \$\('lmDockGrip'\), newer: \$\('lmTxNewer'\)/);
  });

  it('a fresh meeting hides a stale pill; opening the live page lands on the newest line', () => {
    expect(MTG).toMatch(/const nw = \$\('lmTxNewer'\); if \(nw\) nw\.hidden = true;/);
    const show = MTG.slice(MTG.indexOf('function _showLivePanel'), MTG.indexOf('function _hideLivePanel'));
    expect(show).toMatch(/jumpToNewest\(wrap, \$\('lmTxNewer'\)\)/);
  });
});
