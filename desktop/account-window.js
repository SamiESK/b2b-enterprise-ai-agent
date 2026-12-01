/* The account menu's glass window: a thin render surface, as the bell's is
 * (notif-window.js). The overlay (src/overlay/account-menu.js) renders the menu
 * and decides what a click means; this shows it, sizes the window to it, and
 * says what was clicked. */
(() => {
  const API = window.acctAPI;
  const root = document.getElementById('acctRoot');

  function autosize() {
    // The menu's natural height; main clamps it and sizes the window to it.
    requestAnimationFrame(() => {
      const h = Math.ceil(root.getBoundingClientRect().height);
      try { API.setHeight(h); } catch { /* the window is closing */ }
    });
  }
  // Again whenever it changes size: the first measure can come before the
  // app's font has loaded, and the menu grows when it arrives (the last row
  // was cut off).
  try { new ResizeObserver(autosize).observe(root); } catch { /* the render's measure stands */ }

  API.onRender(({ html } = {}) => {
    root.innerHTML = html || '';
    // The photo goes in through the element's style, never through markup.
    const photo = root.querySelector('[data-photo-url]');
    if (photo) photo.style.backgroundImage = `url(${JSON.stringify(photo.dataset.photoUrl)})`;
    autosize();
  });

  // Delegated clicks → the overlay, which runs them.
  root.addEventListener('click', (e) => {
    const go = e.target.closest('[data-acct]');
    if (go) { API.action({ action: 'go', to: go.dataset.acct }); return; }
    // The plan's button: the Plans page's own two ways (profile.js planButton).
    const cta = e.target.closest('[data-plan-cta]');
    if (cta) { API.action({ action: 'plan', planCta: cta.dataset.planCta }); return; }
    const portal = e.target.closest('[data-billing-portal]');
    if (portal) { API.action({ action: 'plan', billingPortal: portal.dataset.billingPortal }); return; }
  });

  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') API.dismiss(); });
})();
