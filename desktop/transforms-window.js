/* Native acrylic Transforms menu renderer — a thin surface.
 * The overlay (src/overlay/notes.js) draws the menu and owns what a choice
 * means: the built-ins, the user's own transforms (their QuickDot prompts), an
 * edit pencil on each of those, and "New transform". This shows what it sent,
 * sizes the window to it, and relays the chosen row back. The three built-in
 * rows in transforms-window.html are what shows if no menu was sent. */
(() => {
  const API = window.transformsAPI;
  const root = document.getElementById('xformRoot');

  // Size the window to the menu's NATURAL height. scrollHeight, not the box:
  // the root is capped at the window's height so a long list scrolls, and the
  // box would then report the window's own height back, so it could never grow.
  function autosize() {
    requestAnimationFrame(() => {
      const h = Math.ceil(root.scrollHeight);
      try { API.setHeight(Math.max(60, Math.min(520, h))); } catch {}
    });
  }
  autosize();
  // Fonts arrive after first paint and change row height by a pixel or two.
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
