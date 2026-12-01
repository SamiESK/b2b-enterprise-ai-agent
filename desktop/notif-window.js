/* Native acrylic notification window renderer — a thin render surface.
 * The overlay (src/overlay/notifications.js) owns all state/logic and pushes the
 * fully-rendered popup HTML here; this just displays it, opens the header's two
 * menus, and relays clicks back. The window is a fixed size (ipc/notifWindow.js):
 * the list scrolls inside it, and the empty state sits in its middle. */
(() => {
  const API = window.notifAPI;
  const root = document.getElementById('notifRoot');
  const UPDATE_ID = 'app-update';

  API.onRender(({ html } = {}) => {
    root.innerHTML = html || '';
  });

  // Lightweight download-progress patch (no full re-render → no flicker).
  API.onProgress(({ pct, version } = {}) => {
    const row = root.querySelector(`.notif-row[data-id="${UPDATE_ID}"]`);
    if (!row) return;
    const bar = row.querySelector('.notif-row__progress > i');
    const text = row.querySelector('.notif-row__text');
    const p = Math.round(pct || 0);
    if (bar) bar.style.width = p + '%';
    if (text) text.textContent = `${version ? 'Version ' + version : 'A new version'} · ${p}%`;
  });

  // The header's menus (Show, More) open and close here; what is picked in
  // them goes to the overlay like any other click.
  function closeMenus(except) {
    root.querySelectorAll('.notif-menu.is-open').forEach((m) => { if (m !== except) m.classList.remove('is-open'); });
  }

  // Delegated clicks → relay the intent to the overlay.
  root.addEventListener('click', (e) => {
    const toggle = e.target.closest('[data-menu-toggle]');
    if (toggle) {
      const menu = toggle.closest('.notif-menu');
      closeMenus(menu);
      menu.classList.toggle('is-open');
      return;
    }
    const item = e.target.closest('[data-notif-act]');
    if (item) {
      if (item.disabled) return;
      closeMenus();
      const act = item.dataset.notifAct;
      if (act === 'view-new' || act === 'view-archived') API.action({ action: 'view', view: act === 'view-archived' ? 'archived' : 'new' });
      else API.action({ action: act });   // markread | archiveall
      return;
    }
    closeMenus();
    const dismiss = e.target.closest('.notif-row__dismiss');
    if (dismiss) { e.stopPropagation(); API.action({ action: 'dismiss', id: dismiss.dataset.dismissId }); return; }
    const rec = e.target.closest('[data-meeting-action]');
    if (rec) { e.stopPropagation(); API.action({ action: 'record-meeting' }); return; }
    const upd = e.target.closest('.notif-row__action');
    if (upd) { e.stopPropagation(); API.action({ action: 'update', updateAction: upd.dataset.updateAction }); return; }
  });

  // Hover an unread reminder → mark it read (mirrors the old in-overlay behavior).
  root.addEventListener('mouseover', (e) => {
    const row = e.target.closest('.notif-row:not(.is-read)');
    if (row && row.dataset.id && row.dataset.id !== UPDATE_ID) {
      row.classList.add('is-read');
      API.action({ action: 'read', id: row.dataset.id });
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (root.querySelector('.notif-menu.is-open')) closeMenus();
    else API.dismiss();
  });
})();
