import { cardButton } from './action-cards.js';

export const CANVAS_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="13" y1="4" x2="13" y2="20"/></svg>';

export function canvasSpec(card) {
  const f = card && (card._driveFile || card._file);
  const spec = f && f.spec;
  return spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : null;
}

export function addCanvasButton(card, { isOn, open } = {}) {
  const slot = card && card.querySelector('.qmac-cact');
  if (!slot || typeof isOn !== 'function' || typeof open !== 'function') return null;
  const btn = cardButton({ label: 'Open in canvas', icon: CANVAS_ICON });
  btn.dataset.canvasOpen = '1';
  btn.style.display = 'none';
  slot.appendChild(btn);
  btn.addEventListener('click', () => {
    const spec = canvasSpec(card);
    if (spec) open(spec);
  });
  Promise.resolve()
    .then(() => isOn())
    .then((on) => { if (on === true && canvasSpec(card)) btn.style.display = ''; })
    .catch(() => {});
  return btn;
}
