const dot             = document.getElementById('dot');
const picker          = document.getElementById('picker');
const pickerList      = document.getElementById('pickerList');
const pickerLoading   = document.getElementById('pickerLoading');
const pickerLoadingText = document.getElementById('pickerLoadingText');
const pickerDone      = document.getElementById('pickerDone');
const pickerError     = document.getElementById('pickerError');
const pickerErrorText = document.getElementById('pickerErrorText');

let expanded = false;
let running  = false;
// True once the picker's OWN CSS reveal (opacity/scale-in, ~200ms) has had
// time to finish. While it's still playing, an auto-fit resize must NOT also
// animate — that's the exact same "two things moving at once" problem the
// collapsed dot had (its fade-in racing an animated resize): the window
// growing while the picker is ALSO scaling itself up inside it would look
// like two overlapping motions / a doubled outline. Resizes that happen
// once the picker has settled (switching to loading/done/read-result) are
// free to tween smoothly on their own.
let _pickerSettled = false;
let _settleTimer = null;

// ── Cursor-leave detection ────────────────────────────────────────────────
// Asks the main process where the cursor ACTUALLY is (OS-level), instead of
// inferring it from DOM events. The old "no pointermove for 600ms" heuristic
// collapsed the picker under a stationary cursor — hovering an option without
// moving looked identical to the cursor having left the window.
let _leavePoller = null;
let _outsideMisses = 0;     // consecutive polls with the cursor outside
let _pinned = false;        // result is showing — stay open until click-away/X
function startLeavePoll() {
  if (_leavePoller) return;
  _outsideMisses = 0;
  _leavePoller = setInterval(async () => {
    // Never dismiss while a prompt is processing, or while a result is pinned
    // open — those only close via the X button or clicking away (handled by the
    // main process's outside-click dismiss).
    if (!expanded || running || _pinned) { _outsideMisses = 0; return; }
    let inside = true;
    try { inside = await window.magicDotAPI.isCursorInside(); } catch { return; }
    if (inside) { _outsideMisses = 0; return; }
    // Require ~2.5s of the cursor staying outside before it reacts, so it
    // lingers long enough to move back to. Collapse back to the dot rather
    // than closing outright — the selection is still live, and the user may
    // just be reading rather than done with it; hovering the dot re-opens the
    // picker instantly. The dot's own 5s idle timer (see resetDismissTimer)
    // is what eventually closes it for good if it's never touched again.
    _outsideMisses++;
    if (_outsideMisses >= 10) {  // 10 × 250ms ≈ 2.5s
      stopLeavePoll();
      collapse();
    }
  }, 250);
}
function stopLeavePoll() {
  if (_leavePoller) { clearInterval(_leavePoller); _leavePoller = null; }
  _outsideMisses = 0;
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Load & render prompts ──────────────────────────────────────────────────

// Whether the highlighted text lives in an editable field. Default true so that
// if editability is ever unknown we don't wrongly hide Replace.
let _editable = true;

async function loadPrompts() {
  try {
    const res = await window.magicDotAPI.getQuickDotPrompts();
    // Back-compat: handler may return an array (old) or { prompts, editable }.
    const prompts = Array.isArray(res) ? res : (res?.prompts || []);
    _editable = Array.isArray(res) ? true : (res?.editable !== false);
    renderPrompts(prompts, _editable);
  } catch (e) {
    renderPrompts([]);
  }
}

// The handler returns the cached list instantly and refreshes from the server
// in the background; if that finds newer prompts it pushes them here, so a
// picker opened a moment before a sync completes still updates in place.
try {
  window.magicDotAPI.onQuickDotPromptsUpdated?.(({ prompts, editable } = {}) => {
    _editable = editable !== false;
    renderPrompts(Array.isArray(prompts) ? prompts : (prompts || []), _editable);
  });
} catch { /* older preload — the initial cached render still works */ }

// Both pickerList and the read-result text box are `flex: 1` so they can grow
// to fill a bigger dragged window — but that same flex-stretch means their OWN
// scrollHeight reports the STRETCHED BOX size, not the actual content size,
// whenever content is smaller than the box. Measuring that directly is a
// self-perpetuating bug: the window reports back roughly its own current
// size, so it can never shrink below whatever size it already happened to be
// (fixed 500px on first open, or a size the user previously drag-resized to).
// Temporarily let the element size to its natural content height to get a
// true reading, then restore its flex/height so the drag-resize grips keep
// working normally.
function _naturalHeight(el) {
  if (!el) return 0;
  const prev = { flex: el.style.flex, height: el.style.height, minHeight: el.style.minHeight };
  el.style.flex = '0 0 auto';
  el.style.height = 'auto';
  el.style.minHeight = '0';
  const h = el.scrollHeight;
  el.style.flex = prev.flex;
  el.style.height = prev.height;
  el.style.minHeight = prev.minHeight;
  return h;
}

// Shrink the window to exactly fit whatever section is currently visible
// (list / loading / done / error / read result) plus the header. Measured on a
// double-rAF so layout is final, and re-run on every state change — the window
// is created at a fixed 500px and MUST be fit to content or it leaves a big
// empty acrylic gap (content hugs the bottom in flip mode).
// A transparent Electron window can paint its web content FULLY TRANSPARENT
// (blank — only the glass behind shows) the moment it becomes the KEY window.
// The dot becomes key when an option is clicked (required so the click doesn't
// summon the main app); the hotkey path never keys the window and never blanks,
// which is the tell. Force the compositor to redraw the page: briefly promote the
// root to its own GPU layer and drop it again (a paint with no visible change),
// after every content update and whenever the window regains focus.
let _repaintPending = false;
function _forceContentRepaint() {
  if (_repaintPending) return;
  _repaintPending = true;
  const root = document.documentElement;
  root.style.transform = 'translateZ(0)';
  requestAnimationFrame(() => requestAnimationFrame(() => {
    root.style.transform = '';
    _repaintPending = false;
  }));
}
window.addEventListener('focus', _forceContentRepaint);

function _fitToContent() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    try {
      const isFlip  = document.body.classList.contains('flip');
      const headerH = picker.querySelector('.picker-header')?.offsetHeight || 42;
      let bodyH = 0;
      const readEl = document.getElementById('pickerReadResult');
      if (pickerList && pickerList.style.display !== 'none') {
        // No manual padding fudge here — _naturalHeight() already reports the
        // list's true box height, which includes its own CSS padding.
        // Stacking extra pixels on top is exactly what left visible empty
        // space below a single row.
        bodyH = Math.min(_naturalHeight(pickerList), 260);
      } else if (readEl && readEl.style.display !== 'none') {
        const textEl = document.getElementById('pickerReadText');
        const labelH = readEl.firstElementChild ? readEl.firstElementChild.offsetHeight : 0;
        // Grow to fit the whole result — capped near the screen so a long answer
        // expands the window instead of scrolling inside a short one. The cap is
        // ~72% of the work area so it never runs off the top/bottom; only a
        // genuinely huge answer scrolls (pickerReadText keeps overflow-y:auto).
        let readCap = 760;
        try {
          const avail = Math.round((window.screen?.availHeight || 900) * 0.86);
          if (avail > 0) readCap = Math.max(420, avail);
        } catch {}
        bodyH = Math.min(labelH + _naturalHeight(textEl), readCap);
      } else {
        // .picker-state (loading/done/error) is ALSO flex:1 for the same reason
        // pickerList is — same stretched-box bug, same fix.
        const vis = [pickerLoading, pickerDone, pickerError].find(e => e && e.style.display !== 'none');
        bodyH = vis ? _naturalHeight(vis) : 0;
      }
      // Snap instantly while collapsed (only the small dot is visible — see
      // the two-dots fix above _pickerSettled) AND while the picker's own
      // open-reveal transition is still playing (so that transition is the
      // only thing animating). Once settled, later resizes tween smoothly.
      window.magicDotAPI.setHeight(headerH + bodyH, isFlip, !expanded || !_pickerSettled);
      // Content just changed — if the window is key (mouse path), its surface may
      // have blanked; force a redraw so the new content actually shows.
      _forceContentRepaint();
    } catch {}
  }));
}

function renderPrompts(prompts, editable = true) {
  pickerList.innerHTML = '';
  if (!prompts.length) {
    pickerList.innerHTML = '<div style="padding:18px 14px;text-align:center;font-size:12px;color:rgba(255,255,255,0.3);">No prompts configured</div>';
    _fitToContent();
    return;
  }
  const replacePrompts = (prompts.filter(p => (p.kind || 'replace') === 'replace'));
  const readPrompts = prompts.filter(p => (p.kind || 'replace') === 'read');

  // Highlighted text isn't editable (e.g. an article) — Replace actions can't
  // write back, so only show Read actions. If there are none, guide the user
  // instead of showing an empty picker.
  if (!editable) {
    if (!readPrompts.length) {
      pickerList.innerHTML = '<div style="padding:16px 14px;text-align:center;font-size:11.5px;line-height:1.5;color:rgba(255,255,255,0.35);">This text isn’t editable, so Replace actions are hidden.<br>Add a Read action (e.g. Summarize) in QuickDot settings.</div>';
      _fitToContent();
      return;
    }
    readPrompts.forEach(p => pickerList.appendChild(_makeRow(p)));
    _fitToContent();
    return;
  }

  if (replacePrompts.length) {
    if (readPrompts.length) {
      const hdr = document.createElement('div');
      hdr.style.cssText = 'padding:6px 12px 2px;font-size:9px;font-weight:600;letter-spacing:0.5px;text-transform:uppercase;color:rgba(255,255,255,0.3);';
      hdr.textContent = 'Replace';
      pickerList.appendChild(hdr);
    }
    replacePrompts.forEach(p => pickerList.appendChild(_makeRow(p)));
  }
  if (readPrompts.length) {
    if (replacePrompts.length) {
      const sep = document.createElement('div');
      sep.style.cssText = 'height:1px;background:rgba(255,255,255,0.06);margin:4px 12px;';
      pickerList.appendChild(sep);
    }
    const hdr2 = document.createElement('div');
    hdr2.style.cssText = 'padding:6px 12px 2px;font-size:9px;font-weight:600;letter-spacing:0.5px;text-transform:uppercase;color:rgba(255,255,255,0.3);';
    hdr2.textContent = 'Read';
    pickerList.appendChild(hdr2);
    readPrompts.forEach(p => pickerList.appendChild(_makeRow(p)));
  }
  // Fit the window to the rendered rows (capped so long lists scroll instead of
  // growing the window). Measured on a double-rAF inside _fitToContent.
  _fitToContent();
}

// Render a shortcut ("Alt+1") as individual key-cap chips (⌥ 1 on mac).
function _kbdChips(shortcut) {
  const isMac = /mac/i.test(navigator.platform);
  return shortcut.split('+').map(part => {
    let label = part;
    if (part === 'Alt')        label = isMac ? '⌥' : 'Alt';
    else if (part === 'Ctrl')  label = isMac ? '⌃' : 'Ctrl';
    else if (part === 'Shift') label = isMac ? '⇧' : 'Shift';
    else if (part === 'Meta')  label = isMac ? '⌘' : 'Win';
    return `<span class="qd-kbd">${escHtml(label)}</span>`;
  }).join('');
}

function _makeRow(p) {
  const row = document.createElement('div');
  row.className = 'picker-row';
  row.dataset.promptId = p.id;
  row.innerHTML =
    `<div class="qd-tile"><span class="idle"></span></div>` +
    `<div class="picker-row-left">` +
      `<div class="picker-row-name">${escHtml(p.name)}</div>` +
      (p.description ? `<div class="picker-row-desc">${escHtml(p.description)}</div>` : '') +
    `</div>` +
    (p.shortcut ? `<span class="picker-keys">${_kbdChips(p.shortcut)}</span>` : '');
  row.addEventListener('click', async () => {
    // A mouse click keys this window, and a keyed transparent window paints its
    // content blank. Drop back to the hotkey's non-key state FIRST (main-process
    // hide→showInactive), then run — so the result renders exactly like a hotkey
    // run. No-op on non-mac and when the window isn't focused.
    try { await window.magicDotAPI.defocusForRender(); } catch {}
    runPrompt(p.id, p.name);
  });
  return row;
}

// ── Per-row run state ────────────────────────────────────────────────────
// Running a prompt used to swap the ENTIRE list out for a separate, differently
// -sized "Running…" panel (.picker-state, flex:1) — that's what made a hotkey-
// triggered run balloon the window. .qd-tile is a fixed 26x26 box regardless of
// its icon, so swapping ONLY the triggered row's tile icon (idle dot → spinner
// → checkmark) never changes any row's height — the window genuinely never
// needs to resize while a prompt runs.
const _QD_IDLE_TILE = '<span class="idle"></span>';

function _findRow(promptId) {
  if (!promptId) return null;
  return pickerList.querySelector(`.picker-row[data-prompt-id="${CSS.escape(String(promptId))}"]`);
}

function _setRowRunning(promptId) {
  const row = _findRow(promptId);
  if (!row) return null;
  const tile = row.querySelector('.qd-tile');
  if (tile) tile.innerHTML = '<div class="spinner"></div>';
  row.classList.add('is-running');
  // Disable the other rows so a second click can't start a second run while
  // this one is in flight.
  pickerList.querySelectorAll('.picker-row').forEach((r) => { if (r !== row) r.classList.add('is-disabled'); });
  return row;
}

function _setRowDone(row) {
  if (!row) return;
  const tile = row.querySelector('.qd-tile');
  if (tile) tile.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="3" stroke-linecap="round"><polyline points="20 6 9 17 4 12"/></svg>';
  row.classList.remove('is-running');
  row.classList.add('is-done');
}

// Restore every row to idle — called whenever the list becomes the visible
// section again, so a previous run's spinner/checkmark/disabled state never
// lingers into the next time the list is shown.
function _clearRowStates() {
  pickerList.querySelectorAll('.picker-row').forEach((r) => {
    r.classList.remove('is-running', 'is-disabled', 'is-done', 'is-focused');
    const tile = r.querySelector('.qd-tile');
    if (tile) tile.innerHTML = _QD_IDLE_TILE;
  });
  _navIndex = -1;
}

// ── Expand / Collapse ─────────────────────────────────────────────────────

function expand() {
  if (expanded) return;
  expanded = true;
  _pickerSettled = false;
  clearTimeout(_settleTimer);
  if (_dismissTimer) { clearTimeout(_dismissTimer); _dismissTimer = null; }
  dot.style.display = 'none';
  picker.classList.add('open');
  try { window.magicDotAPI.notifyExpanded(); } catch {}
  // Re-fit now that the picker is actually visible and flip is known — the init
  // measurement can run before either, which left the window oversized. Not
  // yet "settled" (see _pickerSettled above), so this fit snaps instantly and
  // only the picker's own CSS reveal animates.
  _fitToContent();
  startLeavePoll();
  // Match the picker's own transition length (0.2s) — after this, later
  // resizes (loading/done/read-result) are free to tween.
  _settleTimer = setTimeout(() => { _pickerSettled = true; }, 220);
}

function collapse() {
  if (running) return;
  expanded = false;
  _pickerSettled = false;
  clearTimeout(_settleTimer);
  picker.classList.remove('open');
  dot.style.display = '';
  showList();
  stopLeavePoll();
  try { window.magicDotAPI.notifyCollapsed(); } catch {}
  resetDismissTimer();
}

function dismiss() {
  // Let the picker's own open/close CSS transition play in reverse (scale
  // 1→0.88, fade 1→0, ~0.2s) at the SAME time the window itself fades — the
  // content visibly shrinking/fading is what actually reads as "morphing
  // closed"; the window-opacity fade alone was too subtle on its own,
  // especially right after a successful Replace where the checkmark row was
  // still showing at full size the instant before it vanished. Harmless
  // no-op if the picker isn't currently .open (a collapsed-dot dismiss).
  picker.classList.remove('open');
  // Always fade out smoothly (X button, Escape, auto-close after a successful
  // Replace) — an explicit close used to just vanish instantly, the one rough
  // edge left after the open/resize/collapse transitions were all made smooth.
  // Falls back to the instant close only if the animated IPC send itself throws.
  try { window.magicDotAPI.dismissAnimated(); } catch {
    try { window.magicDotAPI.dismiss(); } catch {}
  }
}

// ── Run prompt ────────────────────────────────────────────────────────────

async function runPrompt(promptId, promptName) {
  if (running) return;
  running = true;
  try { window.magicDotAPI.setRunning(true); } catch {}
  // Show the spinner ON the triggered row and leave the list (and the window's
  // current size) untouched — a hotkey-triggered run used to swap the WHOLE list
  // out for the separate, differently-sized "Running…" panel, which is what made
  // the window balloon. Falls back to the old full-panel loader only if the row
  // genuinely isn't rendered (e.g. the list itself isn't the visible section for
  // some other reason) — shouldn't normally happen.
  const row = pickerList.style.display !== 'none' ? _setRowRunning(promptId) : null;
  if (!row) showLoading(promptName);
  try {
    const res = await window.magicDotAPI.runQuickDotPrompt(promptId);
    if (res && res.result) {
      // Model declined (empty/gibberish/unprocessable selection) — show the reason
      // in the picker and NEVER paste it over the user's text.
      if (res.fulfilled === false) {
        showReadResult(res.result, { label: "Couldn't complete", note: '' });
        return; // window stays pinned open showing the explanation
      }
      // A Replace action on non-editable text (e.g. a global hotkey fired on an
      // article) can't paste back — degrade gracefully to copy-to-clipboard and
      // show the result, instead of silently failing to paste.
      const canReplace = res.kind !== 'read' && res.editable !== false;
      if (!canReplace) {
        showReadResult(res.result);
        try { window.magicDotAPI.copyResponse(res.result); } catch {}
        return; // window stays pinned open showing the result
      }
      // Replace mode — paste back, also copy to clipboard as a fallback
      try { window.magicDotAPI.copyResponse(res.result); } catch {}
      if (row) _setRowDone(row); else showDone();
      try { window.magicDotAPI.typeResponse(res.result); } catch {}
      setTimeout(dismiss, 700);
    } else if (res?.noSelection) {
      // Nothing was actually selected (a gesture-placed dot in a web view that
      // wasn't over text) — close quietly instead of flashing an error.
      dismiss();
    } else {
      showError(res?.error || 'Something went wrong');
    }
  } catch {
    showError('Something went wrong');
  } finally {
    running = false;
    try { window.magicDotAPI.setRunning(false); } catch {}
  }
}

function renderMd(text) {
  // Escape HTML first, then apply inline markdown
  const esc = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return esc
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`(.+?)`/g, '<code style="background:rgba(255,255,255,0.1);padding:1px 4px;border-radius:3px;font-family:monospace;font-size:12px;">$1</code>');
}

function showReadResult(text, opts = {}) {
  const label = opts.label || 'Result';
  const note  = opts.note  != null ? opts.note : 'Copied to clipboard';
  // Pin the window open — the user is reading the answer. It only closes via
  // the X button or clicking away; cursor-leave no longer collapses it.
  _pinned = true;
  pickerList.style.display = 'none';
  pickerLoading.style.display = 'none';
  pickerDone.style.display = 'none';
  pickerError.style.display = 'none';
  let readEl = document.getElementById('pickerReadResult');
  if (!readEl) {
    readEl = document.createElement('div');
    readEl.id = 'pickerReadResult';
    readEl.innerHTML = `
      <div style="flex-shrink:0;padding:6px 12px 5px;display:flex;align-items:center;gap:8px;">
        <button id="pickerReadBack" title="Back to options">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
        </button>
        <span id="pickerReadLabel" style="flex:1;font-size:10px;font-weight:600;letter-spacing:0.5px;text-transform:uppercase;color:rgba(255,255,255,0.4);">Result</span>
        <span id="pickerReadNote" style="font-size:10px;color:rgba(110,231,183,0.8);font-weight:500;">Copied to clipboard</span>
      </div>
      <div id="pickerReadText" style="padding:4px 12px 12px;font-size:13px;line-height:1.6;color:rgba(255,255,255,0.92);overflow-y:auto;white-space:pre-wrap;word-break:break-word;"></div>
    `;
    pickerList.parentNode.insertBefore(readEl, pickerList.nextSibling);
    // Only leaving here was closing the whole window and re-selecting the text
    // to try a different prompt — go back to the option list instead.
    readEl.querySelector('#pickerReadBack')?.addEventListener('click', () => showList());
  }
  // Labels are set every call — the element is cached and reused across actions.
  const labelEl = readEl.querySelector('#pickerReadLabel');
  const noteEl  = readEl.querySelector('#pickerReadNote');
  if (labelEl) labelEl.textContent = label;
  if (noteEl)  { noteEl.textContent = note; noteEl.style.display = note ? '' : 'none'; }
  readEl.style.display = '';
  // Word-by-word fade-in
  const container = document.getElementById('pickerReadText');
  container.innerHTML = '';
  const html = renderMd(text);
  const temp = document.createElement('div');
  temp.innerHTML = html;
  // Walk all text nodes, wrap words in fade spans, release via queue
  const walker = document.createTreeWalker(temp, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const parts = node.textContent.split(/(\s+)/);
    const frag = document.createDocumentFragment();
    for (const p of parts) {
      if (/^\s+$/.test(p) || !p) { frag.appendChild(document.createTextNode(p)); }
      else {
        const s = document.createElement('span');
        s.className = 'qd-fade-word';
        s.textContent = p;
        frag.appendChild(s);
      }
    }
    node.parentNode.replaceChild(frag, node);
  }
  container.appendChild(temp);
  // Fit the window to the result (words are already laid out at opacity 0, so the
  // height is final even though they fade in over the next moment).
  _fitToContent();
  // Drain words one at a time
  const allWords = container.querySelectorAll('.qd-fade-word');
  let i = 0;
  const iv = setInterval(() => {
    if (i >= allWords.length) { clearInterval(iv); return; }
    allWords[i].classList.add('qd-visible');
    i++;
  }, 35);
}

// ── State helpers ─────────────────────────────────────────────────────────

function showList() {
  _pinned = false;
  pickerList.style.display = '';
  pickerLoading.style.display = 'none';
  pickerDone.style.display = 'none';
  pickerError.style.display = 'none';
  const readEl = document.getElementById('pickerReadResult');
  if (readEl) readEl.style.display = 'none';
  _clearRowStates();
  _fitToContent();
}

function showLoading(name) {
  pickerList.style.display = 'none';
  pickerLoadingText.textContent = name || 'Running…';
  pickerLoading.style.display = 'flex';
  pickerDone.style.display = 'none';
  pickerError.style.display = 'none';
  _fitToContent();
}

function showDone() {
  pickerList.style.display = 'none';
  pickerLoading.style.display = 'none';
  pickerDone.style.display = 'flex';
  pickerError.style.display = 'none';
  _fitToContent();
}

function showError(msg) {
  running = false;
  pickerErrorText.textContent = msg || 'Something went wrong';
  pickerList.style.display = 'none';
  pickerLoading.style.display = 'none';
  pickerDone.style.display = 'none';
  pickerError.style.display = 'flex';
  _fitToContent();
  setTimeout(() => { showList(); }, 2500);
}

// ── Dot hover/click ───────────────────────────────────────────────────────
//
// WINDOWS TAKES THE HOVER FROM MAIN. This window is click-through, and the
// mouse events Electron forwards through it cannot be trusted there: becoming
// clickable on mouseenter made Windows report a mouseleave at once, which
// cancelled the open below and made the window click-through again. (Over
// most of the dot no event came at all: the header's drag area lay on it,
// magic-dot.html.) Main watches the real cursor instead (lib/quickDotHover.js),
// as it does for the pill, and says when it is on the dot; the same
// enter/leave run on what it says. macOS keeps the DOM events.
const _hoverFromMain = /^win/i.test(navigator.platform);
let _hoverTimer = null;

function _dotEnter() {
  try { window.magicDotAPI.setInteractive(true); } catch {}
  if (_hoverTimer) clearTimeout(_hoverTimer);
  _hoverTimer = setTimeout(expand, 150);
}

function _dotLeave() {
  if (_hoverTimer) { clearTimeout(_hoverTimer); _hoverTimer = null; }
  if (!expanded) try { window.magicDotAPI.setInteractive(false); } catch {}
}

dot.addEventListener('mouseenter', () => { if (!_hoverFromMain) _dotEnter(); });
dot.addEventListener('mouseleave', () => { if (!_hoverFromMain) _dotLeave(); });
try { window.magicDotAPI.onHover((over) => (over ? _dotEnter() : _dotLeave())); } catch {}

dot.addEventListener('click', expand);

// ── Panel hover ───────────────────────────────────────────────────────────

let _collapseTimer = null;

picker.addEventListener('mouseenter', () => {
  try { window.magicDotAPI.setInteractive(true); } catch {}
});

document.getElementById('pickerClose').addEventListener('click', dismiss);

// ── Header drag ───────────────────────────────────────────────────────────

// macOS: the header must NOT use -webkit-app-region: drag. That is a native
// window drag (performWindowDragWithEvent) and it ACTIVATES the QuickMind app —
// which makes macOS pull the main window to the front (verified: a [winmgr:RAISE]
// 'focus' on the main window with an empty native stack the moment the header is
// dragged). The manual setPosition loop (magic-dot:drag-start) moves ONLY the dot
// window and never activates the app, so route the drag through it on every
// platform and neutralise the CSS drag region on mac.
if (/mac/i.test(navigator.platform)) {
  const _hdr = document.querySelector('.picker-header');
  if (_hdr) _hdr.style.setProperty('-webkit-app-region', 'no-drag');
}

document.querySelector('.picker-header').addEventListener('mousedown', e => {
  if (e.target.closest('.picker-close')) return;
  e.preventDefault();
  try { window.magicDotAPI.dragStart(); } catch {}
});

document.querySelectorAll('.resize-corner').forEach(el => {
  el.addEventListener('mousedown', e => {
    e.preventDefault();
    e.stopPropagation();
    try { window.magicDotAPI.resizeStart(el.dataset.dir); } catch {}
  });
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') dismiss();
});

// ── Keyboard navigation of the row list ────────────────────────────────────
// Mouse click (or a direct hotkey) were the only ways to run a prompt — Up/Down
// to move a highlight and Enter to run it, matching the list-navigation pattern
// used elsewhere in the app.
let _navIndex = -1;
function _navRows() {
  return Array.from(pickerList.querySelectorAll('.picker-row:not(.is-disabled)'));
}
function _setNavIndex(i) {
  const rows = _navRows();
  rows.forEach(r => r.classList.remove('is-focused'));
  if (!rows.length) { _navIndex = -1; return; }
  _navIndex = Math.max(0, Math.min(i, rows.length - 1));
  rows[_navIndex].classList.add('is-focused');
  rows[_navIndex].scrollIntoView({ block: 'nearest' });
}
document.addEventListener('keydown', e => {
  if (!expanded || running || _pinned) return;
  if (pickerList.style.display === 'none') return;
  if (e.key === 'ArrowDown') { e.preventDefault(); _setNavIndex(_navIndex + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); _setNavIndex(_navIndex < 0 ? 0 : _navIndex - 1); }
  else if (e.key === 'Enter') {
    const rows = _navRows();
    if (_navIndex >= 0 && rows[_navIndex]) { e.preventDefault(); rows[_navIndex].click(); }
  }
});

// ── Auto-dismiss (dot only, 5s) ───────────────────────────────────────────

let _dismissTimer = null;

function resetDismissTimer() {
  if (_dismissTimer) clearTimeout(_dismissTimer);
  if (!expanded) _dismissTimer = setTimeout(dismiss, 5000);
}

document.addEventListener('mouseenter', () => {
  if (_dismissTimer) { clearTimeout(_dismissTimer); _dismissTimer = null; }
});
document.addEventListener('mouseleave', () => {
  if (!expanded) resetDismissTimer();
});


resetDismissTimer();

// ── Flip layout (picker opens upward when near screen bottom) ─────────────

try {
  window.magicDotAPI.onFlip(() => {
    document.body.classList.add('flip');
  });
} catch {}
try {
  window.magicDotAPI.onFlipX(() => {
    document.body.classList.add('flipx');
  });
} catch {}
try {
  // A scroll re-anchor reuses this SAME window/document rather than reloading
  // it — flip/flipx may have changed now that the text sits somewhere else on
  // screen (e.g. it was near the bottom, now it's mid-page), so this carries
  // the CURRENT state and must be able to turn a flip back OFF, unlike
  // onFlip/onFlipX above which only ever turn one on for a freshly-created dot.
  window.magicDotAPI.onReposition(({ flip, flipx }) => {
    document.body.classList.toggle('flip', !!flip);
    document.body.classList.toggle('flipx', !!flipx);
  });
} catch {}

// ── Auto-run from hotkey ──────────────────────────────────────────────────

try {
  window.magicDotAPI.onAutoRun(async ({ promptId, promptName }) => {
    // A hotkey fires the auto-run event almost immediately after the window is
    // created — often before loadPrompts()'s IPC round trip has resolved and
    // populated the list. Expanding onto a still-EMPTY list used to fit the
    // window to ~nothing, then snap again (and again, once runPrompt's row
    // lookup missed and fell back to the full loading panel) as the real
    // prompts and the run state trickled in a few dozen ms apart — several
    // stacked instant resizes instead of one clean morph. Wait for the list
    // to actually be populated first, so the window is already correctly
    // sized — same as the hover-to-open path — before it ever reveals.
    try { await _promptsReady; } catch {}
    expand();
    runPrompt(promptId, promptName);
  });
} catch {}

// ── Init ──────────────────────────────────────────────────────────────────

const _promptsReady = loadPrompts();
