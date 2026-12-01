/* ═══════════════════════════════════════════════════════════
   STATE MACHINE
═══════════════════════════════════════════════════════════ */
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

/* ─── App icon update ─────────────────────────────────────── */
function updateAppIcon(app) {
  const img      = document.getElementById('appIconImg');
  const fallback = document.getElementById('appIconFallback');
  if (!img || !fallback) return;

  if (app && app.iconDataUrl) {
    img.src = app.iconDataUrl;
    img.classList.remove('pop');
    // Force reflow so the animation replays on every change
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

/* ─── Whose icon the middle button wears ──────────────────────
   The app in front, which is what screen context would read. A company's app
   with screen context off (its admins' choice, or the person's) never shows
   it (2026-11-07): the middle button is only "open the strip", its own glyph.
   The same rule as the chips' (src/shared/screen-context-menu.js
   showsScreenChip), restated because this page script cannot import it. */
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
} catch { /* an older preload: the icon follows the app in front, as before */ }

/* ─── Click FX: spring + ring + particles ──────────────── */
function triggerClickFx(side) {
  // 1. Spring bounce
  pill.classList.remove('spring');
  void pill.offsetWidth;
  pill.classList.add('spring');
  setTimeout(() => pill.classList.remove('spring'), 520);

  // 2. Expanding ring — mic is at ~19% from left, AI at ~81%
  const rx = side === 'dict' ? '21%' : '79%';
  clickRing.style.setProperty('--rx', rx);
  clickRing.classList.remove('burst');
  void clickRing.offsetWidth;
  clickRing.classList.add('burst');

  // 3. Particle burst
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

/* ─── Radial fill animation — REMOVED ───────────────────────
   THIS was the black/blue plate. animateFill flooded a 320px circle with
   #0a0a0b (dictation) / #1d4ed8 (command) that covered the capsule's whole
   interior and PERSISTED through the listening state. It is a child element
   INSIDE the pill, so every probe of the capsule's own computed paint read
   "transparent" while the screen showed a solid box — it survived the material
   swap, the one-surface cascade, the veil, and the source-fill deletion,
   because it was none of them. The pill is acrylic now, full stop; the mode is
   carried by the click-ring burst, the waveform, and command's blue glow.
   Kept as no-ops because call sites are sprinkled across states/relay. */
function animateFill() { /* the pill paints no flood — see note above */ }

function resetFill() {
  // Belt-and-braces: clear anything a stale code path may have left behind.
  try { pillFill.classList.remove('active'); pillFill.style.background = ''; } catch {}
}

/* ─── Shortcut key rendering ────────────────────────────── */
// The shipped default hotkeys differ by platform (lib/shortcuts.js): Right ⌘ /
// Fn on macOS, Right Ctrl / Right Alt on Windows (main sends the real ones, a
// layout with AltGr included; these are only for a settings read that failed).
const _IS_MAC_PLATFORM = navigator.platform.toUpperCase().includes('MAC');

// One right-side modifier on its own (lib/soloKey.js), by either platform's name.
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

/** The flanks' usual badges, kept so a meeting can borrow the two elements
 *  and hand them back (see _paintMeetingBadges). */
const _badgeHtml = { dict: '', cmd: '' };
function setHotkeyBadges(dictShortcut, cmdShortcut, stripShortcut) {
  // Fallbacks mirror lib/shortcuts.js DEFAULT_MAIN_SHORTCUT / DEFAULT_DICTATION_SHORTCUT.
  // (The command badge used to fall back to the DICTATION key — a copy-paste
  // slip that showed the wrong combo whenever settings hadn't loaded yet.)
  _badgeHtml.dict = `<span class="badge-text">Dictation</span>${renderShortcutKeys(dictShortcut || (_IS_MAC_PLATFORM ? 'Fn' : 'RightAlt'))}`;
  _badgeHtml.cmd  = `<span class="badge-text">Command</span>${renderShortcutKeys(cmdShortcut || (_IS_MAC_PLATFORM ? 'RightCommand' : 'RightCtrl'))}`;
  // During a meeting the flanks are the waveform and Stop, and their badges say so.
  if (!pill.classList.contains('mtg-controls')) {
    badgeDict.innerHTML = _badgeHtml.dict;
    badgeCmd.innerHTML  = _badgeHtml.cmd;
  }
  // The centre control opens the strip, and so does its hotkey — same action,
  // so the badge names it the same way its neighbours do. Text-only when no
  // hotkey is set, rather than a badge implying a key that does nothing.
  if (badgeApp) {
    badgeApp.innerHTML = `<span class="badge-text">Open QuickMind</span>${stripShortcut ? renderShortcutKeys(stripShortcut) : ''}`;
  }
}

/* ─── Hover expand / collapse ───────────────────────────── */
// Open/close is driven by the MAIN process (accurate cursor position) via the
// onPillHover event below — not renderer mouse events, which were unreliable
// through the click-through window. These helpers just apply the state.
let hoverLeaveTimer  = null;
// True only once a REAL mouse movement has occurred since the pill opened. When
// the pill materializes under the cursor (the window flips interactive), the OS
// fires a synthetic mouseenter on whichever button is under the pointer — which
// wrongly popped the hotkey tooltip on open. Gate button-hover badges on this so
// they only react to a deliberate hover, not the open itself.
let _movedSinceOpen = false;

/** Does anything on the pill currently need the mouse? The window is
 *  click-through by default, so every place that hands interactivity BACK has
 *  to ask all of the holders — a toast with buttons, the meeting pill, and now
 *  a pill notification's ACTIONABLE tier (lib/pillNotify.js), whose buttons go
 *  click-through the instant the cursor crosses the hit-zone otherwise. */
function _pillNeedsMouse() {
  // `_dictToastActive` used to be a third holder here, owned by the retired
  // `#dictToast` overlay. With that element gone the notifier answers for every
  // toast it draws, which is now all of them.
  if (_mpInteractiveHeld) return true;
  try { return !!window.QMNotify?.holdsInteractive(); } catch { return false; }
}

/** True while a pill notification owns the surface. Hover must neither dismiss
 *  the toast nor fight it for the rung — it only pauses its timer. */
function _notifyOwnsSurface() {
  try { return !!window.QMNotify?.owns(); } catch { return false; }
}

function expandPill() {
  if (pillHovered) return;
  if (hoverLeaveTimer) { clearTimeout(hoverLeaveTimer); hoverLeaveTimer = null; }
  pillHovered = true;
  window.__qmPillHovered = true;   // read by lib/pillNotify.js on the way back
  _movedSinceOpen = false;
  resetFill();   // clear any lingering click-flood so opening never shows a splash
  pill.classList.remove('collapsed');
  // AFTER `collapsed` comes off, not before. The meeting pill is hover-gated —
  // recording reveals itself here rather than parking a timer above the pill
  // for the whole meeting — and it hangs 9px above the CAPSULE. Syncing first
  // raised it while the surface was still the 52x11 sliver, so the timer
  // appeared over a bar with nothing under it and the capsule grew into place
  // afterwards. Now it rises with the thing it belongs to.
  //
  // One call covers both exits below: `_mpWantsShow` answers false by itself
  // when a notification owns the surface.
  _mpSyncVisibility();
  _syncBadges();
  // A notification is on the surface: hovering it must PAUSE its timer, not
  // yank the rung out from under it (which would collapse the toast mid-
  // sentence — the opposite of what hovering a message means). The pill rung
  // is restored by pillNotify's own return path.
  if (_notifyOwnsSurface()) {
    try { window.QMNotify?.setHovered(true); } catch {}
    try { window.floatAPI.setInteractive(true); } catch {}
    return;
  }
  // Size is owned by the ladder now — removing `collapsed` alone leaves the
  // surface on the 46x7 bar rung, so the three buttons render inside a sliver
  // and there is nothing to hover or click. Move to the pill rung.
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
      // Un-pause the toast's timer and leave the rung alone.
      try { window.QMNotify?.setHovered(false); } catch {}
      _mpSyncVisibility();
      if (!_pillNeedsMouse()) { try { window.floatAPI.setInteractive(false); } catch {} }
      return;
    }
    if (cur === S.IDLE) {
      pill.classList.add('collapsed');
      // AFTER the class, never before. `_mpWantsShow` asks the pill whether it
      // is open, so syncing while `collapsed` was still absent answered "open"
      // and left the meeting pill on screen for the whole collapse — a 92px
      // capsule centred on a 7px sliver, half of it past the window edge.
      // Reported as "when it collapses, it shows a bit and looks broken".
      _mpSyncVisibility();
      // …and back down to the resting bar rung (the engine re-adds `collapsed`
      // itself; setting it above keeps the class correct if the engine is
      // mid-transition).
      try { window.QMSurface?.setState('bar'); } catch {}
      if (!_pillNeedsMouse()) { try { window.floatAPI.setInteractive(false); } catch {} }
    }
  }, delay);
}

/**
 * Repaint the pill's own region for whatever state it is in.
 *
 * Called by lib/pillNotify.js after a toast returns the surface. The notify
 * rung hides the pill's regions while it is up (they must not paint under the
 * toast), and `.region.visible` is owned by this file — not by the morph
 * engine, which toggles `.show` — so the notifier cannot restore it itself
 * without duplicating this switch. Deliberately NOT `setState(cur)`: that
 * re-runs every side effect, including ERROR's 2.4s return-to-idle timer.
 */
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
  // The rung has just changed under us — the meeting pill's answer depends on
  // it, and nothing else re-asks after a toast closes. The badges' answer
  // depends on it too: a toast owning the surface forbids them.
  try { _mpSyncVisibility(); } catch {}
  try { _syncBadges(); } catch {}
};

// Pill open/close is driven by the MAIN process (accurate cursor position vs the
// pill's screen region) — see startFloatingPillDisplayTracking. The renderer
// just obeys. This replaces the old renderer forwarded-mousemove hover, which
// was unreliable through the click-through window (pill wouldn't open, or opened
// then closed itself from a spurious mouseleave on the interactive toggle).
try { window.floatAPI.onPillHover((open) => { if (open) expandPill(); else collapsePill(0); }); } catch {}
// Backup collapse: main also reports when the cursor fully leaves the window.
try { window.floatAPI.onCursorOutside(() => collapsePill(0)); } catch {}

/* ─── Drag the pill → snap to the nearest screen anchor ─────
   The RENDERER only detects the gesture: mousedown on the pill plus a 6px
   movement threshold (below it, it's a click and the buttons behave as
   always). Main then owns the whole drag — a cursor-follow loop and the
   snap — because a transparent window cannot use -webkit-app-region and the
   window moves OUT from under this document mid-drag, taking its mousemove
   stream with it. After a drag, the next click is swallowed so releasing
   over a button doesn't trigger it. */
let _dragArm = null;         // {x, y} of the arming mousedown
let _dragHandedOff = false;  // true from hand-off until pill-drag-ended
// NO NATIVE HTML5 DRAGS, EVER. The centre app icon is an <img>, and
// -webkit-user-drag doesn't inherit from .pill — so mousedown on it started a
// browser image-drag that swallowed the mousemove stream: the 6px hand-off
// below never fired, no grid, no snap, and the gesture degenerated into a free
// move (field-reported: "if I click the middle app icon I can move it anywhere
// I want"). Killing dragstart at the document level covers every current and
// future child; clicks and :active states are untouched.
document.addEventListener('dragstart', (e) => e.preventDefault(), true);
// DOCUMENT-level capture, not the pill element: mousedown ANYWHERE in the
// collapsed window arms the drag — the pill body, a button, a badge, the
// toast — so no child element (or future child) can ever eat the gesture.
// Field-reported: only the mic/command buttons armed; the pill body and the
// centre icon did not. Below the 6px threshold it is still a click and every
// button behaves exactly as before.
document.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  if (stripOpen) return;
  _dragArm = { x: e.screenX, y: e.screenY };
}, true);
document.addEventListener('mousemove', (e) => {
  if (!_dragArm || _dragHandedOff) return;
  const dx = e.screenX - _dragArm.x, dy = e.screenY - _dragArm.y;
  if (dx * dx + dy * dy < 36) return;   // 6px threshold — still a click
  _dragHandedOff = true;
  try { window.floatAPI.pillDragStart(); } catch { _dragHandedOff = false; }
});
document.addEventListener('mouseup', () => {
  _dragArm = null;
  // Second release signal: this window rides under the cursor for the whole
  // drag, so its own mouseup always fires — main stops the drag even if the
  // global uiohook is late or absent.
  if (_dragHandedOff) { try { window.floatAPI.pillDragEnd(); } catch {} }
}, true);
document.addEventListener('click', (e) => {
  if (!_dragHandedOff) return;
  // The drag ended on this element — that release is not a click.
  e.stopPropagation(); e.preventDefault();
}, true);
try { window.floatAPI.onPillDragEnded(() => { _dragHandedOff = false; _dragArm = null; }); } catch {}

/* ─── The screen anchor → layout classes ─────
   Main pushes {h, v} at boot and whenever a drag re-anchors the pill. The
   classes drive which corner of the window the pill hugs, and which side the
   badges/toasts stack on (css/collapsed-pill.css, css/surface-morph.css). */
try {
  window.floatAPI.onPillAnchor((anchor) => {
    const b = document.body;
    const h = anchor && ['left', 'center', 'right'].includes(anchor.h) ? anchor.h : 'center';
    const v = anchor && ['top', 'middle', 'bottom'].includes(anchor.v) ? anchor.v : 'bottom';
    // Orientation changes EASE on the ladder now, deliberately. The window is
    // one square at every anchor (windowManager _pillWinSize), so flipping
    // qm-vertical only changes the capsule's CSS box — the .50s ladder morphs
    // horizontal ⇄ vertical as one liquid shape and the glass follows the rung
    // reports, exactly like the hover bar⇄pill ease. No footprint swap exists
    // any more, so there is nothing to hide and nothing to race.
    const isVertical = v === 'middle' && (h === 'left' || h === 'right');
    b.classList.remove('qm-anch-h-left', 'qm-anch-h-center', 'qm-anch-h-right',
                       'qm-anch-v-top', 'qm-anch-v-middle', 'qm-anch-v-bottom');
    b.classList.add(`qm-anch-h-${h}`, `qm-anch-v-${v}`);
    // At the two side-centre anchors the resting bar and idle pill stand on
    // end (surfaceGeometry.anchorOrientation) — the CSS twin of that rule.
    b.classList.toggle('qm-vertical', isVertical);
  });
} catch {}

document.addEventListener('mousemove', (e) => {
  _movedSinceOpen = true;   // real move → button-hover badges may now fire
  // Keep the hotkey badge from hiding while the cursor is up near the pill —
  // and RE-ARM, which is the whole bug. This used to cancel the pending hide
  // and stop there, so one mouse movement anywhere in the upper region during
  // the 600ms grace period left the badge with no pending hide at all. It then
  // stayed on screen indefinitely, and the only way out was to hover the button
  // again — hover, leave, re-arm — which is exactly how it was reported.
  //
  // Restarting the timer keeps the original intent (the badge survives the
  // cursor travelling toward it) while guaranteeing a hide is always pending.
  if (pillHovered && badgeHideTimer && e.clientY < window.innerHeight - 36) {
    cancelBadgeHide();
    scheduleBadgeHide();
  }
  // Keep the window interactive while the cursor is over the meeting pill so its
  // stop / view-note buttons are clickable (the window is otherwise click-through).
  const overMeeting = _overMeetingPill(e);
  if (overMeeting) {
    if (!_mpInteractiveHeld) { _mpInteractiveHeld = true; try { window.floatAPI.setInteractive(true); } catch {} }
  } else if (_mpInteractiveHeld) {
    _mpInteractiveHeld = false;
    if (!pillHovered && cur === S.IDLE && !_pillNeedsMouse()) { try { window.floatAPI.setInteractive(false); } catch {} }
  }
});

/* ─── Hotkey badges ──────────────────────────────────────────────────────────
 *
 * THE BADGES ARE SUBORDINATE, NOT INDEPENDENT.
 *
 * They are the last thing in this file still driven by DOM mouseenter /
 * mouseleave, and this window is CLICK-THROUGH. windowManager already learned
 * what that costs and says so where the pill's own hover lives: renderer mouse
 * events "are unreliable through the click-through window (they caused the pill
 * to not open, or to open then immediately close itself)". The pill's open and
 * close were moved onto main's real cursor tracking; the badges were left on
 * the mechanism that was abandoned.
 *
 * A dropped `mouseleave` — the window flipping click-through under the cursor,
 * the cursor leaving fast through a window edge, a region re-layout — used to
 * mean a badge with no pending hide, i.e. stuck until something else happened
 * to clear it. Re-arming the timer (the earlier fix) closed the case where a
 * hide was CANCELLED and never rearmed; it could do nothing about a hide that
 * was never scheduled because the event never arrived.
 *
 * So showing stays event-driven — mouseenter is reliable enough, and it is the
 * only thing that knows WHICH button — while STAYING VISIBLE is now conditional
 * on facts that do not depend on a DOM event arriving:
 *
 *   • the pill is hovered — main's cursor tracker owns this, at 20ms
 *   • the pill is idle — a hotkey hint has no meaning in any other state
 *   • no toast owns the surface — the badge would float over it
 *
 * Checked from every direction that can change those facts, plus a hard ceiling
 * so an unforeseen path still self-heals. A hotkey hint is read in about a
 * second; there is no version of "correct" where one sits on screen forever.
 */
let badgeHideTimer = null;
let badgeMaxTimer  = null;

/** Long enough to read a two-key hint several times over; short enough that a
 *  badge no path thought to clear still cannot outstay its welcome. */
const BADGE_MAX_MS = 4000;

/** How long the cursor rests on a control before its badge appears — EVERY
 *  time, including when moving over from a neighbour whose badge is up. They
 *  popped the instant the cursor touched a button, and then (a first fix)
 *  swapped instantly between neighbours; both read as too fast. Moving to a
 *  different control now takes the old badge down at once and waits again. */
const BADGE_SHOW_DELAY_MS = 700;
let badgeShowTimer = null;
function _cancelBadgeShow() {
  if (badgeShowTimer) { clearTimeout(badgeShowTimer); badgeShowTimer = null; }
}
function _requestBadge(which) {
  _cancelBadgeShow();
  // Back onto the control whose badge is still up (it was about to hide): keep it.
  if (BADGES[which] && BADGES[which].classList.contains('visible')) { cancelBadgeHide(); return; }
  // A neighbour's badge is up: it goes now, and this one waits its turn.
  hideBadges();
  badgeShowTimer = setTimeout(() => { badgeShowTimer = null; _showBadge(which); }, BADGE_SHOW_DELAY_MS);
}
function _leaveControl() {
  _cancelBadgeShow();
  scheduleBadgeHide();
}

/** Every badge, by the control it belongs to. A REGISTRY rather than a pair of
 *  named variables: showing one has to hide the others, and doing that by
 *  remembering to remove each sibling is how the command badge stayed up while
 *  the cursor moved onto the app icon. */
const BADGES = { dict: badgeDict, cmd: badgeCmd, app: badgeApp };

function hideBadges() {
  // Clear both timers. A hide that ran from one path used to leave a stale
  // handle behind, and `if (badgeHideTimer)` then read as "a hide is pending"
  // when none was.
  if (badgeHideTimer) { clearTimeout(badgeHideTimer); badgeHideTimer = null; }
  if (badgeMaxTimer)  { clearTimeout(badgeMaxTimer);  badgeMaxTimer  = null; }
  _cancelBadgeShow();
  for (const el of Object.values(BADGES)) el && el.classList.remove('visible');
}
function cancelBadgeHide() {
  if (badgeHideTimer) { clearTimeout(badgeHideTimer); badgeHideTimer = null; }
}
function scheduleBadgeHide(ms = 600) {
  if (badgeHideTimer) clearTimeout(badgeHideTimer);   // never stack two
  badgeHideTimer = setTimeout(hideBadges, ms);
}

/** May a badge be on screen at all right now? Nothing here reads a DOM event. */
function _badgesAllowed() {
  try {
    return !!pillHovered && cur === S.IDLE && !_notifyOwnsSurface();
  } catch { return false; }
}

/**
 * Enforce that. Call after ANYTHING that could change the answer — a hover
 * change, a state change, a toast taking or returning the surface. This is what
 * makes a missed `mouseleave` cost a moment instead of the whole session.
 */
function _syncBadges() {
  if (!_badgesAllowed()) hideBadges();
}

function _showBadge(which) {
  if (!_badgesAllowed()) return;
  if (!_movedSinceOpen) return;   // ignore the synthetic enter fired as the pill opens
  cancelBadgeHide();
  // Set every badge from one decision, so moving between the three controls
  // always swaps rather than stacks.
  for (const [k, el] of Object.entries(BADGES)) {
    if (el) el.classList.toggle('visible', k === which);
  }
  // The ceiling. Armed on every show, so a badge cannot outlive it whatever
  // happens to the events that were supposed to take it down.
  if (badgeMaxTimer) clearTimeout(badgeMaxTimer);
  badgeMaxTimer = setTimeout(hideBadges, BADGE_MAX_MS);
}

// No badge over the waveform during a meeting: it is not a control that needs
// explaining (the hotkey badge returns when the meeting ends).
btnDictation.addEventListener('mouseenter', () => { if (pill.classList.contains('mtg-controls')) return; _requestBadge('dict'); });
btnDictation.addEventListener('mouseleave', _leaveControl);
badgeDict.addEventListener('mouseenter', cancelBadgeHide);
badgeDict.addEventListener('mouseleave', scheduleBadgeHide);

btnCommand.addEventListener('mouseenter', () => _requestBadge('cmd'));
btnCommand.addEventListener('mouseleave', _leaveControl);
badgeCmd.addEventListener('mouseenter', cancelBadgeHide);
badgeCmd.addEventListener('mouseleave', scheduleBadgeHide);

// The app icon sits BETWEEN the other two, so it is the control the cursor
// crosses on its way anywhere. It used to carry a native `title=` instead — a
// second tooltip system, which cannot swap with these: the neighbour's badge
// stayed up and the OS drew its own a second later, somewhere else.
const _appIconBtn = document.getElementById('appIconWrap');
if (_appIconBtn && badgeApp) {
  _appIconBtn.addEventListener('mouseenter', () => _requestBadge('app'));
  _appIconBtn.addEventListener('mouseleave', _leaveControl);
  badgeApp.addEventListener('mouseenter', cancelBadgeHide);
  badgeApp.addEventListener('mouseleave', scheduleBadgeHide);
}

/* ─── Meeting recording pill (floats above the main pill) ── */
let _meetingRecording = false;
const meetingPill = document.getElementById('meetingPill');
const mpTimer     = document.getElementById('mpTimer');
const mpStop      = document.getElementById('mpStop');

// No `done` state: the finish notification owns that moment, and it appears
// directly below this pill — see the onMeetingFinished handler.
let _mpState           = 'hidden'; // hidden | starting | recording | processing
let _mpTimerInt        = null;
let _mpStartTime       = 0;
let _mpInteractiveHeld  = false;   // window kept interactive while over meeting pill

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
    // The running time is the Stop button's badge while the flank is Stop — the
    // pill's own badge, not a native title (a second tooltip system).
    try { if (pill.classList.contains('mtg-controls')) { _paintMeetingBadges(t); btnCommand.setAttribute('aria-label', `Stop recording, ${t}`); } } catch {}
  };
  _stopLabel();
  _mpTimerInt = setInterval(_stopLabel, 1000);
}
/** Stop's badge while a meeting records, with the running time. (The
 *  waveform has none: it is not a control that needs explaining.) */
function _paintMeetingBadges(time) {
  badgeCmd.innerHTML  = `<span class="badge-text">Stop recording${time ? ` · ${time}` : ''}</span>`;
}

function _mpStopTimer() {
  if (_mpTimerInt) { clearInterval(_mpTimerInt); _mpTimerInt = null; }
}

/**
 * Should the floating meeting pill be on screen right now?
 *
 * RECORDING WAITS TO BE ASKED. It is the one state that lasts an hour, and a
 * timer parked above the pill for the whole meeting is a permanent fixture in
 * the corner of the screen reporting something the user already knows. It now
 * appears on hover, alongside the pill it belongs to.
 *
 * `starting` and `processing` are transient, but they answer the same two
 * questions first: is a toast on the surface, and is there a capsule to hang
 * off. A pill that only makes sense above the capsule has no business rendering
 * when the capsule is an 11px sliver, whatever it has to say.
 *
 * There is no `done` — when the notes land, the finish notification takes over
 * and this pill goes away rather than stacking a second View button above it.
 *
 * At rest the recording is not silent: the sliver carries `.mtg-rec` and a red
 * breath (css/collapsed-pill.css). Without that this change would hide a live
 * recording completely, which is worse than the fixture it removes.
 */
function _mpWantsShow(s) {
  if (s === 'hidden') return false;
  // RECORDING LIVES IN THE CAPSULE NOW. Its flanks are the meeting's controls
  // (the waveform and Stop, .mtg-controls), so a timer pill above them would be
  // the same thing twice. `starting` and `processing` still use the annex.
  if (s === 'recording') return false;

  // ── THE ANNEX RULE ────────────────────────────────────────────────────────
  // Both guards below apply to EVERY state, not just `recording`. This pill is
  // an annex of the capsule — it is positioned 9px above it and sized to match
  // it — so the only question that matters is whether there is a capsule there
  // to hang off. When there isn't, a 92px pill renders over an 11px sliver with
  // nothing under it and half of it past the window edge. That is the "shows
  // halfway" artefact, and it does not care which state produced it.
  //
  // These used to be reachable only from `recording`, so `starting` and
  // `processing` returned true unconditionally and floated over the resting
  // sliver on exactly that geometry.

  // A NOTIFICATION OWNS THE SURFACE. The pill is a toast right now, not a
  // capsule with room above it — and when the toast hands the surface back the
  // engine re-adds `collapsed` without telling this file.
  if (_notifyOwnsSurface()) return false;

  // OPEN, not HOVERED. `pillHovered` is a renderer flag with several early
  // returns and a delayed collapse behind it, and it was wrong often enough
  // that the timer simply never appeared. The pill's own `collapsed` class is
  // the thing that decides whether there is a capsule to hang the timer over,
  // it is set by the same two functions, and it is read at the moment of the
  // question rather than remembered from an earlier one.
  try { if (!pill.classList.contains('collapsed')) return true; } catch {}
  return pillHovered;
}

/** Apply `_mpWantsShow` to the DOM. Called on every state change AND on every
 *  hover change, since hover is now half of the answer. */
function _mpSyncVisibility() {
  if (!meetingPill) return;
  const want = _mpWantsShow(_mpState);
  const had = meetingPill.classList.contains('show');
  meetingPill.classList.toggle('show', want);
  // Only on a CHANGE — this runs on every hover in both directions, and a line
  // per mouse pass would bury the log it is meant to help.
  if (want !== had) {
    console.log(`[meetings] meeting pill ${want ? 'shown' : 'hidden'} — state=${_mpState} hovered=${pillHovered}`);
  }
}

function _mpSetState(s) {
  // The pill lives in the strip window, and whether the recording broadcast
  // reaches it at all was the other half of "I don't see the timer".
  if (_mpState !== s) console.log(`[meetings] meeting state → ${s}`);
  _mpState = s;
  // The pill itself wears the recording state at every rung — the red sliver at
  // rest, the dimmed mic/command flanks when hovered open.
  try { pill.classList.toggle('mtg-rec', s === 'recording' || s === 'starting'); } catch {}
  // Recording: the flanks become the meeting's own controls — the others'
  // waveform on the left, Stop on the right (css/collapsed-pill.css .mtg-controls).
  try { pill.classList.toggle('mtg-controls', s === 'recording'); } catch {}
  if (s !== 'recording') {
    _mtgWaveReset();
    try { btnCommand.removeAttribute('aria-label'); } catch {}
    // Hand the flanks' badges back.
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
  // Seed the timer from the recorder's real elapsed time (the meeting may have
  // been started from the overlay/strip before the pill knew about it).
  let elapsedMs = 0;
  try { const st = await window.floatAPI.meetingStats(); elapsedMs = st?.durationMs || 0; } catch {}
  _mpSetState('recording');
  _mpStartTimer(elapsedMs);
}

function _mpHide() {
  _mpStopTimer();
  _mpSetState('hidden');
}

// Stop button → just ask main to stop. The pill's UI (Recording → Processing)
// is driven ENTIRELY by the broadcast handlers below, identically to every
// other surface — so nothing here touches _mpState.
if (mpStop) mpStop.addEventListener('click', (e) => {
  e.stopPropagation();
  if (_mpState !== 'recording') return;
  try { window.floatAPI.meetingStop(); } catch {}
});

// All meeting UI is broadcast-driven so every surface mirrors exactly.
try {
  window.floatAPI.onMeetingRecordingChanged((data) => {
    _meetingRecording = !!(data.recording || data.starting);
    if (data.starting)        { _mpStopTimer(); _mpSetState('starting'); }
    else if (data.recording)  _mpShowRecording();
    else if (data.processing) { _mpStopTimer(); _mpSetState('processing'); }
    else                      _mpHide();   // recording:false w/o processing = aborted
  });
} catch {}

// Meeting finished (summarized) anywhere → the pill's job is over.
//
// It used to flip to a green "✓ View Note" and sit there for 12 seconds. The
// finish notification says "Meeting notes saved · 45 sec" with its own View
// button, and it appears at the same moment — directly below this pill. Two
// buttons stacked one above the other, both opening the same note, is one
// button too many. The notification is the better of the two: it carries the
// duration, it says what happened, and it is the surface every other outcome
// (nothing heard, notes failed) already reports through.
try {
  window.floatAPI.onMeetingFinished(() => {
    _meetingRecording = false;
    _mpHide();
  });
} catch {}

// Free-plan cap warning (~1 min before auto-stop) → toast so it's not abrupt.
try {
  window.floatAPI.onMeetingCapWarning((d) => {
    const secs = (d && d.secondsLeft) || 60;
    const when = secs >= 60 ? '1 minute' : `${secs} seconds`;
    // A PRE-failure warning: the user has to act (wrap up), and 2.6s is not
    // enough to notice that. It therefore borrows FAILURE's duration and its
    // residual tint — but not its colour, because nothing has gone wrong yet.
    // Amber, exactly as it was.
    showDictToast(`Free plan — meeting ends in ${when}`, 8000, {
      tier: 'failure', icon: 'clock', tone: 'amber', key: 'meeting-cap',
    });
  });
} catch {}

/* ─── The others' waveform (left flank while a meeting records) ─────────────
   meeting:level carries { ch: 'far'|'mic', v: 0..1 } about 12 times a second
   (lib/meetingLevels.js). The wave follows the OTHERS ('far'): it moves when
   they talk and lies flat when the meeting audio is not reaching QuickMind,
   which is worth seeing. Until a first level arrives (the cloud engine sends
   none) it breathes slowly instead (.idle). */
const _mtgWave = document.getElementById('mtgWave');
const _mtgBars = _mtgWave ? Array.from(_mtgWave.children) : [];
const _MTG_SHAPE = [0.55, 0.85, 1, 0.8, 0.6];   // centre-weighted, like a voice
let _mtgLevel = 0;
function _mtgWaveReset() {
  _mtgLevel = 0;
  try { _mtgSeq = { far: [], mic: [] }; _mtgNow.far = 0; _mtgNow.mic = 0; if (_mtgSeqTimer) { clearInterval(_mtgSeqTimer); _mtgSeqTimer = null; } } catch { /* before init */ }
  if (_mtgWave) _mtgWave.classList.add('idle');
  _mtgBars.forEach((b) => b.style.removeProperty('--h'));
}
function _mtgWaveDraw(v) {
  if (!_mtgWave) return;
  _mtgWave.classList.remove('idle');
  // Fast attack, slower release: words read as movement, not flicker.
  _mtgLevel = Math.max(v, _mtgLevel * 0.72);
  _mtgBars.forEach((b, i) => {
    const jitter = 0.8 + Math.random() * 0.4;
    const h = 3 + Math.min(1, _mtgLevel * _MTG_SHAPE[i] * jitter) * 15;
    b.style.setProperty('--h', `${h.toFixed(1)}px`);
  });
}
_mtgWaveReset();
// The Mac engine sends a batch every 0.5 s with its shape (`seq`, a level every
// `ms`): played back at that pace, so the wave moves with the words rather than
// jumping twice a second. A new batch queues behind the current one; if they
// pile up (a stall), only the latest half second is kept.
//
// BOTH SIDES DRIVE IT — whoever is louder, you or the others. It followed only
// the others at first, which read as broken the first time it was tried: alone,
// talking into the mic, and the wave lay flat because the far end was silent.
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

/* ─── Click handlers ────────────────────────────────────── */
btnDictation.addEventListener('click', (e) => {
  e.stopPropagation();
  if (cur !== S.IDLE) return;
  // During a meeting this flank is the waveform: it opens the strip, like the
  // app icon beside it.
  if (pill.classList.contains('mtg-controls')) { try { stripOpen ? window.floatAPI.closeStrip() : window.floatAPI.openStrip(); } catch {} return; }
  // AMBIENT: the ABSENCE is the message — the user pressed a button and
  // nothing happened. A tint answers "why?" without growing the pill for a
  // sentence nobody needs to read twice.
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
  // During a meeting this flank is Stop. The UI then follows the broadcast
  // (Recording → Processing) like every other surface.
  if (pill.classList.contains('mtg-controls')) { if (_mpState === 'recording') { try { window.floatAPI.meetingStop(); } catch {} } return; }
  if (_meetingRecording) { showDictToast('Meeting is using the mic', 2600, { tier: 'informational', icon: 'micOff', tone: 'amber', key: 'mic-blocked' }); return; }
  pill.classList.remove('mode-dictation', 'mode-command');
  pill.classList.add('mode-command');
  triggerClickFx('cmd');
  animateFill('cmd');
  try { window.floatAPI.triggerCommandDirect(); } catch {}
});

/* ─── Open / Close strip (via center app icon) ─────────── */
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

/* ─── Phase narration relay ───────────────────────────────────────────────
   Main forwards each SSE status event here while the strip stays collapsed,
   then sends pill-busy-end the moment the strip expands to stream the answer
   (or the turn errors out) so the pill drops straight back to its resting
   capsule instead of narrating under an open strip. */
try { window.floatAPI.onPillStatus((d) => { try { setPillStatus(d || {}); } catch {} }); } catch {}
try { window.floatAPI.onPillBusyEnd(() => { try { if (cur === S.BUSY) returnToIdle(); } catch {} }); } catch {}

// Squash-and-stretch when the strip bubble launches out of the pill or lands
// back into it — the pill physically reacting is what sells the two as one
// object. Class is removed on animationend so repeat morphs replay cleanly.
//
// Before the merge this was driven by a 'pill-bubble' IPC message FROM MAIN
// to a separate pill window. Now the pill's DOM lives in the same document
// as the morph tween that decides when to play it (see the onMorph handler
// in src/strip/ipc-handlers.js), so it's a plain same-window function call
// instead — exposed on window using the same window._qm_* bridge pattern the
// strip's own modules already use for cross-module/cross-script calls (see
// window._qm_setState in state-machine.js). 'release' plays as the strip
// content is revealed over the pill (open) — best-effort, since the pill's
// own DOM is hidden moments later when the view swaps to expanded, so it may
// not run to completion; 'absorb' plays once the collapsed pill DOM is
// showing again after a close settles, so it's always fully visible.
window._qm_pillBubble = (dir) => {
  const cls = dir === 'absorb' ? 'bubble-absorb' : 'bubble-release';
  pill.classList.remove('bubble-release', 'bubble-absorb');
  void pill.offsetWidth; // restart the animation if the same class re-applies
  pill.classList.add(cls);
  pill.addEventListener('animationend', () => pill.classList.remove(cls), { once: true });
};

/* ─── State regions ─────────────────────────────────────── */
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

/* ─── Phase narration in the pill ───────────────────────────────────────────
   The server narrates each step over SSE ({phase,label}); ipc/pill.js relays
   it here while the strip stays collapsed. Phase → glyph tint/icon uses the
   SAME vocabulary as the strip's status line (src/shared/status-line.js) —
   that module runs in this very document (mini-strip.html loads both scripts)
   and publishes window._qmPhaseVocab, so there is one source of truth. The
   inline table below is only a fallback for the brief window before the
   deferred module script evaluates. */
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
  // A company's app (ADR 0037) shows no provider's logo: its own mark (the
  // brand preload swaps this one for the company's logo).
  try { const b = window.qmBrand && window.qmBrand.get(); if (b && b.enterprise) return { src: 'assets/icons/1-icon.png' }; } catch { /* QuickMind's app */ }
  if (/claude|anthropic|opus|sonnet|haiku/.test(m)) return { src: 'assets/icons/claude-ai-icon.svg' };
  if (/gpt|openai|chatgpt|\bo[0-9]/.test(m))       return { src: 'assets/icons/chatgpt-icon.svg' };
  if (/gemini|google|palm/.test(m))                return { src: 'assets/icons/google-gemini-icon.svg' };
  if (/llama|meta/.test(m))                        return { src: 'assets/icons/meta-color.svg' };
  return { src: 'assets/icons/1-icon.png' };
}

/* ─── THE PILL MUST NEVER BE STRANDED MID-THOUGHT ─────────────────────────
   S.BUSY has exactly one intended exit: main sending `pill-busy-end`. That
   made a single missed message an unrecoverable state — the pill narrates
   forever, and since the surface engine reroutes every collapse to the BUSY
   rung while a turn is active, it comes BACK each time the strip closes,
   replaying a dead turn's label. Testers hit it by firing commands back to
   back (ipc/pill.js's turn ownership closes that specific path; this closes
   the class). A turn that has not said anything for a full minute is not
   thinking, it is gone — take the surface back rather than leave the user
   with a pill they cannot dismiss.
     Re-armed only when the phase actually CHANGES, so the repaint hook below
   (which replays the same phase into a newly visible shell) cannot keep a
   dead turn's watchdog alive forever. */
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

/** Render one phase into the pill. Called per SSE status event; also flips the
 *  pill into BUSY the first time so the caller doesn't have to sequence it. */
let _lastPhase = null;
let _lastPhaseSig = '';
function setPillStatus({ phase = 'thinking', label = '', model = '' } = {}) {
  if (!pillGlyph || !pillBusyLbl) return;
  _lastPhase = { phase, label, model };
  const _sig = `${phase}|${label}|${model}`;
  if (_sig !== _lastPhaseSig) { _lastPhaseSig = _sig; _armBusyStall(); }
  if (cur !== S.BUSY) setState(S.BUSY);
  if (label) pillBusyLbl.textContent = label;

  // Model handoff — the provider's own mark replaces the phase glyph, unboxed.
  if (phase === 'model') {
    const mk = _modelMark(model);
    pillGlyph.className = 'pm' + (mk.web ? ' web' : '');
    pillGlyph.innerHTML = mk.web ? _pgVocab().ICONS.globe : `<img src="${mk.src}" alt="">`;
    _pillShimTint('');           // model handoff → default blue underline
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
  // Bottom cue: file generation gets a determinate bar (7s of indeterminate
  // shimmer reads as broken); everything else keeps the travelling underline,
  // tinted to match the glyph.
  if (phase === 'file_gen') {
    if (pillShim) pillShim.style.display = 'none';
    if (pillFillBar && pillFillBar.style.display === 'none') {
      pillFillBar.style.display = 'block';
      void pillFillBar.offsetWidth;            // restart the fill animation
    }
  } else {
    if (pillFillBar) pillFillBar.style.display = 'none';
    _pillShimTint(p.c === 't' ? 'teal' : p.c === 'v' ? 'violet' : '');
  }
  _syncBusyWidth();
}
/* ── QuickMind Assistant (ADR 0025) ─────────────────────────────────────────
   While a run started from the strip is live, the pill is its busy state:
   Buddy for the glyph, the step it is on for the label, and Stop. On the
   user's turn it glows, and a tap opens the strip on the question. The run
   outlives the command's own answer, so the stream ending (returnToIdle) puts
   this back instead of resting; a dictation or a new command takes the pill
   for its turn and gives it back after. Driven by src/strip/assistant.js. */
let _assist = null;          // the live run's last state ({ label, face, glyph, turn, done }), or null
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
    b.addEventListener('click', (e) => { e.stopPropagation(); try { window.floatAPI.assistantStop(); } catch { /* an older preload */ } });
    const region = document.getElementById('regionBusy');
    if (region) region.appendChild(b);
  }
  return b;
}
function _applyAssist() {
  const s = _assist;
  if (!s || !pillGlyph || !pillBusyLbl) return;
  // Never over a dictation or a command's own narration: they give it back.
  if (cur !== S.IDLE && cur !== S.BUSY) return;
  try { window.QMSurface?.setTurnActive(true); } catch { /* no surface engine */ }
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
/** The live run's state (src/strip/assistant.js); `done` shows the outcome, then rests. */
function setPillAssistant(s = {}) {
  clearTimeout(_assistDoneTimer);
  if (s.done) {
    _assist = { ...s, turn: false };
    _applyAssist();
    // Long enough to read the outcome; a tap opens the strip on its card.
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
// A tap on the pill while a run is live opens the strip on its card.
pill.addEventListener('click', (e) => {
  if (!_assist || cur !== S.BUSY || (e.target && e.target.closest && e.target.closest('#pillAssistStop'))) return;
  try { window.floatAPI.openStrip(); } catch { /* an older preload */ }
});

/** Ask the LAYOUT how wide the busy pill wants to be, and ask main for a window
 *  that fits it. Deferred a frame so the new phase label has been laid out, and
 *  only while busy. windowManager clamps the value. */
let _busyWidthRaf = 0;
function _syncBusyWidth() {
  if (_busyWidthRaf) cancelAnimationFrame(_busyWidthRaf);
  _busyWidthRaf = requestAnimationFrame(() => {
    _busyWidthRaf = 0;
    if (cur !== S.BUSY) return;
    try {
      if (!pillBusyLbl || !pillGlyph) return;
      // NO ARITHMETIC. `.pill.state-busy` is `width: max-content`, so the CSS
      // already sizes it exactly to its content — ask the layout for that number
      // instead of rebuilding it from glyph + gap + label + padding + slack.
      // Every version of that sum has been wrong in a different way, and each
      // fix traded one wrong number for another; the last one read an inline
      // span's scrollWidth, which is 0.
      const want = window.QMSurface?.naturalWidth?.() || 0;
      if (!(want > 0)) return;
      try { window.QMSurface?.paintBusyWidth(want); } catch {}
      _askForBusyWindow(want);
    } catch {}
  });
}

// PROCESSING is no longer measured — it is a fixed 150px rung now (by request,
// the same capsule as the active recording pill), so there is nothing to
// measure and no window to grow. surfaceGeometry sizes its window from the
// fixed RUNGS.processing entry, exactly like dictation.

/**
 * Ask the WINDOW for enough room to actually show a `want`-wide pill.
 *
 * THE BUG THIS FIXES: this used to be `setBusyWidth(want)` — the CONTENT width
 * passed straight in as the WINDOW width. But both sides then take 8px back
 * off it: `.pill.state-busy` is capped at `calc(100vw - 8px)` so the glass rim
 * has somewhere to live, and `_collapsedGlassShape` caps the capsule at
 * `window - 8` for the same reason. So a busy pill that asked for exactly its
 * own width was always rendered 8px narrower than it needed, and the label lost
 * its last characters — "Usin", "Recalling what I kno". Invisible below ~292px
 * because the window's 300px resting size covered the shortfall, and guaranteed
 * above it, which is why only the long phase labels looked broken.
 *
 * `windowWidthFor` is the notify rung's own answer to "how much window does a
 * pill of width W need", and this is the same question — so it is the same
 * function rather than a second copy of the arithmetic that can drift from it.
 * That drift is exactly how the toast ended up clipped by a constant for its
 * entire existence.
 *
 * And ASK AGAIN if it did not land. `setPillBusyWidth` refuses while the strip
 * is morphing or expanded and can be undone from behind; a single fire-and-
 * forget request leaves the label clipped for the rest of the turn with nothing
 * reporting it. Same bounded retry the toast uses.
 */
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
// The window arriving is the answer to the request above — settle the retry on
// it rather than waiting out another 120ms tick.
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
// The engine calls this after a state swap so a running turn repaints into the
// shell that just became visible (collapse-during-turn lands in busy).
try {
  window.QMSurface?.onRepaint(() => { if (_lastPhase) setPillStatus(_lastPhase); });
} catch {}

function setState(state, opts = {}) {
  const _prev = cur;
  cur = state;
  // A badge is an IDLE-pill affordance. Leaving one up through a state change
  // is one of the ways it used to get stuck — nothing in the mouse-event path
  // knows that dictation just started.
  try { _syncBadges(); } catch {}
  // Mirror LISTENING to main — keeps the pill visible across a mid-recording
  // collapse (dictation + command). See collapseStrip.
  try { window.floatAPI.reportPillListening?.(state === S.LISTENING); } catch {}
  // And BUSY (a command still answering): main ignores the voice hotkeys
  // then, rather than re-aim that turn's paste at whatever is in front.
  try { window.floatAPI.reportPillBusy?.(state === S.BUSY); } catch {}
  // Size + layer are owned by the shared morph engine (surface-state.js): one
  // node, one size class, one visible layer. This function keeps only the
  // per-state SIDE EFFECTS (mic, click-through, timers) that CSS can't express.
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
  // Busy chrome is per-turn: kill the bottom cues on EVERY transition so a
  // shimmer/fill can't survive into idle (or into the next command's phase).
  if (state !== S.BUSY) {
    if (pillShim)    pillShim.style.display = 'none';
    if (pillFillBar) pillFillBar.style.display = 'none';
    _clearBusyStall();
  } else if (_prev !== S.BUSY) {
    _armBusyStall();   // entering busy from the hand-off, before any phase lands
  }
  // Leaving a MEASURED rung → hand the window back its resting width (main
  // clamps and no-ops when it's already there). Covers every exit, not just the
  // main-driven pill-busy-end: errors, cancels, hover collapse.
  // …and cancel any in-flight "grow the window" retry, or it would ask for a
  // wide window back a beat after we handed the narrow one over — the same
  // shape of race a closing toast used to lose to its successor.
  //
  // Only BUSY is measured now — PROCESSING is a fixed 150px rung (by request),
  // so it neither sets a busy-width override to clear nor needs one reset. A
  // busy→processing hand-off still clears busy's override here (was-measured,
  // now-not), letting processing's fixed window apply.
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
      // Held (a voice key, lib/voiceGesture.js): as push to talk always looked,
      // the waveform and ×. Hands-free (a double-tap, a click, the strip's own
      // mic): ✓ as well.
      if (voiceMode === 'hands-free' || _relayingStripMic) stopBtn.style.display = 'flex';
      try { window.floatAPI.setInteractive(true); } catch {}
      break;

    case S.PROCESSING:
      pill.classList.remove('collapsed');
      R.processing.classList.add('visible');
      pill.classList.add('state-processing');
      shimmer.style.display = 'block';
      // The label was already being PASSED here and no branch read it, so the
      // pill spun a ring and said nothing. Shown now, in the same shimmering
      // `.plabel` the busy narration uses — one typographic vocabulary for "the
      // pill is telling you what it is doing", rather than a second style for
      // the same idea.
      if (pillProcLbl) pillProcLbl.textContent = opts.label || 'Polishing…';
      // Fixed 150px rung — no measure/grow. QMSurface.setState('processing')
      // above already sized the window from surfaceGeometry.RUNGS.processing.
      try { window.floatAPI.setInteractive(true); } catch {}
      break;

    case S.BUSY:
      // Phase narration — the strip is still collapsed behind this; it only
      // expands once the answer starts streaming (ipc/pill.js). Stays
      // click-through: there's nothing to press, and grabbing the mouse over
      // the user's work mid-thought is exactly what the pill must never do.
      pill.classList.remove('collapsed');
      R.busy.classList.add('visible');
      pill.classList.add('state-busy');
      if (pillShim && pillFillBar && pillFillBar.style.display === 'none') pillShim.style.display = 'block';
      break;

    case S.ERROR:
      pill.classList.remove('collapsed');
      R.error.classList.add('visible');
      pill.classList.add('state-error');
      // TRACKED, so it can be cancelled. A FAILURE toast replaces this glyph
      // (see __qmClearPillError below); left running, this fires 2.4s later and
      // takes the surface back from a toast that is still speaking.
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

/** The error rung's self-clear. Tracked so a FAILURE toast can cancel it. */
let _errorTimer = null;

/**
 * DROP THE WORDLESS × — a sentence is about to say the same thing.
 *
 * The error rung is a 2.4s glyph with no words. When lib/pillNotify.js is about
 * to raise a FAILURE toast it calls this, and two problems go away at once:
 *
 *   · the toast no longer QUEUES behind the glyph (the error rung is not a
 *     resting rung), so it appears now rather than 2.4 seconds later, just as
 *     the × vanishes — the two tellings of one event stop being sequential;
 *   · the 2.4s timer cannot fire mid-toast and take the surface back, which is
 *     what left a wide empty capsule on screen when a second error landed
 *     inside the first toast's hold.
 *
 * Returns false when there was no error showing, so the caller can tell the
 * difference between "cleared it" and "nothing to clear".
 */
window.__qmClearPillError = function () {
  if (cur !== S.ERROR) return false;
  if (_errorTimer) { clearTimeout(_errorTimer); _errorTimer = null; }
  returnToIdle();
  return true;
};

function returnToIdle() {
  // Whatever brought us here, the error rung's self-clear is spent.
  if (_errorTimer) { clearTimeout(_errorTimer); _errorTimer = null; }
  // The recording is over: the output may sleep again (startRec held it).
  try { window.QMSound && window.QMSound.hold(false); } catch { /* no sound is survivable */ }
  // The turn no longer owns the surface — whatever brought us here (busy-end,
  // cancel, Escape, error) ends it. MUST clear before setState(S.IDLE), or
  // the collapse reroute (bar→busy while turnActive) would bounce the pill
  // straight back into busy and it could never rest again.
  try { window.QMSurface?.setTurnActive(false); } catch {}
  // …and the turn's LAST PHASE dies with it. The surface engine replays this
  // into whichever shell just became visible (onRepaint, below setPillStatus),
  // which is right mid-turn and wrong after it: leaving it set meant every
  // later collapse resurrected a finished command's narration — a busy pill
  // captioned with a stale label, sized to a label the window no longer fits
  // ("busy rung is 415px wide in a 300px window"). Clear it here, where the
  // turn ends, so a repaint has nothing to bring back.
  _lastPhase = null;
  _lastPhaseSig = '';
  _clearBusyStall();
  // Escape goes back to whatever the user is actually using. Every terminus
  // reaches here — cancel, Escape, error, empty recording, a finished
  // dictation — so the key is never held past the mic.
  try { window.floatAPI.disarmEscapeGuard(); } catch {}
  // Covers every cancel path in one place (cancel button, Escape, the strip's
  // own ×, empty recording): if a dictation relay is still showing, hide it.
  // The SUCCESS path clears the flag before calling here, so the strip keeps
  // its "Transcribing…" until main confirms the paste.
  _dictStripHide();
  pttStopPending = false;
  // A start still waiting on its mic is over (startRec, _startSeq).
  _startSeq++;
  if (!_relayingStripMic) stopRec();
  pill.classList.remove('mode-dictation', 'mode-command', 'relay-mode');
  setState(S.IDLE);
  if (!_relayingStripMic) _notifyIdle();
  // A QuickMind Assistant run still going takes the pill back (setPillAssistant).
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

// Escape key cancels recording — same as clicking the X button
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && cur !== S.IDLE) cancelRecording();
});

/**
 * Raw Deepgram text → the text that actually gets pasted.
 *
 * Local fast path first (~1ms, no network), server LLM cleanup only when it
 * declines. Pulled out of `rec.onstop` because the cancelled-dictation undo
 * re-enters HERE: "Restore" holds a raw transcript and no audio, which is the
 * streaming case exactly. A second copy would make this the third place
 * dictation cleanup lives, and the first two have already drifted once.
 *
 * @returns {{transcript: string, snippet: string}} `snippet` is an expansion the
 *          caller must paste itself — that path skips main's dictation handler.
 */
async function _cleanRawDictation({ rawText, confidence, appName, recStartTime, mime }) {
  let transcript = '';
  try {
    const local = await window.floatAPI.localCleanup({
      rawText, confidence, appContext: appName || '', isDict: true,
    });
    if (local.fast) transcript = (local.text || '').trim();
  } catch {}
  if (transcript) return { transcript, snippet: '' };

  // THE WORDS ARE ALREADY HERE (2026-11-09). A cleanup that fails or does not
  // come back in time (a long dictation's takes longer, lib/dictationWait.js)
  // used to end in "Transcription failed" and every word was lost. Now the
  // words go out tidied locally instead (local-cleanup's `force`), and as
  // heard if even that fails.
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

/**
 * ONE CANCEL, not three copies of it.
 *
 * The × button, the in-window Escape and the global Escape (uiohook — the pill
 * is not focusable, so it cannot catch the key itself) all ran the same four
 * lines. They go through here now, so the recovery decision below is made in
 * one place: a fourth caller forgetting it is exactly how "I misclicked and
 * lost a paragraph" comes back.
 */
let _recoverOnCancel = false;
function cancelRecording() {
  // Only a live DICTATION has anything worth keeping. Command mode's cancel is
  // aimed at the ANSWER, and the batch (non-streaming) path has no transcript
  // yet — only audio nobody has paid to transcribe.
  _recoverOnCancel = cur === S.LISTENING
    && _useStreaming
    && spoken
    && !(window._pillMode === 'command' || window._pillMode === 'follow-up');
  cancelled = true; chunks = [];
  returnToIdle();
  try { window.floatAPI.cancelCommand(); } catch {}
}

/* ═══════════════════════════════════════════════════════════
   AUDIO LEVEL VISUALIZATION
═══════════════════════════════════════════════════════════ */
let actx = null, analyserNode = null;

function startLevel(stream) {
  try {
    actx = _lookCtx();
    const src = actx.createMediaStreamSource(stream);
    analyserNode = actx.createAnalyser();
    analyserNode.fftSize = 512;
    analyserNode.smoothingTimeConstant = 0.75;
    src.connect(analyserNode);
    // THE MICROPHONE IS NOW PUBLISHED, not just consumed. `lib/waveform.js`
    // paints every bound bar row from this one analyser on one frame — the
    // pill's eleven bars AND, while the strip is open, its listening capsule's
    // four. That is what makes the dictation relay's waveform live: the pill
    // layer owns the mic and the strip's capsule is what you can see, and both
    // are in this same document, so it costs no IPC.
    _waveBind();
    try { window.QMWave && window.QMWave.drive(analyserNode); } catch {}
    // Forward the live level to main → overlay so the MAIN APP's notes waveform
    // reacts to the same voice. Throttled to ~30/s: one float, but 60fps of IPC
    // is needless. The overlay has no mic analyser of its own, which is why this
    // has to travel.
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

/** The pill's own row. Bound while the mic is open; the shared loop does the
 *  rest. The envelope, the wobble and the gain all live in lib/waveform.js
 *  now — this file used to own a private copy, and the strip owned a different
 *  one, which is exactly why the two never looked the same. */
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
  // Zero the overlay's bars when the mic closes.
  try { window.floatAPI && window.floatAPI.reportDictationLevel && window.floatAPI.reportDictationLevel(0); } catch {}
  if (actx)   { try { actx.close(); } catch {} actx = null; analyserNode = null; }
  document.querySelectorAll('.wave-bar').forEach(b => { b.style.height = '4px'; });
}

/* ═══════════════════════════════════════════════════════════
   RECORDING STATE
═══════════════════════════════════════════════════════════ */
let rec = null, chunks = [], vadInt = null, vadCtx = null,
    lastSpeak = null, spoken = false, noSpeakTO = null, speechFrames = 0;
let pttStopPending = false;
let cancelled = false;
let vadSilMs  = 1500;
// 'hold' (a voice key held: ends when it comes up), 'hands-free' (a double-tap
// or a click: ends on ✓, the key again, or ×). Set per take.
let voiceMode = 'hands-free';
window._micOpenTime = 0;

// The hotkey take on the pill (lib/voiceGesture.js gives each one an id; 0 for
// a take a click started). Main's gesture lets go of a take when this says it
// ended, and every message it sends about one names it, so nothing meant for
// the last take lands on the next.
let _hotkeyTake = 0;
function _notifyIdle() {
  const id = _hotkeyTake;
  _hotkeyTake = 0;
  try { window.floatAPI.notifyIdle(id); } catch {}
}
/** Is a message about take `id` about the take on the pill now? (0: any.) */
function _isThisTake(id) { return !id || id === _hotkeyTake; }

/* ─── The shade lives in `lib/stripShade.js` ──────────────
   It used to be two lines here, toggling a body class for a lip drawn in a
   companion window. There is no companion window any more — the strip itself
   grows — so the band, its Mercury travel, and the height it reports to main
   are one module loaded just before this script. */

/* ─── The app's voice ─────────────────────────────────────
   `lib/uiSound.js` owns the instrument and the grammar. These two used to play
   `Activate.m4a` / `Deactivate.m4a`, and the bug was not the samples — it was
   that BOTH MODES PLAYED THE SAME ONE. `startRec()` fires for dictation and for
   command alike, so "I am transcribing you" and "I am about to go and think"
   were audibly identical. The mode has always been sitting in `window._pillMode`
   right here; it just was not asked.

   Dictation speaks A3→E4 (a fifth, low), command C4→C5 (an octave, mid), and
   up opens while down finishes. */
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
// HOW LATE WAS IT? One line per sound: key → sound in ms, and whether the
// output was already awake ('warm') or had to wake for it ('cold'). Main stamps
// the key time (t0) on the start and stop messages. Same clock, both processes.
function _logSoundDelay(dir, t0) {
  try {
    if (!t0) return;
    const S = window.QMSound;
    console.log(`[sound] ${_soundMode()} ${dir}: ${Date.now() - t0}ms after the key (${S && S.isAwake && S.isAwake() ? 'warm' : 'cold'})`);
  } catch { /* a log line is never worth an exception */ }
}

/* ─── The microphone: lib/readyMic.js ────────────────── */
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

// THE MIC IS OPEN BEFORE THE KEY GOES DOWN. It used to open on the press and
// close 3 s after the take, and everything said while it opened was lost:
// 150–300 ms on a built-in mic, a second or more on a Bluetooth headset, the
// first one to three words of a take. lib/readyMic.js keeps it open between
// takes (unless Settings, permission or a Bluetooth headset says not), reaches
// each take back to its key through a delay line, and opens the mic picked in
// Settings. The noise gate that sat between the mic and the recorder is gone:
// it muted soft first words.
const _mic = window.QMReadyMic ? window.QMReadyMic.createReadyMic({
  getUserMedia: (c) => navigator.mediaDevices.getUserMedia(c),
  enumerateDevices: () => navigator.mediaDevices.enumerateDevices(),
  makeContext: () => window.QMReadyMic.quietContext(window.AudioContext || window.webkitAudioContext),
  constraints: MIC_CONSTRAINTS.audio,
  savedId: () => { try { return localStorage.getItem('qm_mic_device') || ''; } catch { return ''; } },
  policyInputs: () => window.floatAPI.micReadyInputs(),
  log: (line) => console.log(line),
}) : null;

/** An AudioContext for looking at the mic (level, speech): it plays nothing, so it opens no output device. */
function _lookCtx() {
  const AC = window.AudioContext || window.webkitAudioContext;
  return window.QMReadyMic ? window.QMReadyMic.quietContext(AC) : new AC();
}

/* ─── startRec ────────────────────────────────────────── */
let _useStreaming = false; // set per-recording based on WebSocket connect success

// EVERY START, COUNTED. A take can end while its mic is still opening (one tap
// thrown away, Escape, the ×), and its start goes on waiting for getUserMedia.
// When the mic answered, that start used to carry on regardless: it told main
// the mic was open, started a Deepgram stream for nothing and kept the mic its
// 3 s; and when the NEXT take had started meanwhile, it took the pill's
// LISTENING for its own and ran a second recorder and stream beside that
// take's (scripts/pill-cancel-before-mic-probe.js, from the user's log: a 🌐
// tap right after launch, the cold mic 600 ms). returnToIdle and every new
// start move this on, so a start knows, when its mic answers, whether it is
// still the pill's.
let _startSeq = 0;

/** A start whose take ended while its mic opened: the mic goes back now. The
 *  3 s a take keeps it are for a take that ran (the next one catches its first
 *  words); nobody spoke into this one. Not a mic a newer take holds, nor one
 *  kept ready (lib/readyMic.js endTake and release check). */
function _giveBackUnstarted(takeId) {
  try { _mic.endTake(takeId); } catch { /* nothing to give back */ }
  try { if (!(_mic.status && _mic.status().keep)) _mic.release('its take ended before it opened'); } catch { /* closes later anyway */ }
}

async function startRec() {
  if (cur !== S.IDLE) return;
  const _seq = ++_startSeq;
  const _mine = () => _seq === _startSeq && cur === S.LISTENING;
  // The key, as main stamped it: the take reaches back to it (lib/readyMic.js).
  const _keyAt = window._hotkeyAt || Date.now();
  // THE MIC FIRST, BEFORE ANYTHING ELSE ASKS MAIN FOR ANYTHING. getUserMedia
  // is granted and started on Electron's main thread, so it waits behind
  // whatever main is doing: blocked 300 ms, the mic opened 305 ms late; 800,
  // 807 (scripts/mic-open-probe.js). The request goes out here, ahead of this
  // page's own messages to main (the pill's morph, the sound's log line), and
  // main holds its own post-press work until we say the mic is open
  // (lib/micFirst.js, `micLive` below).
  const _live = !!(_mic && _mic.isLive());
  const micPromise = _mic ? _mic.acquire()
    : Promise.reject(Object.assign(new Error('lib/readyMic.js did not load'), { name: 'NotReadableError' }));
  // Warm the AudioContext before asking it for a note. Idempotent, synchronous,
  // and never awaited — see uiSound.prime(). Without it the FIRST sound after a
  // spell in the background waits on an async resume(), which is the whole of
  // the "activation sound is sometimes late" report.
  try { window.QMSound && window.QMSound.prime(); } catch {}
  _logSoundDelay('start', window._hotkeyAt);
  window._hotkeyAt = 0;
  // THE START SOUND SAYS "SPEAK", SO IT PLAYS WHEN SOMETHING CAN HEAR. A mic
  // kept ready is live already: at once. One that opens on the press (the
  // default) plays it the moment it is open, below. It used to play first
  // either way, and whatever was said before the mic opened was gone.
  if (_live) playStartSound();
  // Keep the output awake until the recording ends, so the stop sound never
  // waits on it either (lib/uiSound.js warm). Released in returnToIdle.
  try { window.QMSound && window.QMSound.hold(true); } catch { /* no sound is survivable */ }
  setState(S.LISTENING);
  let _takeId = 0;
  try {
    if (!_mimeType) _mimeType = _pickMime();
    // WAIT FOR THE MIC ONLY.
    //
    // This used to await the mic AND the Deepgram socket, so the recorder did
    // not exist until the socket did — and the socket is not always instant.
    // The pool usually hands one over in ~0ms, but "[deepgram-pool] Pool empty
    // — opening fresh" is a real log line and it has taken over two seconds.
    // For that whole window the start sound had played, the pill said
    // LISTENING, and nothing was recording: every word spoken into it was gone.
    //
    // The socket is not needed to RECORD. It is needed to STREAM, and streaming
    // can start late as long as nothing is skipped — see _flushToStream below.
    // It is asked for once the mic is open: `deepgram:start` runs on main, and
    // main is the mic's to use until then.
    const _m = await micPromise;
    _takeId = _m.take;
    // Over while the mic opened, or a newer start owns the pill: no stream, no
    // word to main (it dropped this take's held work at the idle, and a word
    // now would land on the next take's), and the mic back.
    if (!_mine()) {
      console.log('[dictation] the take ended before its mic opened: no stream, the mic given back');
      _giveBackUnstarted(_takeId);
      return;
    }
    // Main may do what it held back.
    try { window.floatAPI.micLive(true); } catch { /* an older preload */ }
    if (!_live) playStartSound();
    const mt = _mimeType || 'audio/webm;codecs=opus';
    const streamPromise = (async () => {
      try { return await window.floatAPI.startStream(mt); } catch { return false; }
    })();

    // FROM THE KEY, NOT FROM HERE. The recorder hears the mic through a delay
    // line, set now to how late this line runs after the key went down (and
    // never further back than the mic has been open). A push-to-talk key that
    // fires 150 ms after it goes down, or a main process busy for a moment,
    // costs no words. The cut is that much later at the end too: the stops
    // below wait the tail flush plus this.
    const _preRoll = await _mic.beginTake({ keyAt: _keyAt });
    // Taken back in the moment the delay line moved (Escape, the ×, the strip's
    // own mic): there is no take. It used to go on and record behind an idle pill.
    if (!_mine()) {
      _mic.endTake(_takeId);
      streamPromise.then((ok) => { if (ok) try { window.floatAPI.abortStream(); } catch { /* gone already */ } }).catch(() => {});
      return;
    }
    rec = new MediaRecorder(_m.recordStream, { mimeType: _mimeType, audioBitsPerSecond: 64000 });
    rec._preRollMs = _preRoll;
    rec._take = _m.take;
    const _thisRec = rec;   // the global is the NEXT recorder by the time a late callback reads it
    const mime = rec.mimeType || 'audio/mp4';
    chunks = []; spoken = false; lastSpeak = null; cancelled = false; speechFrames = 0;
    rec._procCleanup = () => {};

    let _lastChunkPromise = null;
    // How much of `chunks` has gone down the socket. The recorder now starts
    // BEFORE the socket exists, so the first chunks are captured while there is
    // nowhere to send them; this is what sends them once there is, in order, so
    // a late socket costs latency instead of audio.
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
    // The socket lands whenever it lands. If it never does, _useStreaming stays
    // false and onstop takes the batch path with every chunk still in `chunks` —
    // the same fallback as before, now reached without having cost any audio.
    streamPromise.then((ok) => {
      _useStreaming = !!ok;
      if (ok) _flushToStream();
    }).catch(() => {});

    rec.ondataavailable = e => {
      if (!e.data?.size) return;
      // Collected FIRST, unconditionally: this array is both the batch fallback
      // and the streaming backlog, so a chunk must be in it before anything
      // decides where else it goes.
      chunks.push(e.data);
      _flushToStream();
    };

    rec.onstop = async () => {
      // THE MIC IS OFF — give Escape straight back, before any of the async
      // work below. This is the precise end of the window in which Escape
      // means "cancel this dictation"; holding it through transcription, or
      // through a command's whole AI response (which never returns to idle at
      // all — it hands off to the busy pill), would take the key away from the
      // user for seconds at a time with nothing left to cancel with it.
      // returnToIdle releases it too, for the paths that never reach here.
      try { window.floatAPI.disarmEscapeGuard(); } catch {}
      // Flush the last audio chunk to Deepgram before closing the stream
      if (_lastChunkPromise) { await _lastChunkPromise; _lastChunkPromise = null; }
      stopLevel(); clearVAD();
      if (rec._procCleanup) rec._procCleanup();
      // Phase B: the take gives the mic back. A ready mic stays open for the
      // next key; one that is not kept ready (a Bluetooth headset, the setting
      // off) closes 3 s later, so macOS drops its indicator promptly. THIS
      // take's: a cancelled take's stop can land after the next one started.
      _mic.endTake(_thisRec._take);
      if (cancelled) {
        cancelled = false; chunks = [];
        if (_useStreaming) {
          // MISCLICK INSURANCE. Deepgram has already transcribed every word
          // spoken up to this instant — deepgramStream keeps the finalised
          // segments — so `abortStream()` was not "stopping" anything, it was
          // DELETING a finished transcript. Close the socket cleanly instead
          // and let main park the text behind an undo toast; it drops it a few
          // seconds later if the cancel was meant.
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
      // ── NOTHING WAS HEARD, AND THAT IS AN OUTCOME ──────────────────────
      // This used to `returnToIdle()` in silence, which made the same user
      // action produce two completely different results depending on whether
      // the VAD happened to trip on room noise:
      //
      //   spoken=false → here, and the pill just went home saying nothing
      //   spoken=true  → the server, which answers "No speech detected" and
      //                  raises the error
      //
      // A coin flip is worse than either branch. You pressed dictation and got
      // nothing back; that is worth exactly one sentence, and it is the SAME
      // sentence the server path produces — `nothing-heard` is already the
      // vocabulary the `!transcript` branch below uses.
      if (!chunks.length || !spoken) {
        if (_useStreaming) try { window.floatAPI.abortStream(); } catch {}
        _dictStripHide();
        // A start and a stop moments apart with nothing said is a press taken
        // back (or a mashed hotkey), not a dictation that heard nothing: the
        // start and stop sounds have said all there is, so no notice — a
        // "Nothing heard" per press is what stacked up on the pill. (A push-
        // to-talk release under 300ms never gets here: its handler cancels.)
        // returnToIdle tells main.
        const _heldMs = (_thisRec._stopAsked || Date.now()) - (window._micOpenTime || 0);
        if (_heldMs < QUICK_TAKE_BACK_MS) { returnToIdle(); return; }
        _notifyIdle();
        setState(S.ERROR, { message: 'Nothing heard' });
        try { window.floatAPI.reportPillError?.('nothing-heard'); } catch {}
        return;
      }

      const isDict = !(window._pillMode === 'command' || window._pillMode === 'follow-up');
      // "Polishing…" for dictation — it is what the step actually does (clean
      // up the raw transcript into what you meant to say) and it is the word
      // the user asked for. Command mode is still transcribing at this point.
      setState(S.PROCESSING, { label: isDict ? 'Polishing…' : 'Transcribing…' });
      // Tell main process so strip can show "Processing…" immediately (relay mode)
      try { window.floatAPI.notifyProcessing(); } catch {}
      // …and the dictation relay flips the strip's capsule to its own
      // processing state ("Transcribing…") directly — same document, no IPC.
      if (_dictStripRelay) try { window._qmStripDict?.processing(); } catch {}
      let transcript = '';

      try {
        if (_useStreaming) {
          // ── Streaming path: transcript is already done — skip dictionary refresh ──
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
                _dictStripPasted();   // snippet pastes skip main's dictation path — confirm here
                _notifyIdle();
                returnToIdle(); return;
              }
            } else {
              // Command mode with streaming: use Deepgram's transcript directly.
              // The server's correctCommand() only fixes casing (github→GitHub) but
              // adds 1-2s of network latency — not worth it for voice commands.
              transcript = streamResult.text.trim();
            }
          }
          // If streaming returned nothing, fall through to batch fallback below
        }

        if (!transcript) {
          // ── Batch fallback: upload entire audio to server ──
          // Refresh dictionary for whisper prompt (only needed for batch path)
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
            _dictStripPasted();   // snippet pastes skip main's dictation path — confirm here
            _notifyIdle();
            returnToIdle(); return;
          }
        }
      } catch {
        _dictStripHide();   // S.ERROR self-clears in 2.4s — the strip must not sit in "Transcribing…" for it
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
        // ── STRAIGHT TO BUSY — NEVER THROUGH IDLE ──────────────────────────
        // returnToIdle() here dropped the pill to the resting bar for the
        // ~500ms until the first SSE status arrived, so every turn began with
        // processing → bar → busy: TWO orientation cuts 3ms apart and a
        // sliver flash between them (the field log's triple rung report, and
        // the "sometimes it jitters at the start" report). The turn owns the
        // surface from this moment: turnActive marks it (the collapse reroute
        // and pillNotify's availability gate both read it — nothing ever SET
        // it until now), and the pill hands processing straight to the busy
        // narration with a placeholder phase. processing → busy is a same-
        // orientation ease, so the whole entry is now one smooth 500ms glide;
        // the server's first real phase swaps the label when it lands.
        try { window.QMSurface?.setTurnActive(true); } catch {}
        pttStopPending = false;
        if (!_relayingStripMic) stopRec();
        setPillStatus({ phase: 'thinking', label: 'Thinking…' });
        if (!_relayingStripMic) _notifyIdle();
        return;
      }
      window.floatAPI.sendTranscript(transcript.split('\n').map(l => l.trimStart()).join('\n').trim(), window._micOpenTime);
      // SUCCESS: clear the flag WITHOUT hiding — the strip holds
      // "Transcribing…" until main confirms the actual paste
      // ('strip-dict-done', sent after pasteTextAndRestoreClipboard).
      _dictStripRelay = false;
      returnToIdle();
    };

    window._micOpenTime = Date.now();
    rec.start(100); // 100ms timeslice — good balance for streaming chunk size
    // THE NUMBER THAT MATTERS: how long after the key the take begins. A mic
    // kept ready reaches back to the key, so 0. One opened on the press starts
    // when it opened (its start sound waited for it, above): tens of ms with
    // main free (lib/micFirst.js), a second for a Bluetooth headset.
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
    // A start that is no longer the pill's says nothing: its take is over, and
    // a newer one has its own mic to tell about.
    if (_seq !== _startSeq) {
      if (_takeId) _giveBackUnstarted(_takeId);
      console.log(`[dictation] a take that had ended met a mic error: ${(err && err.name) || '?'}`);
      return;
    }
    // The mic opened but the take did not start: give it back.
    if (_takeId) try { _mic.endTake(_takeId); } catch { /* nothing to give back */ }
    // No mic: main drops what it held back for this take (lib/micFirst.js).
    else try { window.floatAPI.micLive(false); } catch { /* an older preload */ }
    // Say what actually happened: "no microphone" and "permission denied" are
    // different diseases (a Mac mini with nothing plugged in has NO input
    // device — the old blanket label sent everyone down the permissions hole).
    const name = err?.name || '?';
    const missing = name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError';
    setState(S.ERROR, { message: missing ? 'No microphone found' : 'Mic access denied' });
    try { window.floatAPI.reportPillError?.(`mic:${name}:${(err?.message || '').slice(0, 120)}`); } catch {}
  }
}

/* ─── Spectral VAD ────────────────────────────────────── */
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

// ── THE TAIL FLUSH ──────────────────────────────────────────────────────────
// Between a word leaving your mouth and MediaRecorder holding those samples
// there is real latency: the OS capture buffer, the browser's resampler, and
// the recorder's own timeslice. Calling rec.stop() the instant the user's
// finger lands throws away whatever is still in flight — which is precisely
// the last word. ("I speak, and once I'm done saying my last word I
// immediately hit the dictation hotkey.")
//
// Nothing downstream can recover it. The streaming path already flushes its
// final chunk and waits for Deepgram's CloseStream results, and the batch path
// has every chunk it was given — but audio the recorder never captured is not
// late, it is absent.
//
// 300ms, the same figure the three sibling stop paths already use: the pill's
// push-to-talk release below, the strip's command mic (src/strip/mic.js), and
// the overlay chat's mic (src/overlay/ipc-handlers.js). A test pins all four
// together so they cannot drift apart again.
const TAIL_FLUSH_MS = 300;

// A take that reached back to its key (lib/readyMic.js) runs that far behind
// the mic, so its cut waits that much more: the tail after the release is the
// same 300ms of speech whatever the delay line holds.
function _cutAfterMs(r) {
  return TAIL_FLUSH_MS + ((r && r._preRollMs) || 0);
}

// A hands-free recording stopped this soon, with nothing said, was taken back
// rather than tried: it ends without a "Nothing heard" (rec.onstop).
const QUICK_TAKE_BACK_MS = 600;

/**
 * Stop recording.
 *
 * @param {{flush?: boolean}} opts  flush:true for the paths where the USER has
 *        just stopped speaking — the hotkey and the stop button. Teardown
 *        paths (returnToIdle, post-transcript cleanup) pass nothing and stop
 *        at once: they are discarding audio, not trying to keep it.
 */
function stopRec(opts) {
  const flush = !!(opts && opts.flush);
  clearVAD();
  // THIS recorder, not whichever one `rec` names when the timer fires. Mashing
  // the hotkey sent stop after stop, each arming a 300ms timer that read the
  // global: the extras fired after the NEXT recording had started and killed
  // it, so the pill flipped listening → "Nothing heard" → listening and drew a
  // notice over itself. And one stop per recorder: a second press while the
  // first is flushing played the stop sound again and armed another timer.
  const r = rec;
  if ((!r || r.state === 'inactive') && flush && cur === S.LISTENING && !_relayingStripMic) {
    // Stopped before the recorder exists (startRec is still waiting for the
    // mic): it used to be lost, and the recording went on. startRec cancels
    // the moment it starts, the way a push-to-talk release this early does.
    pttStopPending = true;
    return;
  }
  if (r && r.state !== 'inactive' && !r._stopAsked) {
    r._stopAsked = Date.now();
    // The sound plays NOW either way — the feedback is not what we delay, the
    // cut is. Waiting on the sound too would just feel unresponsive.
    playStopSound();
    if (flush) {
      setTimeout(() => { if (r.state !== 'inactive') r.stop(); }, _cutAfterMs(r));
    } else {
      r.stop();
    }
  } else if (r && r.state !== 'inactive' && !flush) {
    r.stop();   // a teardown does not wait for a flush already under way
  }
}

stopBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (_relayingStripMic) {
    // Pill returns to idle immediately; strip continues processing
    _relayingStripMic = false;
    pill.classList.remove('relay-mode', 'mode-dictation', 'mode-command');
    setState(S.IDLE);
    try { window.floatAPI.stripRelayStop(); } catch {}
    return;
  }
  stopRec({ flush: true });
});

/* ═══════════════════════════════════════════════════════════
   TOAST
═══════════════════════════════════════════════════════════ */

/**
 * The notifier — installing it late if boot did not.
 *
 * ── WHY THERE IS NO FALLBACK RENDERER ANY MORE ───────────────────────────────
 *
 * There used to be a second one: `#dictToast`, the `.ptoast` overlay — a 13px
 * box with its own tile, its own colours and its own purple `.countbar`,
 * positioned `fixed; bottom:62px` OUTSIDE the surface box. It drew whenever
 * `window.QMNotify` happened to be falsy, and it is what shipped to the user in
 * place of a pill notification: a dictionary undo that looked like nothing else
 * in the app, floating detached from the pill it was supposed to come out of.
 *
 * A fallback that draws a DIFFERENT DESIGN is not a fallback. It is a second
 * design that appears at random, and no amount of standardising the first one
 * removes it. So it is gone — markup, CSS and both call sites.
 *
 * What replaces it is a repair, not a redraw: if the driver is not up when a
 * notification arrives, install it NOW and use the real surface. Only if it
 * still refuses to install is anything dropped, and then loudly — a missing
 * notification with one line saying so beats a foreign-looking one with none.
 */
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
    try { console.error('[qn] late notifier install failed', e && e.message, e); } catch { /* ignore */ }
  }
  try { console.error('[qn] NO NOTIFIER — dropping this notification rather than drawing a second design'); } catch { /* ignore */ }
  // Say it in the TERMINAL too. A dropped notification that only complains to
  // the renderer console is a notification that vanished, as far as anyone
  // reading the log is concerned.
  try { window.floatAPI.notifyTrace({ id: 'push', tier: '-', route: 'DROPPED — no notifier' }); } catch { /* ignore */ }
  return null;
}

function _notify(item) {
  const n = _notifier();
  if (!n) return false;
  try { n.push(item); return true; } catch (e) {
    try { console.error('[qn] push failed', e); } catch { /* ignore */ }
    return false;
  }
}

function showDictToast(message, durationMs = 3000, opts = {}) {
  // Duration is the legacy caller's only signal of weight; map it onto a tier
  // unless one was named. 2s toasts were always "the absence is the message"
  // (dictation blocked during a meeting) — ambient, no growth.
  const tier = opts.tier || (durationMs <= 2500 ? 'ambient' : 'informational');
  _notify({
    tier,
    title: message,
    icon: opts.icon,
    tone: opts.tone,
    key: opts.key,
  });
}

/* The dictionary auto-add's toast is pushed by MAIN now (lib/dictionaryCorrection
   `_announce`), through the same `notify()` every other notification uses. It
   lived here only because the Undo needed renderer-side handlers — and all
   three of those operations (delete the word, drop the spelling rule, suppress
   re-learning) were main's already, so the round trip bought nothing and cost
   the notification a dependency on this renderer's driver being up. */

/* ═══════════════════════════════════════════════════════════
   INIT
═══════════════════════════════════════════════════════════ */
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
    // The strip hotkey lives in strip settings, and stripAPI is on this same
    // page (preload-strip exposes both bridges). Optional: a missing one gives
    // the centre badge its label without keys rather than failing the others.
    let _stripHotkey = '';
    try { _stripHotkey = (await window.stripAPI?.getStripSettings?.())?.stripHotkey || ''; } catch {}
    setHotkeyBadges(
      s.dictationShortcut || (_IS_MAC_PLATFORM ? 'Fn' : 'RightAlt'),
      s.shortcut          || (_IS_MAC_PLATFORM ? 'RightCommand' : 'RightCtrl'),
      _stripHotkey
    );
  } catch {}

  // App context — receives focused app updates from focusTracker
  try {
    window.floatAPI.onAppContext(({ apps, currentFocusedExe }) => {
      if (!apps || !apps.length) return;
      const focused = currentFocusedExe
        ? apps.find(a => a.id === currentFocusedExe) || apps[0]
        : apps[0];
      _pillFocusedApp = focused;
      _paintAppIcon();
      // Dictation relay: the TARGET follows focus, live. Start dictating into
      // Safari, switch to Notepad mid-sentence — the paste lands in whichever
      // app is focused when the transcript arrives, so the strip's label (and
      // window._appName, which seeds the cleanup's app context and the paste
      // confirmation) must follow or they lie the moment you switch.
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
    if (!_isThisTake(d && d.takeId)) return;   // a release meant for a take that is gone
    const holdMs = Date.now() - (window._micOpenTime || Date.now());
    if (holdMs < 300 && !spoken) {
      cancelled = true; chunks = [];
      if (rec && rec.state !== 'inactive') { clearVAD(); rec.stop(); }
      returnToIdle();
      return;
    }
    const r = rec;   // this recorder, as in stopRec — never the next one
    if (r && r.state !== 'inactive') {
      if (r._stopAsked) return;   // already letting go
      r._stopAsked = Date.now();
      // Play stop sound immediately for feedback, but delay rec.stop() by the
      // tail flush (and the take's reach back) so the OS/browser audio
      // pipeline flushes the last syllables before we cut off.
      clearVAD();
      _logSoundDelay('stop', d && d.t0);
      playStopSound();
      setTimeout(() => { if (r.state !== 'inactive') r.stop(); }, _cutAfterMs(r));
    } else if (cur === S.LISTENING) {
      // Released before the recorder existed: startRec cancels when it does.
      // Only then — a stray release with nothing starting (a press the
      // hotkey gate refused) would otherwise cancel the NEXT recording.
      pttStopPending = true;
    }
  }); } catch {}
  try { window.floatAPI.onHandsFreeStop((d) => {
    if (!_isThisTake(d && d.takeId)) return;
    _logSoundDelay('stop', d && d.t0);
    stopRec({ flush: true });
  }); } catch {}

  // A double-tap (lib/voiceGesture.js): the take that began at the first tap
  // goes on hands-free. Its ✓ comes in beside the ×, as the hands-free pill has
  // always looked, and silence waits 30 s, not 10.
  try { window.floatAPI.onLockHandsFree?.((d) => {
    if (!_isThisTake(d && d.takeId) || cur !== S.LISTENING || _relayingStripMic) return;
    voiceMode = 'hands-free';
    stopBtn.style.display = 'flex';
    // Armed once the mic opened (startRec); before that, startRec reads the
    // mode itself.
    if (noSpeakTO && !spoken) {
      clearTimeout(noSpeakTO);
      noSpeakTO = setTimeout(() => { if (!spoken) returnToIdle(); }, 30000);
    }
  }); } catch {}

  // One tap of a voice key: nothing. The take its press began is thrown away
  // without a sound or a notice, and the first few times the pill says how the
  // key works instead (main counts them).
  try { window.floatAPI.onTapAlone?.((d) => {
    if (!_isThisTake(d && d.takeId) || cur !== S.LISTENING || _relayingStripMic) return;
    cancelled = true; chunks = [];
    if (rec && rec.state !== 'inactive') rec._stopAsked = Date.now();   // stopRec: no stop sound
    returnToIdle();
    // replaced: its key was part of a shortcut, and the take that shortcut
    // started owns the paste target now (lib/shortcuts.js). Only a take with
    // nothing after it cancels its command.
    if (!(d && d.replaced)) { try { window.floatAPI.cancelCommand(); } catch {} }
    if (d && d.hint) {
      showDictToast('Hold to talk · double-tap for hands-free', 2600,
        { tier: 'informational', icon: 'info', tone: 'neutral', key: 'voice-gesture-hint' });
    }
  }); } catch {}
  // Main paused the user's music for this recording and is about to resume
  // it: let go of the mic first. An open AirPods mic holds them in call mode,
  // and main waits for them to switch back before it plays (ipc/pill.js
  // _macResumeWhenReady), so holding it the 3s idle window only made the
  // music wait longer. Never while recording again, and never a mic kept
  // ready: that one is not a headset, so the music is not waiting on it.
  try {
    window.floatAPI.onReleaseMic(() => {
      if ((rec && rec.state !== 'inactive') || cur === S.LISTENING) return;
      if (_mic) _mic.releaseForMusic();
    });
  } catch { /* an older preload without the channel */ }
  // A hotkey's modifier went down: the hotkey itself is a beat away, so wake
  // the output now and the start sound finds it ready (lib/uiSound.js warm).
  try {
    window.floatAPI.onSoundWarm(() => {
      try { window.QMSound && window.QMSound.warm(); } catch { /* a cold sound is late, never lost */ }
    });
  } catch { /* an older preload without the channel */ }

  try { window.floatAPI.onEscapeCancel(() => {
    if (cur !== S.IDLE) cancelRecording();
  }); } catch {}

  // ── THE UNDO. Main parked the raw transcript when the dictation was
  // cancelled; this is the rest of the pipeline it never got to run. Cleanup
  // happens HERE rather than at cancel time so an Escape the user meant costs
  // nothing — Deepgram is already paid for (the words were spoken), but the
  // LLM polish is only bought if they actually ask for the text back.
  try { window.floatAPI.onDictationRestore(async ({ rawText, confidence, appName }) => {
    if (cur !== S.IDLE) return;    // a new recording already owns the pill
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
      // `restored` tells main to re-check WHERE this is going before it types:
      // several seconds have passed since the recording, and the user may have
      // moved on. See dictation-pill-transcript.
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

  // `pill-meeting-blocked` is GONE. lib/shortcuts.js raises this through main's
  // notify() now, which reaches the shade as well as the pill — see the note
  // there. A handler here would have been a second, quieter copy.

  try { window.floatAPI.onIndentChanged(({ level }) => {
    // Confirms a voice command the user can already see land in the target
    // field. Ambient, always — this fires often enough that a growing pill
    // would be intolerable.
    showDictToast(level === 0 ? 'Indent: off' : `Indent: ${level} level${level > 1 ? 's' : ''}`,
      1400, { tier: 'ambient', icon: 'indent', tone: 'neutral', key: 'indent' });
  }); } catch {}

  setState(S.IDLE);
}

/* ─── The mic between takes (lib/readyMic.js, ADR 0035) ───────────────────
   By default it is open only around a recording, as Wispr Flow's is: opened
   on the press, closed 3 s after. Settings → Microphone → Keep the microphone
   ready (off unless turned on) keeps it open from launch instead, never
   before setup is done or permission is given, and never for a Bluetooth
   headset, whose music an open mic would hold in call quality. The watch and
   the launch look below do nothing while the setting is off. */
if (_mic) {
  try { _mic.watch({ mediaDevices: navigator.mediaDevices, window }); } catch { /* the regular look still runs */ }
  try { window.floatAPI.onMicReadyChanged(() => { _mic.refresh('the setting changed'); }); } catch { /* an older preload */ }
  setTimeout(() => { _mic.refresh('launch'); }, 1500);
}

/* ─── Triggered by main process (hotkey) ─────────────── */
try {
  window.floatAPI.onStartRecording((config = {}) => {
    if (cur !== S.IDLE) {
      // A START while the pill is not resting. A hands-free start while it
      // listens is the button pressed again: stop, as the press means (main
      // can believe nothing is recording — a dictation started from the pill's
      // own button). A voice key's start (it begins as a hold,
      // lib/voiceGesture.js) never takes over a take already here, and nothing
      // starts while the pill transcribes or a command answers: say so, with
      // the take's id, or main goes on believing a recording started and turns
      // the next press into a stop of nothing.
      if (cur === S.LISTENING && !_relayingStripMic && !config.takeId && (config.voiceMode || voiceMode) === 'hands-free') {
        stopRec({ flush: true });
      } else {
        try { window.floatAPI.notifyStartRefused?.(config.takeId || 0); } catch { /* an older preload */ }
      }
      return;
    }
    window._pillMode      = config.mode || 'dictation';
    window._hotkeyAt      = config.t0 || 0;   // for the start sound's timing log
    window._screenContext = config.screenContext || '';
    window._appName       = config.appName || '';
    window._conversation  = Array.isArray(config.conversation) ? config.conversation : [];
    // Per take: a voice key's starts as a hold, anything else is hands-free.
    voiceMode = config.voiceMode === 'hold' ? 'hold' : 'hands-free';
    _hotkeyTake = Number(config.takeId) || 0;

    pill.classList.remove('mode-dictation', 'mode-command');
    if (window._pillMode === 'dictation') pill.classList.add('mode-dictation');
    else pill.classList.add('mode-command');
    animateFill(window._pillMode === 'dictation' ? 'dict' : 'cmd');
    // CLAIM ESCAPE FOR THE LIFE OF THIS RECORDING. Until now the app the user
    // was dictating into got the same Escape and blurred its own text field —
    // the caret went out and the undo toast had nothing to paste back into.
    // Armed HERE and released in returnToIdle because those are the one entry
    // and the one exit every recording passes through; main has six senders of
    // pill-start-recording and no single terminus at all.
    try { window.floatAPI.armEscapeGuard(); } catch {}
    startRec();
    // Strip open + dictation: this pill layer is hidden behind the panel, so
    // the strip is the only surface that can say "the mic is live" — and it
    // says WHERE the text will land (config.appName). Command mode has its own
    // main-driven path (strip-cmd-listening); this covers only dictation.
    const _isDict = window._pillMode !== 'command' && window._pillMode !== 'follow-up';
    if (_isDict && document.body.classList.contains('qm-expanded')) {
      _dictStripRelay = true;
      try { window._qmStripDict?.listening(window._appName || ''); } catch {}
    } else {
      _dictStripRelay = false;
    }
  });
} catch {}

/* ─── Strip mic relay ─────────────────────────────────── */
/* ── Relay bar animation — driven by audio levels sent from the strip ── */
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

// When the strip's own mic button is active, mirror the listening state on
// the pill so the user can see it's busy and can't accidentally start a
// second recording via the pill hotkey or buttons.
try {
  window.floatAPI.onStripMicActive(() => {
    if (cur !== S.IDLE) return; // pill already doing something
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

// Custom styled tooltips: this used to have its own copy of this exact
// system (this file was a standalone document). Now it shares one page with
// the strip's renderer, which already runs an identical, document-wide
// tooltip system (see the initTooltips IIFE in src/strip/strip-init.js) —
// its `document.addEventListener('mouseover'/'mouseout'/'mousedown', ...)`
// and MutationObserver cover the pill's markup too (querySelectorAll/
// observe(document.body) aren't scoped to the strip's own subtree). Two
// copies running at once each created their own <div class="qm-tooltip">
// per hover, so the pill's buttons would have shown a doubled tooltip.
