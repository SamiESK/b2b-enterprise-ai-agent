/* ══ STRIP FADE / CLOSE / EXPAND ══ */
import {
  S, CFG, fadeTimer, setFadeTimer, fadingNow, setFadingNow, getFadeMs, viewMode
} from './state.js';
import {
  strip, timerBar, resultSection, commandSection, convThread,
  actionBar, _streamingThinkRowEl
} from './elements.js';

/* Strip is always fully open — no minimized/collapsed state. Fixed 700×450. */

// Kept for import compatibility — minimized mode is removed.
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

// Call this after user manually resizes to suppress auto-resize briefly
export function lockHeight(ms = 500) {
  _resizeLock = true;
  clearTimeout(_resizeLockTimer);
  _resizeLockTimer = setTimeout(() => { _resizeLock = false; }, ms);
}

export function adjustHeight() {
  if (_resizeLock) return; // don't override user's manual resize
  // NEVER ASK MAIN TO RESIZE THE WINDOW MID-MORPH. Under Mercury that window is
  // the STAGE — a fixed box the compositor is animating a clip inside — so a
  // content auto-height landing here would move the frame of reference for
  // every key frame at once. Main double-guards `strip:set-height` already
  // (ipc/strip.js: stripMorphing, and expanded-only), but this was the one
  // morph-adjacent renderer entry point without the check its three siblings
  // carry (strip-init.js, conv-renderer.js x2), and it is reached at t=0 of
  // every reset-collapse through _qm_setState(S.IDLE) → applyStripMode().
  try { if (document.body.classList.contains('qm-morphing')) return; } catch {}
  if (_heightRaf) cancelAnimationFrame(_heightRaf);
  _heightRaf = requestAnimationFrame(() => {
    _heightRaf = null;
    try { window.stripAPI.setHeight(window.outerHeight || 700); } catch {}
  });
}


/* ── AUTO-DISMISS ─────────────────────────────────────────────────────────
   Once an answer lands (setState(S.DONE)) the strip minimizes itself after
   CFG.dismissDelay seconds, and a bar along its top edge drains over that
   time so the user can see it coming. The pointer over the strip HOLDS it:
   the bar refills and waits for as long as the pointer stays, and the full
   countdown starts again when it leaves. Typing, an open panel, a draft in
   the composer, a confirm card waiting on the user, or the strip not being
   open all stop it.

   The bar is a CSS transition on an inline transform, not a keyframe
   animation, so it can drain over N seconds AND glide back to full on hover
   from wherever it had got to. */
// WHERE THE CURSOR IS comes from main (`strip-hover`, the real cursor
// hit-tested against the window — windowManager _stripHoverTick), not from
// mouseenter/mouseleave or :hover. Those are unreliable through this
// click-through window: the first cut trusted them, a stale :hover held the
// countdown forever, and the strip neither minimized nor showed its bar. The
// DOM events stay only as a fallback for a main without the push.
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
  void timerBar.offsetWidth;   // commit the full bar before draining from it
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

// Why the countdown did not start, or null if it may. Logged, so a strip that
// will not minimize says which rule held it instead of failing silently.
function _blockedBy() {
  if (CFG.alwaysShow) return 'always-show is on';
  if (!CFG.autoDismiss) return 'auto-dismiss is off';
  // An open panel — the note editor above all — is the user working, not the
  // user reading an answer. mouseleave re-armed this while they typed and the
  // strip collapsed mid-sentence (auto-dismiss on, always-show off).
  if (_anyPanelOpen()) return 'a panel is open';
  // Only an open strip minimizes; a half-typed follow-up or an email waiting
  // on Send/Cancel is the user still working too.
  if (viewMode !== 'expanded') return `the strip is ${viewMode}`;
  if (_composerHasDraft()) return 'the composer has a draft';
  if (_confirmPending()) return 'a confirm card is waiting';
  // QuickMind Assistant asked something, or waits for an OK (src/strip/assistant.js).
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
  // Cursor already on the strip: show the bar full and wait; the cursor
  // leaving starts the countdown.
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

// The cursor on the strip holds the countdown: the bar glides back to full
// and waits. Only when a countdown is actually running or held, so a strip
// that is not counting down shows nothing.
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
  // Import cur/S/CFG lazily to avoid circular dependency at module load time
  // (fade.js is imported by state-machine.js which imports from state.js)
  Promise.resolve().then(async () => {
    const { cur, S, CFG } = await import('./state.js');
    // The FULL countdown again, however long the cursor stayed.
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
strip.addEventListener('mouseenter', () => { if (!_mainReportsHover) _onPointerIn(); });
strip.addEventListener('mouseleave', () => { if (!_mainReportsHover) _onPointerOut(); });

// Typing anywhere in the strip is the user working: stop the countdown. The
// next answer, or the pointer leaving with no draft, starts it again.
strip.addEventListener('keydown', () => { if (fadeTimer || timerBar.classList.contains('running')) clearFadeTimer(); }, true);

document.getElementById('minimizeBtn').addEventListener('click', closeStrip);

// Initial state — always fully open
applyStripMode();
