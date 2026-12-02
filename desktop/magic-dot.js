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
let _pickerSettled = false;
let _settleTimer = null;

let _leavePoller = null;
let _outsideMisses = 0;
let _pinned = false;
function startLeavePoll() {
  if (_leavePoller) return;
  _outsideMisses = 0;
  _leavePoller = setInterval(async () => {
    if (!expanded || running || _pinned) { _outsideMisses = 0; return; }
    let inside = true;
    try { inside = await window.magicDotAPI.isCursorInside(); } catch { return; }
    if (inside) { _outsideMisses = 0; return; }
    _outsideMisses++;
    if (_outsideMisses >= 10) {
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


let _editable = true;

async function loadPrompts() {
  try {
    const res = await window.magicDotAPI.getQuickDotPrompts();
    const prompts = Array.isArray(res) ? res : (res?.prompts || []);
    _editable = Array.isArray(res) ? true : (res?.editable !== false);
    renderPrompts(prompts, _editable);
  } catch (e) {
    renderPrompts([]);
  }
}

try {
  window.magicDotAPI.onQuickDotPromptsUpdated?.(({ prompts, editable } = {}) => {
    _editable = editable !== false;
    renderPrompts(Array.isArray(prompts) ? prompts : (prompts || []), _editable);
  });
} catch { }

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
        bodyH = Math.min(_naturalHeight(pickerList), 260);
      } else if (readEl && readEl.style.display !== 'none') {
        const textEl = document.getElementById('pickerReadText');
        const labelH = readEl.firstElementChild ? readEl.firstElementChild.offsetHeight : 0;
        let readCap = 760;
        try {
          const avail = Math.round((window.screen?.availHeight || 900) * 0.86);
          if (avail > 0) readCap = Math.max(420, avail);
        } catch {}
        bodyH = Math.min(labelH + _naturalHeight(textEl), readCap);
      } else {
        const vis = [pickerLoading, pickerDone, pickerError].find(e => e && e.style.display !== 'none');
        bodyH = vis ? _naturalHeight(vis) : 0;
      }
      window.magicDotAPI.setHeight(headerH + bodyH, isFlip, !expanded || !_pickerSettled);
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
  _fitToContent();
}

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
    try { await window.magicDotAPI.defocusForRender(); } catch {}
    runPrompt(p.id, p.name);
  });
  return row;
}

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

function _clearRowStates() {
  pickerList.querySelectorAll('.picker-row').forEach((r) => {
    r.classList.remove('is-running', 'is-disabled', 'is-done', 'is-focused');
    const tile = r.querySelector('.qd-tile');
    if (tile) tile.innerHTML = _QD_IDLE_TILE;
  });
  _navIndex = -1;
}


function expand() {
  if (expanded) return;
  expanded = true;
  _pickerSettled = false;
  clearTimeout(_settleTimer);
  if (_dismissTimer) { clearTimeout(_dismissTimer); _dismissTimer = null; }
  dot.style.display = 'none';
  picker.classList.add('open');
  try { window.magicDotAPI.notifyExpanded(); } catch {}
  _fitToContent();
  startLeavePoll();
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
  picker.classList.remove('open');
  try { window.magicDotAPI.dismissAnimated(); } catch {
    try { window.magicDotAPI.dismiss(); } catch {}
  }
}


async function runPrompt(promptId, promptName) {
  if (running) return;
  running = true;
  try { window.magicDotAPI.setRunning(true); } catch {}
  const row = pickerList.style.display !== 'none' ? _setRowRunning(promptId) : null;
  if (!row) showLoading(promptName);
  try {
    const res = await window.magicDotAPI.runQuickDotPrompt(promptId);
    if (res && res.result) {
      if (res.fulfilled === false) {
        showReadResult(res.result, { label: "Couldn't complete", note: '' });
        return;
      }
      const canReplace = res.kind !== 'read' && res.editable !== false;
      if (!canReplace) {
        showReadResult(res.result);
        try { window.magicDotAPI.copyResponse(res.result); } catch {}
        return;
      }
      try { window.magicDotAPI.copyResponse(res.result); } catch {}
      if (row) _setRowDone(row); else showDone();
      try { window.magicDotAPI.typeResponse(res.result); } catch {}
      setTimeout(dismiss, 700);
    } else if (res?.noSelection) {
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
    readEl.querySelector('#pickerReadBack')?.addEventListener('click', () => showList());
  }
  const labelEl = readEl.querySelector('#pickerReadLabel');
  const noteEl  = readEl.querySelector('#pickerReadNote');
  if (labelEl) labelEl.textContent = label;
  if (noteEl)  { noteEl.textContent = note; noteEl.style.display = note ? '' : 'none'; }
  readEl.style.display = '';
  const container = document.getElementById('pickerReadText');
  container.innerHTML = '';
  const html = renderMd(text);
  const temp = document.createElement('div');
  temp.innerHTML = html;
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
  _fitToContent();
  const allWords = container.querySelectorAll('.qd-fade-word');
  let i = 0;
  const iv = setInterval(() => {
    if (i >= allWords.length) { clearInterval(iv); return; }
    allWords[i].classList.add('qd-visible');
    i++;
  }, 35);
}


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


let _collapseTimer = null;

picker.addEventListener('mouseenter', () => {
  try { window.magicDotAPI.setInteractive(true); } catch {}
});

document.getElementById('pickerClose').addEventListener('click', dismiss);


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
  window.magicDotAPI.onReposition(({ flip, flipx }) => {
    document.body.classList.toggle('flip', !!flip);
    document.body.classList.toggle('flipx', !!flipx);
  });
} catch {}


try {
  window.magicDotAPI.onAutoRun(async ({ promptId, promptName }) => {
    try { await _promptsReady; } catch {}
    expand();
    runPrompt(promptId, promptName);
  });
} catch {}


const _promptsReady = loadPrompts();
