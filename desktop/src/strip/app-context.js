import { createPcmCapture } from '../shared/pcmCapture.js';
/* ══ APP CONTEXT BAR ══ */
import { adjustHeight, clearFadeTimer, applyStripMode, _closeAllPanels, STRIP_MODE, _stripMode } from './fade.js';
import { acquireMic } from '../shared/mic.js';
import { qmAlert, qmConfirm } from './dialog.js';
import { _fileIconFor, attachedFiles, attachedImages, clearFileBadge, removeAttachedImage, removeAttachedFile, processDroppedOrPickedFile, _clearPasteLatch } from './run-command.js';
import { openImageLightbox } from '../shared/image-lightbox.js';
import { _appendCompletedExchange, _scrollThread, _scrollToLast } from './conv-renderer.js';
import { setDraftTarget, pasteTargetLabel } from '../shared/draft-card.js';
import { openScreenContextMenu, chipLabel as _companyChipLabel, showsScreenChip } from '../shared/screen-context-menu.js';

let appContextApps    = [];
let pinnedAppIds      = new Set();
let currentFocusedId  = null;
let currentFocusedExe = null;
let appPickerOpen     = false;
let _highlightedText  = null;
let _animateChipId    = null;  // id of the chip to bounce on next render
let _focusDismissed   = false; // true when user has dimmed the Screen Context chip
let pinnedMeetings    = [];    // meeting objects pinned as chips
let _meetingsCache   = null;  // pre-fetched meetings for instant display
let _nativePickerOpen = false; // native acrylic "+" picker window is open

// A company's app (lib/companyPolicy.js, ADR 0037 addendum 2026-11-06): what
// its admins decided for screen context. `active` is false in QuickMind's own
// app, where the chip stays a one-click toggle.
let _policy = { active: false, screenContext: { on: true, locked: false } };
try {
  window.stripAPI.companyPolicyGet?.().then((p) => { if (p) { _policy = p; renderAppContext(); } }).catch(() => {});
  window.stripAPI.onCompanyPolicyChanged?.((p) => { if (p) { _policy = p; renderAppContext(); } });
} catch {}
const _companyName = () => { try { return (window.qmBrand && window.qmBrand.get && window.qmBrand.get().name) || ''; } catch { return ''; } };
// The screen-context chip's words: a company's app says when it is off and
// who set it; QuickMind's own app, as it always has.
function _screenChipLabel() {
  return _policy.active ? _companyChipLabel({ on: !_focusDismissed, locked: !!(_policy.screenContext && _policy.screenContext.locked) }) : 'Screen Context';
}
// Whether the Screen Context chip shows at all: not in a company's app while
// screen context is off (screen-context-menu.js showsScreenChip). Then the app
// in front is no chip of its own; one the person pinned still shows, as a pin.
function _screenChipShown() {
  return showsScreenChip({ active: !!_policy.active, on: !_focusDismissed });
}
// A click on the screen-context chip: a company's app opens the menu (Turn
// on / Turn off, or "Set by your admin"); QuickMind's own app flips it.
function _onScreenChipClick(chip) {
  if (_policy.active) {
    openScreenContextMenu({
      anchor: chip,
      on: !_focusDismissed,
      locked: !!(_policy.screenContext && _policy.screenContext.locked),
      company: _companyName(),
      onSet: (on) => { try { window.stripAPI.setScreenContext(on); } catch {} },
    });
    return;
  }
  // Shared toggle — flip via the main process so the overlay + pill stay in
  // sync. The broadcast returns to onScreenContextChanged (updates + rerenders).
  try { window.stripAPI.setScreenContext(_focusDismissed); }
  catch {
    _focusDismissed = !_focusDismissed;
    chip.className = 'app-chip' + (_focusDismissed ? '' : ' active-focus');
    try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
  }
}

// Shared Screen Context toggle — synced across the strip, overlay, and pill via
// the main process (was per-window and drifted out of sync). _focusDismissed is
// the inverse of the shared `enabled` flag. Read it on load; re-render on change.
try { window.stripAPI.getScreenContext().then(enabled => { _focusDismissed = enabled === false; renderAppContext(); }).catch(() => {}); } catch {}
try {
  window.stripAPI.onScreenContextChanged(enabled => {
    _focusDismissed = enabled === false;
    renderAppContext();
    try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
  });
} catch {}

export function setHighlightedText(text) {
  _highlightedText = text && text.trim() ? text.trim() : null;
  updateChipsOnly();
}

export function getHighlightedText() {
  return _highlightedText;
}

export function clearHighlightedText() {
  _highlightedText = null;
  updateChipsOnly();
}

export function getDisplayApps() {
  // No Screen Context chip: only the apps the person pinned (the app in front
  // too, when it is one of them).
  if (!_screenChipShown()) return appContextApps.filter(a => pinnedAppIds.has(a.id));
  const focused = appContextApps.filter(a => a.id === currentFocusedId);
  const pinned  = appContextApps.filter(a => pinnedAppIds.has(a.id) && a.id !== currentFocusedId);
  return [...focused, ...pinned];
}

export function getContextApps() {
  if (pinnedAppIds.size > 0) {
    return appContextApps.filter(a => pinnedAppIds.has(a.id));
  }
  // The auto "Screen Context" chip is NOT an explicit selection — tag it so the
  // capture layer reads the LIVE frontmost app (the fresh pre-warm capture taken
  // before QuickMind stole focus) instead of trusting this chip's stored
  // appName/tabTitle, which can be stale-latched (e.g. it stayed on a Chrome/Meet
  // chip because the 1100ms focus poll is frozen while QuickMind is frontmost).
  // That stale chip hijacked EVERY command's context onto the wrong app/tab.
  return _focusDismissed
    ? []
    : appContextApps.filter(a => a.id === currentFocusedId).map(a => ({ ...a, autoFocus: true }));
}

// Clear MANUALLY selected context (pinned apps/tabs + pinned meetings) after a
// message is sent — the AI already consumed that context for this turn, so
// leaving it selected would silently re-send the same stale attachments on the
// NEXT message too. Screen Context (currentFocusedId/_focusDismissed) is
// deliberately left untouched: it's the persistent default, not a one-time
// attachment, and getContextApps() already falls back to it once nothing is
// pinned. File/image attachments are cleared separately via clearFileBadge()
// (run-command.js owns that state).
export function clearPinnedContext() {
  pinnedAppIds.clear();
  pinnedMeetings = [];
  updateChipsOnly();
}

export function updateChipsOnly() {
  const scroll = document.getElementById('appContextScroll');
  const apps   = getDisplayApps() || [];
  const prevScrollLeft = scroll.scrollLeft;
  scroll.innerHTML = '';
  console.log('[updateChipsOnly] rebuilding chips. currentFocusedId:', currentFocusedId, '| pinnedAppIds:', [...pinnedAppIds], '| apps:', apps.map(a => `${a.displayName||a.name}(focused=${a.id===currentFocusedId},pinned=${pinnedAppIds.has(a.id)})`));

  const screenChip = _screenChipShown();
  apps.forEach(a => {
    const isFocused  = screenChip && a.id === currentFocusedId;
    const isPinned   = pinnedAppIds.has(a.id);
    const chip = document.createElement('div');
    const displayLabel = isFocused ? _screenChipLabel() : (a.displayName || a.name);
    chip.className = 'app-chip' + (isPinned ? ' selected' : '') + (isFocused && !_focusDismissed ? ' active-focus' : '') + (a.id === _animateChipId ? ' chip-bounce' : '');
    if (a.iconDataUrl) {
      const img = document.createElement('img');
      img.src = a.iconDataUrl; img.className = 'app-chip-icon'; img.alt = '';
      chip.appendChild(img);
    }
    const span = document.createElement('span');
    span.className = 'app-chip-name';
    span.textContent = displayLabel;
    chip.appendChild(span);
    chip.addEventListener('click', () => {
      const sc = document.getElementById('appContextScroll');
      if (sc?._suppressNextClick) return;
      if (isFocused) { _onScreenChipClick(chip); return; }
      pinnedAppIds.delete(a.id);
      renderAppContext();
      try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
    });
    if (isPinned && !isFocused) {
      const removeBtn = document.createElement('button');
      removeBtn.className = 'app-chip-remove';
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pinnedAppIds.delete(a.id);
        renderAppContext();
        try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
      });
      chip.appendChild(removeBtn);
    }
    scroll.appendChild(chip);
  });
  _animateChipId = null;

  // Document chips — one per attached file (up to MAX_FILES), each independently
  // removable. Documents are combined into ONE context for the AI server-side.
  attachedFiles.forEach((f, idx) => {
    const fileChip = document.createElement('div');
    fileChip.className = 'app-chip selected file-chip';

    const icon = document.createElement('span');
    icon.className = 'app-chip-icon';
    icon.style.cssText = 'width:14px;height:14px;display:flex;align-items:center;justify-content:center;color:currentColor;';
    icon.innerHTML = _fileIconFor(f.name, f.type);
    fileChip.appendChild(icon);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'app-chip-name';
    const maxLen = 18;
    nameSpan.textContent = f.name.length > maxLen
      ? f.name.slice(0, maxLen - 1) + '…'
      : f.name;
    fileChip.appendChild(nameSpan);

    const removeBtn = document.createElement('button');
    removeBtn.className = 'app-chip-remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => { e.stopPropagation(); removeAttachedFile(idx); });
    fileChip.appendChild(removeBtn);

    scroll.appendChild(fileChip);
  });

  // Image chips — images live in attachedImages and each renders as its own
  // removable thumbnail (shown whether or not a document is also attached).
  if (attachedImages && attachedImages.length) {
    attachedImages.forEach((im, idx) => {
      const imgChip = document.createElement('div');
      imgChip.className = 'app-chip selected file-chip file-chip--image';
      const _dataUrl = `data:${im.mimeType};base64,${im.base64}`;
      const img = document.createElement('img');
      img.src = _dataUrl;
      img.className = 'app-chip-icon';
      img.style.cssText = 'object-fit:cover;cursor:zoom-in;';
      img.alt = '';
      img.title = 'Click to expand';
      img.addEventListener('click', (e) => { e.stopPropagation(); openImageLightbox(_dataUrl); });
      imgChip.appendChild(img);
      const rm = document.createElement('button');
      rm.className = 'app-chip-remove';
      rm.textContent = '×';
      rm.addEventListener('click', (e) => { e.stopPropagation(); removeAttachedImage(idx); });
      imgChip.appendChild(rm);
      scroll.appendChild(imgChip);
    });
  }

  // Highlighted text chip
  if (_highlightedText) {
    const hlChip = document.createElement('div');
    hlChip.className = 'app-chip selected highlight-chip';

    const icon = document.createElement('img');
    icon.src = 'assets/icons/li_notepad-text.svg';
    icon.className = 'app-chip-icon';
    icon.alt = '';
    icon.style.cssText = 'width:14px;height:14px;';
    hlChip.appendChild(icon);

    const nameSpan = document.createElement('span');
    nameSpan.className = 'app-chip-name';
    nameSpan.textContent = 'Highlighted Text';
    hlChip.appendChild(nameSpan);

    const removeBtn = document.createElement('button');
    removeBtn.className = 'app-chip-remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => { e.stopPropagation(); clearHighlightedText(); });
    hlChip.appendChild(removeBtn);

    scroll.appendChild(hlChip);
  }

  // Meeting chips
  pinnedMeetings.forEach(m => {
    const mChip = document.createElement('div');
    mChip.className = 'app-chip selected meeting-chip';
    const mDate = new Date(m.started_at);
    const mLabel = (m.app_context || 'Meeting') + ' · ' + mDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const mIcon = document.createElement('img');
    mIcon.src = 'assets/icons/li_notepad-text.svg';
    mIcon.className = 'app-chip-icon'; mIcon.alt = '';
    mIcon.style.cssText = 'width:14px;height:14px;filter:brightness(0) invert(1);';
    mChip.appendChild(mIcon);
    const mSpan = document.createElement('span');
    mSpan.className = 'app-chip-name';
    mSpan.textContent = mLabel;
    mChip.appendChild(mSpan);
    const mRemove = document.createElement('button');
    mRemove.className = 'app-chip-remove';
    mRemove.textContent = '×';
    mRemove.addEventListener('click', (e) => {
      e.stopPropagation();
      pinnedMeetings = pinnedMeetings.filter(x => x.id !== m.id);
      renderAppContext();
    });
    mChip.appendChild(mRemove);
    mChip.addEventListener('click', () => {
      pinnedMeetings = pinnedMeetings.filter(x => x.id !== m.id);
      renderAppContext();
    });
    scroll.appendChild(mChip);
  });

  // + add button — pinned outside the scroll so it doesn't drift on drag
  const bar = document.getElementById('appContextBar');
  bar.querySelector('.app-add-btn')?.remove();
  const addBtn = document.createElement('button');
  addBtn.className = 'app-add-btn';
  addBtn.title = 'Add context';
  addBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M6 1V11M1 6H11" stroke="rgba(255,255,255,0.8)" stroke-width="1.8" stroke-linecap="round"/></svg>';
  addBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleAppPicker(); });
  bar.insertBefore(addBtn, scroll);

  scroll.scrollLeft = prevScrollLeft;
  _updateScrollMask(scroll);
  try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
}

export function renderAppContext() {
  const scroll = document.getElementById('appContextScroll');
  const apps   = getDisplayApps() || [];
  const prevScrollLeft = scroll.scrollLeft;
  scroll.innerHTML = '';

  const screenChip = _screenChipShown();
  apps.forEach(a => {
    const isFocused  = screenChip && a.id === currentFocusedId;
    const isPinned   = pinnedAppIds.has(a.id);
    const displayLabel = isFocused ? _screenChipLabel() : (a.displayName || a.name);
    const chip = document.createElement('div');
    chip.className = 'app-chip' + (isPinned ? ' selected' : '') + (isFocused && !_focusDismissed ? ' active-focus' : '') + (a.id === _animateChipId ? ' chip-bounce' : '');
    if (a.iconDataUrl) {
      const img = document.createElement('img');
      img.src = a.iconDataUrl;
      img.className = 'app-chip-icon';
      img.alt = '';
      chip.appendChild(img);
    }
    const span = document.createElement('span');
    span.className = 'app-chip-name';
    span.textContent = displayLabel;
    chip.appendChild(span);
    if (isPinned && !isFocused) {
      const removeBtn = document.createElement('button');
      removeBtn.className = 'app-chip-remove';
      removeBtn.setAttribute('aria-label', 'Unpin');
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pinnedAppIds.delete(a.id);
        renderAppContext();
        try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
      });
      chip.appendChild(removeBtn);
    }
    chip.addEventListener('click', () => {
      const sc = document.getElementById('appContextScroll');
      if (sc?._suppressNextClick) return;
      if (isFocused) { _onScreenChipClick(chip); return; }
      pinnedAppIds.delete(a.id);
      renderAppContext();
      try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
    });
    scroll.appendChild(chip);
  });
  _animateChipId = null;

  // Meeting chips
  pinnedMeetings.forEach(m => {
    const mChip = document.createElement('div');
    mChip.className = 'app-chip selected meeting-chip';
    const mDate = new Date(m.started_at);
    const mLabel = (m.app_context || 'Meeting') + ' · ' + mDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const mIcon = document.createElement('img');
    mIcon.src = 'assets/icons/li_notepad-text.svg';
    mIcon.className = 'app-chip-icon'; mIcon.alt = '';
    mIcon.style.cssText = 'width:14px;height:14px;filter:brightness(0) invert(1);';
    mChip.appendChild(mIcon);
    const mSpan = document.createElement('span');
    mSpan.className = 'app-chip-name';
    mSpan.textContent = mLabel;
    mChip.appendChild(mSpan);
    const mRemove = document.createElement('button');
    mRemove.className = 'app-chip-remove';
    mRemove.textContent = '×';
    mRemove.addEventListener('click', (e) => {
      e.stopPropagation();
      pinnedMeetings = pinnedMeetings.filter(x => x.id !== m.id);
      renderAppContext();
    });
    mChip.appendChild(mRemove);
    mChip.addEventListener('click', () => {
      pinnedMeetings = pinnedMeetings.filter(x => x.id !== m.id);
      renderAppContext();
    });
    scroll.appendChild(mChip);
  });

  // Document chips — one per attached file (up to MAX_FILES), each independently
  // removable. Documents are combined into ONE context for the AI server-side.
  attachedFiles.forEach((f, idx) => {
    const fileChip = document.createElement('div');
    fileChip.className = 'app-chip selected file-chip';
    const icon = document.createElement('span');
    icon.className = 'app-chip-icon';
    icon.style.cssText = 'width:14px;height:14px;display:flex;align-items:center;justify-content:center;color:currentColor;';
    icon.innerHTML = _fileIconFor(f.name, f.type);
    fileChip.appendChild(icon);
    const nameSpan = document.createElement('span');
    nameSpan.className = 'app-chip-name';
    const maxLen = 18;
    nameSpan.textContent = f.name.length > maxLen
      ? f.name.slice(0, maxLen - 1) + '…'
      : f.name;
    fileChip.appendChild(nameSpan);
    const removeBtn = document.createElement('button');
    removeBtn.className = 'app-chip-remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => { e.stopPropagation(); removeAttachedFile(idx); });
    fileChip.appendChild(removeBtn);
    scroll.appendChild(fileChip);
  });

  // Image chips — each attached image renders as its own removable thumbnail
  // (shown whether or not a document is also attached).
  if (attachedImages && attachedImages.length) {
    attachedImages.forEach((im, idx) => {
      const imgChip = document.createElement('div');
      imgChip.className = 'app-chip selected file-chip file-chip--image';
      const _dataUrl = `data:${im.mimeType};base64,${im.base64}`;
      const img = document.createElement('img');
      img.src = _dataUrl;
      img.className = 'app-chip-icon';
      img.style.cssText = 'object-fit:cover;cursor:zoom-in;';
      img.alt = '';
      img.title = 'Click to expand';
      img.addEventListener('click', (e) => { e.stopPropagation(); openImageLightbox(_dataUrl); });
      imgChip.appendChild(img);
      const rm = document.createElement('button');
      rm.className = 'app-chip-remove';
      rm.textContent = '×';
      rm.addEventListener('click', (e) => { e.stopPropagation(); removeAttachedImage(idx); });
      imgChip.appendChild(rm);
      scroll.appendChild(imgChip);
    });
  }

  // Highlighted text chip
  if (_highlightedText) {
    const hlChip = document.createElement('div');
    hlChip.className = 'app-chip selected highlight-chip';
    const icon = document.createElement('img');
    icon.src = 'assets/icons/li_notepad-text.svg';
    icon.className = 'app-chip-icon';
    icon.alt = '';
    icon.style.cssText = 'width:14px;height:14px;';
    hlChip.appendChild(icon);
    const nameSpan = document.createElement('span');
    nameSpan.className = 'app-chip-name';
    nameSpan.textContent = 'Highlighted Text';
    hlChip.appendChild(nameSpan);
    const removeBtn = document.createElement('button');
    removeBtn.className = 'app-chip-remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => { e.stopPropagation(); clearHighlightedText(); });
    hlChip.appendChild(removeBtn);
    scroll.appendChild(hlChip);
  }

  // + add button — pinned outside the scroll so it doesn't drift on drag
  const bar = document.getElementById('appContextBar');
  bar.querySelector('.app-add-btn')?.remove();
  const addBtn = document.createElement('button');
  addBtn.className = 'app-add-btn';
  addBtn.title = 'Add context';
  addBtn.innerHTML = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M6 1V11M1 6H11" stroke="rgba(255,255,255,0.8)" stroke-width="1.8" stroke-linecap="round"/></svg>';
  addBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleAppPicker(); });
  bar.insertBefore(addBtn, scroll);

  scroll.scrollLeft = prevScrollLeft;
  _updateScrollMask(scroll);
  if (!appPickerOpen) adjustHeight();
  try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
}

export function toggleAppPicker() {
  // Open/toggle the native acrylic picker WINDOW (real glass, matching the strip)
  // instead of the in-strip DOM popover. Main toggles open/closed; we just send
  // the "+" anchor + current selection. The old DOM picker (openAppPicker /
  // closeAppPicker) is kept intact below for quick fallback.
  const addBtn = document.querySelector('.app-add-btn');
  let anchorRel = { x: 0, y: 0, width: 0, height: 0 };
  if (addBtn) {
    const r = addBtn.getBoundingClientRect();
    anchorRel = { x: r.left, y: r.top, width: r.width, height: r.height };
  }
  // Where the header ENDS, in the same viewport coordinates as anchorRel. Main
  // caps the picker so its top edge lands here rather than sailing past the top
  // of the strip: the menu belongs to the strip, so it should look contained by
  // it. Measured rather than assumed a constant — the header is sized in clamp()
  // against --qm-vwb, so it grows and shrinks with the strip and any number
  // written down here would be right at exactly one size.
  let headerBottomRel = 0;
  try {
    const hdr = document.querySelector('.strip-header');
    if (hdr) headerBottomRel = hdr.getBoundingClientRect().bottom;
  } catch {}
  const apps = appContextApps.filter(a => pinnedAppIds.has(a.id));
  try {
    window.stripAPI.openContextPicker({ anchorRel, headerBottomRel, selectedApps: apps, selectedMeetings: pinnedMeetings });
    _nativePickerOpen = !_nativePickerOpen;
  } catch {
    // Fallback to the legacy DOM popover if the native window IPC is unavailable.
    if (appPickerOpen) { closeAppPicker(); return; }
    openAppPicker();
  }
}

// Apply a selection sent from the native picker window: rebuild pinned apps +
// meetings, refresh chips, and report to main so the pill/AI sees the context.
export function applyExternalSelection(payload) {
  const apps     = Array.isArray(payload?.apps) ? payload.apps : [];
  const meetings = Array.isArray(payload?.meetings) ? payload.meetings : [];
  pinnedAppIds = new Set(apps.map(a => a.id));
  const focused = appContextApps.filter(a => a.id === currentFocusedId);
  const merged = [...focused];
  const seen = new Set(merged.map(a => a.id));
  for (const a of apps) { if (a && a.id != null && !seen.has(a.id)) { merged.push(a); seen.add(a.id); } }
  appContextApps = merged;
  pinnedMeetings = meetings;
  updateChipsOnly();
  try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
}

export async function openAppPicker() {
  appPickerOpen = true;
  window._qm_appPickerOpen = true;
  document.getElementById('strip').classList.add('picker-open');
  // Pre-fetch meetings in background so they're ready instantly when user clicks Meeting Notes
  window.stripAPI.meetingGetList().then(d => { _meetingsCache = d?.meetings || []; }).catch(() => {});

  const popover = document.getElementById('appPickerInline');
  popover.className = 'ctx-popover';
  popover.innerHTML = '';
  popover.style.display = '';

  // Position above the + button
  const addBtn = document.querySelector('.app-add-btn');
  if (addBtn) {
    const rect = addBtn.getBoundingClientRect();
    popover.style.left = rect.left + 'px';
    popover.style.top = (rect.top - 400) + 'px';
  }

  const onOutside = (e) => {
    if (!popover.contains(e.target) && !e.target.closest('.app-add-btn')) {
      closeAppPicker();
      document.removeEventListener('mousedown', onOutside);
    }
  };
  setTimeout(() => document.addEventListener('mousedown', onOutside), 0);

  // Tabs
  const tabBar = document.createElement('div');
  tabBar.className = 'ctx-tabs';
  const tabGroup = document.createElement('div');
  tabGroup.className = 'ctx-tabs__group';
  const tabAll = document.createElement('button');
  tabAll.className = 'ctx-tab is-active';
  tabAll.textContent = 'All';
  const tabBrowser = document.createElement('button');
  tabBrowser.className = 'ctx-tab';
  tabBrowser.textContent = 'Browser Tabs';
  tabGroup.append(tabAll, tabBrowser);
  tabBar.appendChild(tabGroup);
  popover.appendChild(tabBar);

  // Scrollable list
  const itemsList = document.createElement('div');
  itemsList.className = 'ctx-list';
  popover.appendChild(itemsList);

  // Smooth dampened scroll
  let _scrollTarget = 0;
  let _scrolling = false;
  itemsList.addEventListener('wheel', (e) => {
    e.preventDefault();
    _scrollTarget = Math.max(0, Math.min(
      itemsList.scrollHeight - itemsList.clientHeight,
      (_scrolling ? _scrollTarget : itemsList.scrollTop) + e.deltaY * 0.35
    ));
    if (!_scrolling) {
      _scrolling = true;
      const step = () => {
        const diff = _scrollTarget - itemsList.scrollTop;
        if (Math.abs(diff) < 0.5) { itemsList.scrollTop = _scrollTarget; _scrolling = false; return; }
        itemsList.scrollTop += diff * 0.18;
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }
  }, { passive: false });

  // Clear All
  const clearRow = document.createElement('div');
  clearRow.className = 'ctx-clear';
  const clearBtn = document.createElement('button');
  clearBtn.textContent = 'Clear All';
  clearBtn.addEventListener('click', () => {
    pinnedAppIds.clear();
    currentFocusedId = null;
    updateChipsOnly();
    renderItems();
  });
  clearRow.appendChild(clearBtn);
  popover.appendChild(clearRow);

  // Actions
  const footer = document.createElement('div');
  footer.className = 'ctx-actions';

  const fileBtn = document.createElement('button');
  fileBtn.className = 'ctx-action';
  fileBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg> Upload File`;
  let _filePickerOpen = false;
  fileBtn.addEventListener('click', async () => {
    if (_filePickerOpen) return;
    _filePickerOpen = true;
    try {
      const filePath = await window.stripAPI.openFilePicker();
      if (filePath) await processDroppedOrPickedFile(filePath);
    } catch {} finally {
      _filePickerOpen = false;
    }
  });
  footer.appendChild(fileBtn);

  const meetingBtn = document.createElement('button');
  meetingBtn.className = 'ctx-action ctx-action--between';
  meetingBtn.dataset.qmFeature = 'meetings';   // not in a company's app (brand-preload.js)
  meetingBtn.innerHTML = `<span style="display:flex;align-items:center;gap:10px;"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3.5" y="5" width="9" height="10" rx="1.5"/><path d="M12.5 8L16.5 5.5V14.5L12.5 12"/></svg> Meeting Notes</span><svg class="ctx-action__chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>`;

  meetingBtn.addEventListener('click', async () => {
    // If already in meeting notes view, clicking again acts as Back
    const existingBack = popover.querySelector('#pickerBackBtn');
    if (existingBack) { existingBack.click(); return; }
    _inMeetingSubView = true;
    tabBar.style.display = 'none';

    const backHeader = document.createElement('div');
    backHeader.style.cssText = 'display:flex;align-items:center;padding:14px 16px 14px;flex-shrink:0;';
    backHeader.innerHTML = `
      <button id="pickerBackBtn" style="background:none;border:none;color:rgba(255,255,255,0.85);cursor:pointer;font-size:13px;font-weight:500;line-height:1;padding:0;display:flex;align-items:center;gap:7px;font-family:inherit;"><span style="display:flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;border:1.5px solid rgba(255,255,255,0.40);flex-shrink:0;"><svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="rgba(255,255,255,0.85)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="6,1.5 2.5,4.5 6,7.5"/></svg></span>Back</button>
      <span style="flex:1;text-align:right;font-size:13px;font-weight:700;color:rgba(255,255,255,0.9);">Meeting Notes</span>
    `;
    popover.insertBefore(backHeader, itemsList);
    backHeader.classList.add('picker-slide-in-right');

    // Slide items in from right on enter
    itemsList.classList.remove('picker-slide-in-right', 'picker-slide-in-left');
    itemsList.classList.add('picker-slide-in-right');

    document.getElementById('pickerBackBtn').addEventListener('click', () => {
      _inMeetingSubView = false;
      backHeader.remove();
      tabBar.style.display = '';
      renderItems();
      // Slide items back in from left on return
      itemsList.classList.remove('picker-slide-in-right', 'picker-slide-in-left');
      itemsList.classList.add('picker-slide-in-left');
    });

    let _meetingsFirstRender = true;
    function renderMeetingsList(meetings) {
      itemsList.innerHTML = '';
      // Only animate on first render — subsequent refreshes (cache update) don't re-slide
      if (_meetingsFirstRender) {
        _meetingsFirstRender = false;
        itemsList.classList.remove('picker-slide-in-right', 'picker-slide-in-left');
        itemsList.classList.add('picker-slide-in-right');
      }
      if (!meetings.length) {
        itemsList.innerHTML = '<div class="picker-loading">No meetings yet</div>';
        adjustHeight();
        return;
      }
      const sortedMeetings = [...meetings].sort((a, b) => {
        const ap = pinnedMeetings.some(x => x.id === a.id) ? 0 : 1;
        const bp = pinnedMeetings.some(x => x.id === b.id) ? 0 : 1;
        return ap - bp;
      });
      sortedMeetings.forEach(m => {
        const alreadyPinned = pinnedMeetings.some(x => x.id === m.id);
        const el = document.createElement('div');
        el.className = 'picker-item' + (alreadyPinned ? ' selected' : '');

        const textWrap = document.createElement('div');
        textWrap.style.cssText = 'flex:1;min-width:0;';
        const titleEl = document.createElement('div');
        titleEl.className = 'picker-item-name';
        titleEl.textContent = (m.app_context || 'Meeting') + (m.summary ? ' · ' + m.summary.slice(0, 40) + '…' : '');
        const dateEl = document.createElement('div');
        dateEl.style.cssText = 'font-size:11px;color:rgba(255,255,255,0.4);margin-top:1px;';
        const d = new Date(m.started_at);
        dateEl.textContent = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        textWrap.appendChild(titleEl);
        textWrap.appendChild(dateEl);
        el.appendChild(textWrap);

        const dot = document.createElement('span');
        dot.className = 'picker-item-dot' + (alreadyPinned ? ' selected' : '');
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
          updateChipsOnly();
          try { window.stripAPI.reportSelectedApps(getContextApps()); } catch {}
        });

        itemsList.appendChild(el);
      });
      adjustHeight();
    }

    // Show from cache instantly if available
    if (_meetingsCache) {
      renderMeetingsList(_meetingsCache);
    } else {
      itemsList.innerHTML = '<div class="picker-loading">Loading…</div>';
      adjustHeight();
    }

    // Always fetch fresh in background; re-render if data changed
    try {
      const fresh = await window.stripAPI.meetingGetList();
      const freshList = fresh?.meetings || [];
      const changed = JSON.stringify(freshList.map(m => m.id)) !== JSON.stringify((_meetingsCache || []).map(m => m.id));
      _meetingsCache = freshList;
      if (changed) renderMeetingsList(_meetingsCache);
    } catch {
      if (!_meetingsCache) itemsList.innerHTML = '<div class="picker-loading">Failed to load meetings</div>';
    }
  });
  footer.appendChild(meetingBtn);


  popover.appendChild(footer);
  adjustHeight();

  const PICKER_BROWSERS = new Set([
    'chrome', 'msedge', 'brave', 'opera', 'vivaldi', 'arc', 'chromium', 'firefox',
    'google chrome', 'safari', 'microsoft edge', 'brave browser',
  ]);

  let _inMeetingSubView = false;
  let _pickerLoadingDone = false;
  let currentTabId = 'all';
  let regularApps  = [];
  let browserTabs  = [];

  function _showSkeleton() {
    itemsList.innerHTML = '';
    const widths = ['55%', '72%', '48%', '63%', '40%'];
    widths.forEach(w => {
      const row = document.createElement('div');
      row.className = 'picker-skeleton-row';
      row.innerHTML = `<div class="picker-skeleton-icon"></div><div class="picker-skeleton-name" style="width:${w}"></div><div class="picker-skeleton-dot"></div>`;
      itemsList.appendChild(row);
    });
  }

  function renderItems() {
    itemsList.innerHTML = '';
    const raw = (currentTabId === 'all'
      ? [...regularApps, ...browserTabs]
      : browserTabs
    ).filter(a => a.id !== currentFocusedId);
    const items = [...raw].sort((a, b) => {
      const ap = pinnedAppIds.has(a.id) ? 0 : 1;
      const bp = pinnedAppIds.has(b.id) ? 0 : 1;
      return ap - bp;
    });

    if (items.length === 0) {
      if (!_pickerLoadingDone) { _showSkeleton(); return; }
      const msg = document.createElement('div');
      msg.className = 'picker-loading';
      msg.textContent = currentTabId === 'browser' ? 'No browser tabs found' : 'No apps open';
      itemsList.appendChild(msg);
      return;
    }

    items.forEach(item => {
      const isPinned  = pinnedAppIds.has(item.id);
      const isFocused = item.id === currentFocusedId;
      const el = document.createElement('div');
      el.className = 'ctx-item';

      // Favicon if resolved, else the owning browser's icon (browser tabs rarely
      // resolve a favicon on Windows), else the first-letter avatar.
      const iconSrc = item.iconDataUrl || item.favicon || item.browserIcon || null;
      if (iconSrc) {
        const iconWrap = document.createElement('div');
        iconWrap.className = 'ctx-item__icon';
        const img = document.createElement('img');
        img.src = iconSrc;
        img.onerror = () => {
          // Remote favicon failed → try the browser icon before the letter avatar.
          if (item.browserIcon && img.src !== item.browserIcon) { img.src = item.browserIcon; return; }
          iconWrap.classList.add('ctx-item__icon--letter'); iconWrap.textContent = (item.displayName || item.name || '?').charAt(0).toUpperCase(); img.remove();
        };
        iconWrap.appendChild(img);
        el.appendChild(iconWrap);
      } else {
        const ph = document.createElement('div');
        ph.className = 'ctx-item__icon ctx-item__icon--letter';
        ph.textContent = (item.displayName || item.name || '?').charAt(0).toUpperCase();
        el.appendChild(ph);
      }

      // Detect browser tabs suspended by Chrome's memory saver
      // ("<title> - Inactive tab - NNN MB freed up"): their content can't be read,
      // so badge them and strip the noisy suffix off the label.
      const _rawTitle = item.tabTitle || item.displayName || item.name || '';
      const _inactive = !!item.isBrowserTab && /\bInactive tab\b/i.test(_rawTitle);
      let _labelText = item.displayName || item.name || '';
      if (_inactive) {
        const _cleaned = _labelText.replace(/\s*[-–—]\s*Inactive tab\b.*$/i, '').trim();
        if (_cleaned) _labelText = _cleaned;
      }

      const label = document.createElement('span');
      label.className = 'ctx-item__label';
      label.textContent = _labelText;
      label.title = _labelText;
      el.appendChild(label);

      if (_inactive) {
        const badge = document.createElement('span');
        badge.className = 'ctx-item__badge';
        badge.textContent = 'Inactive';
        badge.title = 'Suspended by the browser — its content can’t be read until you open the tab';
        el.appendChild(badge);
      }

      const radio = document.createElement('div');
      radio.className = 'ctx-item__radio' + ((isPinned || isFocused) ? ' is-selected' : '');
      if (isPinned || isFocused) {
        radio.innerHTML = '<svg width="9" height="9" viewBox="0 0 14 14" fill="none"><path d="M2 7L5.5 10.5L12 4" stroke="white" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      }
      el.appendChild(radio);

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const _check = '<svg width="9" height="9" viewBox="0 0 14 14" fill="none"><path d="M2 7L5.5 10.5L12 4" stroke="white" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        if (pinnedAppIds.has(item.id)) {
          // Deselect (update this row in place — no re-sort).
          pinnedAppIds.delete(item.id);
          const idx = appContextApps.findIndex(x => x.id === item.id);
          if (idx !== -1) appContextApps.splice(idx, 1);
          radio.className = 'ctx-item__radio';
          radio.innerHTML = '';
        } else {
          // Multi-select up to 4 apps/tabs (keeps each window's context slice
          // meaningful and within the AI budget). At the cap, flash and ignore.
          if (pinnedAppIds.size >= 4) {
            el.classList.remove('ctx-item--cap'); void el.offsetWidth; el.classList.add('ctx-item--cap');
            return;
          }
          if (!item.displayName) item.displayName = item.name || item.title || '';
          appContextApps.unshift(item);
          pinnedAppIds.add(item.id);
          radio.className = 'ctx-item__radio is-selected';
          radio.innerHTML = _check;
        }
        updateChipsOnly();
      });

      itemsList.appendChild(el);
    });
  }

  tabAll.addEventListener('click', () => {
    if (currentTabId === 'all') return;
    currentTabId = 'all';
    tabAll.classList.add('is-active');
    tabBrowser.classList.remove('is-active');
    renderItems();
  });
  tabBrowser.addEventListener('click', () => {
    if (currentTabId === 'browser') return;
    currentTabId = 'browser';
    tabBrowser.classList.add('is-active');
    tabAll.classList.remove('is-active');
    renderItems();
  });

  // Listen for real-time app open/close events while picker is open
  let _appsChangedCleanup = null;
  function _onAppsChanged({ allApps }) {
    regularApps = (allApps || []).filter(
      a => !PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase())
    );
    if (!_inMeetingSubView) renderItems();
  }
  try { _appsChangedCleanup = window.stripAPI.onAllAppsChanged(_onAppsChanged); } catch {}

  // Show skeleton immediately while loading begins
  _showSkeleton();
  adjustHeight();

  // Clean up listener when picker closes
  const _origClose = closeAppPicker;

  try {
    // Phase 1: instant snapshot from the background all-apps watcher (no
    // AppleScript wait). Browser tabs arrive in Phase 2, per browser.
    try {
      const allApps = await window.stripAPI.getAllRunningApps();
      if (allApps && allApps.length > 0) {
        regularApps = allApps.filter(a => !PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase()));
      }
      if (regularApps.length > 0 || browserTabs.length > 0) {
        if (!_inMeetingSubView) renderItems();
        adjustHeight();
      }
    } catch {}

    // Phase 1b: also merge recentApps icons if watcher list lacks them
    try {
      const recentApps = await window.stripAPI.getRecentApps();
      if (recentApps && recentApps.length > 0) {
        const filtered = recentApps.filter(a => !PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase()));
        for (const r of filtered) {
          const existing = regularApps.find(a => a.id === r.id);
          if (existing) {
            if (!existing.iconDataUrl && r.iconDataUrl) existing.iconDataUrl = r.iconDataUrl;
          } else {
            regularApps.unshift(r);
          }
        }
        if (!_inMeetingSubView) renderItems();
        adjustHeight();
      }
    } catch {}

    // Phase 2: full open-apps list (AppleScript — catches anything watcher missed)
    const openApps = await window.stripAPI.getOpenApps();
    const browsers  = openApps.filter(a => PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase()));
    regularApps     = openApps.filter(a => !PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase()));

    if (!_inMeetingSubView) renderItems();
    adjustHeight();

    if (browsers.length > 0) {
      const settled = await Promise.allSettled(
        browsers.map(b =>
          window.stripAPI.getBrowserTabs(b.appName || b.name, b.hwnd, b.exePath)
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
                url: tab.url || null,   // real page URL — sent to the model instead of switching to read the tab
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

      const fulfilledTabs = settled
        .filter(r => r.status === 'fulfilled')
        .map((r, i) => ({ tabs: r.value, browser: browsers[i] }));

      browserTabs = fulfilledTabs.flatMap(r => r.tabs);

      // Browsers with 0 tabs (e.g. minimized Chrome — UIAutomation can't reach it)
      // should still appear in the "All" tab as an app entry so the user can open them.
      for (const { tabs, browser } of fulfilledTabs) {
        if (tabs.length === 0) regularApps.push(browser);
      }

      if (!_inMeetingSubView) renderItems();
      adjustHeight();
    }
    _pickerLoadingDone = true;
    if (!_inMeetingSubView) renderItems();
  } catch {
    _pickerLoadingDone = true;
    itemsList.innerHTML = '<div class="picker-loading">Failed to load apps</div>';
  }
}

function _createPickerActionBtn(iconSvg, label, hasArrow, isCapture) {
  const btn = document.createElement('button');
  btn.className = 'picker-action-btn' + (isCapture ? ' picker-action-capture' : '');
  const iconEl = document.createElement('span');
  iconEl.className = 'picker-action-icon';
  iconEl.innerHTML = iconSvg;
  btn.appendChild(iconEl);
  const labelEl = document.createElement('span');
  labelEl.className = 'picker-action-label';
  labelEl.textContent = label;
  btn.appendChild(labelEl);
  if (hasArrow) {
    const arrowEl = document.createElement('span');
    arrowEl.className = 'picker-action-arrow';
    arrowEl.textContent = '›';
    btn.appendChild(arrowEl);
  }
  return btn;
}

export function closeAppPicker() {
  document.getElementById('strip').classList.remove('picker-open');
  const p = document.getElementById('appPickerInline');
  if (p) p.classList.remove('open');
  appPickerOpen = false;
  window._qm_appPickerOpen = false;
  adjustHeight();
  setTimeout(() => {
    if (p && !appPickerOpen) { p.style.display = 'none'; p.innerHTML = ''; }
  }, 340);
}

// Scroll-edge fade mask for the chip strip
function _updateScrollMask(scroll) {
  const canLeft  = scroll.scrollLeft > 1;
  const canRight = scroll.scrollLeft < scroll.scrollWidth - scroll.clientWidth - 1;
  let mask = 'none';
  if (canLeft && canRight) {
    mask = 'linear-gradient(to right, transparent 0%, black 28px, black calc(100% - 28px), transparent 100%)';
  } else if (canLeft) {
    mask = 'linear-gradient(to right, transparent 0%, black 28px, black 100%)';
  } else if (canRight) {
    mask = 'linear-gradient(to right, black calc(100% - 28px), transparent 100%)';
  }
  scroll.style.webkitMaskImage = mask;
  scroll.style.maskImage = mask;
}

// Drag-to-scroll on the context bar
(function setupAppBarDrag() {
  const scroll = document.getElementById('appContextScroll');
  if (!scroll) return;
  let dragging = false, startX = 0, startScroll = 0, moved = false;
  scroll.addEventListener('scroll', () => _updateScrollMask(scroll));
  scroll.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    dragging   = true;
    moved      = false;
    startX     = e.clientX;
    startScroll = scroll.scrollLeft;
    scroll.style.cursor = 'grabbing';
    scroll.style.userSelect = 'none';
  });
  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 4) moved = true;
    if (moved) scroll.scrollLeft = startScroll - dx;
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    scroll.style.cursor = '';
    scroll.style.userSelect = '';
    if (moved) {
      scroll._suppressNextClick = true;
      setTimeout(() => { scroll._suppressNextClick = false; }, 0);
    }
  });
})();

try {
  let _appContextTimer = null;
  window.stripAPI.onAppContext(({ apps, currentFocusedExe: focused }) => {
    if (appPickerOpen) return;
    // Debounce rapid focus-change events (common on macOS when hovering the strip)
    // so we don't rebuild the chips DOM on every transient focus shift.
    clearTimeout(_appContextTimer);
    _appContextTimer = setTimeout(() => {
      const incoming = apps || [];
      const keepPinned = appContextApps.filter(a =>
        pinnedAppIds.has(a.id) && !incoming.find(x => x.id === a.id)
      );
      const newApps = [...incoming, ...keepPinned];
      currentFocusedExe = focused || null;
      const focusedApp = focused
        ? newApps.find(a => (a.hwnd && a.hwnd === focused) || a.exePath === focused || a.id === focused)
        : null;
      const newFocusedId = focusedApp?.id || null;
      // Skip DOM rebuild only when nothing visible changed (e.g. macOS transient
      // focus events on hover). Compare id AND displayName/icon — on macOS a browser
      // is one stable chip (mac:browser:<App>) whose id never changes when you switch
      // tabs, so comparing ids alone froze the Screen Context chip on the first page's
      // title/favicon. Including displayName + iconDataUrl makes tab switches and the
      // async favicon refresh actually re-render, matching the pill's behavior.
      const sameApps = appContextApps.length === newApps.length &&
        appContextApps.every((a, i) => {
          const b = newApps[i];
          return b && a.id === b.id && a.displayName === b.displayName && a.iconDataUrl === b.iconDataUrl;
        });
      if (newFocusedId === currentFocusedId && sameApps) return;
      // Screen Context stays dismissed until the USER re-enables it. Switching
      // apps/tabs updates the chip's icon but must NOT silently re-enable it
      // (was: `_focusDismissed = false` here — the auto-re-enable bug).
      currentFocusedId = newFocusedId;
      appContextApps = newApps;
      renderAppContext();
      // Where this reply's automatic paste would go, for the draft card's
      // "Pasted into Gmail" (ADR 0039). No card offers to paste into it.
      try { setDraftTarget(pasteTargetLabel(focusedApp)); } catch {}
    }, 80);
  });
} catch {}

export function getMessageChips() {
  const chips = [];
  const apps = getDisplayApps();
  apps.forEach(a => {
    if (a.isDisplay) {
      chips.push({ label: a.displayName || 'Display', emoji: '🖥️', tooltip: a.displayName || 'Display' });
      return;
    }
    const isFocused = a.id === currentFocusedId;
    if (isFocused && _focusDismissed) return;
    chips.push({
      label: isFocused ? 'Screen Context' : (a.displayName || a.name || ''),
      icon: a.iconDataUrl || null,
      tooltip: isFocused ? '' : (a.displayName || a.name || ''),
      isScreenContext: isFocused,
    });
  });
  if (_highlightedText) {
    chips.push({
      label: 'Highlighted Text',
      icon: 'assets/icons/li_notepad-text.svg',
      tooltip: _highlightedText.slice(0, 120),
    });
  }
  pinnedMeetings.forEach(m => {
    const mDate = new Date(m.started_at);
    const mLabel = (m.app_context || 'Meeting') + ' · ' + mDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    chips.push({ label: mLabel, icon: 'assets/icons/li_notepad-text.svg', tooltip: mLabel });
  });
  // One chip per attached document (documents and images can travel together).
  attachedFiles.forEach((f) => {
    chips.push({
      label: f.name.length > 18 ? f.name.slice(0, 17) + '\u2026' : f.name,
      emoji: f.type === 'image' ? '🖼️' : '📎',
      // Carry the image so the sent message can show a real, clickable thumbnail.
      imageData: f.type === 'image' && f.base64
        ? `data:${f.mimeType};base64,${f.base64}`
        : undefined,
      tooltip: f.name,
    });
  });
  // …and one chip per attached image.
  if (attachedImages && attachedImages.length) {
    attachedImages.forEach((im) => chips.push({
      label: im.name && im.name.length > 18 ? im.name.slice(0, 17) + '…' : (im.name || 'image'),
      emoji: '🖼️',
      imageData: im.base64 ? `data:${im.mimeType};base64,${im.base64}` : undefined,
      tooltip: im.name || 'image',
    }));
  }
  return chips;
}

// Expose for lazy calls
window._qm_getContextApps = getContextApps;
window._qm_getMessageChips = getMessageChips;
window._qm_updateChipsOnly = updateChipsOnly;
window._qm_appPickerOpen = appPickerOpen;
window._qm_getPinnedMeetings = () => pinnedMeetings;
window._qm_clearPinnedContext = clearPinnedContext;

// ── Meeting Capture ──────────────────────────────────────────────────────────

let _meetingRecording = false;
let _meetingTimerInt = null;
let _meetingStartTime = null;
// On-device (whisper) capture. Shared with the overlay so the two surfaces
// cannot drift apart again — see src/shared/pcmCapture.js.
const _pcm = createPcmCapture({
  sendMic:     (buf) => window.stripAPI.meetingSendMicChunk(buf),
  sendSystem:  (buf) => window.stripAPI.meetingSendSystemChunk(buf),
  isRecording: () => _meetingRecording,
  log:         (m) => { try { window.stripAPI.meetingRendererLog('error', m); } catch {} },
});

let _meetingSystemRec = null;  // MediaRecorder for system audio
let _meetingMicRec = null;     // MediaRecorder for mic
let _lastMeetingSummary = null;
let _meetingDoneTimeout = null;
let _remoteRecording = false; // overlay started the recording
let _handledFinishId = null;  // meeting id whose "done" we've already applied (dedup)

function _formatTimer(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

let _recCountdownTimers = [];
function _setMeetingHeaderState(state) {
  const wrap = document.querySelector('.meeting-pill-wrap');
  const dot  = document.getElementById('meetingHeaderBtn');
  const rec  = document.getElementById('meetingRecPill');
  const proc = document.getElementById('meetingProcPill');
  if (!dot) return;

  // No 'done' entry: the header's View Note button is gone (see mini-strip.html).
  // 'done' still arrives as a state — _applyMeetingDone sends it — and lands
  // here as "no element matches", which collapses the wrapper back toward idle.
  const map = { idle: dot, recording: rec, processing: proc };
  for (const [s, el] of Object.entries(map)) {
    if (!el) continue;
    el.classList.toggle('meeting-active', s === state);
  }
  // Expand wrapper for active (non-idle) states, collapse back to dot for idle
  if (wrap) wrap.classList.toggle('meeting-expanded', state !== 'idle');
}

// Apply the "meeting finished" outcome to the strip header. Idempotent + deduped
// by meeting id so it can be driven by the local stop, the auto-stop handler, or
// the shared meeting:finished broadcast without double-saving memories.
// saveMemories: only the surface/path that owns persistence passes true.
function _applyMeetingDone(result, { saveMemories } = {}) {
  if (result && result.success && result.summary) {
    const id = result.summary.id;
    if (id && _handledFinishId === id) return; // already applied this meeting
    if (id) _handledFinishId = id;
    _lastMeetingSummary = {
      ...result.summary,
      started_at:       result.summary.started_at      || result.startedAt,
      duration_seconds: result.summary.duration_seconds ?? result.durationSeconds,
      app_context:      result.summary.app_context     || result.appContext,
    };
    // Straight back to idle. This used to sit on 'done' for ten seconds showing
    // a View Note button; the finish notification in the shade owns that now, and
    // it knows when it has been dismissed — a header button on a fixed timer did
    // not, so it could linger over a note the user had already opened and closed.
    _setMeetingHeaderState('idle');
    if (_meetingDoneTimeout) { clearTimeout(_meetingDoneTimeout); _meetingDoneTimeout = null; }
    if (saveMemories && id) {
      window.stripAPI.meetingKeepMemories(id).catch(() => {});
    }
  } else {
    setTimeout(() => _hideMeetingIndicator(), 3000);
  }
}

function _showMeetingIndicator(immediate = false) {
  // Cancel any in-progress countdown
  _recCountdownTimers.forEach(clearTimeout);
  _recCountdownTimers = [];

  // Clean up any leftover label
  const rec = document.getElementById('meetingRecPill');
  if (rec) { const old = rec.querySelector('.meeting-rec-label'); if (old) old.remove(); }

  // Re-sync path (strip rebuilt mid-recording, e.g. a settings change): the
  // meeting is already in progress, so skip the "starting" animation and show
  // the red recording state directly.
  if (immediate) {
    const w = document.querySelector('.meeting-pill-wrap');
    if (w) { w.classList.remove('meeting-starting'); w.classList.add('meeting-expanded'); }
    _setMeetingHeaderState('recording');
    return;
  }

  // Phase 1: Keep the idle button visible with "Recording Meeting…" text (dark/gray style).
  // Use the existing meeting-starting class to expand and show the text.
  const idleBtn  = document.getElementById('meetingHeaderBtn');
  const idleText = idleBtn?.querySelector('.meeting-idle-text');
  if (idleText) idleText.textContent = 'Recording Meeting';

  const wrap = document.querySelector('.meeting-pill-wrap');
  if (wrap) {
    wrap.classList.add('meeting-starting');
    wrap.classList.add('meeting-expanded');
  }

  // Phase 2: After 1500ms — remove starting class, switch to red recording state
  _recCountdownTimers.push(setTimeout(() => {
    if (wrap) wrap.classList.remove('meeting-starting');
    _setMeetingHeaderState('recording');
  }, 1500));
}

function _hideMeetingIndicator() {
  // Cancel any in-progress countdown
  _recCountdownTimers.forEach(clearTimeout);
  _recCountdownTimers = [];
  // Restore idle button text + clean up classes
  const idleBtn  = document.getElementById('meetingHeaderBtn');
  const idleText = idleBtn?.querySelector('.meeting-idle-text');
  if (idleText) idleText.textContent = 'Record Meeting';
  const wrap = document.querySelector('.meeting-pill-wrap');
  if (wrap) wrap.classList.remove('meeting-starting');
  const rec = document.getElementById('meetingRecPill');
  if (rec) {
    const lbl = rec.querySelector('.meeting-rec-label');
    if (lbl) lbl.remove();
    const timerEl = document.getElementById('meetingHdrTimer');
    if (timerEl) timerEl.style.display = '';
    const stopBtn = document.getElementById('meetingHdrStop');
    if (stopBtn) stopBtn.style.display = '';
  }
  _setMeetingHeaderState('idle');
}

function _startMeetingTimer(elapsedMs = 0) {
  _meetingStartTime = Date.now() - elapsedMs;
  _meetingTimerInt = setInterval(() => {
    const el = document.getElementById('meetingHdrTimer');
    if (el) el.textContent = _formatTimer(Date.now() - _meetingStartTime);
  }, 1000);
}

function _stopMeetingTimer() {
  if (_meetingTimerInt) { clearInterval(_meetingTimerInt); _meetingTimerInt = null; }
}

// Broadcast-driven start phases (kept in sync across all surfaces):
//  starting  → show the "Recording Meeting" label (while connecting)
//  recording → switch to the red timer
function _showMeetingStarting() {
  _recCountdownTimers.forEach(clearTimeout); _recCountdownTimers = [];
  const idleText = document.getElementById('meetingHeaderBtn')?.querySelector('.meeting-idle-text');
  if (idleText) idleText.textContent = 'Recording Meeting';
  const wrap = document.querySelector('.meeting-pill-wrap');
  if (wrap) { wrap.classList.add('meeting-starting'); wrap.classList.add('meeting-expanded'); }
}
function _showMeetingRecording() {
  _recCountdownTimers.forEach(clearTimeout); _recCountdownTimers = [];
  const wrap = document.querySelector('.meeting-pill-wrap');
  if (wrap) { wrap.classList.remove('meeting-starting'); wrap.classList.add('meeting-expanded'); }
  _setMeetingHeaderState('recording');
  if (!_meetingTimerInt) _startMeetingTimer();
}

// function _showMeetingDisclosureModal() {
//   return new Promise(resolve => {
//     // Remove existing modal if any
//     const existing = document.getElementById('meetingDisclosureModal');
//     if (existing) existing.remove();

//     const overlay = document.createElement('div');
//     overlay.id = 'meetingDisclosureModal';
//     overlay.style.cssText = `
//       position:fixed; inset:0; z-index:10000;
//       background:rgba(0,0,0,0.6); backdrop-filter:blur(4px);
//       display:flex; align-items:center; justify-content:center;
//       animation: mdFadeIn 0.2s ease;
//     `;

    // const modal = document.createElement('div');
    // modal.style.cssText = `
    //   background:#1a1a1e; border:1px solid rgba(255,255,255,0.1);
    //   border-radius:14px; padding:24px 28px; max-width:380px; width:90%;
    //   box-shadow:0 20px 60px rgba(0,0,0,0.5);
    //   font-family:'DM Sans',system-ui,sans-serif; color:#e4e4e7;
    // `;
    // modal.innerHTML = `
    //   <div style="font-size:15px;font-weight:600;margin-bottom:12px;">QuickMind will record this meeting</div>
    //   <div style="font-size:13px;line-height:1.5;color:#a1a1aa;margin-bottom:16px;">
    //     This will capture system audio (other participants' voices) and your microphone for transcription and notes.
    //   </div>
    //   <div style="font-size:12px;line-height:1.5;color:#fbbf24;background:rgba(251,191,36,0.08);border:1px solid rgba(251,191,36,0.15);border-radius:8px;padding:10px 12px;margin-bottom:20px;">
    //     ⚠️ Recording laws vary by jurisdiction. Inform other participants before recording if required by law in your area (e.g. California, Illinois, EU member states require all-party consent).
    //   </div>
    //   <div style="font-size:12px;color:#71717a;margin-bottom:20px;">
    //     By continuing, you confirm you have authority to record this meeting.
    //   </div>
    //   <div style="display:flex;gap:10px;justify-content:flex-end;">
    //     <button id="mdCancel" style="padding:8px 16px;border-radius:8px;border:1px solid rgba(255,255,255,0.1);background:transparent;color:#a1a1aa;font-size:13px;cursor:pointer;font-family:inherit;">Cancel</button>
    //     <button id="mdAccept" style="padding:8px 16px;border-radius:8px;border:none;background:#ef4444;color:#fff;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;">I understand — Start recording</button>
    //   </div>
    // `;
    // overlay.appendChild(modal);

//     // Add animation
//     if (!document.getElementById('mdFadeStyle')) {
//       const style = document.createElement('style');
//       style.id = 'mdFadeStyle';
//       style.textContent = '@keyframes mdFadeIn{from{opacity:0}to{opacity:1}}';
//       document.head.appendChild(style);
//     }

//     document.body.appendChild(overlay);

//     const cleanup = (result) => {
//       overlay.remove();
//       resolve(result);
//     };

//     document.getElementById('mdCancel').addEventListener('click', () => cleanup(false));
//     document.getElementById('mdAccept').addEventListener('click', () => cleanup(true));
//     overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(false); });
//   });
// }

async function _startMeetingCapture() {
  if (_meetingRecording) return;

  // We own this recording (hold the MediaRecorders). The "Recording Meeting" →
  // timer UI is driven by the starting/recording broadcasts so every surface
  // shows it in sync — we don't drive it locally here.
  _meetingRecording = true;

  // Yield to let any pending UI render before heavy async work
  await new Promise(r => setTimeout(r, 50));

  // Check platform support
  try {
    const support = await window.stripAPI.meetingCheckSupport();
    if (!support.supported) {
      await qmAlert({ title: 'Meeting capture isn\u2019t supported', body: support.reason });
      _meetingRecording = false;
      _stopMeetingTimer();
      _hideMeetingIndicator();
      return;
    }
  } catch {
    _meetingRecording = false;
    _stopMeetingTimer();
    _hideMeetingIndicator();
    return;
  }

  // Get system audio source
  let systemSourceId = null;
  try {
    const source = await window.stripAPI.meetingGetSystemSource();
    if (source) systemSourceId = source.sourceId;
  } catch {}

  // Start the backend recorder (Deepgram streams)
  let captureMode = 'webm';
  try {
    const result = await window.stripAPI.meetingStart();
    if (!result.success) {
      await qmAlert({ title: 'Couldn\u2019t start meeting capture', body: result.reason || 'Unknown error' });
      _meetingRecording = false;
      _stopMeetingTimer();
      _hideMeetingIndicator();
      return;
    }
    captureMode = result.captureMode || 'webm';
  } catch (e) {
    await qmAlert({ title: 'Couldn\u2019t start meeting capture', body: e.message });
    _meetingRecording = false;
    _stopMeetingTimer();
    _hideMeetingIndicator();
    return;
  }

  // ── HONOUR captureMode BEFORE BUILDING ANY RECORDER ────────────────────────
  //
  // This block used to go straight to webm MediaRecorders, whatever main had
  // decided. With on-device transcription selected, main answers
  // `captureMode: 'pcm'` and spawns a whisper helper that reads raw 16 kHz
  // s16le PCM from stdin — so it received opus-in-webm and read compressed
  // bytes as samples. The symptom is not an error: VAD reports
  // `peak=1.000 rms=0.58 speech=false`, the meeting ends `0 segments`, and the
  // only clue is main saying `capture=pcm` one line above the renderer saying
  // `mimeType=audio/webm`. The overlay had honoured this for a while; the strip
  // never has, and the gap was a documented known defect
  // (meeting-capture-fallback.test.js) rather than a fixed one.
  //
  // 'none' is the mac-native path: the Swift helper opens the mic ITSELF, so
  // the renderer opening it too is device contention, not a second source.
  if (captureMode === 'none') return;
  if (captureMode === 'pcm') {
    await _pcm.start({ acquireMic, systemSourceId, platform: window.stripAPI.platform });
    return;
  }

  // Start system audio capture via desktopCapturer constraints
  if (systemSourceId) {
    try {
      // Electron requires video constraint with chromeMediaSource: 'desktop'
      // even when we only want audio. We request a tiny video and discard the track.
      const sysStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: systemSourceId,
          },
        },
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: systemSourceId,
            maxWidth: 1,
            maxHeight: 1,
            maxFrameRate: 1,
          },
        },
      });
      // Discard video track — we only need audio
      sysStream.getVideoTracks().forEach(t => t.stop());
      // DIAGNOSTIC: log if the system-audio track gets muted/ended (e.g. another
      // app grabbing the source) — to catch the meeting "pausing" mid-recording.
      sysStream.getAudioTracks().forEach(tr => {
        tr.onmute   = () => { try { window.stripAPI.meetingRendererLog('warn', `SYSTEM track MUTED (ready=${tr.readyState})`); } catch {} };
        tr.onunmute = () => { try { window.stripAPI.meetingRendererLog('log',  'SYSTEM track UNMUTED'); } catch {} };
        tr.onended  = () => { try { window.stripAPI.meetingRendererLog('warn', 'SYSTEM track ENDED'); } catch {} };
      });
      _meetingSystemRec = new MediaRecorder(sysStream, {
        mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
        audioBitsPerSecond: 64000,
      });
      _meetingSystemRec.ondataavailable = e => {
        if (e.data?.size > 0) {
          e.data.arrayBuffer().then(ab => {
            try { window.stripAPI.meetingSendSystemChunk(ab); } catch {}
          });
        }
      };
      _meetingSystemRec.start(200); // 200ms chunks
      console.log('[meeting] System audio recording started');
    } catch (e) {
      console.error('[meeting] System audio capture failed:', e.message);
    }
  }

  // Start mic capture
  try {
    const micStream = await acquireMic({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }, { meeting: true });
    // DIAGNOSTIC: log if the mic track gets muted/ended mid-recording (e.g. the OS
    // or another capture stealing the device) — to catch the meeting "pausing".
    micStream.getAudioTracks().forEach(tr => {
      tr.onmute   = () => { try { window.stripAPI.meetingRendererLog('warn', `MIC track MUTED (ready=${tr.readyState})`); } catch {} };
      tr.onunmute = () => { try { window.stripAPI.meetingRendererLog('log',  'MIC track UNMUTED'); } catch {} };
      tr.onended  = () => { try { window.stripAPI.meetingRendererLog('warn', 'MIC track ENDED'); } catch {} };
    });
    _meetingMicRec = new MediaRecorder(micStream, {
      mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
      audioBitsPerSecond: 64000,
    });
    _meetingMicRec.ondataavailable = e => {
      if (e.data?.size > 0) {
        e.data.arrayBuffer().then(ab => {
          try { window.stripAPI.meetingSendMicChunk(ab); } catch {}
        });
      }
    };
    _meetingMicRec.start(200);
    try { window.stripAPI.meetingRendererLog('log', `Mic recording started (mimeType=${_meetingMicRec.mimeType})`); } catch {}
    console.log('[meeting] Mic recording started');
  } catch (e) {
    try { window.stripAPI.meetingRendererLog('error', `Mic capture FAILED: ${e.name}: ${e.message}`); } catch {}
    console.error('[meeting] Mic capture failed:', e.message);
    qmAlert({ title: 'Mic capture failed', body: 'We lost access to the microphone mid-session. Check your input device and permissions. (' + e.message + ')', tone: 'red' });
  }

  // macOS system audio: use getDisplayMedia (ScreenCaptureKit, macOS 13+) AFTER mic is
  // established. The main process setDisplayMediaRequestHandler intercepts this call and
  // provides a screen source with audio:'loopback' — no OS picker shown.
  // PLATFORM COMES FROM THE USER AGENT, not `process`. This renderer runs with
  // contextIsolation:true / nodeIntegration:false, so `process` is undefined and
  // `process.platform` threw a ReferenceError right here — which killed macOS
  // system-audio capture entirely (the mic kept recording, so a meeting looked
  // like it was working while only one side of the conversation was captured),
  // and the throw escaped this async function since it sits outside the
  // mic try/catch above. Same detection strip-init.js already uses for its
  // data-platform attribute, so there is one way to answer this in the renderer.
  const _isDarwin = /Macintosh|Mac OS/.test(navigator.userAgent);
  if (_isDarwin && !_meetingSystemRec) {
    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: 1, height: 1, frameRate: 1 },
        audio: true,
      });
      // Guard: recording may have been stopped while awaiting getDisplayMedia
      if (!_meetingRecording) {
        displayStream.getTracks().forEach(t => t.stop());
        return;
      }
      // Stop video track immediately — only audio is needed
      displayStream.getVideoTracks().forEach(t => t.stop());
      const audioTracks = displayStream.getAudioTracks();
      if (audioTracks.length > 0 && audioTracks[0].readyState === 'live') {
        _meetingSystemRec = new MediaRecorder(displayStream, {
          mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
          audioBitsPerSecond: 64000,
        });
        _meetingSystemRec.ondataavailable = e => {
          if (e.data?.size > 0) {
            e.data.arrayBuffer().then(ab => {
              try { window.stripAPI.meetingSendSystemChunk(ab); } catch {}
            });
          }
        };
        _meetingSystemRec.start(200);
        try { window.stripAPI.meetingRendererLog('log', 'System audio (loopback) recording started via getDisplayMedia'); } catch {}
        console.log('[meeting] System audio (loopback) recording started via getDisplayMedia');
      } else {
        try { window.stripAPI.meetingRendererLog('warn', 'System audio via getDisplayMedia: no live audio tracks returned'); } catch {}
      }
    } catch (e) {
      // Not a hard failure — recording continues with mic only
      try { window.stripAPI.meetingRendererLog('warn', `System audio via getDisplayMedia not available: ${e.name}: ${e.message}`); } catch {}
      console.warn('[meeting] System audio via getDisplayMedia not available:', e.message);
    }
  }

  const label = document.getElementById('meetingRecLabel');
  const appName = await window.stripAPI.meetingDetectApp();
  if (label && appName) label.textContent = `Recording ${appName}`;
}

async function _stopMeetingCapture() {
  if (!_meetingRecording) return;
  const owner = !_remoteRecording; // we hold the MediaRecorders
  _meetingRecording = false;
  _remoteRecording = false;
  _stopMeetingTimer();

  // Flush + stop our own MediaRecorders (only if WE own them) before Deepgram
  // closes. MediaRecorder.stop() is async: the last chunk fires on the next
  // event-loop tick, so wait for it or the final chunk is dropped.
  if (owner) {
    await new Promise(resolve => {
      let pending = 0;
      function stopRec(rec) {
        if (!rec || rec.state === 'inactive') return;
        pending++;
        rec.addEventListener('stop', () => { pending--; if (pending === 0) resolve(); }, { once: true });
        rec.stop();
      }
      stopRec(_meetingSystemRec);
      stopRec(_meetingMicRec);
      if (pending === 0) resolve(); // nothing was active
    });
    if (_meetingSystemRec) { _meetingSystemRec.stream?.getTracks().forEach(t => t.stop()); _meetingSystemRec = null; }
    if (_meetingMicRec)    { _meetingMicRec.stream?.getTracks().forEach(t => t.stop());    _meetingMicRec = null; }
    // …and the PCM graph, which holds its own streams and AudioContexts and is
    // reached by neither handle above. Left running it keeps the microphone
    // open after the meeting ends. No-op when the capture was webm.
    _pcm.stop();
  }

  // Ask main to stop. We do NOT drive the UI here — the processing → View Note
  // states are driven by the meeting:recording-changed / meeting:finished
  // broadcasts, identically on every surface, so they always mirror.
  try { await window.stripAPI.meetingStop(); }
  catch (e) { console.error('[meeting] Stop error:', e.message); }
}

// Meeting state is driven ENTIRELY by main-process broadcasts so every surface
// (strip, overlay, pill) mirrors exactly — no matter where Stop was clicked.
function _stripAbortLocalRecorders() {
  if (_meetingSystemRec && _meetingSystemRec.state !== 'inactive') { _meetingSystemRec.stop(); _meetingSystemRec.stream?.getTracks().forEach(t => t.stop()); _meetingSystemRec = null; }
  if (_meetingMicRec    && _meetingMicRec.state    !== 'inactive') { _meetingMicRec.stop();    _meetingMicRec.stream?.getTracks().forEach(t => t.stop());    _meetingMicRec = null; }
}
try {
  window.stripAPI.onMeetingRecordingChanged((data) => {
    if (data.starting) {
      // Connecting → show "Recording Meeting" (bystanders mark the session active).
      if (!_meetingRecording && !_remoteRecording) _remoteRecording = true;
      _showMeetingStarting();
    } else if (data.recording) {
      // Connected → switch to the timer.
      if (!_meetingRecording && !_remoteRecording) _remoteRecording = true;
      _showMeetingRecording();
    } else if (data.processing) {
      // Stopped anywhere → summarizing. Show "Processing…".
      _remoteRecording = false;
      _meetingRecording = false;
      _stopMeetingTimer();
      _stripAbortLocalRecorders();
      _setMeetingHeaderState('processing');
    } else {
      // recording:false with no processing → aborted (logout/error)
      _remoteRecording = false;
      _meetingRecording = false;
      _stopMeetingTimer();
      _stripAbortLocalRecorders();
      _hideMeetingIndicator();
    }
  });
} catch {}

// ── THE MEETING IS RECORDING ONE SIDE ────────────────────────────────────────
//
// Screen & System Audio Recording is not granted (or the capture failed), so
// the other participants are absent. The strip has no live page for a banner,
// so it only speaks when it is the window that pressed Record (`owner`) AND
// main has not already put System Settings + the drag-to-grant bar up
// (`coached`) — one dialog, whose action brings the pane and the bar back.
try {
  window.stripAPI.onMeetingDegraded?.((data = {}) => {
    // The mic is sending silence (lib/micSilence.js) — see the overlay twin.
    if (data.reason === 'no-mic-audio') {
      if (!data.owner) return;
      qmConfirm({
        title: 'QuickMind can’t hear your microphone',
        body: 'QuickMind is hearing the other people in the call but nothing from your microphone, so your side isn’t being recorded. Check System Settings → Sound → Input: pick the mic you’re talking into and make sure its level moves when you speak. The meeting keeps recording either way.',
        confirmText: 'OK',
        cancelText: 'Dismiss',
      }).catch(() => {});
      return;
    }
    if (data.reason !== 'no-system-audio') return;
    if (!data.owner || data.coached) return;
    qmConfirm({
      title: 'Only your side is being recorded',
      body: 'QuickMind can hear you, but not the other participants: Screen & System Audio Recording isn’t turned on for QuickMind. The meeting keeps recording either way — turn it on, then restart QuickMind, and the next meeting captures both sides.',
      confirmText: 'Open System Settings',
      cancelText: 'Keep going',
    }).then((yes) => { if (yes) { try { window.stripAPI.requestScreenRecordingPermission(); } catch {} } }).catch(() => {});
  });
} catch {}

// ── THE ENGINE CAN CHANGE AFTER THE MEETING HAS STARTED ──────────────────────
//
// A meeting started from the strip recorded silence, every time, while the same
// meeting started from the main window transcribed fine.
//
// On macOS 26 main answers meeting:start with `captureMode: 'none'` — the native
// SpeechAnalyzer helper opens the microphone itself, so the renderer must NOT,
// and _startMeetingCapture correctly returns without building anything. If that
// engine then falls back to whisper mid-recording, capture becomes 'pcm' and
// somebody has to start feeding raw samples. Main asks the window that called
// meeting:start — POINT-TO-POINT, because telling both surfaces would put two
// renderers on one microphone (ipc/meeting.js _sendCaptureMode).
//
// The overlay has listened for that since the fallback existed. The strip never
// has, so when the strip was the capture owner the message arrived nowhere: the
// whisper children spawned, reported `status=listening`, and were fed nothing
// for the rest of the meeting. No error surfaces — the watchdog logs a stall
// once and the meeting saves with an empty transcript, which is exactly what it
// looks like from the outside: a record button that does nothing.
try {
  window.stripAPI.onMeetingCaptureMode?.(async ({ captureMode } = {}) => {
    if (captureMode !== 'pcm') return;
    if (_pcm.active()) return;      // already streaming — nothing to do
    if (!_meetingRecording) return; // not our recording to feed
    try { window.stripAPI.meetingRendererLog('error', '[strip] engine changed mid-recording — starting PCM capture'); } catch {}
    // Re-ask for the source rather than reusing the one from start(): on macOS it
    // is null either way, and on Windows the display can have changed since.
    let systemSourceId = null;
    try {
      const src = await window.stripAPI.meetingGetSystemSource();
      if (src) systemSourceId = src.sourceId;
    } catch {}
    await _pcm.start({ acquireMic, systemSourceId, platform: window.stripAPI.platform });
  });
} catch {}

// Main saw nothing but zeros from the call's audio while the mic was live: the
// system-audio track died without ending. Re-acquire it (shared/pcmCapture.js).
try {
  window.stripAPI.onMeetingRestartSystemAudio?.(({ why } = {}) => {
    if (!_meetingRecording || !_pcm.active()) return;
    _pcm.restartSystem(why || 'main');
  });
} catch {}

// Meeting finished (summarized) anywhere → show "View Note" everywhere.
// Dedup-guarded inside _applyMeetingDone so it saves memories exactly once.
try {
  window.stripAPI.onMeetingFinished((data) => {
    _remoteRecording = false;
    _meetingRecording = false;
    _applyMeetingDone(data, { saveMemories: true });
  });
} catch {}

// On (re)load, restore the recording indicator if a meeting is already in
// progress in the main process. This covers the case where the strip window was
// destroyed and rebuilt mid-recording (e.g. a settings change) — without this
// it would come back showing "idle" while the recorder kept running.
try {
  window.stripAPI.meetingIsRecording().then(async (recording) => {
    if (!recording || _meetingRecording || _remoteRecording) return;
    let elapsedMs = 0;
    try { const stats = await window.stripAPI.meetingStats(); elapsedMs = stats?.durationMs || 0; } catch {}
    _remoteRecording = true;
    _meetingRecording = true;
    _showMeetingIndicator(true);
    _startMeetingTimer(elapsedMs);
  }).catch(() => {});
} catch {}

// ── Meeting Notes Inline View ─────────────────────────────────────────────────

function _mnEsc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function _meetingShortTitle(meeting) {
  const sumText = typeof meeting.summary === 'string' ? meeting.summary.trim() : '';
  if (!sumText) return meeting.app_context || 'Meeting';
  const firstSentence = sumText.split(/[.!?]/)[0].trim();
  const words = firstSentence.split(/\s+/);
  const title = words.slice(0, 8).join(' ');
  return title.length > 65 ? title.slice(0, 62) + '…' : title;
}

function _buildMeetingNotesHTML(meeting) {
  const { summary, key_decisions, action_items, topics_discussed, notable_quotes } = meeting;
  const date = new Date(meeting.started_at);
  const isValid = !isNaN(date.getTime());
  const dateStr = isValid
    ? date.toLocaleDateString(undefined, { month: 'long', day: 'numeric' }) +
      ' at ' + date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : '';
  const durSec = meeting.duration_seconds || 0;
  const durMin = Math.round(durSec / 60);
  const durStr = durSec > 0 ? (durMin >= 1 ? `${durMin} min` : '< 1 min') : '';
  const metaParts = [durStr, dateStr].filter(Boolean).join(' · ');

  let html = `<div class="mn-title">${_mnEsc(_meetingShortTitle(meeting))}</div>`;
  if (metaParts) html += `<div class="mn-meta">${_mnEsc(metaParts)}</div>`;

  if (summary) {
    html += `<div class="mn-section-title">Summary</div><div class="mn-text">${_mnEsc(summary)}</div>`;
  }
  if (key_decisions?.length) {
    html += `<div class="mn-section-title">Key Decisions</div><ul class="mn-list">${key_decisions.map(d => `<li>${_mnEsc(d)}</li>`).join('')}</ul>`;
  }
  if (action_items?.length) {
    html += `<div class="mn-section-title">Action Items</div><ul class="mn-list">${action_items.map(a => `<li>${_mnEsc(a.task || a)}</li>`).join('')}</ul>`;
  }
  if (topics_discussed?.length) {
    html += `<div class="mn-section-title">Topics</div><div class="mn-tags">${topics_discussed.map(t => `<span class="mn-tag">${_mnEsc(t)}</span>`).join('')}</div>`;
  }
  if (notable_quotes?.length) {
    html += `<div class="mn-section-title">Notable Quotes</div>`;
    for (const q of notable_quotes) {
      html += `<div class="mn-quote">"${_mnEsc(q.quote || q)}"`;
      if (q.speaker) html += `<br><span class="mn-quote-speaker">— ${_mnEsc(q.speaker)}</span>`;
      html += `</div>`;
    }
  }
  return html || '<div class="mn-text" style="opacity:0.5">No summary available.</div>';
}

let _currentViewingMeeting = null;

export function closeMeetingNotesView() {
  _currentViewingMeeting = null;
  const view = document.getElementById('meetingNotesView');
  if (!view || !view.classList.contains('show')) return;
  // Animate out with swipe-up (same feel as new-chat), then reset off-screen
  // without triggering the default slide-right CSS transition.
  view.classList.add('mn-exiting');
  setTimeout(() => {
    view.style.transition = 'none';
    view.classList.remove('show', 'mn-exiting');
    requestAnimationFrame(() => requestAnimationFrame(() => { view.style.transition = ''; }));
  }, 210);
}

function openMeetingInViewer(meeting) {
  if (!meeting) return;
  const view = document.getElementById('meetingNotesView');
  const thread = document.getElementById('convThread');
  if (!view) return;

  _currentViewingMeeting = meeting;

  // Add meeting to pinned context so a chip appears in the bar showing "this meeting is active context"
  if (!pinnedMeetings.some(m => m.id === meeting.id)) {
    pinnedMeetings.push(meeting);
    updateChipsOnly();
  }

  view.innerHTML = _buildMeetingNotesHTML(meeting);
  view.classList.add('show');
  // No need to hide convThread — meeting notes is position:absolute overlay,
  // slides in via CSS transition just like .settings-panel.

  _closeAllPanels();
  clearFadeTimer();
  if (typeof window._qm_setState === 'function') window._qm_setState('done');
  applyStripMode();
  adjustHeight();
}

// Expose for run-command.js (avoids circular import)
window._qm_closeMeetingNotesView = closeMeetingNotesView;
window._qm_getViewingMeeting = () => _currentViewingMeeting;

async function _showMeetingNotesList() {
  // Remove existing panel
  const existing = document.getElementById('meetingSummaryPanel');
  if (existing) existing.remove();

  const panel = document.createElement('div');
  panel.id = 'meetingSummaryPanel';
  panel.style.cssText = `
    position:absolute; inset:0; z-index:9000;
    background:#1a1a1e; overflow-y:auto;
    font-family:'DM Sans',system-ui,sans-serif; color:#e4e4e7;
    padding:16px 20px;
  `;

  panel.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;">
      <div style="font-size:15px;font-weight:600;">Meeting Notes</div>
      <button id="mnDismiss" style="background:none;border:none;color:#71717a;cursor:pointer;font-size:18px;">✕</button>
    </div>
    <div id="mnLoading" style="font-size:13px;color:#71717a;">Loading meetings...</div>
    <div id="mnList"></div>
  `;
  document.getElementById('strip').appendChild(panel);
  document.getElementById('mnDismiss').addEventListener('click', () => panel.remove());

  // Fetch meetings
  try {
    const data = await window.stripAPI.meetingGetList();
    const meetings = data?.meetings || [];
    const loadingEl = document.getElementById('mnLoading');
    const listEl = document.getElementById('mnList');
    if (loadingEl) loadingEl.style.display = 'none';

    if (!meetings.length) {
      listEl.innerHTML = '<div style="font-size:13px;color:#52525b;text-align:center;padding:40px 0;">No meetings recorded yet</div>';
      return;
    }

    let html = '';
    for (const m of meetings) {
      const date = new Date(m.started_at);
      const dateStr = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      const timeStr = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      const durMin = Math.round((m.duration_seconds || 0) / 60);
      const app = m.app_context || 'Meeting';
      const summary = m.summary || 'No summary available';
      const actionCount = (m.action_items || []).length;
      const decisionCount = (m.key_decisions || []).length;

      html += `
        <div class="mn-card" data-id="${m.id}" style="
          padding:14px 16px; margin-bottom:10px;
          background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06);
          border-radius:10px; cursor:pointer;
          transition:border-color 0.15s;
        " onmouseenter="this.style.borderColor='rgba(255,255,255,0.15)'" onmouseleave="this.style.borderColor='rgba(255,255,255,0.06)'">
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
            <span style="font-size:12px;font-weight:600;color:#a1a1aa;">${_esc(app)}</span>
            <span style="font-size:11px;color:#52525b;">·</span>
            <span style="font-size:11px;color:#71717a;">${dateStr} at ${timeStr}</span>
            <span style="font-size:11px;color:#52525b;">·</span>
            <span style="font-size:11px;color:#71717a;">${durMin} min</span>
          </div>
          <div style="font-size:13px;line-height:1.5;color:#d4d4d8;margin-bottom:8px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">
            ${_esc(summary)}
          </div>
          <div style="display:flex;gap:10px;font-size:11px;color:#71717a;">
            ${decisionCount ? `<span>${decisionCount} decision${decisionCount > 1 ? 's' : ''}</span>` : ''}
            ${actionCount ? `<span>${actionCount} action item${actionCount > 1 ? 's' : ''}</span>` : ''}
            ${m.memories_kept ? '<span style="color:#22c55e;">✓ In memory</span>' : ''}
          </div>
        </div>
      `;
    }
    listEl.innerHTML = html;

    // Click to view full meeting
    listEl.querySelectorAll('.mn-card').forEach(card => {
      card.addEventListener('click', () => {
        const m = meetings.find(x => x.id === card.dataset.id);
        // The summary viewer lives in the overlay (src/overlay/meetings.js), not
        // the strip. Open it there via IPC (activates the overlay + shows the
        // meeting) instead of calling a strip-local function that never existed.
        if (m) {
          try { window.stripAPI.openMeeting(m.id); }
          catch (e) { console.error('[meeting] open failed:', e.message); }
        }
      });
    });
  } catch (err) {
    const loadingEl = document.getElementById('mnLoading');
    if (loadingEl) loadingEl.textContent = 'Failed to load meetings';
    console.error('[meeting] Load meetings error:', err.message);
  }
}

function _esc(str) {
  if (!str) return '';
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Meeting header button wiring ──────────────────────────────────────────────
// Idle dot → show confirmation modal
const _meetingDotBtn = document.getElementById('meetingHeaderBtn');
if (_meetingDotBtn) _meetingDotBtn.addEventListener('click', () => {
  // Start immediately (no confirm modal) — same flow as the overlay's
  // "Record Meeting" button, so all surfaces start identically.
  _startMeetingCapture();
});

// Confirmation modal buttons (modal no longer shown on start, kept harmless)
document.getElementById('meetingConfirmCancel')?.addEventListener('click', () => {
  const overlay = document.getElementById('meetingConfirmOverlay');
  if (overlay) overlay.style.display = 'none';
});
document.getElementById('meetingConfirmStart')?.addEventListener('click', () => {
  const overlay = document.getElementById('meetingConfirmOverlay');
  if (overlay) overlay.style.display = 'none';
  _startMeetingCapture();
});

const _meetingHdrStop = document.getElementById('meetingHdrStop');
if (_meetingHdrStop) _meetingHdrStop.addEventListener('click', () => {
  // Works whether WE own the recording or the overlay started it —
  // _stopMeetingCapture flushes our recorders if we own them, then asks main to
  // stop. The processing → View Note UI is driven by broadcasts on every surface.
  _stopMeetingCapture();
});

// The header's View Note button is gone (see mini-strip.html), so its click
// handler went with it. Opening the note is the finish notification's View
// button now — one owner, and one that knows when it has been dismissed.

// Expose for external access
window._qm_meetingRecording = () => _meetingRecording;
window._qm_stopMeetingCapture = _stopMeetingCapture;

// ── Native acrylic context-picker window wiring ───────────────────────────────
// Selection changes flow: window → main → here (applyExternalSelection). The strip
// remains the owner of pinned apps/meetings + chips + AI context.
try {
  window.stripAPI.onContextPickerApply((payload) => applyExternalSelection(payload));
  window.stripAPI.onContextPickerClosed(() => { _nativePickerOpen = false; });
  window.stripAPI.onContextPickerUploadFile(async () => {
    try { const fp = await window.stripAPI.openFilePicker(); if (fp) await processDroppedOrPickedFile(fp); } catch {}
  });
} catch {}
