'use strict';
/**
 * notifyBud — THE SHADE: the strip's own bottom edge extending, the sentence
 * living in the new space, and the edge coming back.
 *
 * ── WHY THIS IS NOW ONE WINDOW ──────────────────────────────────────────────
 * It was a companion window for four revisions: a capsule, a capsule on a neck,
 * a lip flush against the strip's edge, then both edges squared with a pixel of
 * overlap. Each fixed the last one's tell and exposed the next. The last one
 * could not be fixed at all:
 *
 *   TWO WINDOWS MEANS TWO NSVisualEffectViews. Each blurs its own backdrop and
 *   renders its own material, so a tone step crosses the seam that no geometry
 *   closes. (The obvious suspect — the inactive-window appearance — is already
 *   ruled out: src/vibrancy.mm pins both to NSVisualEffectStateActive and even
 *   repairs it.) "It doesn't look like the strip expanding" was the correct
 *   read of a surface that genuinely was two surfaces.
 *
 * So there is no second window. THE STRIP ITSELF GROWS. One window, one
 * material, one clip — a seam is not something to hide, it is something that
 * cannot exist.
 *
 * ── WHY THAT IS SAFE, HAVING SAID IT WAS NOT ────────────────────────────────
 * The earlier objection was `strip:set-height` being a deliberate no-op ("THE
 * STRIP IS ONE FIXED SIZE"). That rule is about the strip AUTO-SIZING TO ITS
 * CONTENT and still holds — the panel does not grow because a long answer
 * arrived. This is a bounded, temporary 56px for one notification, applied to a
 * SETTLED window by the same `setBounds` the anchor drop already uses, and
 * reverted when it retires.
 *
 * Two things make it survive the machinery around it:
 *   · THE SIZE LOCK IS RELAXED FIRST. `createPillWindow` pins the strip with
 *     setMinimumSize/setMaximumSize at the panel size, so a taller setBounds is
 *     silently CLAMPED and the band would animate inside a window that never
 *     grew. The morph relaxes and restores the same pair; this borrows it.
 *   · IT CANNOT SURVIVE A COLLAPSE. `abort()` restores the bounds before any
 *     view change, so the morph never starts from a rect 56px taller than it
 *     believes.
 *
 * ── THE MOTION IS ONE MOTION ────────────────────────────────────────────────
 * The renderer animates the band's height on Mercury and reports it every
 * frame; main sets `{ y: base.y - h, height: base.h + h }` from that one
 * number. The bottom edge is nailed in place and the top edge rises exactly as
 * far as the band has grown, so the panel GETS TALLER rather than moving.
 *
 * An earlier version glided the strip and then grew the band: the bottom edge
 * travelled up and the band filled back down into the space, which reads as a
 * bounce. A later one moved the whole window up without growing it, so the
 * content rode up and a band appeared underneath — still two things.
 */

const { ipcMain, screen } = require('electron');
const state = require('../lib/appState');
const backdrop = require('../lib/backdrop');

/** How far the strip's bottom edge extends. `SHADE_H` in floating-btn.js is the
 *  same number — main sizes the window from it, the renderer animates into it,
 *  and a disagreement is a sentence clipped by the window edge. */
const SHADE_H = 56;

/** `PANEL_RADIUS` from lib/windowManager.js — the expanded strip's resting clip
 *  is `{ x: 0, y: 0, radius: PANEL_RADIUS }`, i.e. the whole client rect. */
const PANEL_RADIUS = 24;

/** How many pixels of extension are CURRENTLY applied to the strip window.
 *
 *  Deliberately a delta and not the strip's original rect. Every edit is made
 *  relative to the window's LIVE bounds, so a strip dragged, re-anchored, or
 *  moved to another display while the band is out is still restored correctly —
 *  a remembered rect would teleport it back to where it was when the
 *  notification arrived. */
let _applied = 0;
/** Which edge moves: 'down' (the bottom edge extends, nothing on screen moves)
 *  or 'up' (the top edge rises, and the strip's content rides up with it).
 *  Chosen once per shade in `_arm` — see there for why down is preferred. */
let _dir = 'down';
/** True when the GLASS CLIP is the animator and the window was sized once. See
 *  `_arm`. False on the no-glass fallback, where the window edge is the only
 *  thing that can reveal the row and has to be walked frame by frame. */
let _clipped = false;
/** The window's content height before the shade grew it — the clip animates
 *  from here to `+ SHADE_H`. */
let _baseH = 0;
/** Pixels actually added to the WINDOW (one shot when clipped, the live band
 *  height when not), so the teardown gives back exactly what it took. */
let _grown = 0;
let _open = false;
let _clearTimer = null;

function _alive(w) { return !!(w && !w.isDestroyed()); }
function _strip() { const w = state.miniStripWindow; return _alive(w) ? w : null; }

/** Only over a SETTLED, expanded strip. Mid-morph the window is the Mercury
 *  stage rather than the panel, and growing THAT hands the morph a rect it does
 *  not recognise. */
function _canShow() {
  // NOT WHILE A PANEL IS OPEN. A notes/settings/history panel covers the strip
  // full height, so the shade's band would grow behind it, unseen — all jitter,
  // no message. This is the dictation-end shift the user saw while editing a
  // note (a "nothing-heard" failure firing the shade over the open editor).
  return !!(_strip() && state.pillViewMode === 'expanded' && !state.stripMorphing);
}

function _releaseFlag() {
  if (_clearTimer) clearTimeout(_clearTimer);
  // A beat AFTER the last setBounds: 'move' can arrive a tick late, and
  // clearing synchronously lets the final frame bake the growth into the saved
  // stripPosition — which would walk the strip up the screen one notification
  // at a time.
  _clearTimer = setTimeout(() => { _clearTimer = null; state._budLifting = false; }, 120);
}

/** Take the size lock off, choose which edge moves, and — on the glass path —
 *  size the window ONCE. */
function _arm() {
  const sw = _strip();
  if (!sw || _open) return _open;
  let b;
  try { b = sw.getBounds(); } catch { return false; }
  const disp = screen.getDisplayNearestPoint({
    x: b.x + Math.round(b.width / 2),
    y: b.y + Math.round(b.height / 2),
  });
  // DOWN IS THE SHADE. The layer is pinned to the window and reserves the row
  // with padding, so extending the BOTTOM edge moves nothing already on screen:
  // the panel's top stays put, the content box keeps its size, and a new row
  // appears below. Tried against the work area first and then the whole
  // display, because a floating panel reaching 56px over the dock for two
  // seconds is a much better answer than moving the strip.
  //
  // UP is the last resort — a strip sitting on the very bottom of the screen.
  // It still reads as the panel getting taller, but the content rides up with
  // the window, which is exactly the motion this is trying to avoid.
  const bottom = b.y + b.height;
  if ((disp.workArea.y + disp.workArea.height) - bottom >= SHADE_H) _dir = 'down';
  else if ((disp.bounds.y + disp.bounds.height) - bottom >= SHADE_H) _dir = 'down';
  else if (b.y - disp.workArea.y >= SHADE_H) _dir = 'up';
  else {
    console.log('[shade] declined — no room above or below the strip');
    return false;
  }
  _open = true;
  _applied = 0;
  _grown = 0;
  state._budLifting = true;
  // WITHOUT THIS THE BAND ANIMATES INSIDE A WINDOW THAT NEVER GREW.
  // `createPillWindow` pins the strip with setMinimumSize/setMaximumSize at the
  // panel size, and Windows clamps setBounds to that range silently. The morph
  // relaxes and restores the same pair; this borrows the pattern.
  try { sw.setMinimumSize(1, 1); sw.setMaximumSize(0, 0); } catch { /* ignore */ }
  try { _baseH = sw.getContentSize()[1]; } catch { _baseH = b.height; }
  _clipped = false;
  try { _clipped = !!backdrop.isNativeShape(sw); } catch { /* no glass */ }
  // NOTHING IS RESIZED HERE. The renderer is told first and grows the window on
  // its own first frame (see `_grow`), because the DOM derives the reserved row
  // from `100vh` — so the row and the growth land in the SAME layout pass, and
  // there is no frame where they disagree. See `show`.
  return true;
}

/**
 * Size the window ONCE, on the first frame the renderer reports.
 *
 * A window resize is not synchronised with the renderer's paint, so walking
 * `setBounds` 60 times a second races the DOM by a frame in each direction —
 * that is the jitter, and it is why `_startMercuryStage` sizes the strip to its
 * whole stage once and animates the clip inside it. The shade does the same:
 * the window jumps to full extent immediately and the MATERIAL'S BOTTOM EDGE
 * slides down inside it over Mercury.
 *
 * The extra 56px is invisible until the clip reaches it, because on glass the
 * panel paints nothing at all — the acrylic IS the surface.
 */
function _growWindow(sw) {
  // LAST-DITCH GUARD. _canShow() already blocks the shade behind a panel, but
  // this is the one call that actually MOVES the window, so it refuses too — no
  // resize behind a panel can slip through a race between the panel-open report
  // and an arriving notification. This is the dictation-in-notes jitter's hard
  // floor.
  // CLIP FIRST. Full-bleed is the resting shape, so growing before clipping
  // flashes 56px of glass for a frame.
  _shapeTo(sw, 0);
  try {
    const b = sw.getBounds();
    sw.setBounds({
      x: b.x,
      y: _dir === 'up' ? b.y - SHADE_H : b.y,
      width: b.width,
      height: b.height + SHADE_H,
    });
    _grown = SHADE_H;
  } catch { _clipped = false; }
}

/** Clip the material to the panel plus `d` of band. An explicit `h` — the
 *  resting shape omits it and means "the whole client rect", which is precisely
 *  what must NOT happen while the window is 56px ahead of the animation. */
function _shapeTo(sw, d) {
  try {
    backdrop.setShape(sw, { x: 0, y: 0, h: _baseH + d, radius: PANEL_RADIUS });
  } catch { /* a dropped frame is not fatal */ }
}

/**
 * Reveal `h` pixels of the band.
 *
 * ON GLASS this moves the MATERIAL'S BOTTOM EDGE and nothing else — the window
 * is already at full size, so there is one animator and no cross-process race.
 *
 * WITHOUT GLASS there is no clip to slide, so the window's own edge is the only
 * thing that can reveal the row and has to be walked. Which edge was decided in
 * `_arm`: down leaves `y` alone entirely; up walks it back by exactly what the
 * height gains, so the bottom edge is nailed either way.
 */
function _grow(h) {
  if (!_open) return;
  const sw = _strip();
  if (!sw) return;
  const d = Math.max(0, Math.min(SHADE_H, Math.round(h)));
  if (d === _applied) return;

  if (_clipped) {
    if (!_grown) _growWindow(sw);
    if (_clipped) { _shapeTo(sw, d); _applied = d; return; }
  }

  // NO GLASS: there is no clip to slide, so the window's own bottom edge is the
  // only thing that can uncover the row and has to be walked. Which edge was
  // decided in `_arm` — down leaves `y` alone entirely, up walks it back by
  // exactly what the height gains, so the bottom edge is nailed either way.
  const dd = d - _applied;
  try {
    const b = sw.getBounds();
    sw.setBounds({
      x: b.x,
      y: _dir === 'up' ? b.y - dd : b.y,
      width: b.width,
      height: b.height + dd,
    });
  } catch { return; }
  _applied = d;
  _grown += dd;
  _reclip(sw);
}

/**
 * Re-assert the panel's full-bleed clip after a resize.
 *
 * NOT DECORATIVE, and the same reason `_startMercuryStage` calls setShape:
 * `native/qm-backdrop` hangs a DEBOUNCED refresh off the window's own `resize`,
 * so a 384ms growth of per-frame setBounds would leave the material clipped to
 * the height the window had before the band opened — glass everywhere except
 * the new row — until 40ms after the last frame, when it would snap in. The
 * shape is `{ x: 0, y: 0, radius }` with no w/h, which the module reads as the
 * live client rect, so re-applying it is exactly "follow the window".
 */
function _reclip(sw) {
  try {
    if (!backdrop.isNativeShape(sw)) return;
    backdrop.setShape(sw, { x: 0, y: 0, radius: PANEL_RADIUS });
  } catch { /* a dropped frame is not fatal */ }
}

/** Put the strip back and re-pin it. Idempotent — every teardown path calls it. */
function _disarm() {
  if (!_open) return;
  const sw = _strip();
  const grown = _grown;
  const clipped = _clipped;
  _open = false;
  _applied = 0;
  _grown = 0;
  _clipped = false;
  if (sw) {
    // SHRINK BEFORE RESTORING THE FULL-BLEED SHAPE, for the same reason `_arm`
    // clips before it grows: full-bleed on a window that is still 56px tall is
    // one frame of glass hanging below the panel.
    if (grown) {
      try {
        const b = sw.getBounds();
        sw.setBounds({
          x: b.x,
          y: _dir === 'up' ? b.y + grown : b.y,
          width: b.width,
          height: b.height - grown,
        });
      } catch { /* ignore */ }
    }
    if (clipped || grown) _reclip(sw);
    try {
      const b = sw.getBounds();
      sw.setMinimumSize(b.width, b.height);
      sw.setMaximumSize(b.width, b.height);
    } catch { /* ignore */ }
  }
  _releaseFlag();
}

/**
 * Show `item` in the shade.
 *
 * @returns {boolean} FALSE is a real answer — mid-morph, collapsed, or no room
 *   above — and `lib/pillNotify.js` falls back to the in-panel rail rather than
 *   swallowing the notification, which is the failure that system exists to end.
 */
function show(item) {
  if (!item || !item.title) return false;
  if (!_canShow()) {
    console.log('[shade] declined — '
      + (!_strip() ? 'no strip window'
        : state.stripPanelOpen ? 'a panel is open'
        : state.pillViewMode !== 'expanded' ? `view is ${state.pillViewMode}`
          : 'strip is mid-morph'));
    return false;
  }
  // A SECOND notification while the band is out swaps the sentence inside it —
  // it does not close and re-open, which would mean the whole panel bobbing
  // down and back up.
  if (!_open && !_arm()) return false;
  const sw = _strip();
  // `baseH` — the window's height BEFORE the shade. The DOM sizes the reserved
  // row as `100vh - baseH`, so the row is always exactly the growth, on every
  // frame, with no message to keep in step. That is what makes the composer
  // (`margin-top: auto`, so it sits on the content box's bottom edge) stay
  // still: a frame where the row and the window disagree moves it 56px.
  try {
    sw.webContents.send('strip-shade', { open: true, item, baseH: _baseH });
  } catch { return false; }
  return true;
}

function close(reason) {
  // SHRINK FIRST, THEN TELL THE RENDERER. The row is `100vh - baseH`, so the
  // moment the window is back the row is 0 on its own — the class and the var
  // can be dropped at any point after that without moving anything. Telling the
  // renderer first would clear the row while the window was still 56px tall,
  // and the composer would drop for a frame.
  _disarm();
  const sw = _strip();
  if (sw) { try { sw.webContents.send('strip-shade', { open: false }); } catch { /* ignore */ } }
  if (reason) console.log(`[shade] closed — ${reason}`);
}

/** Restore the bounds NOW. Called before any view-mode change, so the morph
 *  never reads a rect the shade is still holding open. */
function abort(reason) {
  if (_open) close(reason || 'aborted');
}

function register() {
  // THE BAND'S HEIGHT IS THE CLOCK. The renderer animates it on Mercury and
  // reports every frame; this is the only thing that sizes the window, so the
  // two cannot drift.
  ipcMain.on('shade:height', (_e, h) => { if (_open) _grow(Number(h) || 0); });
  // The band retired itself (hold expired, or its action was answered).
  ipcMain.on('shade:done', () => close('done'));
  // The strip reports when a full panel opens/closes over it (MutationObserver
  // in strip-init.js). If one opens while the band is out, retract it — a
  // notification behind an opaque panel is only its jitter.
  ipcMain.on('strip:panel-open', (_e, { open } = {}) => {
    state.stripPanelOpen = !!open;
  });
}

module.exports = {
  register, show, close, abort,
  SHADE_H,
  isOpen: () => _open,
};
