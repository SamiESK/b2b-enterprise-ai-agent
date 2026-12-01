// The live transcript dock: follow-the-newest scrolling and a draggable top edge.
//
// FOLLOW. New lines land every few seconds for the whole meeting, and the dock used
// to jump to the bottom on each one — so scrolling up to re-read a line meant being
// yanked back down mid-sentence. The rule now is the one every chat client uses: the
// dock follows the newest line only while the reader is AT the bottom. Scrolling up
// (by any amount past the tolerance) stops it; scrolling back to the bottom resumes
// it, with nothing else to do. While it is stopped and lines keep arriving, a small
// "new lines" pill says so and rejoins on click. The decision is read from the
// dock's own scroll position BEFORE the DOM changes — a line growing (a streaming
// partial filling in) or a split (one line becoming three) would otherwise move the
// bottom out from under the check.
//
// RESIZE. The dock's top border is a grip: drag it and the transcript takes that
// height (a fixed height, not a cap, so it does not shrink back when the diarizer
// merges lines); double-click puts the default back. The height is clamped so the
// notes above keep a readable strip, and remembered per machine.

const FOLLOW_TOLERANCE_PX = 12;   // "at the bottom" allows this much slack — a hair of drift is not a decision to stop
export const MIN_TRANSCRIPT_PX = 64;
export const MIN_NOTES_PX = 120;  // what the notes column above keeps, whatever the drag asks for
export const HEIGHT_KEY = 'qm_lm_transcript_h';

/** True when the scroller is at (or within tolerance of) its bottom. */
export function atBottom(el, tolerance = FOLLOW_TOLERANCE_PX) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= tolerance;
}

/**
 * Apply a DOM change to the transcript and keep the reader where they were:
 * at the bottom if they were at the bottom (follow), otherwise untouched — and
 * then the "new lines" pill shows, because something arrived below them.
 * Returns whether the view followed.
 */
export function withFollow(wrap, mutate, opts = {}) {
  const follow = atBottom(wrap);
  mutate();
  if (follow) wrap.scrollTop = wrap.scrollHeight;
  else if (opts.newer) opts.newer.hidden = false;
  return follow;
}

/** Scroll the transcript to the newest line and clear the pill. */
export function jumpToNewest(wrap, newer) {
  wrap.scrollTop = wrap.scrollHeight;
  if (newer) newer.hidden = true;
}

/**
 * Wire the dock: the pill hides itself once the reader is back at the bottom
 * (by scrolling or by clicking it), and the grip drags the transcript height.
 * `storage` is localStorage-shaped ({getItem, setItem, removeItem}) or null.
 */
export function wireTranscriptDock({ dock, wrap, grip, newer, notes, storage, win = window }) {
  if (!dock || !wrap) return;
  wrap.addEventListener('scroll', () => { if (newer && atBottom(wrap)) newer.hidden = true; });
  newer?.addEventListener('click', () => jumpToNewest(wrap, newer));
  if (!grip) return;

  const clampHeight = (h) => {
    // The dock's own chrome (label row, paddings) is whatever the dock is taller
    // than the transcript; the notes column above must keep MIN_NOTES_PX.
    const chrome = dock.offsetHeight - wrap.offsetHeight;
    const column = notes ? notes.clientHeight : Infinity;
    const max = Math.max(MIN_TRANSCRIPT_PX, column - chrome - MIN_NOTES_PX);
    return Math.round(Math.min(max, Math.max(MIN_TRANSCRIPT_PX, h)));
  };
  const apply = (h) => {
    const follow = atBottom(wrap);
    dock.style.setProperty('--lm-tx-h', `${h}px`);
    dock.classList.add('is-sized');
    if (follow) wrap.scrollTop = wrap.scrollHeight;   // a taller dock must not reveal a gap below the newest line
    return h;
  };
  const reset = () => {
    dock.classList.remove('is-sized');
    dock.style.removeProperty('--lm-tx-h');
    try { storage?.removeItem(HEIGHT_KEY); } catch {}
  };

  // Remembered height from a previous meeting — re-clamped, the window may be smaller now.
  try {
    const saved = Number(storage?.getItem(HEIGHT_KEY));
    if (Number.isFinite(saved) && saved > 0) apply(clampHeight(saved));
  } catch {}

  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { y: e.clientY, h: wrap.offsetHeight };
    dock.classList.add('is-resizing');
    try { grip.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (!drag) return;
    apply(clampHeight(drag.h + (drag.y - e.clientY)));   // grip goes up → transcript grows
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    dock.classList.remove('is-resizing');
    try { storage?.setItem(HEIGHT_KEY, String(wrap.offsetHeight)); } catch {}
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', reset);
  // The window shrinking under a remembered height: re-clamp so the notes keep their strip.
  win.addEventListener?.('resize', () => {
    if (!dock.classList.contains('is-sized') || drag) return;
    const want = parseFloat(dock.style.getPropertyValue('--lm-tx-h'));
    if (Number.isFinite(want)) { const h = clampHeight(want); if (h !== want) apply(h); }
  });
}
