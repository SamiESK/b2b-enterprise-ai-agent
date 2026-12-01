/* ══ CUSTOM STYLED TOOLTIPS ══
   Replaces native browser title= tooltips with styled .qm-tooltip popups.
   Mirrors the mini strip's tooltip system (strip-init.js). */

let tipEl = null;
let tipTarget = null;
let showTimer = null;

function showTip(target) {
  hideTip();
  const text = target.dataset.tip;
  if (!text) return;
  tipEl = document.createElement('div');
  // Insights' charts: a bigger tip, read at a glance as you move along them
  tipEl.className = target.closest('.qi') ? 'qm-tooltip is-large' : 'qm-tooltip';
  tipEl.textContent = text;
  document.body.appendChild(tipEl);
  const r = target.getBoundingClientRect();
  const w = tipEl.offsetWidth;
  const h = tipEl.offsetHeight;
  let left = r.left + r.width / 2 - w / 2;
  let top  = r.top - h - 8;
  if (left < 4) left = 4;
  if (left + w > window.innerWidth - 4) left = window.innerWidth - w - 4;
  if (top < 4) top = r.bottom + 8;
  tipEl.style.left = left + 'px';
  tipEl.style.top  = top  + 'px';
  tipTarget = target;
}

function hideTip() {
  clearTimeout(showTimer);
  showTimer = null;
  if (tipEl) { tipEl.remove(); tipEl = null; }
  tipTarget = null;
}

function convertTitles(root) {
  if (root.getAttribute && root.getAttribute('title')) {
    root.setAttribute('data-tip', root.getAttribute('title'));
    root.removeAttribute('title');
  }
  (root.querySelectorAll ? root.querySelectorAll('[title]') : []).forEach(el => {
    const t = el.getAttribute('title');
    if (t) { el.setAttribute('data-tip', t); el.removeAttribute('title'); }
  });
}

document.addEventListener('mouseover', e => {
  const el = e.target.closest('[data-tip]');
  if (!el || el === tipTarget) return;
  hideTip();
  showTimer = setTimeout(() => showTip(el), el.closest('.qi') ? 120 : 500);
});
document.addEventListener('mouseout', e => {
  if (tipTarget && (!e.relatedTarget || !tipTarget.contains(e.relatedTarget))) hideTip();
  else if (!tipTarget) { clearTimeout(showTimer); showTimer = null; }
});
document.addEventListener('mousedown', hideTip);

convertTitles(document);
new MutationObserver(mutations => {
  for (const m of mutations) {
    m.addedNodes.forEach(n => { if (n.nodeType === 1) convertTitles(n); });
    if (m.type === 'attributes' && m.target.getAttribute('title')) {
      const el = m.target;
      el.setAttribute('data-tip', el.getAttribute('title'));
      el.removeAttribute('title');
    }
  }
}).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] });
