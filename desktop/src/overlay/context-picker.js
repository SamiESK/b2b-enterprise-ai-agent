/* ══ CONTEXT PICKER — overlay "+" popup ══
   Mirrors the mini strip's app-context picker:
   - All / Browser Tabs toggle
   - Open app & browser tab items with pin/unpin
   - Upload File action
   - Meeting Notes action
   - Chips bar showing selected context
══════════════════════════════════════════ */

import { $ } from './utils.js';
import { openImageLightbox } from '../shared/image-lightbox.js';
import { openScreenContextMenu, chipLabel as companyChipLabel, showsScreenChip } from '../shared/screen-context-menu.js';

const PICKER_BROWSERS = new Set([
  'chrome', 'msedge', 'brave', 'opera', 'vivaldi', 'arc', 'chromium', 'firefox',
  'google chrome', 'safari', 'microsoft edge', 'brave browser',
]);

// ── Skeleton helper ──
function _renderSkeletonRows(container, count = 5) {
  container.innerHTML = '';
  const widths = [65, 80, 50, 72, 58];
  for (let i = 0; i < count; i++) {
    const row = document.createElement('div');
    row.className = 'ctx-picker-skeleton-row';
    const icon = document.createElement('div');
    icon.className = 'ctx-picker-skeleton-icon';
    const name = document.createElement('div');
    name.className = 'ctx-picker-skeleton-name';
    name.style.width = (widths[i % widths.length]) + '%';
    const dot = document.createElement('div');
    dot.className = 'ctx-picker-skeleton-dot';
    row.append(icon, name, dot);
    container.appendChild(row);
  }
}

// ── State ──
let pickerOpen = false;
let pinnedApps = [];       // { id, name, displayName, iconDataUrl, ... }
let pinnedMeetings = [];   // { id, app_context, summary, started_at }
let attachedFile = null;   // { type, name, content, base64, mimeType }
let _meetingsCache = null;

// ── Public getters for ipc-handlers.js ──
export function getAttachedFile() { return attachedFile; }
// Screen Context — the persistent DEFAULT context source (strip parity):
// always shown as the first chip, toggleable rather than removable. When on,
// the send path auto-captures the last-focused app — still gated by the
// deterministic screenRef rules (only when the message references the screen).
let screenCtxEnabled = true;
export function isScreenCtxEnabled() { return screenCtxEnabled; }

// The app whose content Screen Context will capture — most recent non-QuickMind
// app from the focus tracker. Shown as the chip's icon (strip methodology: the
// chip carries the FOCUSED APP's icon so you can see exactly what it'll read).
let _focusedApp = null;
try {
  window.electronAPI.onAppContext(({ apps }) => {
    const next = (apps && apps[0]) || null;
    // Re-render only when the focused app actually changed — pushes are frequent.
    const appChanged = (next?.id || next?.hwnd || next?.name) !== (_focusedApp?.id || _focusedApp?.hwnd || _focusedApp?.name);
    const changed = appChanged || (next?.iconDataUrl || null) !== (_focusedApp?.iconDataUrl || null);
    _focusedApp = next;
    // Screen Context stays off until the USER re-enables it. Switching apps
    // updates the chip's icon but must NOT silently re-enable it (was:
    // `if (appChanged && !screenCtxEnabled) screenCtxEnabled = true` — that
    // reset made toggling-off look like it "did nothing" on the next push).
    if (changed) renderChips();
  });
} catch {}
// Seed immediately so the chip has an icon before the first push arrives.
try { window.electronAPI.getRecentApps().then(apps => { _focusedApp = (apps && apps[0]) || null; renderChips(); }).catch(() => {}); } catch {}

// A company's app (lib/companyPolicy.js, ADR 0037 addendum 2026-11-06): what
// its admins decided for screen context. `active` is false in QuickMind's own
// app, where the chip stays a one-click toggle.
let _policy = { active: false, screenContext: { on: true, locked: false } };
try {
  window.electronAPI.companyPolicyGet?.().then((p) => { if (p) { _policy = p; renderChips(); } }).catch(() => {});
  window.electronAPI.onCompanyPolicyChanged?.((p) => { if (p) { _policy = p; renderChips(); } });
} catch {}
const _companyName = () => { try { return (window.qmBrand && window.qmBrand.get && window.qmBrand.get().name) || ''; } catch { return ''; } };

// Shared Screen Context toggle — synced across the strip, overlay, and pill via
// the main process (was per-window and drifted out of sync). Read the current
// value on load, and re-render whenever any window flips it.
try { window.electronAPI.getScreenContext().then(v => { screenCtxEnabled = v !== false; renderChips(); }).catch(() => {}); } catch {}
try { window.electronAPI.onScreenContextChanged(v => { screenCtxEnabled = v !== false; renderChips(); }); } catch {}

export function setAttachedFile(file) { attachedFile = file; renderChips(); }
export function getContextPayload() {
  const ctx = {};
  if (attachedFile) {
    ctx.file = attachedFile;
  }
  // Build selectedApps: pinned apps only
  const allApps = [...pinnedApps];
  if (allApps.length) ctx.selectedApps = allApps;

  // Meeting context
  const meetingParts = [];
  pinnedMeetings.forEach(m => meetingParts.push(`[Meeting: ${m.app_context || 'Meeting'}${m.summary ? ' — ' + m.summary : ''}]`));
  if (meetingParts.length) ctx.meetingContext = meetingParts.join('\n');

  return Object.keys(ctx).length ? ctx : null;
}

export function getContextChipsForMessage() {
  const chips = [];
  // Screen Context rides along whenever the toggle is on — INCLUDING next to
  // pinned apps (the resolver prepends the current screen alongside selected
  // apps). The tooltip carries the focused tab/app title.
  if (screenCtxEnabled && _focusedApp) {
    chips.push({
      label: 'Screen Context',
      icon: _focusedApp.iconDataUrl || null,
      title: _focusedApp.displayName || _focusedApp.name || '',
    });
  }
  pinnedApps.forEach(a => {
    chips.push({ label: a.displayName || a.name, icon: a.iconDataUrl || a.favicon || null, title: a.displayName || a.name });
  });
  pinnedMeetings.forEach(m => {
    chips.push({ label: (m.app_context || 'Meeting') + (m.summary ? ' · ' + m.summary.slice(0, 20) : ''), icon: null });
  });
  if (attachedFile) {
    const _imgData = attachedFile.type === 'image' && attachedFile.base64
      ? `data:${attachedFile.mimeType};base64,${attachedFile.base64}`
      : null;
    chips.push({ label: attachedFile.name || 'File', icon: _imgData, imageData: _imgData });
  }
  return chips;
}

export function pinMeeting(m) {
  if (!pinnedMeetings.some(x => x.id === m.id)) pinnedMeetings.push(m);
  renderChips();
}

export function clearAllContext() {
  pinnedApps = [];
  pinnedMeetings = [];
  attachedFile = null;
  renderChips();
}

// ── DOM refs ──
const mountEl   = $('ctxPickerMount');
const chipsBar  = $('ctxChipsBar');
const attachBtn = $('chatsAttachBtn');

// ── Chips rendering ──
export function renderChips() {
  if (!chipsBar) return;
  chipsBar.innerHTML = '';

  // Screen Context chip — present, dimmed when toggled off (like the strip's
  // Screen Context chip). Click to toggle; no remove X. A company's app shows
  // none while screen context is off (screen-context-menu.js showsScreenChip).
  if (showsScreenChip({ active: !!_policy.active, on: screenCtxEnabled })) {
    const chip = document.createElement('div');
    chip.className = 'ctx-chip ctx-chip--screen' + (screenCtxEnabled ? '' : ' ctx-chip--dim');
    const _appName = _focusedApp?.displayName || _focusedApp?.name || '';
    chip.title = screenCtxEnabled
      ? `Screen Context on${_appName ? ` — will read ${_appName}` : ''} — click to disable`
      : 'Screen Context off — click to enable';
    chip.style.cursor = 'pointer';
    const _appIcon = _focusedApp?.iconDataUrl || _focusedApp?.favicon || null;
    const iconHtml = _appIcon
      ? `<img class="ctx-chip-icon" src="${_appIcon}" onerror="this.remove()">`
      : `<svg class="ctx-chip-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`;
    // A company's app says when it is off and who set it (screen-context-menu.js).
    const _locked = !!(_policy.active && _policy.screenContext && _policy.screenContext.locked);
    chip.innerHTML = `${iconHtml}<span class="ctx-chip-label"></span>`;
    chip.querySelector('.ctx-chip-label').textContent = _policy.active ? companyChipLabel({ on: screenCtxEnabled, locked: _locked }) : 'Screen Context';
    if (_policy.active) chip.title = '';
    chip.addEventListener('click', () => {
      // A company's app: the menu (Turn on / Turn off, or "Set by your admin").
      if (_policy.active) {
        openScreenContextMenu({
          anchor: chip, on: screenCtxEnabled, locked: _locked, company: _companyName(),
          onSet: (on) => { try { window.electronAPI.setScreenContext(on); } catch {} },
        });
        return;
      }
      // Flip through the main process so the strip + pill stay in sync — the
      // broadcast comes back to onScreenContextChanged, which updates + re-renders.
      try { window.electronAPI.setScreenContext(!screenCtxEnabled); } catch { screenCtxEnabled = !screenCtxEnabled; renderChips(); }
    });
    chipsBar.appendChild(chip);
  }

  // File chip — show a clickable thumbnail for images
  if (attachedFile) {
    const _imgData = attachedFile.type === 'image' && attachedFile.base64
      ? `data:${attachedFile.mimeType};base64,${attachedFile.base64}`
      : null;
    chipsBar.appendChild(_makeChip(
      attachedFile.name || 'File',
      _imgData, // use the image itself as the chip icon when it's an image
      () => { attachedFile = null; renderChips(); },
      _imgData
    ));
  }

  // Pinned app chips
  pinnedApps.forEach(app => {
    chipsBar.appendChild(_makeChip(
      app.displayName || app.name,
      app.iconDataUrl || app.favicon,
      () => { pinnedApps = pinnedApps.filter(a => a.id !== app.id); renderChips(); }
    ));
  });

  // Meeting chips
  pinnedMeetings.forEach(m => {
    const label = (m.app_context || 'Meeting') + (m.summary ? ' · ' + m.summary.slice(0, 25) : '');
    chipsBar.appendChild(_makeChip(
      label, null,
      () => { pinnedMeetings = pinnedMeetings.filter(x => x.id !== m.id); renderChips(); }
    ));
  });

  // Keep the + button gray/white like the mini strip — no purple accent.
  if (attachBtn) {
    attachBtn.style.background = '';
    attachBtn.style.color = '';
  }
  _updateChipsMask();
}

// Scroll-edge fade mask for the chips strip (matches the mini strip's app bar).
function _updateChipsMask() {
  const sc = chipsBar;
  if (!sc) return;
  const canLeft  = sc.scrollLeft > 1;
  const canRight = sc.scrollLeft < sc.scrollWidth - sc.clientWidth - 1;
  let mask = 'none';
  if (canLeft && canRight) mask = 'linear-gradient(to right, transparent 0%, black 24px, black calc(100% - 24px), transparent 100%)';
  else if (canLeft)  mask = 'linear-gradient(to right, transparent 0%, black 24px, black 100%)';
  else if (canRight) mask = 'linear-gradient(to right, black calc(100% - 24px), transparent 100%)';
  sc.style.webkitMaskImage = mask;
  sc.style.maskImage = mask;
}

// Drag-to-scroll on the chips strip (click + drag left/right), like the strip.
(function setupChipsDrag() {
  const sc = chipsBar;
  if (!sc) return;
  let dragging = false, startX = 0, startScroll = 0, moved = false;
  sc.addEventListener('scroll', _updateChipsMask);
  sc.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragging = true; moved = false;
    startX = e.clientX; startScroll = sc.scrollLeft;
    sc.style.cursor = 'grabbing'; sc.style.userSelect = 'none';
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 4) moved = true;
    if (moved) sc.scrollLeft = startScroll - dx;
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    sc.style.cursor = ''; sc.style.userSelect = '';
    if (moved) { sc._suppressNextClick = true; setTimeout(() => { sc._suppressNextClick = false; }, 0); }
  });
  // Cancel a chip click that's actually the end of a drag.
  sc.addEventListener('click', (e) => {
    if (sc._suppressNextClick) { e.stopPropagation(); e.preventDefault(); }
  }, true);
})();

function _makeChip(label, iconSrc, onRemove, imageData) {
  const chip = document.createElement('div');
  chip.className = 'ctx-chip';
  // Image attachment → clean thumbnail preview (no filename), styled via CSS.
  if (imageData) chip.classList.add('ctx-chip--image');

  if (iconSrc) {
    const img = document.createElement('img');
    img.className = 'ctx-chip-icon';
    img.src = iconSrc;
    img.onerror = () => img.remove();
    if (imageData) {
      // Image attachment — click the thumbnail to view it full-size.
      img.classList.add('ctx-chip-thumb');
      img.style.cursor = 'zoom-in';
      img.addEventListener('click', (e) => { e.stopPropagation(); openImageLightbox(imageData); });
    }
    chip.appendChild(img);
  }

  // The label gives way to the × (`.ctx-chip-label` ellipsises inside the
  // chip's 200px); the whole title stays readable on a hover.
  const span = document.createElement('span');
  span.className = 'ctx-chip-label';
  span.textContent = label;
  chip.appendChild(span);
  if (!imageData && label) chip.title = label;

  const closeBtn = document.createElement('button');
  closeBtn.className = 'ctx-chip-close';
  closeBtn.innerHTML = '&times;';
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); onRemove(); });
  chip.appendChild(closeBtn);

  return chip;
}

// ── Picker open/close ──
export function togglePicker() {
  // Open the native acrylic picker WINDOW (real glass, matching the mini strip),
  // anchored above the + button. Main toggles open/closed and relays the
  // selection back via context-picker:apply.
  const addBtn = $('chatsAttachBtn');
  let anchorRel = { x: 0, y: 0, width: 0, height: 0 };
  if (addBtn) {
    const r = addBtn.getBoundingClientRect();
    anchorRel = { x: r.left, y: r.top, width: r.width, height: r.height };
  }
  try {
    // Where the header ENDS, in the same viewport coordinates as anchorRel —
    // the strip has sent this since the menu started escaping the strip, and the
    // main window never did. Without it main falls back to sizing the picker
    // against the OWNER, and the owner here is a full-screen app: the ceiling
    // became the window height and the only real limit was how many apps were
    // running. Measured, not assumed: the tab bar's height depends on the
    // window, so any constant written here is correct at exactly one size.
    let headerBottomRel = 0;
    try {
      const hdr = document.querySelector('.chats-tab-bar') || document.querySelector('.topbar');
      if (hdr) headerBottomRel = hdr.getBoundingClientRect().bottom;
    } catch {}
    window.electronAPI.openContextPicker({ anchorRel, headerBottomRel, selectedApps: pinnedApps, selectedMeetings: pinnedMeetings });
    if (addBtn) addBtn.classList.add('is-active');
  } catch {
    // Fallback to the in-window popover if the native window API is unavailable.
    if (pickerOpen) closePicker(); else openPicker();
  }
}

// Open the OS file picker and attach the parsed file. Shared by the native
// picker's "Upload File" action and the fallback popover.
export async function uploadFileFlow() {
  try {
    const fp = await window.electronAPI.openFilePicker();
    if (!fp) return;
    const p = Array.isArray(fp) ? fp[0] : fp;
    if (!p) return;
    const parsed = await window.electronAPI.parseFile(p);
    if (parsed) { attachedFile = parsed; renderChips(); }
  } catch (err) { console.warn('[ctx-picker] file upload failed:', err); }
}

// ── Native acrylic picker window wiring ──
// Selection flows: picker window → main → here. Rebuild pinned apps + meetings
// and refresh the chips.
function _applyExternalSelection(payload) {
  pinnedApps     = Array.isArray(payload?.apps)     ? payload.apps     : [];
  pinnedMeetings = Array.isArray(payload?.meetings) ? payload.meetings : [];
  renderChips();
}
try {
  window.electronAPI.onContextPickerApply?.((payload) => _applyExternalSelection(payload));
  window.electronAPI.onContextPickerClosed?.(() => { const b = $('chatsAttachBtn'); if (b) b.classList.remove('is-active'); });
  window.electronAPI.onContextPickerUploadFile?.(() => uploadFileFlow());
} catch {}

function closePicker() {
  pickerOpen = false;
  if (!mountEl) return;
  mountEl.classList.remove('open');
  setTimeout(() => {
    if (!pickerOpen) { mountEl.style.display = 'none'; mountEl.innerHTML = ''; }
  }, 340);
}

async function openPicker() {
  pickerOpen = true;
  if (!mountEl) return;

  // Pre-fetch meetings
  window.electronAPI.meetingGetList?.().then(d => { _meetingsCache = d?.meetings || []; }).catch(() => {});

  mountEl.className = 'ctx-picker-popover';
  mountEl.innerHTML = '';
  mountEl.style.display = '';
  requestAnimationFrame(() => requestAnimationFrame(() => mountEl.classList.add('open')));

  // Outside click
  const onOutside = (e) => {
    if (!mountEl.contains(e.target) && !e.target.closest('.chats-input-plus')) {
      closePicker();
      document.removeEventListener('mousedown', onOutside);
    }
  };
  setTimeout(() => document.addEventListener('mousedown', onOutside), 0);

  // ── Tab switcher ──
  const tabBar = document.createElement('div');
  tabBar.className = 'ctx-picker-tabs';

  const tabAll = document.createElement('button');
  tabAll.className = 'ctx-picker-tab active';
  tabAll.textContent = 'All';

  const tabBrowser = document.createElement('button');
  tabBrowser.className = 'ctx-picker-tab';
  tabBrowser.textContent = 'Browser Tabs';

  tabBar.append(tabAll, tabBrowser);
  mountEl.appendChild(tabBar);

  // ── Items list ──
  const itemsList = document.createElement('div');
  itemsList.className = 'ctx-picker-items';
  _renderSkeletonRows(itemsList);
  mountEl.appendChild(itemsList);

  // ── Footer ──
  const footer = document.createElement('div');
  footer.className = 'ctx-picker-footer';

  // Clear All
  const clearRow = document.createElement('div');
  clearRow.className = 'ctx-picker-clear-row';
  const clearBtn = document.createElement('span');
  clearBtn.className = 'ctx-picker-clear-btn';
  clearBtn.textContent = 'Clear All';
  clearBtn.addEventListener('click', () => {
    pinnedApps = [];
    renderItems();
    renderChips();
  });
  clearRow.appendChild(clearBtn);
  footer.appendChild(clearRow);

  // Upload File
  const fileBtn = _createActionBtn(
    `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
    'Upload File', false
  );
  fileBtn.addEventListener('click', async () => {
    try {
      const filePath = await window.electronAPI.openFilePicker();
      if (!filePath) return;
      // filePath is an array from open-file-picker
      const path = Array.isArray(filePath) ? filePath[0] : filePath;
      if (!path) return;
      const parsed = await window.electronAPI.parseFile(path);
      if (parsed) {
        attachedFile = parsed;
        renderChips();
        closePicker();
      }
    } catch (err) { console.warn('[ctx-picker] file upload failed:', err); }
  });
  footer.appendChild(fileBtn);

  // Meeting Notes
  // The camera, NOT a document. This row sat directly under "Upload File"
  // wearing a document-with-lines glyph, and at 16px a lined page and a
  // plain page are the same shape — two different actions reading as one
  // control. It is the same camera the sidebar's Meetings entry uses, so
  // the picker names the destination in the app's own vocabulary rather
  // than inventing a third meeting symbol.
  const meetingBtn = _createActionBtn(
    `<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3.5" y="5" width="9" height="10" rx="1.5"/><path d="M12.5 8L16.5 5.5V14.5L12.5 12"/></svg>`,
    'Meeting Notes', true
  );
  meetingBtn.dataset.qmFeature = 'meetings';   // not in a company's app (brand-preload.js)
  meetingBtn.addEventListener('click', async () => {
    // Switch to meeting sub-view
    tabBar.style.display = 'none';

    const backHeader = document.createElement('div');
    backHeader.style.cssText = 'display:flex;align-items:center;padding:14px 16px;flex-shrink:0;';
    backHeader.innerHTML = `
      <button class="ctx-picker-back-btn" style="background:none;border:none;color:rgba(255,255,255,0.85);cursor:pointer;font-size:13px;font-weight:500;line-height:1;padding:0;display:flex;align-items:center;gap:7px;font-family:inherit;">
        <span style="display:flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;border:1.5px solid rgba(255,255,255,0.40);flex-shrink:0;">
          <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="rgba(255,255,255,0.85)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="6,1.5 2.5,4.5 6,7.5"/></svg>
        </span>Back
      </button>
      <span style="flex:1;text-align:right;font-size:13px;font-weight:700;color:rgba(255,255,255,0.9);">Meeting Notes</span>
    `;
    mountEl.insertBefore(backHeader, itemsList);

    backHeader.querySelector('.ctx-picker-back-btn').addEventListener('click', () => {
      backHeader.remove();
      tabBar.style.display = '';
      renderItems();
    });

    function renderMeetingsList(meetings) {
      itemsList.innerHTML = '';
      if (!meetings.length) {
        itemsList.innerHTML = '<div class="ctx-picker-loading">No meetings yet</div>';
        return;
      }
      meetings.forEach(m => {
        const alreadyPinned = pinnedMeetings.some(x => x.id === m.id);
        const el = document.createElement('div');
        el.className = 'ctx-picker-item' + (alreadyPinned ? ' selected' : '');

        const textWrap = document.createElement('div');
        textWrap.style.cssText = 'flex:1;min-width:0;';
        const titleEl = document.createElement('div');
        titleEl.className = 'ctx-picker-item-name';
        titleEl.textContent = (m.app_context || 'Meeting') + (m.summary ? ' \u00B7 ' + m.summary.slice(0, 40) + '\u2026' : '');
        const dateEl = document.createElement('div');
        dateEl.style.cssText = 'font-size:11px;color:rgba(255,255,255,0.4);margin-top:1px;';
        const d = new Date(m.started_at);
        dateEl.textContent = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' \u00B7 ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        textWrap.append(titleEl, dateEl);
        el.appendChild(textWrap);

        const dot = document.createElement('span');
        dot.className = 'ctx-picker-item-dot' + (alreadyPinned ? ' selected' : '');
        el.appendChild(dot);

        el.addEventListener('click', () => {
          const idx = pinnedMeetings.findIndex(x => x.id === m.id);
          if (idx === -1) {
            pinnedMeetings.push(m);
            el.classList.add('selected');
            dot.classList.add('selected');
          } else {
            pinnedMeetings.splice(idx, 1);
            el.classList.remove('selected');
            dot.classList.remove('selected');
          }
          renderChips();
        });

        itemsList.appendChild(el);
      });
    }

    if (_meetingsCache) {
      renderMeetingsList(_meetingsCache);
    } else {
      _renderSkeletonRows(itemsList);
    }

    try {
      const fresh = await window.electronAPI.meetingGetList();
      const freshList = fresh?.meetings || [];
      _meetingsCache = freshList;
      renderMeetingsList(_meetingsCache);
    } catch {
      if (!_meetingsCache) itemsList.innerHTML = '<div class="ctx-picker-loading">Failed to load meetings</div>';
    }
  });
  footer.appendChild(meetingBtn);

  mountEl.appendChild(footer);

  // ── Data state ──
  let currentTabId = 'all';
  let regularApps  = [];
  let browserTabs  = [];

  // ── Render items ──
  function renderItems() {
    itemsList.innerHTML = '';
    const raw = (currentTabId === 'all'
      ? [...regularApps, ...browserTabs]
      : browserTabs
    );
    const pinnedIds = new Set(pinnedApps.map(a => a.id));
    const items = [...raw].sort((a, b) => {
      const ap = pinnedIds.has(a.id) ? 0 : 1;
      const bp = pinnedIds.has(b.id) ? 0 : 1;
      return ap - bp;
    });

    if (items.length === 0) {
      const msg = document.createElement('div');
      msg.className = 'ctx-picker-loading';
      msg.textContent = currentTabId === 'browser' ? 'No browser tabs found' : 'No apps open';
      itemsList.appendChild(msg);
      return;
    }

    items.forEach(item => {
      const isPinned = pinnedIds.has(item.id);
      const el = document.createElement('div');
      el.className = 'ctx-picker-item' + (isPinned ? ' selected' : '');

      // Icon — favicon if we resolved one, otherwise the browser's own icon
      // (browser tabs rarely resolve a favicon on Windows), then a coloured
      // letter tile. Never a blank white square: even when icon extraction
      // fails entirely, the first letter of the app/tab name is shown.
      const _letterTile = () => {
        const ph = document.createElement('div');
        ph.className = 'ctx-picker-item-icon ctx-picker-item-icon--letter';
        ph.textContent = ((item.displayName || item.name || '?').trim().charAt(0) || '?').toUpperCase();
        ph.style.cssText = 'display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;color:rgba(255,255,255,0.8);background:rgba(255,255,255,0.12);border-radius:6px;';
        return ph;
      };
      const iconSrc = item.iconDataUrl || item.favicon || item.browserIcon || null;
      if (iconSrc) {
        const img = document.createElement('img');
        img.className = 'ctx-picker-item-icon';
        img.src = iconSrc;
        img.onerror = () => {
          if (item.browserIcon && img.src !== item.browserIcon) { img.src = item.browserIcon; return; }
          img.replaceWith(_letterTile());   // failed to load → letter tile, not blank
        };
        el.appendChild(img);
      } else {
        el.appendChild(_letterTile());
      }

      // Label
      const label = document.createElement('span');
      label.className = 'ctx-picker-item-name';
      label.textContent = item.displayName || item.name || '';
      label.title = item.displayName || item.name || '';
      el.appendChild(label);

      // Dot
      const dot = document.createElement('span');
      dot.className = 'ctx-picker-item-dot' + (isPinned ? ' selected' : '');
      el.appendChild(dot);

      // Click → multi-select up to 4 apps/tabs
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = pinnedApps.findIndex(a => a.id === item.id);
        if (idx !== -1) {
          pinnedApps.splice(idx, 1);
        } else {
          if (pinnedApps.length >= 4) {
            el.classList.remove('ctx-picker-item--cap'); void el.offsetWidth; el.classList.add('ctx-picker-item--cap');
            return;
          }
          pinnedApps.push(item);
        }
        const nowPinned = pinnedApps.some(a => a.id === item.id);
        el.className = 'ctx-picker-item' + (nowPinned ? ' selected' : '');
        dot.className = 'ctx-picker-item-dot' + (nowPinned ? ' selected' : '');
        renderChips();
      });

      itemsList.appendChild(el);
    });
  }

  // Tab switching
  tabAll.addEventListener('click', () => {
    if (currentTabId === 'all') return;
    currentTabId = 'all';
    tabAll.classList.add('active');
    tabBrowser.classList.remove('active');
    renderItems();
  });
  tabBrowser.addEventListener('click', () => {
    if (currentTabId === 'browser') return;
    currentTabId = 'browser';
    tabBrowser.classList.add('active');
    tabAll.classList.remove('active');
    renderItems();
  });

  // ── Load data ──
  try {
    const openApps = await window.electronAPI.getOpenApps();
    const browsers  = openApps.filter(a => PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase()));
    regularApps     = openApps.filter(a => !PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase()));

    renderItems();

    if (browsers.length > 0) {
      const settled = await Promise.allSettled(
        browsers.map(b =>
          window.electronAPI.getBrowserTabs(b.appName || b.name, b.hwnd, b.exePath)
            .then(tabs => (tabs || []).map(tab => {
              const chipId = b.hwnd
                ? `${b.hwnd}|${tab.title}`
                : `mac:browser:${b.appName || b.name}:tab:${tab.title}`;

              const faviconUrl = tab.favicon
                || (tab.url ? (() => { try { return `https://www.google.com/s2/favicons?domain=${new URL(tab.url).hostname}&sz=128`; } catch { return null; } })() : null);

              let displayTitle = (tab.title || '')
                .replace(/\s*[-\u2013\u2014]\s*Memory usage\s*[-\u2013\u2014]\s*\d+\s*MB\s*$/i, '')
                .replace(/\u00B7/g, '\u2022')
                .replace(/[\uFFFD]/g, '\u2022');

              if (displayTitle.length <= 15 && tab.url) {
                try {
                  const domain = new URL(tab.url).hostname.replace(/^www\./, '');
                  displayTitle += ` \u2014 ${domain}`;
                } catch {}
              }

              return {
                id: chipId,
                name: b.appName || b.name,
                appName: b.appName || b.name,
                displayName: displayTitle,
                tabTitle: tab.title,
                exePath: b.exePath,
                hwnd: b.hwnd || null,
                iconDataUrl: faviconUrl,
                favicon: faviconUrl,
                browserIcon: b.iconDataUrl || null,  // the owning browser's icon — fallback when no favicon resolves
                isBrowserTab: true,
              };
            }))
        )
      );

      browserTabs = settled
        .filter(r => r.status === 'fulfilled')
        .flatMap(r => r.value);

      renderItems();
    }
  } catch {
    itemsList.innerHTML = '<div class="ctx-picker-loading">Failed to load apps</div>';
  }
}

function _createActionBtn(iconSvg, label, hasArrow) {
  const btn = document.createElement('button');
  btn.className = 'ctx-picker-action-btn';

  const iconEl = document.createElement('span');
  iconEl.className = 'ctx-picker-action-icon';
  iconEl.innerHTML = iconSvg;
  btn.appendChild(iconEl);

  const labelEl = document.createElement('span');
  labelEl.className = 'ctx-picker-action-label';
  labelEl.textContent = label;
  btn.appendChild(labelEl);

  if (hasArrow) {
    const arrowEl = document.createElement('span');
    arrowEl.className = 'ctx-picker-action-arrow';
    arrowEl.textContent = '\u203A';
    btn.appendChild(arrowEl);
  }

  return btn;
}

// Initial render
renderChips();
