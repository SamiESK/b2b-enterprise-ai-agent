
export function paintDownloading(btn, percent, iconSvg = '') {
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  let fill = btn.querySelector('.qm-update-btn__fill');
  let label = btn.querySelector('.qm-update-btn__label');
  if (!btn.classList.contains('is-downloading') || !fill || !label) {
    btn.className = 'qm-update-btn is-downloading';
    btn.innerHTML = `<span class="qm-update-btn__fill"></span>${iconSvg}<span class="qm-update-btn__label"></span>`;
    btn.title = '';
    btn.disabled = true;
    fill = btn.querySelector('.qm-update-btn__fill');
    label = btn.querySelector('.qm-update-btn__label');
  }
  fill.style.width = `${pct}%`;
  label.textContent = `Downloading ${pct}%`;
  return pct;
}


export function topbarUpdateView(upd = {}) {
  const v = upd.version ? ` ${upd.version}` : '';
  switch (upd.state) {
    case 'available':   return { cls: 'is-available', icon: 'down', label: 'Update available', title: `Download version${v}` };
    case 'downloading': return { downloading: true };
    case 'downloaded':  return { cls: 'is-available', icon: 'refresh', label: 'Restart to update', title: `Version${v} is ready. It also installs by itself the next time QuickMind starts.` };
    case 'deferred':    return { cls: 'is-busy', icon: 'refresh', label: /meeting/i.test(upd.why || '') ? 'Restarts after meeting' : 'Restarts when done', title: upd.why || '' };
    default:            return null;
  }
}

export function paintTopbarUpdate(wrap, btn, upd = {}, icons = {}) {
  const view = topbarUpdateView(upd);
  wrap.hidden = !view;
  if (!view) return null;
  let label = view.label;
  if (view.downloading) {
    label = `Downloading ${paintDownloading(btn, upd.percent, icons.down || '')}%`;
  } else {
    btn.className = `qm-update-btn ${view.cls}`;
    btn.innerHTML = `${icons[view.icon] || ''}<span>${label}</span>`;
    btn.disabled = view.cls === 'is-busy';
  }
  btn.title = view.title || label;
  btn.setAttribute('aria-label', label);
  return view;
}
