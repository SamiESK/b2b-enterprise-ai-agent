const S = { IDLE:'idle', LISTENING:'listening', PROCESSING:'processing', BUSY:'busy', ERROR:'error' };
let cur = S.IDLE;
let pillHovered = false;
let _relayingStripMic = false;

const pill         = document.getElementById('pill');
const shimmer      = document.getElementById('procShimmer');
const stopBtn      = document.getElementById('stopBtn');
const cancelBtn    = document.getElementById('cancelBtn');
const pillFill     = document.getElementById('pillFill');
const badgeDict    = document.getElementById('hotkeyBadgeDict');
const badgeCmd     = document.getElementById('hotkeyBadgeCmd');
const badgeApp     = document.getElementById('hotkeyBadgeApp');
const btnDictation = document.getElementById('btnDictation');
const btnCommand   = document.getElementById('btnCommand');
const openPillBtn  = document.getElementById('openPillBtn');
const clickRing    = document.getElementById('clickRing');

function updateAppIcon(app) {
  const img      = document.getElementById('appIconImg');
  const fallback = document.getElementById('appIconFallback');
  if (!img || !fallback) return;

  if (app && app.iconDataUrl) {
    img.src = app.iconDataUrl;
    img.classList.remove('pop');
    void img.offsetWidth;
    img.classList.add('pop');
    img.style.display = '';
    fallback.style.display = 'none';
  } else {
    img.style.display = 'none';
    img.src = '';
    fallback.style.display = '';
  }
}

let _pillPolicyActive = false;
let _pillScreenOn = true;
let _pillFocusedApp = null;
function _pillShowsFocusedApp() { return !_pillPolicyActive || _pillScreenOn; }
function _paintAppIcon() { updateAppIcon(_pillShowsFocusedApp() ? _pillFocusedApp : null); }
try {
  window.stripAPI?.companyPolicyGet?.().then((p) => { _pillPolicyActive = !!(p && p.active); _paintAppIcon(); }).catch(() => {});
  window.stripAPI?.onCompanyPolicyChanged?.((p) => { _pillPolicyActive = !!(p && p.active); _paintAppIcon(); });
  window.stripAPI?.getScreenContext?.().then((v) => { _pillScreenOn = v !== false; _paintAppIcon(); }).catch(() => {});
  window.stripAPI?.onScreenContextChanged?.((v) => { _pillScreenOn = v !== false; _paintAppIcon(); });
} catch { }

function triggerClickFx(side) {
  pill.classList.remove('spring');
  void pill.offsetWidth;
  pill.classList.add('spring');
  setTimeout(() => pill.classList.remove('spring'), 520);

  const rx = side === 'dict' ? '21%' : '79%';
  clickRing.style.setProperty('--rx', rx);
  clickRing.classList.remove('burst');
  void clickRing.offsetWidth;
  clickRing.classList.add('burst');

  const cx  = side === 'dict' ? '21%' : '79%';
  const clr = side === 'dict' ? 'rgba(255,255,255,0.70)' : 'rgba(147,197,253,0.85)';
  for (let i = 0; i < 8; i++) {
    const angle = (i / 8) * Math.PI * 2 + (Math.random() - 0.5) * 0.6;
    const dist  = 18 + Math.random() * 22;
    const size  = 2 + Math.random() * 2.5;
    const delay = Math.random() * 55;
    const dur   = 0.42 + Math.random() * 0.18;
    const el    = document.createElement('div');
    el.className = 'click-particle';
    el.style.cssText = `
      left:${cx}; top:50%;
      width:${size}px; height:${size}px;
      background:${clr};
      --tx:${Math.cos(angle)*dist}px;
      --ty:${Math.sin(angle)*dist}px;
      animation:particle-out ${dur}s ease-out ${delay}ms forwards;
    `;
    pill.appendChild(el);
    setTimeout(() => el.remove(), 700);
  }
}

function animateFill() { }

function resetFill() {
  try { pillFill.classList.remove('active'); pillFill.style.background = ''; } catch {}
}

const _IS_MAC_PLATFORM = navigator.platform.toUpperCase().includes('MAC');

const _SOLO_KEY_LABELS = {
  RightOption: ['Right ⌥', 'Right Alt'], RightAlt: ['Right ⌥', 'Right Alt'],
  RightCommand: ['Right ⌘', 'Right Win'], RightWin: ['Right ⌘', 'Right Win'],
  RightControl: ['Right ⌃', 'Right Ctrl'], RightCtrl: ['Right ⌃', 'Right Ctrl'],
  RightShift: ['Right ⇧', 'Right Shift'],
};
function renderShortcutKeys(raw = '') {
  const isMac = navigator.platform.toUpperCase().includes('MAC');
  const solo = _SOLO_KEY_LABELS[String(raw).trim()];
  if (solo) return `<kbd>${solo[isMac ? 0 : 1]}</kbd>`;
  const parts = raw.split('+').map(p => {
    if (p === 'CommandOrControl' || p === 'Command') return isMac ? '⌘' : 'Ctrl';
    if (p === 'Control') return 'Ctrl';
    if (p === 'Alt')     return isMac ? '⌥' : 'Alt';
    if (p === 'Meta' || p === 'Super' || p === 'Win') return isMac ? '⌘' : 'Win';
    if (p === 'Shift')   return isMac ? '⇧' : 'Shift';
    return p;
  });
  return parts.map(p => `<kbd>${p}</kbd>`).join('<span class="key-sep">+</span>');
}

const _badgeHtml = { dict: '', cmd: '' };
function setHotkeyBadges(dictShortcut, cmdShortcut, stripShortcut) {
  _badgeHtml.dict = `<span class="badge-text">Dictation</span>${renderShortcutKeys(dictShortcut || (_IS_MAC_PLATFORM ? 'Fn' : 'RightAlt'))}`;
  _badgeHtml.cmd  = `<span class="badge-text">Command</span>${renderShortcutKeys(cmdShortcut || (_IS_MAC_PLATFORM ? 'RightCommand' : 'RightCtrl'))}`;
  if (!pill.classList.contains('mtg-controls')) {
    badgeDict.innerHTML = _badgeHtml.dict;
    badgeCmd.innerHTML  = _badgeHtml.cmd;
  }
  if (badgeApp) {
    badgeApp.innerHTML = `<span class="badge-text">Open QuickMind</span>${stripShortcut ? renderShortcutKeys(stripShortcut) : ''}`;
  }
}

let hoverLeaveTimer  = null;
let _movedSinceOpen = false;

function _pillNeedsMouse() {
  if (_mpInteractiveHeld) return true;
  try { return !!window.QMNotify?.holdsInteractive(); } catch { return false; }
}

function _notifyOwnsSurface() {
  try { return !!window.QMNotify?.owns(); } catch { return false; }
}

function expandPill() {
  if (pillHovered) return;
  if (hoverLeaveTimer) { clearTimeout(hoverLeaveTimer); hoverLeaveTimer = null; }
  pillHovered = true;
  window.__qmPillHovered = true;
  _movedSinceOpen = false;
  resetFill();
  pill.classList.remove('collapsed');
  _mpSyncVisibility();
  _syncBadges();
  if (_notifyOwnsSurface()) {
    try { window.QMNotify?.setHovered(true); } catch {}
    try { window.floatAPI.setInteractive(true); } catch {}
    return;
  }
  try { window.QMSurface?.setState('pill'); } catch {}
  try { window.floatAPI.setInteractive(true); } catch {}
}

function collapsePill(delay = 0) {
  if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer);
  hoverLeaveTimer = setTimeout(() => {
    pillHovered = false;
    window.__qmPillHovered = false;
    hideBadges();
    openPillBtn.classList.remove('visible');
    if (_notifyOwnsSurface()) {
      try { window.QMNotify?.setHovered(false); } catch {}
      _mpSyncVisibility();
      if (!_pillNeedsMouse()) { try { window.floatAPI.setInteractive(false); } catch {} }
      return;
    }
    if (cur === S.IDLE) {
      pill.classList.add('collapsed');
      _mpSyncVisibility();
      try { window.QMSurface?.setState('bar'); } catch {}
      if (!_pillNeedsMouse()) { try { window.floatAPI.setInteractive(false); } catch {} }
    }
  }, delay);
}

window._qm_repaintPillRegion = function () {
  try {
    Object.values(R).forEach(r => r && r.classList.remove('visible'));
    const want =
      cur === S.LISTENING  ? R.listening :
      cur === S.PROCESSING ? R.processing :
      cur === S.BUSY       ? R.busy :
      cur === S.ERROR      ? R.error : R.idle;
    if (want) want.classList.add('visible');
  } catch {}
  try { _mpSyncVisibility(); } catch {}
  try { _syncBadges(); } catch {}
};

try { window.floatAPI.onPillHover((open) => { if (open) expandPill(); else collapsePill(0); }); } catch {}
try { window.floatAPI.onCursorOutside(() => collapsePill(0)); } catch {}

let _dragArm = null;
let _dragHandedOff = false;
document.addEventListener('dragstart', (e) => e.preventDefault(), true);
document.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  if (stripOpen) return;
  _dragArm = { x: e.screenX, y: e.screenY };
}, true);
document.addEventListener('mousemove', (e) => {
  if (!_dragArm || _dragHandedOff) return;
  const dx = e.screenX - _dragArm.x, dy = e.screenY - _dragArm.y;
  if (dx * dx + dy * dy < 36) return;
  _dragHandedOff = true;
  try { window.floatAPI.pillDragStart(); } catch { _dragHandedOff = false; }
});
document.addEventListener('mouseup', () => {
  _dragArm = null;
  if (_dragHandedOff) { try { window.floatAPI.pillDragEnd(); } catch {} }
}, true);
document.addEventListener('click', (e) => {
  if (!_dragHandedOff) return;
  e.stopPropagation(); e.preventDefault();
}, true);
try { window.floatAPI.onPillDragEnded(() => { _dragHandedOff = false; _dragArm = null; }); } catch {}

try {
  window.floatAPI.onPillAnchor((anchor) => {
    const b = document.body;
    const h = anchor && ['left', 'center', 'right'].includes(anchor.h) ? anchor.h : 'center';
    const v = anchor && ['top', 'middle', 'bottom'].includes(anchor.v) ? anchor.v : 'bottom';
    const isVertical = v === 'middle' && (h === 'left' || h === 'right');
    b.classList.remove('qm-anch-h-left', 'qm-anch-h-center', 'qm-anch-h-right',
                       'qm-anch-v-top', 'qm-anch-v-middle', 'qm-anch-v-bottom');
    b.classList.add(`qm-anch-h-${h}`, `qm-anch-v-${v}`);
    b.classList.toggle('qm-vertical', isVertical);
  });
} catch {}

document.addEventListener('mousemove', (e) => {
  _movedSinceOpen = true;
  if (pillHovered && badgeHideTimer && e.clientY < window.innerHeight - 36) {
    cancelBadgeHide();
    scheduleBadgeHide();
  }
  const overMeeting = _overMeetingPill(e);
  if (overMeeting) {
    if (!_mpInteractiveHeld) { _mpInteractiveHeld = true; try { window.floatAPI.setInteractive(true); } catch {} }
  } else if (_mpInteractiveHeld) {
    _mpInteractiveHeld = false;
    if (!pillHovered && cur === S.IDLE && !_pillNeedsMouse()) { try { window.floatAPI.setInteractive(false); } catch {} }
  }
});

let badgeHideTimer = null;
let badgeMaxTimer  = null;

const BADGE_MAX_MS = 4000;

const BADGE_SHOW_DELAY_MS = 700;
let badgeShowTimer = null;
function _cancelBadgeShow() {
  if (badgeShowTimer) { clearTimeout(badgeShowTimer); badgeShowTimer = null; }
}
function _requestBadge(which) {
  _cancelBadgeShow();
  if (BADGES[which] && BADGES[which].classList.contains('visible')) { cancelBadgeHide(); return; }
  hideBadges();
  badgeShowTimer = setTimeout(() => { badgeShowTimer = null; _showBadge(which); }, BADGE_SHOW_DELAY_MS);
}
function _leaveControl() {
  _cancelBadgeShow();
  scheduleBadgeHide();
}

const BADGES = { dict: badgeDict, cmd: badgeCmd, app: badgeApp };

function hideBadges() {
  if (badgeHideTimer) { clearTimeout(badgeHideTimer); badgeHideTimer = null; }
  if (badgeMaxTimer)  { clearTimeout(badgeMaxTimer);  badgeMaxTimer  = null; }
  _cancelBadgeShow();
  for (const el of Object.values(BADGES)) el && el.classList.remove('visible');
}
function cancelBadgeHide() {
  if (badgeHideTimer) { clearTimeout(badgeHideTimer); badgeHideTimer = null; }
}
function scheduleBadgeHide(ms = 600) {
  if (badgeHideTimer) clearTimeout(badgeHideTimer);
  badgeHideTimer = setTimeout(hideBadges, ms);
}

function _badgesAllowed() {
  try {
    return !!pillHovered && cur === S.IDLE && !_notifyOwnsSurface();
  } catch { return false; }
}

function _syncBadges() {
  if (!_badgesAllowed()) hideBadges();
}

function _showBadge(which) {
  if (!_badgesAllowed()) return;
  if (!_movedSinceOpen) return;
  cancelBadgeHide();
  for (const [k, el] of Object.entries(BADGES)) {
    if (el) el.classList.toggle('visible', k === which);
  }
  if (badgeMaxTimer) clearTimeout(badgeMaxTimer);
  badgeMaxTimer = setTimeout(hideBadges, BADGE_MAX_MS);
}

btnDictation.addEventListener('mouseenter', () => { if (pill.classList.contains('mtg-controls')) return; _requestBadge('dict'); });
btnDictation.addEventListener('mouseleave', _leaveControl);
badgeDict.addEventListener('mouseenter', cancelBadgeHide);
badgeDict.addEventListener('mouseleave', scheduleBadgeHide);

btnCommand.addEventListener('mouseenter', () => _requestBadge('cmd'));
btnCommand.addEventListener('mouseleave', _leaveControl);
badgeCmd.addEventListener('mouseenter', cancelBadgeHide);
badgeCmd.addEventListener('mouseleave', scheduleBadgeHide);

const _appIconBtn = document.getElementById('appIconWrap');
if (_appIconBtn && badgeApp) {
  _appIconBtn.addEventListener('mouseenter', () => _requestBadge('app'));
  _appIconBtn.addEventListener('mouseleave', _leaveControl);
  badgeApp.addEventListener('mouseenter', cancelBadgeHide);
  badgeApp.addEventListener('mouseleave', scheduleBadgeHide);
}

let _meetingRecording = false;
const meetingPill = document.getElementById('meetingPill');
const mpTimer     = document.getElementById('mpTimer');
const mpStop      = document.getElementById('mpStop');

let _mpState           = 'hidden';
let _mpTimerInt        = null;
let _mpStartTime       = 0;
let _mpInteractiveHeld  = false;

function _mpVisible() { return !!meetingPill && meetingPill.classList.contains('show'); }
function _overMeetingPill(e) {
  if (!_mpVisible()) return false;
  const r = meetingPill.getBoundingClientRect();
  return e.clientX >= r.left && e.clientX <= r.right &&
         e.clientY >= r.top  && e.clientY <= r.bottom;
}

function _mpFormat(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function _mpStartTimer(elapsedMs = 0) {
  _mpStartTime = Date.now() - elapsedMs;
  if (mpTimer) mpTimer.textContent = _mpFormat(elapsedMs);
  if (_mpTimerInt) clearInterval(_mpTimerInt);
  const _stopLabel = () => {
    const t = _mpFormat(Date.now() - _mpStartTime);
    if (mpTimer) mpTimer.textContent = t;
    try { if (pill.classList.contains('mtg-controls')) { _paintMeetingBadges(t); btnCommand.setAttribute('aria-label', `Stop recording, ${t}`); } } catch {}
  };
  _stopLabel();
  _mpTimerInt = setInterval(_stopLabel, 1000);
}
function _paintMeetingBadges(time) {
  badgeCmd.innerHTML  = `<span class="badge-text">Stop recording${time ? ` · ${time}` : ''}</span>`;
}

function _mpStopTimer() {
  if (_mpTimerInt) { clearInterval(_mpTimerInt); _mpTimerInt = null; }
}

function _mpWantsShow(s) {
  if (s === 'hidden') return false;
  if (s === 'recording') return false;


  if (_notifyOwnsSurface()) return false;

  try { if (!pill.classList.contains('collapsed')) return true; } catch {}
  return pillHovered;
}

function _mpSyncVisibility() {
  if (!meetingPill) return;
  const want = _mpWantsShow(_mpState);
  const had = meetingPill.classList.contains('show');
  meetingPill.classList.toggle('show', want);
  if (want !== had) {
    console.log(`[meetings] meeting pill ${want ? 'shown' : 'hidden'} — state=${_mpState} hovered=${pillHovered}`);
  }
}

function _mpSetState(s) {
  if (_mpState !== s) console.log(`[meetings] meeting state → ${s}`);
  _mpState = s;
  try { pill.classList.toggle('mtg-rec', s === 'recording' || s === 'starting'); } catch {}
  try { pill.classList.toggle('mtg-controls', s === 'recording'); } catch {}
  if (s !== 'recording') {
    _mtgWaveReset();
    try { btnCommand.removeAttribute('aria-label'); } catch {}
    if (_badgeHtml.dict) badgeDict.innerHTML = _badgeHtml.dict;
    if (_badgeHtml.cmd)  badgeCmd.innerHTML  = _badgeHtml.cmd;
  } else {
    _paintMeetingBadges();
  }
  if (!meetingPill) return;
  meetingPill.classList.remove('starting', 'processing');
  if (s === 'hidden') { meetingPill.classList.remove('show'); return; }
  _mpSyncVisibility();
  if (s === 'starting')        meetingPill.classList.add('starting');
  else if (s === 'processing') meetingPill.classList.add('processing');
}

async function _mpShowRecording() {
  if (_mpState === 'recording') return;
  let elapsedMs = 0;
  try { const st = await window.floatAPI.meetingStats(); elapsedMs = st?.durationMs || 0; } catch {}
  _mpSetState('recording');
  _mpStartTimer(elapsedMs);
}

function _mpHide() {
  _mpStopTimer();
  _mpSetState('hidden');
}

if (mpStop) mpStop.addEventListener('click', (e) => {
  e.stopPropagation();
  if (_mpState !== 'recording') return;
  try { window.floatAPI.meetingStop(); } catch {}
});

try {
  window.floatAPI.onMeetingRecordingChanged((data) => {
    _meetingRecording = !!(data.recording || data.starting);
    if (data.starting)        { _mpStopTimer(); _mpSetState('starting'); }
    else if (data.recording)  _mpShowRecording();
    else if (data.processing) { _mpStopTimer(); _mpSetState('processing'); }
    else                      _mpHide();
  });
} catch {}

try {
  window.floatAPI.onMeetingFinished(() => {
    _meetingRecording = false;
    _mpHide();
  });
} catch {}

try {
  window.floatAPI.onMeetingCapWarning((d) => {
    const secs = (d && d.secondsLeft) || 60;
    const when = secs >= 60 ? '1 minute' : `${secs} seconds`;
    showDictToast(`Free plan — meeting ends in ${when}`, 8000, {
      tier: 'failure', icon: 'clock', tone: 'amber', key: 'meeting-cap',
    });
  });
} catch {}

const _mtgWave = document.getElementById('mtgWave');
const _mtgBars = _mtgWave ? Array.from(_mtgWave.children) : [];
const _MTG_SHAPE = [0.55, 0.85, 1, 0.8, 0.6];
let _mtgLevel = 0;
function _mtgWaveReset() {
  _mtgLevel = 0;
  try { _mtgSeq = { far: [], mic: [] }; _mtgNow.far = 0; _mtgNow.mic = 0; if (_mtgSeqTimer) { clearInterval(_mtgSeqTimer); _mtgSeqTimer = null; } } catch { }
  if (_mtgWave) _mtgWave.classList.add('idle');
  _mtgBars.forEach((b) => b.style.removeProperty('--h'));
}
function _mtgWaveDraw(v) {
  if (!_mtgWave) return;
  _mtgWave.classList.remove('idle');
  _mtgLevel = Math.max(v, _mtgLevel * 0.72);
  _mtgBars.forEach((b, i) => {
    const jitter = 0.8 + Math.random() * 0.4;
    const h = 3 + Math.min(1, _mtgLevel * _MTG_SHAPE[i] * jitter) * 15;
    b.style.setProperty('--h', `${h.toFixed(1)}px`);
  });
}
_mtgWaveReset();
let _mtgSeq = { far: [], mic: [] };
let _mtgSeqTimer = null;
const _mtgNow = { far: 0, mic: 0 };
function _mtgDrawBoth() { _mtgWaveDraw(Math.max(_mtgNow.far, _mtgNow.mic)); }
function _mtgPlaySeq(ch, seq, ms) {
  const q = _mtgSeq[ch];
  q.push(...seq);
  if (q.length > 25) _mtgSeq[ch] = q.slice(-13);
  if (_mtgSeqTimer) return;
  _mtgSeqTimer = setInterval(() => {
    if ((!_mtgSeq.far.length && !_mtgSeq.mic.length) || !pill.classList.contains('mtg-controls')) { clearInterval(_mtgSeqTimer); _mtgSeqTimer = null; return; }
    if (_mtgSeq.far.length) _mtgNow.far = _mtgSeq.far.shift();
    if (_mtgSeq.mic.length) _mtgNow.mic = _mtgSeq.mic.shift();
    _mtgDrawBoth();
  }, ms || 40);
}
try {
  window.floatAPI.onMeetingLevel?.((d) => {
    if (!d || (d.ch !== 'far' && d.ch !== 'mic') || !pill.classList.contains('mtg-controls')) return;
    const clamp = (v) => Math.max(0, Math.min(1, Number(v) || 0));
    if (Array.isArray(d.seq) && d.seq.length) { _mtgPlaySeq(d.ch, d.seq.map(clamp), Number(d.ms) || 40); return; }
    _mtgNow[d.ch] = clamp(d.v);
    _mtgDrawBoth();
  });
} catch {}

btnDictation.addEventListener('click', (e) => {
  e.stopPropagation();
  if (cur !== S.IDLE) return;
  if (pill.classList.contains('mtg-controls')) { try { stripOpen ? window.floatAPI.closeStrip() : window.floatAPI.openStrip(); } catch {} return; }
  if (_meetingRecording) { showDictToast('Meeting is using the mic', 2600, { tier: 'informational', icon: 'micOff', tone: 'amber', key: 'mic-blocked' }); return; }
  pill.classList.remove('mode-dictation', 'mode-command');
  pill.classList.add('mode-dictation');
  triggerClickFx('dict');
  animateFill('dict');
  try { window.floatAPI.triggerDictationDirect(); } catch {}
});

btnCommand.addEventListener('click', (e) => {
  e.stopPropagation();
  if (cur !== S.IDLE) return;
  if (pill.classList.contains('mtg-controls')) { if (_mpState === 'recording') { try { window.floatAPI.meetingStop(); } catch {} } return; }
  if (_meetingRecording) { showDictToast('Meeting is using the mic', 2600, { tier: 'informational', icon: 'micOff', tone: 'amber', key: 'mic-blocked' }); return; }
  pill.classList.remove('mode-dictation', 'mode-command');
  pill.classList.add('mode-command');
  triggerClickFx('cmd');
  animateFill('cmd');
  try { window.floatAPI.triggerCommandDirect(); } catch {}
});

let stripOpen = false;

document.getElementById('appIconWrap').addEventListener('click', (e) => {
  e.stopPropagation();
  if (cur !== S.IDLE) return;
  try { stripOpen ? window.floatAPI.closeStrip() : window.floatAPI.openStrip(); } catch {}
});

function _updateStripStateUI(open) {
  stripOpen = open;
}
try { window.floatAPI.onStripStateChange(({ open }) => _updateStripStateUI(open)); } catch {}

try { window.floatAPI.onPillStatus((d) => { try { setPillStatus(d || {}); } catch {} }); } catch {}
try { window.floatAPI.onPillBusyEnd(() => { try { if (cur === S.BUSY) returnToIdle(); } catch {} }); } catch {}

window._qm_pillBubble = (dir) => {
  const cls = dir === 'absorb' ? 'bubble-absorb' : 'bubble-release';
  pill.classList.remove('bubble-release', 'bubble-absorb');
  void pill.offsetWidth;
  pill.classList.add(cls);
  pill.addEventListener('animationend', () => pill.classList.remove(cls), { once: true });
};

const R = {
  idle:       document.getElementById('regionIdle'),
  listening:  document.getElementById('regionListening'),
  processing: document.getElementById('regionProcessing'),
  busy:       document.getElementById('regionBusy'),
  error:      document.getElementById('regionError'),
};
const pillGlyph    = document.getElementById('pillGlyph');
const pillBusyLbl  = document.getElementById('pillBusyLabel');
const pillProcLbl  = document.getElementById('pillProcLabel');
const pillShim     = document.getElementById('pillShim');
const pillFillBar  = document.getElementById('pillFillBar');

const _PG_FALLBACK = {
  file:     { c:'v', icon:'doc'    }, meeting: { c:'v', icon:'wave'  },
  screen:   { c:'v', icon:'screen' }, context: { c:'b', icon:'layers'},
  memory:   { c:'b', icon:'spark'  }, search:  { c:'t', icon:'magnifier', ring:true },
  file_gen: { c:'b', icon:'docPlus', ring:true }, thinking: { pulse:true },
};
const _PG_ICONS = {
  doc:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
  wave:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="9" x2="4" y2="15"/><line x1="9" y1="4" x2="9" y2="20"/><line x1="14" y1="7" x2="14" y2="17"/><line x1="19" y1="10" x2="19" y2="14"/></svg>',
  screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>',
  globe:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>',
  spark:  '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 2.5l1.9 5.9 5.9 1.9-5.9 1.9L12 18l-1.9-5.8L4.2 10.3l5.9-1.9L12 2.5z"/></svg>',
  magnifier: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  docPlus:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>',
};
function _pgVocab() {
  const v = window._qmPhaseVocab;
  return (v && v.PHASE && v.ICONS) ? v : { PHASE: _PG_FALLBACK, ICONS: _PG_ICONS };
}
function _modelMark(model) {
  const m = String(model || '').toLowerCase();
  if (/web\s*search|search(ing)?\b/.test(m)) return { web: true };
  try { const b = window.qmBrand && window.qmBrand.get(); if (b && b.enterprise) return { src: 'assets/icons/1-icon.png' }; } catch { }
  if (/claude|anthropic|opus|sonnet|haiku/.test(m)) return { src: 'assets/icons/claude-ai-icon.svg' };
  if (/gpt|openai|chatgpt|\bo[0-9]/.test(m))       return { src: 'assets/icons/chatgpt-icon.svg' };
  if (/gemini|google|palm/.test(m))                return { src: 'assets/icons/google-gemini-icon.svg' };
  if (/llama|meta/.test(m))                        return { src: 'assets/icons/meta-color.svg' };
  return { src: 'assets/icons/1-icon.png' };
}

const BUSY_STALL_MS = 60_000;
let _busyStallTimer = 0;
function _armBusyStall() {
  if (_busyStallTimer) clearTimeout(_busyStallTimer);
  _busyStallTimer = setTimeout(() => {
    _busyStallTimer = 0;
    if (cur !== S.BUSY) return;
    console.warn(`[pill] busy ${BUSY_STALL_MS}ms with no new phase — releasing the surface`);
    returnToIdle();
  }, BUSY_STALL_MS);
}
function _clearBusyStall() {
  if (_busyStallTimer) { clearTimeout(_busyStallTimer); _busyStallTimer = 0; }
}

let _lastPhase = null;
let _lastPhaseSig = '';
function setPillStatus({ phase = 'thinking', label = '', model = '' } = {}) {
  if (!pillGlyph || !pillBusyLbl) return;
  _lastPhase = { phase, label, model };
  const _sig = `${phase}|${label}|${model}`;
  if (_sig !== _lastPhaseSig) { _lastPhaseSig = _sig; _armBusyStall(); }
  if (cur !== S.BUSY) setState(S.BUSY);
  if (label) pillBusyLbl.textContent = label;

  if (phase === 'model') {
    const mk = _modelMark(model);
    pillGlyph.className = 'pm' + (mk.web ? ' web' : '');
    pillGlyph.innerHTML = mk.web ? _pgVocab().ICONS.globe : `<img src="${mk.src}" alt="">`;
    _pillShimTint('');
    _syncBusyWidth();
    return;
  }

  const V = _pgVocab();
  const p = V.PHASE[phase] || V.PHASE.thinking || { pulse: true };
  if (p.pulse) {
    pillGlyph.className = 'pg pulse';
    pillGlyph.innerHTML = '<i></i>';
  } else {
    pillGlyph.className = `pg ${p.c}${p.ring ? ' ring' : ''}`;
    pillGlyph.innerHTML = V.ICONS[p.icon] || '';
  }
  if (phase === 'file_gen') {
    if (pillShim) pillShim.style.display = 'none';
    if (pillFillBar && pillFillBar.style.display === 'none') {
      pillFillBar.style.display = 'block';
      void pillFillBar.offsetWidth;
    }
  } else {
    if (pillFillBar) pillFillBar.style.display = 'none';
    _pillShimTint(p.c === 't' ? 'teal' : p.c === 'v' ? 'violet' : '');
  }
  _syncBusyWidth();
}
let _assist = null;
let _assistDoneTimer = 0;
function _assistStopBtn() {
  let b = document.getElementById('pillAssistStop');
  if (!b) {
    b = document.createElement('button');
    b.id = 'pillAssistStop';
    b.type = 'button';
    b.className = 'qmrun-stop pill-assist-stop';
    b.title = 'Stop (Esc)';
    b.setAttribute('aria-label', 'Stop QuickMind Assistant');
    b.innerHTML = '<i></i>';
    b.addEventListener('click', (e) => { e.stopPropagation(); try { window.floatAPI.assistantStop(); } catch { } });
    const region = document.getElementById('regionBusy');
    if (region) region.appendChild(b);
  }
  return b;
}
function _applyAssist() {
  const s = _assist;
  if (!s || !pillGlyph || !pillBusyLbl) return;
  if (cur !== S.IDLE && cur !== S.BUSY) return;
  try { window.QMSurface?.setTurnActive(true); } catch { }
  if (cur !== S.BUSY) setState(S.BUSY);
  _clearBusyStall();
  _lastPhase = null;
  _lastPhaseSig = '';
  pillBusyLbl.textContent = s.label || 'Working…';
  pillGlyph.className = 'pm qm-assist-glyph';
  pillGlyph.innerHTML = s.glyph || '';
  _assistStopBtn().hidden = !!s.done;
  pill.classList.add('qm-assist');
  pill.classList.toggle('qm-assist-turn', !!s.turn);
  if (pillFillBar) pillFillBar.style.display = 'none';
  if (pillShim) pillShim.style.display = s.done ? 'none' : 'block';
  _syncBusyWidth();
}
function _endAssist() {
  _assist = null;
  pill.classList.remove('qm-assist', 'qm-assist-turn');
  const b = document.getElementById('pillAssistStop');
  if (b) b.hidden = true;
}
function setPillAssistant(s = {}) {
  clearTimeout(_assistDoneTimer);
  if (s.done) {
    _assist = { ...s, turn: false };
    _applyAssist();
    _assistDoneTimer = setTimeout(() => { _endAssist(); if (cur === S.BUSY) returnToIdle(); }, 6000);
    return;
  }
  if (!s.live) {
    if (_assist) { _endAssist(); if (cur === S.BUSY) returnToIdle(); }
    return;
  }
  _assist = { ...s };
  _applyAssist();
}
window.setPillAssistant = setPillAssistant;
pill.addEventListener('click', (e) => {
  if (!_assist || cur !== S.BUSY || (e.target && e.target.closest && e.target.closest('#pillAssistStop'))) return;
  try { window.floatAPI.openStrip(); } catch { }
});

let _busyWidthRaf = 0;
function _syncBusyWidth() {
  if (_busyWidthRaf) cancelAnimationFrame(_busyWidthRaf);
  _busyWidthRaf = requestAnimationFrame(() => {
    _busyWidthRaf = 0;
    if (cur !== S.BUSY) return;
    try {
      if (!pillBusyLbl || !pillGlyph) return;
      const want = window.QMSurface?.naturalWidth?.() || 0;
      if (!(want > 0)) return;
      try { window.QMSurface?.paintBusyWidth(want); } catch {}
      _askForBusyWindow(want);
    } catch {}
  });
}


let _busyFitTimer = 0;
let _busyFitTries = 0;
function _askForBusyWindow(want) {
  const core = window.QMNotifyCore;
  const need = core ? core.windowWidthFor(want) : want + 16;
  try { window.floatAPI.setBusyWidth(need); } catch {}
  if (_busyFitTimer) { clearTimeout(_busyFitTimer); _busyFitTimer = 0; }
  const check = () => {
    _busyFitTimer = 0;
    if (cur !== S.BUSY) { _busyFitTries = 0; return; }
    const room = core ? core.contentCapWidth(window.innerWidth || 0)
                      : Math.max(0, (window.innerWidth || 0) - 16);
    if (want <= room) { _busyFitTries = 0; return; }
    try { window.floatAPI.setBusyWidth(need); } catch {}
    if (++_busyFitTries < 8) _busyFitTimer = setTimeout(check, 120);
  };
  _busyFitTimer = setTimeout(check, 120);
}
try {
  window.addEventListener('resize', () => {
    if (!_busyFitTimer) return;
    if (cur === S.BUSY) { clearTimeout(_busyFitTimer); _busyFitTimer = 0; _syncBusyWidth(); }
  });
} catch {}

function _pillShimTint(tint) {
  if (!pillShim) return;
  pillShim.className = 'pshim' + (tint ? ' ' + tint : '');
  pillShim.style.display = 'block';
}
window._qm_setPillStatus = setPillStatus;
try {
  window.QMSurface?.onRepaint(() => { if (_lastPhase) setPillStatus(_lastPhase); });
} catch {}

function setState(state, opts = {}) {
  const _prev = cur;
  cur = state;
  try { _syncBadges(); } catch {}
  try { window.floatAPI.reportPillListening?.(state === S.LISTENING); } catch {}
  try { window.floatAPI.reportPillBusy?.(state === S.BUSY); } catch {}
  try {
    window.QMSurface?.setState(
      state === S.IDLE       ? (pillHovered ? 'pill' : 'bar') :
      state === S.LISTENING  ? (pill.classList.contains('mode-dictation') ? 'dictation' : 'command') :
      state === S.PROCESSING ? 'processing' :
      state === S.BUSY       ? 'busy' :
      state === S.ERROR      ? 'error' : 'bar'
    );
  } catch {}
  Object.values(R).forEach(r => r.classList.remove('visible'));
  pill.classList.remove('state-listening', 'state-processing', 'state-error', 'state-busy');
  shimmer.style.display = 'none';
  if (state !== S.BUSY) {
    if (pillShim)    pillShim.style.display = 'none';
    if (pillFillBar) pillFillBar.style.display = 'none';
    _clearBusyStall();
  } else if (_prev !== S.BUSY) {
    _armBusyStall();
  }
  const _wasMeasured = (_prev === S.BUSY);
  const _isMeasured  = (state === S.BUSY);
  if (_wasMeasured && !_isMeasured) {
    if (_busyFitTimer) { clearTimeout(_busyFitTimer); _busyFitTimer = 0; }
    _busyFitTries = 0;
    try { window.floatAPI.setBusyWidth(0); } catch {}
  }
  stopBtn.style.display = 'none';
  cancelBtn.classList.toggle('visible', state !== S.IDLE);

  switch (state) {
    case S.IDLE:
      R.idle.classList.add('visible');
      resetFill();
      hideBadges();
      if (!pillHovered) {
        pill.classList.add('collapsed');
        try { window.floatAPI.setInteractive(false); } catch {}
      }
      break;

    case S.LISTENING:
      pill.classList.remove('collapsed');
      R.listening.classList.add('visible');
      pill.classList.add('state-listening');
      if (voiceMode === 'hands-free' || _relayingStripMic) stopBtn.style.display = 'flex';
      try { window.floatAPI.setInteractive(true); } catch {}
      break;

    case S.PROCESSING:
      pill.classList.remove('collapsed');
      R.processing.classList.add('visible');
      pill.classList.add('state-processing');
      shimmer.style.display = 'block';
      if (pillProcLbl) pillProcLbl.textContent = opts.label || 'Polishing…';
      try { window.floatAPI.setInteractive(true); } catch {}
      break;

    case S.BUSY:
      pill.classList.remove('collapsed');
      R.busy.classList.add('visible');
      pill.classList.add('state-busy');
      if (pillShim && pillFillBar && pillFillBar.style.display === 'none') pillShim.style.display = 'block';
      break;

    case S.ERROR:
      pill.classList.remove('collapsed');
      R.error.classList.add('visible');
      pill.classList.add('state-error');
      if (_errorTimer) clearTimeout(_errorTimer);
      _errorTimer = setTimeout(returnToIdle, 2400);
      break;
  }
}

/* ── Dictation relay: the strip shows the recording the pill can't ─────────
   With the strip EXPANDED, a dictation runs in this (hidden) pill layer and
   used to be INVISIBLE — mic live, no indicator anywhere, and the result
   pastes into another app. Command mode already solved this (strip-cmd-
   listening → the strip's listening pill); dictation now uses the SAME
   capsule via the strip module's window._qmStripDict hook (one document, no
   IPC). The strip's ✓/× already route to this recording (strip:pill-stop →
   hands-free-stop, strip:pill-cancel → pill-cancel-via-escape). The paste
   confirmation comes from MAIN ('strip-dict-done', sent after the actual
   paste) — except snippet expansions, which confirm optimistically here. */
let _dictStripRelay = false;
function _dictStripHide()   { if (!_dictStripRelay) return; _dictStripRelay = false; try { window._qmStripDict?.hide(); } catch {} }
function _dictStripPasted() { if (!_dictStripRelay) return; _dictStripRelay = false; try { window._qmStripDict?.pasted(window._appName || ''); } catch {} }

let _errorTimer = null;

window.__qmClearPillError = function () {
  if (cur !== S.ERROR) return false;
  if (_errorTimer) { clearTimeout(_errorTimer); _errorTimer = null; }
  returnToIdle();
  return true;
};

function returnToIdle() {
  if (_errorTimer) { clearTimeout(_errorTimer); _errorTimer = null; }
  try { window.QMSound && window.QMSound.hold(false); } catch { }
  try { window.QMSurface?.setTurnActive(false); } catch {}
  _lastPhase = null;
  _lastPhaseSig = '';
  _clearBusyStall();
  try { window.floatAPI.disarmEscapeGuard(); } catch {}
  _dictStripHide();
  pttStopPending = false;
  _startSeq++;
  if (!_relayingStripMic) stopRec();
  pill.classList.remove('mode-dictation', 'mode-command', 'relay-mode');
  setState(S.IDLE);
  if (!_relayingStripMic) _notifyIdle();
  if (_assist) _applyAssist();
}

cancelBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (_relayingStripMic) {
    _relayingStripMic = false;
    pill.classList.remove('relay-mode', 'mode-dictation', 'mode-command');
    _stopRelayBars();
    setState(S.IDLE);
    try { window.floatAPI.stripRelayCancel(); } catch {}
    return;
  }
  cancelRecording();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && cur !== S.IDLE) cancelRecording();
});

async function _cleanRawDictation({ rawText, confidence, appName, recStartTime, mime }) {
  let transcript = '';
  try {
    const local = await window.floatAPI.localCleanup({
      rawText, confidence, appContext: appName || '', isDict: true,
    });
    if (local.fast) transcript = (local.text || '').trim();
  } catch {}
  if (transcript) return { transcript, snippet: '' };

  let data = null;
  try {
    data = await window.floatAPI.transcribeAudio(null, mime || '', {
      clean: true,
      appContext: appName || '',
      recStartTime: recStartTime || undefined,
      rawText,
    });
  } catch (err) {
    console.warn(`[dictation] the cleanup did not come back (${(err && err.message) || err}): pasting the words as heard`);
  }
  const cleaned = data?.transcript?.trim() || '';
  if (cleaned || data?.snippetExpansion) {
    return { transcript: cleaned, snippet: data?.snippetExpansion || '' };
  }
  try {
    const local = await window.floatAPI.localCleanup({
      rawText, confidence, appContext: appName || '', isDict: true, force: true,
    });
    if (local && local.fast && (local.text || '').trim()) return { transcript: local.text.trim(), snippet: '' };
  } catch {}
  return { transcript: String(rawText || '').trim(), snippet: '' };
}

let _recoverOnCancel = false;
function cancelRecording() {
  _recoverOnCancel = cur === S.LISTENING
    && _useStreaming
    && spoken
    && !(window._pillMode === 'command' || window._pillMode === 'follow-up');
  cancelled = true; chunks = [];
  returnToIdle();
  try { window.floatAPI.cancelCommand(); } catch {}
}

let actx = null, analyserNode = null;

function startLevel(stream) {
  try {
    actx = _lookCtx();
    const src = actx.createMediaStreamSource(stream);
    analyserNode = actx.createAnalyser();
    analyserNode.fftSize = 512;
    analyserNode.smoothingTimeConstant = 0.75;
    src.connect(analyserNode);
    _waveBind();
    try { window.QMWave && window.QMWave.drive(analyserNode); } catch {}
    try {
      let _lastLevelSend = 0;
      window.QMWave && window.QMWave.onLevel && window.QMWave.onLevel((rms) => {
        const now = Date.now();
        if (now - _lastLevelSend < 33) return;
        _lastLevelSend = now;
        try { window.floatAPI && window.floatAPI.reportDictationLevel && window.floatAPI.reportDictationLevel(rms); } catch {}
      });
    } catch {}
  } catch {}
}

function _waveBind() {
  try {
    const W = window.QMWave;
    if (W) W.bind(document.querySelectorAll('.wave-bar'), W.PILL);
  } catch {}
}

function stopLevel() {
  try {
    const W = window.QMWave;
    if (W) { W.release(analyserNode); W.unbind(document.querySelectorAll('.wave-bar')); W.onLevel && W.onLevel(null); }
  } catch {}
  try { window.floatAPI && window.floatAPI.reportDictationLevel && window.floatAPI.reportDictationLevel(0); } catch {}
  if (actx)   { try { actx.close(); } catch {} actx = null; analyserNode = null; }
  document.querySelectorAll('.wave-bar').forEach(b => { b.style.height = '4px'; });
}

let rec = null, chunks = [], vadInt = null, vadCtx = null,
    lastSpeak = null, spoken = false, noSpeakTO = null, speechFrames = 0;
let pttStopPending = false;
let cancelled = false;
let vadSilMs  = 1500;
let voiceMode = 'hands-free';
window._micOpenTime = 0;

let _hotkeyTake = 0;
function _notifyIdle() {
  const id = _hotkeyTake;
  _hotkeyTake = 0;
  try { window.floatAPI.notifyIdle(id); } catch {}
}
function _isThisTake(id) { return !id || id === _hotkeyTake; }


function _soundMode() {
  return (window._pillMode === 'command' || window._pillMode === 'follow-up')
    ? 'command' : 'dictation';
}
function playStartSound() {
  try { window.QMSound && window.QMSound.play(_soundMode(), 'start'); } catch {}
}
function playStopSound() {
  try { window.QMSound && window.QMSound.play(_soundMode(), 'done'); } catch {}
}
function _logSoundDelay(dir, t0) {
  try {
    if (!t0) return;
    const S = window.QMSound;
    console.log(`[sound] ${_soundMode()} ${dir}: ${Date.now() - t0}ms after the key (${S && S.isAwake && S.isAwake() ? 'warm' : 'cold'})`);
  } catch { }
}

let _mimeType = '';

const MIC_CONSTRAINTS = {
  audio: {
    sampleRate:       { ideal: 16000 },
    channelCount:     { ideal: 1 },
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl:  true,
  }
};

function _pickMime() {
  return MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
    : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
    : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
}

const _mic = window.QMReadyMic ? window.QMReadyMic.createReadyMic({
  getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
  enumerateDevices: () => navigator.mediaDevices.enumerateDevices(),
  makeContext: () => window.QMReadyMic.quietContext(window.AudioContext || window.webkitAudioContext),
  constraints: MIC_CONSTRAINTS.audio,
  savedId: () => { try { return localStorage.getItem('qm_mic_device') || ''; } catch { return ''; } },
  policyInputs: () => window.floatAPI.micReadyInputs(),
  log: (line) => console.log(line),
}) : null;

function _lookCtx() {
  const AC = window.AudioContext || window.webkitAudioContext;
  return window.QMReadyMic ? window.QMReadyMic.quietContext(AC) : new AC();
}

let _useStreaming = false;

let _startSeq = 0;

function _giveBackUnstarted(takeId) {
  try { _mic.endTake(takeId); } catch { }
  try { if (!(_mic.status && _mic.status().keep)) _mic.release('its take ended before it opened'); } catch { }
}

async function startRec() {
  if (cur !== S.IDLE) return;
  const _seq = ++_startSeq;
  const _mine = () => _seq === _startSeq && cur === S.LISTENING;
  const _keyAt = window._hotkeyAt || Date.now();
  const _live = !!(_mic && _mic.isLive());
  const micPromise = _mic ? _mic.acquire()
    : Promise.reject(Object.assign(new Error('lib/readyMic.js did not load'), { name: 'NotReadableError' }));
  try { window.QMSound && window.QMSound.prime(); } catch {}
  _logSoundDelay('start', window._hotkeyAt);
  window._hotkeyAt = 0;
  if (_live) playStartSound();
  try { window.QMSound && window.QMSound.hold(true); } catch { }
  setState(S.LISTENING);
  let _takeId = 0;
  try {
    if (!_mimeType) _mimeType = _pickMime();
    const _m = await micPromise;
    _takeId = _m.take;
    if (!_mine()) {
      console.log('[dictation] the take ended before its mic opened: no stream, the mic given back');
      _giveBackUnstarted(_takeId);
      return;
    }
    try { window.floatAPI.micLive(true); } catch { }
    if (!_live) playStartSound();
    const mt = _mimeType || 'audio/webm;codecs=opus';
    const streamPromise = (async () => {
      try { return await window.floatAPI.startStream(mt); } catch { return false; }
    })();

    const _preRoll = await _mic.beginTake({ keyAt: _keyAt });
    if (!_mine()) {
      _mic.endTake(_takeId);
      streamPromise.then((ok) => { if (ok) try { window.floatAPI.abortStream(); } catch { } }).catch(() => {});
      return;
    }
    rec = new MediaRecorder(_m.recordStream, { mimeType: _mimeType, audioBitsPerSecond: 64000 });
    rec._preRollMs = _preRoll;
    rec._take = _m.take;
    const _thisRec = rec;
    const mime = rec.mimeType || 'audio/mp4';
    chunks = []; spoken = false; lastSpeak = null; cancelled = false; speechFrames = 0;
    rec._procCleanup = () => {};

    let _lastChunkPromise = null;
    _useStreaming = false;
    let _sentUpTo = 0;
    const _flushToStream = () => {
      if (!_useStreaming) return;
      for (; _sentUpTo < chunks.length; _sentUpTo++) {
        const blob = chunks[_sentUpTo];
        _lastChunkPromise = blob.arrayBuffer().then(ab => {
          try { window.floatAPI.sendChunk(ab); } catch {}
        });
      }
    };
    streamPromise.then((ok) => {
      _useStreaming = !!ok;
      if (ok) _flushToStream();
    }).catch(() => {});

    rec.ondataavailable = e => {
      if (!e.data?.size) return;
      chunks.push(e.data);
      _flushToStream();
    };

    rec.onstop = async () => {
      try { window.floatAPI.disarmEscapeGuard(); } catch {}
      if (_lastChunkPromise) { await _lastChunkPromise; _lastChunkPromise = null; }
      stopLevel(); clearVAD();
      if (rec._procCleanup) rec._procCleanup();
      _mic.endTake(_thisRec._take);
      if (cancelled) {
        cancelled = false; chunks = [];
        if (_useStreaming) {
          const _hold = _recoverOnCancel;
          _recoverOnCancel = false;
          try {
            if (_hold) window.floatAPI.holdStream({ appName: window._appName || '' });
            else window.floatAPI.abortStream();
          } catch {}
        }
        _recoverOnCancel = false;
        return;
      }
      if (!chunks.length || !spoken) {
        if (_useStreaming) try { window.floatAPI.abortStream(); } catch {}
        _dictStripHide();
        const _heldMs = (_thisRec._stopAsked || Date.now()) - (window._micOpenTime || 0);
        if (_heldMs < QUICK_TAKE_BACK_MS) { returnToIdle(); return; }
        _notifyIdle();
        setState(S.ERROR, { message: 'Nothing heard' });
        try { window.floatAPI.reportPillError?.('nothing-heard'); } catch {}
        return;
      }

      const isDict = !(window._pillMode === 'command' || window._pillMode === 'follow-up');
      setState(S.PROCESSING, { label: isDict ? 'Polishing…' : 'Transcribing…' });
      try { window.floatAPI.notifyProcessing(); } catch {}
      if (_dictStripRelay) try { window._qmStripDict?.processing(); } catch {}
      let transcript = '';

      try {
        if (_useStreaming) {
          const streamResult = await window.floatAPI.stopStream();
          if (streamResult && streamResult.text) {
            if (isDict) {
              const out = await _cleanRawDictation({
                rawText: streamResult.text,
                confidence: streamResult.confidence,
                appName: window._appName,
                recStartTime: window._micOpenTime,
                mime,
              });
              transcript = out.transcript;
              if (out.snippet) {
                window.floatAPI.pasteSnippet(out.snippet);
                _dictStripPasted();
                _notifyIdle();
                returnToIdle(); return;
              }
            } else {
              transcript = streamResult.text.trim();
            }
          }
        }

        if (!transcript) {
          try {
            const freshDict = (await window.floatAPI.getDictionary() || []).map(d => d.word);
            const basePrompt = window._baseWhisperPrompt || '';
            window._whisperPrompt = [basePrompt, freshDict.join(', ')].filter(Boolean).join('. ');
          } catch {}
          const blob = new Blob(chunks, { type: mime });
          const ab   = await blob.arrayBuffer();
          const data = await window.floatAPI.transcribeAudio(ab, mime, {
            clean: isDict,
            appContext: window._appName || '',
            recStartTime: window._micOpenTime,
            whisperPrompt: window._whisperPrompt || '',
          });
          transcript = data?.transcript?.trim() || '';
          if (data?.snippetExpansion) {
            window.floatAPI.pasteSnippet(data.snippetExpansion);
            _dictStripPasted();
            _notifyIdle();
            returnToIdle(); return;
          }
        }
      } catch {
        _dictStripHide();
        _notifyIdle();
        setState(S.ERROR, { message: 'Transcription failed' });
        try { window.floatAPI.reportPillError?.('transcription-failed'); } catch {}
        return;
      }

      if (!transcript) {
        _dictStripHide();
        _notifyIdle();
        setState(S.ERROR, { message: 'Nothing heard' });
        try { window.floatAPI.reportPillError?.('nothing-heard'); } catch {}
        return;
      }

      if (window._pillMode === 'command' || window._pillMode === 'follow-up') {
        window.floatAPI.startCommandStream({
          screenContext: window._screenContext || '',
          transcript, mode: window._pillMode,
          conversation: window._conversation || [],
        });
        try { window.QMSurface?.setTurnActive(true); } catch {}
        pttStopPending = false;
        if (!_relayingStripMic) stopRec();
        setPillStatus({ phase: 'thinking', label: 'Thinking…' });
        if (!_relayingStripMic) _notifyIdle();
        return;
      }
      window.floatAPI.sendTranscript(transcript.split('\n').map(l => l.trimStart()).join('\n').trim(), window._micOpenTime);
      _dictStripRelay = false;
      returnToIdle();
    };

    window._micOpenTime = Date.now();
    rec.start(100);
    try {
      const deaf = Math.max(0, Math.round(Date.now() - _preRoll - _keyAt));
      if (deaf > 150) console.warn(`[dictation] deaf window ${deaf}ms — "${_m.label}" opened ${deaf}ms after the key; words said before that are not in the take`);
      else console.log(`[dictation] live ${deaf}ms after the key (reached back ${_preRoll}ms, "${_m.label}" ${_live ? 'kept ready' : 'opened on the press'})`);
    } catch {}
    startLevel(_m.stream); setupVAD(_m.stream);
    const noSpeakMs = voiceMode === 'hands-free' ? 30000 : 10000;
    noSpeakTO = setTimeout(() => { if (!spoken) returnToIdle(); }, noSpeakMs);
    if (pttStopPending) { pttStopPending = false; cancelled = true; chunks = []; clearVAD(); rec.stop(); returnToIdle(); return; }
  } catch (err) {
    if (_seq !== _startSeq) {
      if (_takeId) _giveBackUnstarted(_takeId);
      console.log(`[dictation] a take that had ended met a mic error: ${(err && err.name) || '?'}`);
      return;
    }
    if (_takeId) try { _mic.endTake(_takeId); } catch { }
    else try { window.floatAPI.micLive(false); } catch { }
    const name = err?.name || '?';
    const missing = name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError';
    setState(S.ERROR, { message: missing ? 'No microphone found' : 'Mic access denied' });
    try { window.floatAPI.reportPillError?.(`mic:${name}:${(err?.message || '').slice(0, 120)}`); } catch {}
  }
}

function setupVAD(stream) {
  try {
    vadCtx = _lookCtx();
    const src = vadCtx.createMediaStreamSource(stream);
    const van = vadCtx.createAnalyser();
    van.fftSize = 2048; src.connect(van);
    const freqData = new Uint8Array(van.frequencyBinCount);
    const binHz    = vadCtx.sampleRate / van.fftSize;
    const speechLo = Math.floor(300  / binHz);
    const speechHi = Math.floor(3000 / binHz);
    const SPEECH_MIN_ENERGY = 400;
    const SPEECH_RATIO_THR  = 0.28;
    const MIN_FRAMES = 3;
    let consecutiveAbove = 0;

    vadInt = setInterval(() => {
      van.getByteFrequencyData(freqData);
      let speechE = 0, totalE = 0;
      for (let i = 0; i < freqData.length; i++) {
        totalE += freqData[i];
        if (i >= speechLo && i <= speechHi) speechE += freqData[i];
      }
      const ratio    = totalE > 0 ? speechE / totalE : 0;
      const isSpeech = speechE > SPEECH_MIN_ENERGY && ratio > SPEECH_RATIO_THR;

      if (isSpeech) {
        consecutiveAbove++;
        if (!spoken && consecutiveAbove >= MIN_FRAMES) {
          spoken = true;
          if (noSpeakTO) { clearTimeout(noSpeakTO); noSpeakTO = null; }
        }
        if (spoken) lastSpeak = Date.now();
      } else {
        consecutiveAbove = 0;
        if (spoken && lastSpeak && voiceMode !== 'hands-free' && voiceMode !== 'hold' && voiceMode !== 'push-to-talk' &&
            (Date.now() - lastSpeak) > vadSilMs) {
          stopRec(); return;
        }
      }
    }, 80);
  } catch {}
}

function clearVAD() {
  if (vadInt)   { clearInterval(vadInt); vadInt = null; }
  if (noSpeakTO){ clearTimeout(noSpeakTO); noSpeakTO = null; }
  if (vadCtx)   { try { vadCtx.close(); } catch {} vadCtx = null; }
}

const TAIL_FLUSH_MS = 300;

function _cutAfterMs(r) {
  return TAIL_FLUSH_MS + ((r && r._preRollMs) || 0);
}

const QUICK_TAKE_BACK_MS = 600;

function stopRec(opts) {
  const flush = !!(opts && opts.flush);
  clearVAD();
  const r = rec;
  if ((!r || r.state === 'inactive') && flush && cur === S.LISTENING && !_relayingStripMic) {
    pttStopPending = true;
    return;
  }
  if (r && r.state !== 'inactive' && !r._stopAsked) {
    r._stopAsked = Date.now();
    playStopSound();
    if (flush) {
      setTimeout(() => { if (r.state !== 'inactive') r.stop(); }, _cutAfterMs(r));
    } else {
      r.stop();
    }
  } else if (r && r.state !== 'inactive' && !flush) {
    r.stop();
  }
}

stopBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (_relayingStripMic) {
    _relayingStripMic = false;
    pill.classList.remove('relay-mode', 'mode-dictation', 'mode-command');
    setState(S.IDLE);
    try { window.floatAPI.stripRelayStop(); } catch {}
    return;
  }
  stopRec({ flush: true });
});


function _notifier() {
  if (window.QMNotify) return window.QMNotify;
  try {
    const core = window.QMNotifyCore;
    if (core && core.installPillDriver) {
      const d = core.installPillDriver(document, window);
      if (d) {
        console.warn('[qn] the notifier was not up at push time — installed it now');
        return d;
      }
    }
  } catch (e) {
    try { console.error('[qn] late notifier install failed', e && e.message, e); } catch { }
  }
  try { console.error('[qn] NO NOTIFIER — dropping this notification rather than drawing a second design'); } catch { }
  try { window.floatAPI.notifyTrace({ id: 'push', tier: '-', route: 'DROPPED — no notifier' }); } catch { }
  return null;
}

function _notify(item) {
  const n = _notifier();
  if (!n) return false;
  try { n.push(item); return true; } catch (e) {
    try { console.error('[qn] push failed', e); } catch { }
    return false;
  }
}

function showDictToast(message, durationMs = 3000, opts = {}) {
  const tier = opts.tier || (durationMs <= 2500 ? 'ambient' : 'informational');
  _notify({
    tier,
    title: message,
    icon: opts.icon,
    tone: opts.tone,
    key: opts.key,
  });
}


async function init() {
  try {
    const s = await window.floatAPI.getSettings();
    vadSilMs  = s.vadSilenceMs || 1500;
    window._baseWhisperPrompt = s.whisperPrompt || '';
    let dictWords = [];
    try { dictWords = (await window.floatAPI.getDictionary() || []).map(d => d.word); } catch {}
    window._dictionaryWords = dictWords;
    const dictPrompt = dictWords.length ? dictWords.join(', ') : '';
    window._whisperPrompt = [window._baseWhisperPrompt, dictPrompt].filter(Boolean).join('. ');
    let _stripHotkey = '';
    try { _stripHotkey = (await window.stripAPI?.getStripSettings?.())?.stripHotkey || ''; } catch {}
    setHotkeyBadges(
      s.dictationShortcut || (_IS_MAC_PLATFORM ? 'Fn' : 'RightAlt'),
      s.shortcut          || (_IS_MAC_PLATFORM ? 'RightCommand' : 'RightCtrl'),
      _stripHotkey
    );
  } catch {}

  try {
    window.floatAPI.onAppContext(({ apps, currentFocusedExe }) => {
      if (!apps || !apps.length) return;
      const focused = currentFocusedExe
        ? apps.find(a => a.id === currentFocusedExe) || apps[0]
        : apps[0];
      _pillFocusedApp = focused;
      _paintAppIcon();
      if (_dictStripRelay) {
        const name = (focused && (focused.displayName || focused.name)) || '';
        if (name && name !== window._appName) {
          window._appName = name;
          try { window._qmStripDict?.retarget(name); } catch {}
        }
      }
    });
  } catch {}

  try { window.floatAPI.onPttStop((d) => {
    if (!_isThisTake(d && d.takeId)) return;
    const holdMs = Date.now() - (window._micOpenTime || Date.now());
    if (holdMs < 300 && !spoken) {
      cancelled = true; chunks = [];
      if (rec && rec.state !== 'inactive') { clearVAD(); rec.stop(); }
      returnToIdle();
      return;
    }
    const r = rec;
    if (r && r.state !== 'inactive') {
      if (r._stopAsked) return;
      r._stopAsked = Date.now();
      clearVAD();
      _logSoundDelay('stop', d && d.t0);
      playStopSound();
      setTimeout(() => { if (r.state !== 'inactive') r.stop(); }, _cutAfterMs(r));
    } else if (cur === S.LISTENING) {
      pttStopPending = true;
    }
  }); } catch {}
  try { window.floatAPI.onHandsFreeStop((d) => {
    if (!_isThisTake(d && d.takeId)) return;
    _logSoundDelay('stop', d && d.t0);
    stopRec({ flush: true });
  }); } catch {}

  try { window.floatAPI.onLockHandsFree?.((d) => {
    if (!_isThisTake(d && d.takeId) || cur !== S.LISTENING || _relayingStripMic) return;
    voiceMode = 'hands-free';
    stopBtn.style.display = 'flex';
    if (noSpeakTO && !spoken) {
      clearTimeout(noSpeakTO);
      noSpeakTO = setTimeout(() => { if (!spoken) returnToIdle(); }, 30000);
    }
  }); } catch {}

  try { window.floatAPI.onTapAlone?.((d) => {
    if (!_isThisTake(d && d.takeId) || cur !== S.LISTENING || _relayingStripMic) return;
    cancelled = true; chunks = [];
    if (rec && rec.state !== 'inactive') rec._stopAsked = Date.now();
    returnToIdle();
    if (!(d && d.replaced)) { try { window.floatAPI.cancelCommand(); } catch {} }
    if (d && d.hint) {
      showDictToast('Hold to talk · double-tap for hands-free', 2600,
        { tier: 'informational', icon: 'info', tone: 'neutral', key: 'voice-gesture-hint' });
    }
  }); } catch {}
  try {
    window.floatAPI.onReleaseMic(() => {
      if ((rec && rec.state !== 'inactive') || cur === S.LISTENING) return;
      if (_mic) _mic.releaseForMusic();
    });
  } catch { }
  try {
    window.floatAPI.onSoundWarm(() => {
      try { window.QMSound && window.QMSound.warm(); } catch { }
    });
  } catch { }

  try { window.floatAPI.onEscapeCancel(() => {
    if (cur !== S.IDLE) cancelRecording();
  }); } catch {}

  try { window.floatAPI.onDictationRestore(async ({ rawText, confidence, appName }) => {
    if (cur !== S.IDLE) return;
    if (!rawText) return;
    setState(S.PROCESSING, { label: 'Restoring…' });
    try {
      const out = await _cleanRawDictation({ rawText, confidence, appName, mime: '' });
      if (out.snippet) {
        window.floatAPI.pasteSnippet(out.snippet);
        _notifyIdle();
        returnToIdle(); return;
      }
      if (!out.transcript) {
        setState(S.ERROR, { message: 'Nothing to restore' });
        return;
      }
      window.floatAPI.sendTranscript(
        out.transcript.split('\n').map(l => l.trimStart()).join('\n').trim(),
        null,
        { restored: true, restoreApp: appName || '' },
      );
      _notifyIdle();
      returnToIdle();
    } catch {
      setState(S.ERROR, { message: 'Restore failed' });
    }
  }); } catch {}


  try { window.floatAPI.onIndentChanged(({ level }) => {
    showDictToast(level === 0 ? 'Indent: off' : `Indent: ${level} level${level > 1 ? 's' : ''}`,
      1400, { tier: 'ambient', icon: 'indent', tone: 'neutral', key: 'indent' });
  }); } catch {}

  setState(S.IDLE);
}

if (_mic) {
  try { _mic.watch({ mediaDevices: navigator.mediaDevices, window }); } catch { }
  try { window.floatAPI.onMicReadyChanged(() => { _mic.refresh('the setting changed'); }); } catch { }
  setTimeout(() => { _mic.refresh('launch'); }, 1500);
}

try {
  window.floatAPI.onStartRecording((config = {}) => {
    if (cur !== S.IDLE) {
      if (cur === S.LISTENING && !_relayingStripMic && !config.takeId && (config.voiceMode || voiceMode) === 'hands-free') {
        stopRec({ flush: true });
      } else {
        try { window.floatAPI.notifyStartRefused?.(config.takeId || 0); } catch { }
      }
      return;
    }
    window._pillMode      = config.mode || 'dictation';
    window._hotkeyAt      = config.t0 || 0;
    window._screenContext = config.screenContext || '';
    window._appName       = config.appName || '';
    window._conversation  = Array.isArray(config.conversation) ? config.conversation : [];
    voiceMode = config.voiceMode === 'hold' ? 'hold' : 'hands-free';
    _hotkeyTake = Number(config.takeId) || 0;

    pill.classList.remove('mode-dictation', 'mode-command');
    if (window._pillMode === 'dictation') pill.classList.add('mode-dictation');
    else pill.classList.add('mode-command');
    animateFill(window._pillMode === 'dictation' ? 'dict' : 'cmd');
    try { window.floatAPI.armEscapeGuard(); } catch {}
    startRec();
    const _isDict = window._pillMode !== 'command' && window._pillMode !== 'follow-up';
    if (_isDict && document.body.classList.contains('qm-expanded')) {
      _dictStripRelay = true;
      try { window._qmStripDict?.listening(window._appName || ''); } catch {}
    } else {
      _dictStripRelay = false;
    }
  });
} catch {}

let _relayLevel = 0;
let _relayRAF   = null;
const _relayEnv    = [0.2, 0.45, 0.7, 0.85, 0.95, 1.0, 0.95, 0.85, 0.7, 0.45, 0.2];
const _relaySpeeds = [3.2, 4.1, 2.6, 3.7, 2.3, 3.4, 2.8, 3.9, 2.5, 4.2, 3.0];

function _startRelayBars() {
  const bars = document.querySelectorAll('.wave-bar');
  bars.forEach(b => { b.style.height = ''; b.style.animation = 'none'; });
  const t0 = Date.now();
  function frame() {
    _relayRAF = requestAnimationFrame(frame);
    const t = (Date.now() - t0) * 0.001;
    bars.forEach((b, i) => {
      const wave = Math.sin(t * (_relaySpeeds[i] || 3) + i * 2.0) * 0.5 + 0.5;
      b.style.height = (4 + _relayLevel * (_relayEnv[i] || 0.5) * (0.4 + wave * 0.6) * 22) + 'px';
    });
  }
  frame();
}

function _stopRelayBars() {
  if (_relayRAF) { cancelAnimationFrame(_relayRAF); _relayRAF = null; }
  document.querySelectorAll('.wave-bar').forEach(b => { b.style.height = ''; b.style.animation = ''; });
  _relayLevel = 0;
}

try { window.floatAPI.onAudioLevel(level => { _relayLevel = level; }); } catch {}

try {
  window.floatAPI.onStripMicActive(() => {
    if (cur !== S.IDLE) return;
    _relayingStripMic = true;
    pill.classList.remove('mode-dictation', 'mode-command');
    pill.classList.add('mode-command', 'relay-mode');
    setState(S.LISTENING);
    _startRelayBars();
  });
} catch {}

try {
  window.floatAPI.onStripMicIdle(() => {
    if (!_relayingStripMic) return;
    _relayingStripMic = false;
    pill.classList.remove('relay-mode', 'mode-dictation', 'mode-command');
    pttStopPending = false;
    _stopRelayBars();
    setState(S.IDLE);
  });
} catch {}

init();

