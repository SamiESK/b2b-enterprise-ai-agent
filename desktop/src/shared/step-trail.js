
import { escHtml } from './action-cards.js';

const STATES = new Set(['queued', 'run', 'done', 'fail', 'wait']);
export const DEFAULT_TAIL = 'Choosing the next step…';

export const isWriteStep = (s) => /^w\d/.test(String((s && s.id) || ''));

export function applyStep(steps, s) {
  const list = Array.isArray(steps) ? steps.slice() : [];
  if (!s || !s.id) return list;
  const i = list.findIndex((x) => x.id === s.id);
  const next = { id: String(s.id), state: STATES.has(s.state) ? s.state : 'run', label: String(s.label || ''), result: s.result ? String(s.result) : '' };
  if (i >= 0) list[i] = { ...list[i], ...next };
  else list.push(next);
  const reads = list.filter((x) => !isWriteStep(x));
  const writes = list.filter(isWriteStep).sort((a, b) => parseInt(a.id.slice(1), 10) - parseInt(b.id.slice(1), 10));
  return reads.concat(writes);
}

export const anyRunning = (steps) => (steps || []).some((x) => x.state === 'run');

export function trailMode(steps) {
  const n = Array.isArray(steps) ? steps.length : 0;
  if (n === 0) return 'none';
  return n === 1 && steps[0].state === 'run' ? 'line' : 'trail';
}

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

export function lineLabel(steps) {
  if (trailMode(steps) !== 'line') return null;
  const s = steps[0];
  return s.state === 'run' ? `${s.label}…` : null;
}
