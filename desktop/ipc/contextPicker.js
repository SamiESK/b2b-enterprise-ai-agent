// Native acrylic context-picker window — main-process controller.
// Opens a transparent WCA-acrylic window (matching the strip) anchored above the
// strip's "+" button, hosts the picker UI, and relays the user's selection back
// to the strip. Replaces the in-strip DOM popover so the menu gets real glass.
const path = require('path');
const { BrowserWindow, ipcMain, screen } = require('electron');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');

const { PICKER_W, DEFAULT_H } = require('../lib/contextPickerWindow');
const PICKER_GLASS_RADIUS = 16; // context-picker.html #ctxRoot's corner, which Liquid Glass is cut to
const MIN_H = 160;          // a menu below this is not a menu
const MIN_USABLE_H = 400;   // floor for the owner-derived cap, ~7½ rows — see _capHeight
const OWNER_MARGIN = 24;    // breathing room so it never reaches the strip's own edge
// Ceiling for an owner with no header to stop under — in practice the main
// window. Matches `max-height: 420px` on `.ctx-picker-popover`
// (css/overlay/17-context-picker.css), which is the same menu's in-window
// fallback: one menu, one intended size, whichever path draws it.
const OVERLAY_MAX_H = 420;
const GAP = 20;          // clearance above the "+" button (sits the menu higher)
const HEADER_GAP = 8;    // breathing room between the strip's header row and the menu's top edge

let _anchor = null;      // current "+" button rect in screen coords {x,y,width,height}
let _anchorRel = null;   // "+" button rect RELATIVE to the strip viewport (stays fixed)
let _headerBottomRel = 0; // bottom of the owner's header row, same viewport coords as _anchorRel
let _bottomY = null;     // screen y the window's bottom edge anchors to
let _followHandlers = null; // {move,hide} listeners attached to the strip window
let _openedAt = 0;       // timestamp the picker opened — used for an outside-click grace period
let _lastLoggedZoom = null;  // the zoom is logged on change, not on every move event
let _ownerWin = null;    // window that opened the picker (strip OR overlay) — anchor + results target
let _pointerInside = false; // renderer-reported "pointer is over the picker" (DPI-proof)
let _raiseTimer = null;  // periodic z-order re-assert while open (see _open)
let _revealTimer = null; // fallback that shows the picker if it never reports a height
// The window now outlives a close, so "is there a window" stopped meaning "is the
// picker open". _openState is the user-facing answer; the window handle is just
// a resource. Conflating them would make the "+" toggle read a hidden window as
// open and refuse to show it.
let _openState = false;
let _lastHeight = 0;     // height the picker settled on last time, to open at
let _acrylicApplied = false;

function _ownerContents() {
  const w = _ownerWin;
  return (w && !w.isDestroyed()) ? w.webContents : null;
}

function _isOpen() {
  return _openState && !!state.contextPickerWindow && !state.contextPickerWindow.isDestroyed();
}

// Recompute the "+" screen rect from the strip's CURRENT position + the fixed
// button-relative rect, so the picker tracks the strip as it moves.
function _recomputeAnchor() {
  const sw = _ownerWin;
  if (!_anchorRel || !sw || sw.isDestroyed()) return false;
  const sb = sw.getContentBounds();
  // ── CSS PIXELS ARE NOT DIPs WHEN THE PAGE IS ZOOMED ────────────────────────
  //
  // `_anchorRel` comes from `getBoundingClientRect()` in the owner's renderer —
  // CSS pixels INSIDE a page that windowManager may have zoomed
  // (`applyUiScale` → `setZoomFactor`, from the display's DIP extent). `sb` is
  // in DIPs. At zoom z one CSS pixel is z DIPs, so adding them raw is only
  // correct at z === 1.
  //
  // The strip runs at 1, which is why this survived: the picker was built for
  // the strip and only later opened from the overlay, where the zoom is real.
  // The error is `(z - 1) × anchorRel`, and it is large because the "+" sits
  // ~650px down the page — at z = 1.25 that is 163 DIPs of vertical offset and
  // 118 horizontal, so the menu opened high and to the left of the button it
  // belongs to, by a distance that grew the further down the window the button
  // was. Reported as "still far apart".
  let z = 1;
  try { const v = sw.webContents.getZoomFactor(); if (Number.isFinite(v) && v > 0) z = v; } catch { z = 1; }
  _anchor = {
    x: sb.x + _anchorRel.x * z,
    y: sb.y + _anchorRel.y * z,
    width:  _anchorRel.width  * z,
    height: _anchorRel.height * z,
  };
  // The two numbers that have to agree, printed together: what the renderer
  // measured, and where that lands on screen once the page zoom is undone.
  if (z !== _lastLoggedZoom) {
    _lastLoggedZoom = z;
    console.log(`[ctxpicker] anchor — zoom=${z} rel=(${Math.round(_anchorRel.x)},${Math.round(_anchorRel.y)})`
      + ` content=(${sb.x},${sb.y}) → screen=(${Math.round(_anchor.x)},${Math.round(_anchor.y)})`);
  }
  return true;
}

function _detachStripFollow() {
  const sw = _ownerWin;
  if (sw && !sw.isDestroyed() && _followHandlers) {
    sw.removeListener('move',     _followHandlers.move);
    sw.removeListener('moved',    _followHandlers.move);
    sw.removeListener('resize',   _followHandlers.move);
    sw.removeListener('hide',     _followHandlers.hide);
    sw.removeListener('minimize', _followHandlers.hide);
  }
  _followHandlers = null;
}

// Close the picker when the strip moves out from under it (or vanishes).
//
// IT USED TO CHASE. Every 'move' recomputed the anchor and setBounds'd the
// picker to match — which works for one tidy reposition and falls apart under
// a drag. The expanded strip is dragged by `-webkit-app-region: drag`, an
// OS-level window move: there is no drag-start, no drag-end, no IPC at all,
// just a stream of move events. So main was firing a setBounds on a SECOND
// window for every frame of a drag it could not see the start or end of, and
// the two windows visibly came apart — reported as "it looks all broken".
//
// Chasing it properly would mean syncing two independently-composited windows
// per frame, which is not a thing we can win. And it is the wrong target
// anyway: a menu anchored to a window you have picked up is a strange state,
// and every native menu closes on exactly this. So it closes.
//
// The grace window is for a move that is the OPEN settling rather than a drag
// — closing on that would mean the menu never appeared at all.
const FOLLOW_GRACE_MS = 250;

function _attachStripFollow() {
  const sw = _ownerWin;
  if (!sw || sw.isDestroyed()) return;
  _detachStripFollow();
  const move = (e) => {
    if (!_isOpen()) return;
    if (Date.now() - _openedAt < FOLLOW_GRACE_MS) return;
    console.log(`[ctxpicker] strip "${e?.type || 'move'}" — closing rather than chasing it`);
    _close('strip-' + (e?.type || 'move'));
  };
  const hide = (e) => { console.log(`[ctxpicker] strip "${e?.type || 'hide/minimize'}" event → closing picker`); _close('strip-' + (e?.type || 'hide')); };
  sw.on('move', move);
  sw.on('moved', move);
  sw.on('resize', move);
  sw.on('hide', hide);
  sw.on('minimize', hide);
  _followHandlers = { move, hide };
}

function _close(reason) {
  console.log(`[ctxpicker] _close called — reason=${reason || 'unknown'} wasOpen=${_isOpen()} sinceOpen=${Date.now() - _openedAt}ms`);
  _detachStripFollow();
  if (_raiseTimer) { clearInterval(_raiseTimer); _raiseTimer = null; }
  // Or a picker closed before it ever rendered would be shown by its own
  // fallback, 250ms after it stopped existing.
  if (_revealTimer) { clearTimeout(_revealTimer); _revealTimer = null; }
  const win = state.contextPickerWindow;
  // Mark closed immediately so re-entrancy / outside-click can't double-fire and
  // a fresh open during the fade starts cleanly. The WINDOW is kept — only the
  // open state is cleared (see _isOpen).
  _openState = false;
  _anchor = null; _anchorRel = null; _headerBottomRel = 0; _bottomY = null; _pointerInside = false;
  try { const sc = _ownerContents(); if (sc) sc.send('context-picker:closed'); } catch {}
  _ownerWin = null;
  if (win && !win.isDestroyed()) {
    // Play the fade-out in the window, then HIDE it — do not destroy. Rebuilding
    // it next time is what made opening slow. The guard re-checks _openState so
    // a re-open during the 130ms fade keeps the window it just claimed.
    try { win.webContents.send('ctx:closing'); } catch {}
    setTimeout(() => {
      try { if (!win.isDestroyed() && !_openState) win.hide(); } catch {}
    }, 130);
  }
}

/**
 * How tall the picker is ALLOWED to be.
 *
 * This was a flat 560 — a number with no relationship to anything on screen.
 * The picker grows to fit its content, the content is "every running app", and
 * eight of them reached ~497px against a 470px strip. A popover taller than the
 * surface it belongs to cannot sit above its own "+" button, so _place() flips
 * it below and it hangs off the bottom, playing its grow-upward animation
 * downward.
 *
 * So the ceiling is the OWNER's height now: the picker may fill the strip it
 * opened from. (Not "never exceed it" any more — a strip too short to hold a
 * menu is now outgrown; see the floor at the end.) The renderer measures
 * content (the only thing it can know) and this decides what fits (the only
 * thing main can know).
 * Falls back to the work area for an owner that has gone away mid-flight.
 */
function _capHeight(h) {
  let cap = 0;

  // STOP AT THE HEADER, NOT AT SOME HEIGHT.
  //
  // The cap used to be `ownerH - OWNER_MARGIN` — a relationship between two
  // SIZES, which says nothing about where the menu ends up. The picker is
  // bottom-anchored to the "+" button, so its top is `anchorY - GAP - height`;
  // with the "+" low in a short strip that top runs clean past the strip's own
  // top edge and the menu floats free of the thing it belongs to.
  //
  // Expressed as a position instead, there is an obvious right answer: the top
  // should land just under the header row, so the menu reads as filling the
  // strip rather than escaping it. The owner reports where its header ends in
  // viewport coordinates (see app-context.js) because that row is sized in
  // clamp() against --qm-vwb — it scales with the strip, and any constant here
  // would be correct at exactly one size.
  if (_anchor && _headerBottomRel > 0 && _ownerWin && !_ownerWin.isDestroyed()) {
    const ob = _ownerWin.getBounds();
    cap = (_anchor.y - GAP) - (ob.y + _headerBottomRel + HEADER_GAP);
  }

  // No header reported — the overlay owns this picker too, and it has no strip
  // header to stop under.
  //
  // "As tall as the owner" is the right instinct for the strip, where the strip
  // IS the menu's world and filling it reads as belonging to it. Against the
  // main window it is nonsense: the owner is a full-screen app, so the ceiling
  // became the height of the display and the only real limit was how many apps
  // happened to be running. Eighteen of them drew a 730px column of glass down
  // the middle of the window — a menu the size of the thing it opened from.
  //
  // A menu does not want to be as large as its container; it wants to be as
  // large as a menu. So the headerless case takes the smaller of the two, and
  // OVERLAY_MAX_H is the figure the in-window fallback already uses.
  if (!(cap > 0)) {
    const ownerH = (_ownerWin && !_ownerWin.isDestroyed()) ? _ownerWin.getBounds().height : 0;
    cap = Math.min(ownerH - OWNER_MARGIN, OVERLAY_MAX_H);
  }
  if (!(cap > 0) && _anchor) {
    try { cap = screen.getDisplayNearestPoint({ x: _anchor.x, y: _anchor.y }).workArea.height - 80; } catch { cap = 0; }
  }
  // THE STRIP MAY BE FILLED; THE APP MAY NOT.
  //
  // "Stop under the header" is the whole answer for the strip, where the strip
  // is the menu's world and filling it reads as belonging to it. The main window
  // is a different kind of owner: the same rule there permits a menu running
  // from the composer to the tab bar, which on a large display is most of a
  // screen of glass. A menu should be the size of a menu whatever it hangs from,
  // so the app's picker also answers to the ceiling its in-window fallback uses.
  // The strip keeps the unclamped positional cap it was given.
  if (_ownerWin && _ownerWin === state.mainWindow) cap = Math.min(cap, OVERLAY_MAX_H);

  // A MENU'S WORTH OF ROWS, EVEN OVER A SHORT STRIP.
  //
  // "Stop under the header" is a good ceiling and a bad floor. The strip sizes
  // itself to its conversation, so a fresh one is short, and the room between
  // its header and the "+" came in under this floor — which was 240. Take the
  // ~150px of tabs, Clear All and footer buttons out of that and the list had
  // about 80px: two and a half rows, in a menu whose whole job is a list.
  // Reported as "can we make the context menu a bit taller?".
  //
  // So the floor is a menu's worth now, and the picker rises past the header
  // (and past the top of a short strip) to get it. It is a popup; overlapping
  // what it opened from is what popups do. Above the floor the header rule
  // still decides, so a tall strip still fills.
  //
  // 400 is seven and a half 32px rows. Seven rows want 384, so seven items fit
  // outright, and a longer list shows half a row under the fade, which is what
  // says "scroll". At 380 a seven-item list scrolled by 4px and its last row
  // sat greyed out under the fade, looking disabled.
  cap = Math.max(MIN_USABLE_H, cap || DEFAULT_H);

  // …BUT NEVER SO TALL IT STOPS FITTING ABOVE THE "+". _place() flips a menu
  // that would cross the top of the display to BELOW the button, hanging off
  // the bottom of the strip. The old floor never got near that; this one can,
  // with the strip high on the screen. A shorter menu where it belongs beats a
  // taller one in the wrong place.
  if (_anchor) {
    try {
      const wa = screen.getDisplayNearestPoint({ x: _anchor.x, y: _anchor.y }).workArea;
      const room = Math.floor(_anchor.y - GAP - wa.y);
      if (room >= MIN_H) cap = Math.min(cap, room);
    } catch { /* no display to ask — keep the cap; _place() still clamps */ }
  }

  // MIN_H floor so a one-row list is still a usable menu.
  return Math.max(MIN_H, Math.min(cap, Math.round(h) || DEFAULT_H));
}

function _place(win, h) {
  if (!_anchor) return;
  const refTop = _anchor.y;
  _bottomY = refTop - GAP;                 // sit just above the "+" button
  const disp = screen.getDisplayNearestPoint({ x: _anchor.x, y: _anchor.y });
  const wa = disp.workArea;
  let x = Math.round(_anchor.x);
  let y = Math.round(_bottomY - h);
  // Clamp into the work area; if it would clip the top, fall below the button.
  x = Math.max(wa.x, Math.min(x, wa.x + wa.width - PICKER_W));
  if (y < wa.y) y = Math.round(_anchor.y + _anchor.height + GAP);
  y = Math.max(wa.y, Math.min(y, wa.y + wa.height - h));
  try { win.setBounds({ x, y, width: PICKER_W, height: h }); } catch {}
}

/** Make the picker visible, once — everything that used to happen inline at
 *  'did-finish-load'. Guarded on isVisible so the height signal can call it
 *  without having to know whether the fallback already did. */
/** Hand the renderer this open's selection and arm the reveal. Called from
 *  'did-finish-load' for a new window, and directly for a reused one — which
 *  will never fire that event again. */
function _seed(win, payload) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('ctx:init', {
    selectedApps: (payload && payload.selectedApps) || [],
    selectedMeetings: (payload && payload.selectedMeetings) || [],
  });
  // A picker that never reports a height must still open. 250ms is far longer
  // than a local render and still short enough to read as "immediately".
  clearTimeout(_revealTimer);
  _revealTimer = setTimeout(() => _reveal(win, 'timeout'), 250);
}

function _reveal(win, why) {
  clearTimeout(_revealTimer); _revealTimer = null;
  if (!win || win.isDestroyed() || win.isVisible()) return;
  win.showInactive();
  win.moveTop(); // raise above the strip (same always-on-top group) so it's actually visible
  // macOS: re-assert Space membership AFTER show — the pre-show call can be
  // dropped when the window materializes on a fullscreen Space.
  if (process.platform === 'darwin') {
    try { win.setAlwaysOnTop(true, 'screen-saver', 2); win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
  }
  console.log(`[ctxpicker] revealed (${why}) — visible=${win.isVisible()} bounds=${JSON.stringify(win.getBounds())}`);
  // Apply native acrylic AFTER show so the WCA backdrop binds to a live surface.
  // Once per WINDOW, not per open: the surface it binds to survives a hide, and
  // re-running it on every reveal re-does native work for no visible change.
  if (!_acrylicApplied) {
    _acrylicApplied = true;
    setTimeout(() => { if (!win.isDestroyed()) windowManager.applyAcrylic(win); }, 40);
  }
}

function _open(payload, ownerWin) {
  console.log(`[ctxpicker] _open called — isOpen=${_isOpen()} sinceOpen=${Date.now() - _openedAt}ms anchorRel=${JSON.stringify(payload && payload.anchorRel)}`);
  // Toggle: a second "+" click closes it — but ignore a duplicate open that
  // arrives within the grace period (a single click whose IPC fired twice),
  // which would otherwise open-then-instantly-close.
  if (_isOpen()) {
    if (Date.now() - _openedAt < 350) { console.log('[ctxpicker] duplicate open within grace — ignoring'); return; }
    _close('toggle');
    return;
  }

  // Stamp the open time so the outside-click hook can ignore the very click that
  // opened the picker — its global `mouseup` can arrive AFTER the window shows,
  // which otherwise dismisses it instantly ("appears then disappears").
  _openedAt = Date.now();
  _openState = true;
  _pointerInside = false;
  if (ownerWin && !ownerWin.isDestroyed()) _ownerWin = ownerWin; // strip or overlay

  // The owner sends the "+" button rect relative to its own viewport. Keep it so
  // we can re-derive the screen position whenever the strip moves (so the picker
  // stays attached to the strip rather than floating in a fixed spot).
  const rel = payload && payload.anchorRel;
  const sw = _ownerWin;
  if (!rel || !sw || sw.isDestroyed()) { console.log(`[ctxpicker] _open aborted — rel=${!!rel} strip=${!!sw}`); return; }
  _anchorRel = { x: rel.x, y: rel.y, width: rel.width || 0, height: rel.height || 0 };
  _headerBottomRel = Number(payload && payload.headerBottomRel) || 0;
  _recomputeAnchor();

  // REUSED, NOT REBUILT. This window used to be constructed and destroyed on
  // every "+" click, so each open paid a fresh BrowserWindow, a loadFile, a
  // renderer boot and a first paint before anything could appear. That is most
  // of "slow to appear", and it is the rest of the second frame that survived
  // seeding the content first — a brand-new renderer has nothing to show until
  // it has built everything. Hiding a window is free; constructing one is not.
  //
  // Everything inside this branch is genuinely one-time. Anything that depends
  // on WHICH open this is — the anchor, the strip-follow, the z-order re-assert
  // — is per-open and runs below, every time.
  let win = state.contextPickerWindow;
  const reusing = !!(win && !win.isDestroyed());
  if (!reusing) {
  const liquidGlass = require('../lib/liquidGlass');
  // The options live in lib/contextPickerWindow.js (the reopen probe opens the
  // same window): frameless, transparent, never focusable, a panel on macOS.
  win = new BrowserWindow(require('../lib/contextPickerWindow').options({ material: liquidGlass.popupMaterialOptions() }));
  require('../lib/windowList').keepOutOfWindowList(win);   // a popup, not a window of its own (lib/windowList.js)
  state.contextPickerWindow = win;
  // The glass goes in before the page loads, cut to the popover's corner
  // (context-picker.html #ctxRoot, 16px).
  const onGlass = liquidGlass.applyToPopup(win, { radius: PICKER_GLASS_RADIUS });

  // One level ABOVE the strip. The strip is always-on-top ('screen-saver', 1) and
  // periodically calls moveTop(); since the picker sits INSIDE the strip's rect,
  // a same-level strip would render on top and hide the picker entirely (it
  // "appears then disappears" — really it's just occluded). A higher relative
  // level keeps the picker above the strip even when the strip re-asserts moveTop.
  win.setAlwaysOnTop(true, 'screen-saver', 2);
  // skipTransformProcessType: the plain call runs an app-wide accessory
  // demotion (Dock icon blink) on every invocation — see windowManager.js.
  if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

  win.loadFile(path.join(__dirname, '..', 'context-picker.html'));

  console.log(`[ctxpicker] window created, loading… bounds=${JSON.stringify(win.getBounds())}`);
  // SEED FIRST, SHOW LAST.
  //
  // This used to showInactive() here and send ctx:init afterwards, which put
  // four visible steps on screen for one click:
  //   1. shown on 'did-finish-load' — which fires when the document LOADED, not
  //      when it painted ('ready-to-show' is the paint signal), so the first
  //      frame could be an empty window;
  //   2. ctx:init arrives, the renderer builds its shell — repaint;
  //   3. the renderer measures itself and sends ctx:set-height, and _place()
  //      derives y from h (`y = _bottomY - h`, it is bottom-anchored) so the
  //      window MOVES AND RESIZES while already on screen;
  //   4. acrylic lands 40ms later — the backdrop pops in.
  // Two paints at two geometries reads exactly as two windows opening.
  //
  // Now the content is seeded before anything is visible, and the first height
  // the renderer reports is treated as its readiness signal: place at that
  // height, THEN reveal. One paint, at the right size, in the right place.
  win.webContents.once('did-finish-load', async () => {
    if (win.isDestroyed()) { console.log('[ctxpicker] did-finish-load but window already destroyed'); return; }
    // Over Liquid Glass the popover takes the main window's ground, cut to the
    // glass's corner (liquidGlass.popupCss). In before it is ever shown.
    if (onGlass) {
      try { await win.webContents.insertCSS(liquidGlass.popupCss('#ctxRoot.ctx-popover', { radius: PICKER_GLASS_RADIUS })); } catch { /* the page's own ground */ }
      if (win.isDestroyed()) return;
    }
    _seed(win, payload);
    // …and the slider's shade, after the acrylic attach that runs ~40ms out
    // (native tint needs a material to live in). Native-first: inside the
    // glass when the binary can, the CSS var then defined as transparent so
    // the stylesheet fallback stays quiet; an older binary keeps the CSS
    // shade — its own previous behaviour. Liquid Glass: CSS, through the
    // variables popupCss reads.
    setTimeout(() => {
      if (win.isDestroyed()) return;
      const backdrop = require('../lib/backdrop');
      if (onGlass) {
        try { win.webContents.send('glass:tint-css', { vars: liquidGlass.popupVars(backdrop.getGlassTint().a) }); } catch { /* mid-teardown */ }
        return;
      }
      const native = backdrop.applyNativeTint(win);
      try {
        win.webContents.send('glass:tint-css', { vars: { '--qm-glass-shade': native ? 'transparent' : backdrop.macStripShadeCss() } });
      } catch {}
    }, 90);
  });

  win.on('blur',   () => console.log('[ctxpicker] window blur event'));
  win.on('hide',   () => console.log('[ctxpicker] window hide event'));
  win.on('closed', () => {
    console.log('[ctxpicker] window "closed" event');
    if (state.contextPickerWindow === win) state.contextPickerWindow = null;
    // A destroyed window takes its native backdrop with it, so the next one
    // built must bind its own.
    _acrylicApplied = false;
  });
  }

  _attachStripFollow();  // keep the picker glued to the strip as it moves

  // The strip re-asserts its own topmost z-order from several places (the
  // fullscreen-visibility guard, pill hover, screen-change handlers) — on
  // Windows any of those covers the picker, which then LOOKS closed while
  // still open. windowManager re-raises the picker after its guard, but as a
  // backstop re-assert our z-order every second while open so no code path can
  // occlude the menu for more than a beat.
  // CHECK-BEFORE-SET + transition gate: setAlwaysOnTop resets NSWindow
  // collectionBehavior (drops canJoinAllSpaces) and, on the key window
  // mid-Space-transition, is the yank mechanism (see windowManager.js's
  // always-on-top-changed handler). So: never touch z-order while a Space
  // transition settles, only setAlwaysOnTop when the flag genuinely dropped,
  // and when it does run, re-add all-Spaces right after (same bracket pattern
  // as every strip re-assert). The cheap moveTop stays unconditional.
  _raiseTimer = setInterval(() => {
    if (!_isOpen()) { clearInterval(_raiseTimer); _raiseTimer = null; return; }
    if (Date.now() < (state._spaceTransitionUntil || 0)) return;
    try {
      if (!win.isAlwaysOnTop()) {
        win.setAlwaysOnTop(true, 'screen-saver', 2);
        if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      }
      win.moveTop();
    } catch {}
  }, 1000);

  // Place at the height it last settled on rather than DEFAULT_H, so a reused
  // window opens at very nearly its final size and the first measurement has
  // nothing left to correct.
  _place(win, _capHeight(_lastHeight || DEFAULT_H));

  // A window that has already loaded will never fire 'did-finish-load' again, so
  // a reused one is seeded here instead. A new one is seeded by that handler.
  if (reusing) _seed(win, payload);
}

function register(opts = {}) {
  const store = opts.store || null;
  // Persisted Screen Context toggle (default on) — survives app restarts.
  // In a company's app it is what the admins decided with the person's own
  // flip (lib/companyPolicy.js, off unless turned on); QuickMind's own app
  // reads the stored switch as before.
  const _policy = require('../lib/companyPolicy');
  if (state.screenContextEnabled === undefined) {
    try { state.screenContextEnabled = _policy.active() ? _policy.isOn('screenContext') : (store ? store.get('screenContextEnabled', true) !== false : true); }
    catch { state.screenContextEnabled = true; }
  }

  // Strip OR overlay → main: open/toggle the picker. The sender's window becomes
  // the owner (anchor + where results are sent back).
  ipcMain.on('context-picker:open', (_e, payload) => {
    try { _open(payload, BrowserWindow.fromWebContents(_e.sender)); } catch {}
  });

  // ── Screen Context on/off — one shared toggle across strip + overlay + pill ──
  // The state lives here (main) so flipping it in any window reflects in all of
  // them. `enabled` = screen context ON (default true). Was per-window before,
  // so the two surfaces drifted out of sync.
  const _broadcastScreenContext = () => {
    const enabled = state.screenContextEnabled !== false;
    // Pill and strip are the same window now — one entry, not two (a second
    // send to the same webContents would fire the strip's listener twice;
    // the pill side never exposed a listener for this channel).
    for (const w of [state.miniStripWindow, state.mainWindow]) {
      if (w && !w.isDestroyed()) { try { w.webContents.send('screen-context:changed', enabled); } catch {} }
    }
  };
  ipcMain.handle('screen-context:get', () => state.screenContextEnabled !== false);
  ipcMain.on('screen-context:set', (_e, enabled) => setScreenContext(enabled));
  _setScreenContext = (enabled) => {
    if (_policy.active()) {
      // A company's app: refused while an admin has it locked, and every
      // window is told what it stays at (a chip that flipped snaps back).
      const r = _policy.setMine('screenContext', enabled !== false);
      state.screenContextEnabled = _policy.isOn('screenContext');
      _broadcastScreenContext();
      return r;
    }
    state.screenContextEnabled = enabled !== false;
    try { if (store) store.set('screenContextEnabled', state.screenContextEnabled); } catch {}
    _broadcastScreenContext();
    return { ok: true, on: state.screenContextEnabled, locked: false };
  };
  // A change the person did not make here (an admin's, a cloud pull): every
  // capture path reads state.screenContextEnabled, and every window hears it.
  _policy.onChange(({ changed }) => {
    if (!changed.includes('screenContext')) return;
    state.screenContextEnabled = _policy.isOn('screenContext');
    _broadcastScreenContext();
  });

  // Window → main: selection changed → relay to the strip (it owns chips + AI context).
  ipcMain.on('ctx:select', (_e, payload) => {
    const sc = _ownerContents();
    if (sc) sc.send('context-picker:apply', payload || { apps: [], meetings: [] });
  });

  // Window → main: auto-size to content height (keeps the bottom anchored to "+").
  ipcMain.on('ctx:set-height', (_e, h) => {
    if (!_isOpen()) return;
    const win = state.contextPickerWindow;
    _lastHeight = _capHeight(h);
    _place(win, _lastHeight);
    // The first measurement doubles as the readiness signal: the renderer only
    // reports a height once it has built and measured its content, which is
    // exactly the moment the window is worth looking at. Placing before showing
    // is what keeps the open to a single frame — see the note at did-finish-load.
    _reveal(win, 'first-height');
  });

  // Window → main: dismiss.
  ipcMain.on('ctx:dismiss', () => { console.log('[ctxpicker] ctx:dismiss IPC from picker window'); _close('ipc-dismiss'); });

  // Window → main: the renderer reports whether the pointer is over the picker.
  // This is the authoritative "click was inside" signal for the outside-click
  // hook — it can't be fooled by DPI/multi-monitor coordinate mismatches.
  ipcMain.on('ctx:pointer-inside', (_e, inside) => { _pointerInside = !!inside; });

  // Window → main: Upload File — hand off to the strip's existing file-attach flow.
  ipcMain.handle('ctx:pick-file', async () => {
    const sc = _ownerContents();
    if (sc) sc.send('context-picker:upload-file');
    return true;
  });

  // Outside-click dismiss via the global input hook (the window is non-focusable,
  // so 'blur' is unreliable). Close on any click outside the picker — EXCEPT the
  // "+" anchor button, which toggles via IPC (ignoring it avoids a close+reopen
  // race). Clicks elsewhere on the strip now dismiss too (the picker overlaps the
  // strip, so most "click away" spots are over it).
  try {
    const { uIOhook } = require('uiohook-napi');
    uIOhook.on('mouseup', (ev) => {
      if (!_isOpen()) return;
      const _dt = Date.now() - _openedAt;
      // Grace period: ignore the click that opened the picker (its global mouseup
      // can land just after the window appears) so it doesn't close immediately.
      if (_dt < 350) { console.log(`[ctxpicker] mouseup within grace (${_dt}ms) — ignored`); return; }
      // The picker renderer reports pointer enter/leave — if the pointer is over
      // the window, this click is inside it (scrollbar drags, item clicks). Trust
      // this over coordinate math: on mixed-DPI multi-monitor setups the global
      // cursor point and window bounds can live in different coordinate spaces,
      // which misread in-window clicks as outside and dismissed the picker.
      if (_pointerInside) return;
      try {
        const b = state.contextPickerWindow.getBounds();
        // Prefer the hook's own physical pixel coords converted per-monitor to
        // DIP (matches getBounds' space on Windows); fall back to Electron's
        // cursor point where the converter doesn't exist (mac/linux).
        const p = (ev && Number.isFinite(ev.x) && typeof screen.screenToDipPoint === 'function')
          ? screen.screenToDipPoint({ x: ev.x, y: ev.y })
          : screen.getCursorScreenPoint();
        const inWin = p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
        if (inWin) return;
        // Ignore the "+" button itself so its open/close toggle isn't fought by a
        // simultaneous outside-click close.
        if (_anchor) {
          const PAD = 6; // small forgiveness around the 26px button
          const onAnchor = p.x >= _anchor.x - PAD && p.x <= _anchor.x + _anchor.width + PAD
                        && p.y >= _anchor.y - PAD && p.y <= _anchor.y + _anchor.height + PAD;
          if (onAnchor) return;
        }
        console.log(`[ctxpicker] outside-click → closing (cursor=(${p.x},${p.y}) win=${JSON.stringify(b)})`);
        _close('outside-click');
      } catch { /* transient getBounds/cursor error — don't dismiss on a glitch */ }
    });
  } catch {}
}

// The shared Screen Context switch, from outside a window (the menu bar menu).
// Set by register(), which holds the store and the broadcast.
let _setScreenContext = null;
function setScreenContext(enabled) { return _setScreenContext ? _setScreenContext(enabled) : null; }

module.exports = { register, close: _close, setScreenContext };
