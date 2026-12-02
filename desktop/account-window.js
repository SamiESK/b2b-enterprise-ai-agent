(() => {
  const API = window.acctAPI;
  const root = document.getElementById('acctRoot');

  function autosize() {
    requestAnimationFrame(() => {
      const h = Math.ceil(root.getBoundingClientRect().height);
      try { API.setHeight(h); } catch { }
    });
  }
  try { new ResizeObserver(autosize).observe(root); } catch { }

  API.onRender(({ html } = {}) => {
    root.innerHTML = html || '';
    const photo = root.querySelector('[data-photo-url]');
    if (photo) photo.style.backgroundImage = `url(${JSON.stringify(photo.dataset.photoUrl)})`;
    autosize();
  });

  root.addEventListener('click', (e) => {
    const go = e.target.closest('[data-acct]');
    if (go) { API.action({ action: 'go', to: go.dataset.acct }); return; }
    const cta = e.target.closest('[data-plan-cta]');
    if (cta) { API.action({ action: 'plan', planCta: cta.dataset.planCta }); return; }
    const portal = e.target.closest('[data-billing-portal]');
    if (portal) { API.action({ action: 'plan', billingPortal: portal.dataset.billingPortal }); return; }
  });

  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') API.dismiss(); });
})();
