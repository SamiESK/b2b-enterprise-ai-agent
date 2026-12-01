/* ══ STEP TRAIL ══ (ADR 0017)

   A request that takes several lookups ("what did I promise people this week?
   set reminders") runs them on the server as STEPS and sends each one as
   { type:'step', step:{ id, state, label, result } }, state being
   'queued' | 'run' | 'done' | 'fail' | 'wait'.
   Lookups are s1, s2…; when the answer ends come the WRITE steps for what it
   makes or proposes, with fixed ids so they always read in the same order
   (w1 reminder, w2 note, w3 file, w4 email/event): each is announced
   'queued', then goes 'run' → 'done' (or 'wait' for the email, waiting on its
   Send card), live, so the whole request reads as one list.
   Both renderers (strip conv-renderer + ipc-handlers, overlay ipc-handlers)
   draw them with this module, so the two cannot drift apart.

   It grows out of the existing status line rather than competing with it:
     no steps          → the status line, unchanged (this module draws nothing)
     one, running      → the status line says what it is doing ('line')
     any step finished → the trail: a finished step never disappears
   While no step is running the trail ends in a TAIL row — "Choosing the next
   step…", or the latest status ("Using Gemini Flash…") — so something always
   moves between steps (the model's pause to pick the next one is the long
   part; the lookups themselves take a fraction of a second).
Once the answer starts, the trail gets a "Worked through N steps" header
   and stays OPEN above it: what it did stays on screen, and the write steps
   join it live. The header collapses it.

   Never a count of steps to come: the server picks each next step from what
   the last one found. Styling lives in desktop/css/action-cards.css (`qmst-*`). */

import { escHtml } from './action-cards.js';

const STATES = new Set(['queued', 'run', 'done', 'fail', 'wait']);
export const DEFAULT_TAIL = 'Choosing the next step…';

/** A write step: something the answer made or proposed, sent after it. */
export const isWriteStep = (s) => /^w\d/.test(String((s && s.id) || ''));

/** Upsert one step event into the list (by id). Pure: returns a new array. */
export function applyStep(steps, s) {
  const list = Array.isArray(steps) ? steps.slice() : [];
  if (!s || !s.id) return list;
  const i = list.findIndex((x) => x.id === s.id);
  const next = { id: String(s.id), state: STATES.has(s.state) ? s.state : 'run', label: String(s.label || ''), result: s.result ? String(s.result) : '' };
  if (i >= 0) list[i] = { ...list[i], ...next };
  else list.push(next);
  // Lookups in arrival order, then the write steps by their fixed number.
  const reads = list.filter((x) => !isWriteStep(x));
  const writes = list.filter(isWriteStep).sort((a, b) => parseInt(a.id.slice(1), 10) - parseInt(b.id.slice(1), 10));
  return reads.concat(writes);
}

/** Is any step running right now? (No → the trail shows its tail row.) */
export const anyRunning = (steps) => (steps || []).some((x) => x.state === 'run');

/** 'none' | 'line' | 'trail' — what a list of steps should look like. */
export function trailMode(steps) {
  const n = Array.isArray(steps) ? steps.length : 0;
  if (n === 0) return 'none';
  return n === 1 && steps[0].state === 'run' ? 'line' : 'trail';
}

/** The folded header: "Worked through 5 steps". */
export function foldedTitle(steps) {
  const n = Array.isArray(steps) ? steps.length : 0;
  return `Worked through ${n} step${n === 1 ? '' : 's'}`;
}

function _rowHTML(s) {
  const state = STATES.has(s.state) ? s.state : 'run';
  const mod = state === 'fail' ? ' qmst-res--warn' : state === 'wait' ? ' qmst-res--wait' : '';
  const res = state === 'run' || state === 'queued' || !s.result ? '' : `<span class="qmst-res${mod}">${escHtml(s.result)}</span>`;
  return `<div class="qmst-step qmst-step--${state}"><span class="qmst-ic"><i></i></span><span class="qmst-lbl" title="${escHtml(s.label)}">${escHtml(s.label)}</span>${res}</div>`;
}

/**
 * Draw (or redraw) the trail into `el`.
 * @param {HTMLElement} el
 * @param {object[]} steps
 * @param {object} [o]
 * @param {boolean} [o.folded]  the answer has started: one clickable line
 * @param {boolean} [o.open]    folded, but opened by the user
 * @param {string}  [o.tail]    label of the "still working" row at the end
 *                              (drawn only while no step is running)
 */
export function renderTrail(el, steps, { folded = false, open = false, tail = '' } = {}) {
  if (!el) return;
  el.classList.add('qmst');
  el.classList.toggle('qmst--folded', !!folded);
  el.classList.toggle('qmst--open', !folded || !!open);
  const tailRow = tail && !anyRunning(steps)
    ? `<div class="qmst-step qmst-step--think"><span class="qmst-ic"><i></i></span><span class="qmst-lbl qms-sh">${escHtml(tail)}</span></div>`
    : '';
  const rows = (steps || []).map(_rowHTML).join('') + tailRow;
  el.innerHTML = folded
    ? `<button type="button" class="qmst-head" aria-expanded="${!!open}"><span class="qmst-caret">▸</span><span>${escHtml(foldedTitle(steps))}</span></button><div class="qmst-list">${rows}</div>`
    : `<div class="qmst-list">${rows}</div>`;
  if (folded) {
    el.querySelector('.qmst-head').addEventListener('click', (e) => {
      e.stopPropagation();
      renderTrail(el, steps, { folded: true, open: !open, tail });
    });
  }
}

/** The label the status line should show for a single-step request, or null. */
export function lineLabel(steps) {
  if (trailMode(steps) !== 'line') return null;
  const s = steps[0];
  return s.state === 'run' ? `${s.label}…` : null;
}
