/* ══ SETTINGS: the update button while an update downloads (settings.js) ══ */

/**
 * The button fills with the download, left to right: at 100% it is already
 * the accent button that "Restart now" is next. The icon stays still. It used
 * to take the busy face, whose spin turned the download arrow in circles.
 *
 * Progress arrives many times a second, so after the first frame only the
 * fill's width and the number change: the same fill element stays, which is
 * what lets its width ease from one value to the next (07-settings.css).
 */
export function paintDownloading(btn, percent, iconSvg = '') {
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  let fill = btn.querySelector('.qm-update-btn__fill');
  let label = btn.querySelector('.qm-update-btn__label');
  if (!btn.classList.contains('is-downloading') || !fill || !label) {
    btn.className = 'qm-update-btn is-downloading';
    btn.innerHTML = `<span class="qm-update-btn__fill"></span>${iconSvg}<span class="qm-update-btn__label"></span>`;
    btn.title = '';
    // Nothing to press while it downloads (the click handler ignores it too).
    btn.disabled = true;
    fill = btn.querySelector('.qm-update-btn__fill');
    label = btn.querySelector('.qm-update-btn__label');
  }
  fill.style.width = `${pct}%`;
  label.textContent = `Downloading ${pct}%`;
  return pct;
}

/* ══ TOP BAR: the same button beside the account's photo, only while there is one ══ */

/**
 * What the top bar shows for the updater's state: nothing unless a newer
 * version exists (found, downloading, ready, or a restart waiting on a
 * meeting). "Up to date", a failed check and a build with no update feed
 * ('manual') stay in Settings: there is nothing newer to press for. The words
 * are shorter than Settings', for a pill beside the bell.
 */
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

/** Paint the top bar's button for `upd`, or hide it. Returns what it showed. */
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
  // The tooltip names the version; the name is for screen readers.
  btn.title = view.title || label;
  btn.setAttribute('aria-label', label);
  return view;
}
