
const FOLLOW_TOLERANCE_PX = 12;
export const MIN_TRANSCRIPT_PX = 64;
export const MIN_NOTES_PX = 120;
export const HEIGHT_KEY = 'qm_lm_transcript_h';

export function atBottom(el, tolerance = FOLLOW_TOLERANCE_PX) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= tolerance;
}

export function withFollow(wrap, mutate, opts = {}) {
  const follow = atBottom(wrap);
  mutate();
  if (follow) wrap.scrollTop = wrap.scrollHeight;
  else if (opts.newer) opts.newer.hidden = false;
  return follow;
}

export function jumpToNewest(wrap, newer) {
  wrap.scrollTop = wrap.scrollHeight;
  if (newer) newer.hidden = true;
}

export function wireTranscriptDock({ dock, wrap, grip, newer, notes, storage, win = window }) {
  if (!dock || !wrap) return;
  wrap.addEventListener('scroll', () => { if (newer && atBottom(wrap)) newer.hidden = true; });
  newer?.addEventListener('click', () => jumpToNewest(wrap, newer));
  if (!grip) return;

  const clampHeight = (h) => {
    const chrome = dock.offsetHeight - wrap.offsetHeight;
    const column = notes ? notes.clientHeight : Infinity;
    const max = Math.max(MIN_TRANSCRIPT_PX, column - chrome - MIN_NOTES_PX);
    return Math.round(Math.min(max, Math.max(MIN_TRANSCRIPT_PX, h)));
  };
  const apply = (h) => {
    const follow = atBottom(wrap);
    dock.style.setProperty('--lm-tx-h', `${h}px`);
    dock.classList.add('is-sized');
    if (follow) wrap.scrollTop = wrap.scrollHeight;
    return h;
  };
  const reset = () => {
    dock.classList.remove('is-sized');
    dock.style.removeProperty('--lm-tx-h');
    try { storage?.removeItem(HEIGHT_KEY); } catch {}
  };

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
    apply(clampHeight(drag.h + (drag.y - e.clientY)));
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
  win.addEventListener?.('resize', () => {
    if (!dock.classList.contains('is-sized') || drag) return;
    const want = parseFloat(dock.style.getPropertyValue('--lm-tx-h'));
    if (Number.isFinite(want)) { const h = clampHeight(want); if (h !== want) apply(h); }
  });
}
