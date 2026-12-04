import {
  S, CFG, fadeTimer, setFadeTimer, fadingNow, setFadingNow, getFadeMs, viewMode
} from './state.js';
import {
  strip, timerBar, resultSection, commandSection, convThread,
  actionBar, _streamingThinkRowEl
} from './elements.js';


export const STRIP_MODE = { MINIMIZED: 'min', OPEN: 'open' };
export let _stripMode = STRIP_MODE.OPEN;
export function setStripMode(_v) { _stripMode = STRIP_MODE.OPEN; }
export function _syncMinimizeBtn() {}

export function _anyPanelOpen() {
  return !!document.querySelector('.settings-panel.open');
}

export function _closeAllPanels() {
  document.querySelectorAll('.settings-panel.open').forEach(p => p.classList.remove('open'));
  document.querySelectorAll('.hdr-btn.active').forEach(b => b.classList.remove('active'));
  adjustHeight();
}

export function applyStripMode() {
  strip.classList.remove('minimized');
  resultSection.classList.add('show');
  resultSection.classList.remove('has-content');
  commandSection.classList.add('show');
  adjustHeight();
}

let _heightRaf = null;
let _resizeLock = false;
let _resizeLockTimer = null;

export function lockHeight(ms = 500) {
  _resizeLock = true;
  clearTimeout(_resizeLockTimer);
  _resizeLockTimer = setTimeout(() => { _resizeLock = false; }, ms);
}

export function adjustHeight() {
  if (_resizeLock) return;
  try { if (document.body.classList.contains('qm-morphing')) return; } catch {}
  if (_heightRaf) cancelAnimationFrame(_heightRaf);
  _heightRaf = requestAnimationFrame(() => {
    _heightRaf = null;
    try { window.stripAPI.setHeight(window.outerHeight || 700); } catch {}
  });
}


let _hovering = false;
let _mainReportsHover = false;

function _pointerOnStrip() { return _hovering; }

function _log(msg) { try { console.warn(`[auto-dismiss] ${msg}`); } catch {} }
function _composerHasDraft() {
  const el = document.getElementById('cmdInput');
  return !!(el && el.textContent && el.textContent.trim());
}
function _confirmPending() {
  const c = document.getElementById('actionConfirmCard');
  return !!(c && c.style.display !== 'none');
}

function _barDrain(ms) {
  timerBar.classList.remove('held');
  timerBar.style.transition = 'none';
  timerBar.style.transform = 'scaleX(1)';
  void timerBar.offsetWidth;
  timerBar.classList.add('running');
  timerBar.style.transition = `transform ${ms}ms linear, opacity 0.3s ease`;
  timerBar.style.transform = 'scaleX(0)';
}
function _barHold() {
  timerBar.classList.add('running', 'held');
  timerBar.style.transition = 'transform 0.35s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.3s ease';
  timerBar.style.transform = 'scaleX(1)';
}
function _barHide() {
  timerBar.classList.remove('running', 'held');
}

let _openedBy = null;

function _blockedBy() {
  if (_openedBy === 'person') return 'the person opened the strip';
  if (CFG.alwaysShow) return 'always-show is on';
  if (!CFG.autoDismiss) return 'auto-dismiss is off';
  if (_anyPanelOpen()) return 'a panel is open';
  if (viewMode !== 'expanded') return `the strip is ${viewMode}`;
  if (_composerHasDraft()) return 'the composer has a draft';
  if (_confirmPending()) return 'a confirm card is waiting';
  if (window._qm_assistantWaiting) return 'QuickMind Assistant is waiting for you';
  return null;
}

export function startFadeTimer(ms) {
  const fadeMs = ms !== undefined ? ms : getFadeMs();
  if (_anyPanelOpen()) { _log('not started: a panel is open'); return; }
  const why = _blockedBy();
  if (why) { _log(`not started: ${why}`); return; }
  clearFadeTimer();
  if (!(fadeMs > 0)) { _log(`not started: delay is ${fadeMs}ms`); return; }
  if (_pointerOnStrip()) { _barHold(); _log('held: the cursor is on the strip'); return; }
  _barDrain(fadeMs);
  _log(`started: ${fadeMs}ms`);
  setFadeTimer(setTimeout(() => {
    setFadeTimer(null);
    _log('minimizing');
    triggerFade();
  }, fadeMs));
}

export function clearFadeTimer() {
  if (fadeTimer) { clearTimeout(fadeTimer); setFadeTimer(null); }
  _barHide();
  setFadingNow(false);
}

export function triggerFade() {
  setFadingNow(true);
  closeStrip();
}

export function closeStrip() {
  clearFadeTimer();
  try { window.stripAPI.closeStrip(); } catch {}
}

function _onPointerIn() {
  if (_hovering) return;
  _hovering = true;
  const counting = !!fadeTimer || timerBar.classList.contains('running');
  if (fadeTimer) { clearTimeout(fadeTimer); setFadeTimer(null); }
  setFadingNow(false);
  if (counting) { _barHold(); _log('held: the cursor is on the strip'); }
}
function _onPointerOut() {
  if (!_hovering) return;
  _hovering = false;
  Promise.resolve().then(async () => {
    const { cur, S, CFG } = await import('./state.js');
    if (cur === S.DONE && CFG.autoDismiss) startFadeTimer(getFadeMs());
    else if (!fadeTimer) _barHide();
  });
}
try {
  window.stripAPI.onStripHover((over) => {
    _mainReportsHover = true;
    if (over) _onPointerIn(); else _onPointerOut();
  });
} catch {}
try {
  window.stripAPI.onStripOpenedBy((by) => {
    _openedBy = by || null;
    if (_openedBy === 'person' && (fadeTimer || timerBar.classList.contains('running'))) {
      clearFadeTimer();
      _log('stopped: the person opened the strip');
    }
  });
} catch {}
strip.addEventListener('mouseenter', () => { if (!_mainReportsHover) _onPointerIn(); });
strip.addEventListener('mouseleave', () => { if (!_mainReportsHover) _onPointerOut(); });

strip.addEventListener('keydown', () => { if (fadeTimer || timerBar.classList.contains('running')) clearFadeTimer(); }, true);

document.getElementById('minimizeBtn').addEventListener('click', closeStrip);

applyStripMode();
