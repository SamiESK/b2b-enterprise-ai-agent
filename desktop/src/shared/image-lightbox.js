// Lightweight image viewer: click an attached/sent image thumbnail to view it
// large within the strip window; click anywhere or press Esc to close. Only one
// instance exists at a time.

let _overlay = null;
let _onKey = null;

export function openImageLightbox(dataUrl) {
  if (!dataUrl) return;
  closeImageLightbox();

  const overlay = document.createElement('div');
  overlay.className = 'qm-lightbox';

  const img = document.createElement('img');
  img.className = 'qm-lightbox-img';
  img.src = dataUrl;
  overlay.appendChild(img);

  // Click anywhere (backdrop or image) closes it.
  overlay.addEventListener('click', closeImageLightbox);

  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('qm-lightbox--open'));

  _onKey = (e) => { if (e.key === 'Escape') closeImageLightbox(); };
  document.addEventListener('keydown', _onKey, true);
  _overlay = overlay;
}

export function closeImageLightbox() {
  if (_onKey) { document.removeEventListener('keydown', _onKey, true); _onKey = null; }
  if (_overlay) { _overlay.remove(); _overlay = null; }
}

// ── Photo-grid + gallery (AI image showcase) ────────────────────────────────
// Shared by the live stream (ipc-handlers) AND history replay (conv-renderer)
// so reopened chats get the same 3-up grid + gallery lightbox.

// Build the photo display: a 3-up thumbnail grid with a count badge on the last
// visible tile — or, when there's exactly ONE image (the model asked for a
// single hero shot to enrich a text answer), one wide tile instead of a grid.
export function buildImageGrid(images) {
  const grid = document.createElement('div');
  const single = (images || []).length === 1;
  grid.className = 'search-images-grid' + (single ? ' search-images-grid--single' : '');
  const shown = (images || []).slice(0, 3);
  shown.forEach(({ imageUrl, title }, i) => {
    if (!imageUrl) return;
    const link = document.createElement('a');
    link.href = '#';
    link.className = 'search-image-tile';
    link.title = title || '';
    link.addEventListener('click', (e) => { e.preventDefault(); openImageGallery(images, i); });
    const img = document.createElement('img');
    img.src = imageUrl;
    img.alt = title || '';
    img.loading = 'lazy';
    img.onerror = () => { link.style.display = 'none'; };
    link.appendChild(img);
    if (i === shown.length - 1 && images.length > shown.length) {
      const badge = document.createElement('span');
      badge.className = 'search-image-badge';
      badge.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="14" height="14" rx="2"/><path d="M7 21h12a2 2 0 0 0 2-2V9"/></svg> ${images.length}`;
      link.appendChild(badge);
    }
    grid.appendChild(link);
  });
  return grid;
}

// Gallery lightbox: X (top-left) to close, ‹ ›/arrow keys to page, "i / N"
// counter. Click the backdrop or press Esc to dismiss.
export function openImageGallery(images, startIndex = 0) {
  if (!images || !images.length) return;
  closeImageLightbox();   // never stack with the single-image viewer
  const existing = document.getElementById('qmImgLightbox');
  if (existing) existing.remove();
  let idx = Math.max(0, Math.min(startIndex || 0, images.length - 1));

  const box = document.createElement('div');
  box.id = 'qmImgLightbox';
  box.className = 'qm-img-lightbox';
  box.innerHTML = `
    <button class="qm-lb-close" aria-label="Close">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
    </button>
    <div class="qm-lb-counter"></div>
    <button class="qm-lb-nav qm-lb-prev" aria-label="Previous">
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18 9 12l6-6"/></svg>
    </button>
    <img class="qm-lb-img" alt="">
    <button class="qm-lb-nav qm-lb-next" aria-label="Next">
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
    </button>`;
  const imgEl     = box.querySelector('.qm-lb-img');
  const counterEl = box.querySelector('.qm-lb-counter');
  const prevBtn   = box.querySelector('.qm-lb-prev');
  const nextBtn   = box.querySelector('.qm-lb-next');
  if (images.length <= 1) { prevBtn.style.display = 'none'; nextBtn.style.display = 'none'; }

  const render = () => {
    const it = images[idx] || {};
    imgEl.src = it.full || it.imageUrl || '';
    imgEl.alt = it.title || '';
    counterEl.textContent = `${idx + 1} / ${images.length}`;
  };
  const go = (d) => { idx = (idx + d + images.length) % images.length; render(); };
  const close = () => { box.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
  };

  box.querySelector('.qm-lb-close').addEventListener('click', (e) => { e.stopPropagation(); close(); });
  prevBtn.addEventListener('click', (e) => { e.stopPropagation(); go(-1); });
  nextBtn.addEventListener('click', (e) => { e.stopPropagation(); go(1); });
  imgEl.addEventListener('click', (e) => e.stopPropagation());
  box.addEventListener('click', close);   // backdrop
  document.addEventListener('keydown', onKey, true);
  render();
  document.body.appendChild(box);
}
