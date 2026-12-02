(() => {
  const API = window.transformsAPI;
  const root = document.getElementById('xformRoot');

  function autosize() {
    requestAnimationFrame(() => {
      const h = Math.ceil(root.scrollHeight);
      try { API.setHeight(Math.max(60, Math.min(520, h))); } catch {}
    });
  }
  autosize();
  try { document.fonts?.ready?.then(autosize); } catch {}

  try {
    API.onRender(({ html } = {}) => {
      if (typeof html !== 'string' || !html) return;
      root.innerHTML = html;
      autosize();
    });
  } catch {}

  root.addEventListener('click', (e) => {
    const edit = e.target.closest('[data-edit]');
    if (edit) { API.action({ action: 'edit', id: edit.dataset.edit }); return; }
    const mine = e.target.closest('[data-mine]');
    if (mine) { API.action({ action: 'mine', id: mine.dataset.mine }); return; }
    const item = e.target.closest('.nt-transform-item[data-transform]');
    if (item) { API.action({ action: 'transform', transform: item.dataset.transform }); return; }
    if (e.target.closest('[data-new]')) API.action({ action: 'new' });
  });

  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') API.dismiss(); });
})();
