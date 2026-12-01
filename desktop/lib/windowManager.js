'use strict';

const { BrowserWindow, Tray, Menu, nativeImage, screen, app, shell, ipcMain } = require('electron');
const path = require('path');
const state = require('./appState');
// The composition backdrop (native/qm-backdrop), behind its single choke point.
// Safe to require anywhere: it degrades to no-ops off win32 and with the addon
// absent, which is the normal case on macOS/Linux/CI. It never requires this
// file back (it reads windowManager out of require.cache only), so there is no
// cycle. EVERY "does the compositor own this window's glass?" branch below asks
// `backdrop.isNativeShape(win)` — never process.platform — because that one
// call folds platform, kill switch, module load, opt-out flag AND per-window
// attach success into a single stable answer.
const backdrop = require('./backdrop');
// The pure shape maths behind the pill ⇄ panel surface. Everything this file
// hands to `backdrop.setShape` is built here rather than inline: the module is
// unit-tested (src/overlay/__tests__/surface-geometry.test.js) and this file is
// not, so any arithmetic that lives here is arithmetic nobody can test. See
// _collapsedGlassShape.
const surfaceGeometry = require('./surfaceGeometry');
// What the right-click menu contains, as data — pure and unit-tested. The
// Electron half (popup, click → action) is attachContextMenu below.
const contextMenu = require('./contextMenu');
const { startStripCursorTracking, stopStripCursorTracking, captureLastFocusedApp, startAppTracking, pushAppContextToStrip } = require('./focusTracker');
const { getSelectedText } = require('./clipboard');
const liquidGlass = require('./liquidGlass');
const { keepOutOfWindowList } = require('./windowList');

/**
 * Block all popup / new-window creation from a renderer.
 * window.open() and <a target="_blank"> will be denied; http(s) urls open in the
 * system browser via shell.openExternal instead (safe, no Electron context).
 */
// ── ONE GLASS TINT, BOTH WINDOWS ─────────────────────────────────────────────
// The main overlay and the mini strip are the same product and must read as the
// same material. They did not: the strip was rgba(20,20,24, 0.35) and the
// overlay rgba(14,14,18, 0.68) — the same cool hue at twice the density, which
// is why the overlay looked like a flat panel next to the strip's glass.
//
// Packed 0xAARRGGBB for SetWindowCompositionAttribute's GradientColor:
//   A = 0x59 (89/255 ≈ 0.35)   R = 0x14 (20)   G = 0x14 (20)   B = 0x18 (24)
//
// The ALPHA is the part that matters. Acrylic at 0.35 lets the desktop through
// as texture; at 0.68 it is paint. Matching the hue alone would not have fixed
// what the eye was actually seeing.
// DERIVED, not restated. This used to be the literal 0x59141418 while the
// composition path carried its own `{r:10,g:10,b:14,a:0.62}` — the same surface
// on two engines, wearing two different colours. See backdrop.js's GLASS_TINT.
// CALLED, NOT CACHED. This was a module-level const, which is correct only
// while the tint never changes — the Settings glass slider changes it live, and
// a captured copy would leave the WCA path painting the old alpha while the
// composition path painted the new one. Same surface, two engines, two colours:
// exactly the bug the shared tint was introduced to end.
const wcaTint = () => backdrop.wcaGradientColor();
// Windows 11's own corner for a normal top-level window (DWMWCP_ROUND); the
// main window's composition glass is clipped to it (lib/winMainGlass.js).
const WIN11_MAIN_RADIUS = 8;

function _lockWindowOpen(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
}

// ── RIGHT-CLICK ──────────────────────────────────────────────────────────────
// One function, attached to BOTH text surfaces (createOverlayWindow and
// createPillWindow). Electron's `context-menu` event is the source: it fires
// with the selection, the editability of the node under the pointer and the
// edit flags, and it reports the overlay's <textarea> and the strip's
// contenteditable identically — so the rule is written once, here, and cannot
// drift between the two windows the way a per-renderer DOM read would.
//
// `surface` is 'overlay' | 'strip'. The strip needs it for two things: the
// collapsed pill shares the window and must keep its right-click untouched, and
// the focusability belt below.
function attachContextMenu(win, store, surface) {
  if (!win || win.isDestroyed()) return;
  win.webContents.on('context-menu', (_e, params) => {
    try { _popContextMenu(win, store, surface, params || {}); }
    catch (e) { console.warn(`[context-menu] ${surface}: ${e && e.message}`); }
  });
}

function _popContextMenu(win, store, surface, params) {
  if (win.isDestroyed()) return;
  // The collapsed pill is a button, not a text surface — its renderer only sees
  // the click at all because the hover tracker made the window interactive.
  // Nothing is offered there, whatever the params say.
  if (surface === 'strip' && state.pillViewMode !== 'expanded') return;

  const presets = typeof state.listQuickDotPresets === 'function' ? (state.listQuickDotPresets() || []) : [];
  const template = contextMenu.buildContextMenuTemplate({
    selectionText: params.selectionText,
    isEditable: params.isEditable,
    editFlags: params.editFlags,
    presets,
  });
  if (!template.length) return; // no selection, nothing editable — no empty frame

  const selection = String(params.selectionText || '');
  const wc = win.webContents;
  // Where the right-click landed, in screen DIPs — the dot goes beside the
  // selection, not beside whichever menu row was picked a moment later.
  const anchor = (() => {
    try {
      const cb = win.getContentBounds();
      const x = Number.isFinite(params.x) ? params.x : 0, y = Number.isFinite(params.y) ? params.y : 0;
      return { x: cb.x + x + 8, y: cb.y + y + 4 };
    } catch { return null; }
  })();

  // Cut/Copy/Paste/Select All call THIS window's webContents by hand rather
  // than using Electron's roles. A role acts on "the focused webContents", and
  // for a non-activating NSPanel that is a question with a bad answer some of
  // the time; the window that was right-clicked is never in doubt.
  const act = (item) => {
    const M = contextMenu.MENU_IDS;
    switch (item.id) {
      case M.CUT:        return wc.cut();
      case M.COPY:       return wc.copy();
      case M.PASTE:      return wc.paste();
      case M.SELECT_ALL: return wc.selectAll();
      case M.PRESET: {
        if (typeof state.runQuickDotPreset !== 'function') return;
        // Windows: the QuickMind window that holds the selection, so the dot's
        // Replace pastes back into it. Elsewhere hiding the dot hands key back
        // to whichever window had it — this one — and the paste follows.
        let hwnd = null;
        if (process.platform === 'win32') {
          try { hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0)); } catch {}
        }
        return state.runQuickDotPreset(item.presetId, {
          text: selection, editable: !!params.isEditable, anchor, targetHwnd: hwnd,
        });
      }
      case M.ADD_TO_DICTIONARY: {
        if (typeof state.addDictionaryEntry !== 'function') return;
        const word = selection.trim();
        return Promise.resolve(state.addDictionaryEntry(word)).then((entry) => {
          if (!entry) return;
          // The settings page's list refreshes on this, same as an auto-learn.
          try { if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.webContents.send('dictionary-changed'); } catch {}
          // True whether the row was created just now or was already there —
          // `addEntry` returns the existing entry for a repeat, and the user's
          // question is only "is it in?".
          try { require('../ipc/pill').notify({ tier: 'informational', key: 'dictionary-menu-add', title: `“${contextMenu.truncateForLabel(word)}” is in your dictionary` }); } catch {}
        }).catch((e) => console.warn('[context-menu] add to dictionary failed:', e && e.message));
      }
      case M.ASK: {
        // The existing prefill path — queued here, delivered by expandStrip via
        // _deliverPendingStripUserMessage as `strip-user-message`. `run` tells
        // the strip to SEND it as a typed question rather than just draw the
        // bubble (see ipc-handlers.js onUserMessage).
        // A question about a selection starts a new chat, as the command
        // hotkey does with highlighted text (lib/stripChat.js): the strip keeps
        // its chat through a close, so it would otherwise land under that one.
        try { state.startNewStripChat?.('Ask QuickMind on a selection'); } catch { /* not registered yet */ }
        state._pendingStripUserMessage = { transcript: selection.trim(), run: true };
        return expandStrip(store, { mode: 'command' });
      }
      default: return undefined;
    }
  };
  const wire = (items) => items.map((it) => {
    if (it.type === 'separator') return { type: 'separator' };
    if (it.submenu) return { label: it.label, submenu: wire(it.submenu) };
    const out = { label: it.label, click: () => act(it) };
    if (it.enabled === false) out.enabled = false;
    // Display only. A popup menu's accelerators are never live shortcuts —
    // the renderer already handles ⌘C itself — so don't ask Electron to
    // register anything.
    if (it.accelerator) { out.accelerator = it.accelerator; out.registerAccelerator = false; }
    return out;
  });
  const menu = Menu.buildFromTemplate(wire(template));

  // ── THE STRIP'S FOCUSABILITY, VERIFIED RATHER THAN TRUSTED ────────────────
  // The strip boots `focusable:false` (and on macOS is a non-activating
  // NSPanel). A native popup on a window that cannot be focused is exactly the
  // configuration that has bitten Electron apps: on Windows the menu's owner
  // must be able to take the foreground or the menu does not dismiss on an
  // outside click; on macOS a nonactivating panel that is not key has been
  // reported to show the menu but swallow the pick. So, before popping:
  //   · we only get here EXPANDED (gate above), and expandStrip flips
  //     `setFocusable(true)` before the morph and collapseStrip flips it back —
  //     so in the steady state the strip IS focusable here, and a right-click
  //     on a selection the user just dragged out means the panel is already
  //     key / foreground;
  //   · if it somehow is not (a right-click inside the morph's first frames),
  //     make it focusable for the life of the menu and put it back on close —
  //     whether an item was picked or the menu was dismissed. `setFocusable`
  //     does not move focus (unlike `focus()`), so the app the user was in
  //     loses nothing beyond what the menu itself takes.
  // Click-through is untouched: the event only fires because the renderer was
  // already receiving mouse events at that spot, and the renderer's own
  // strip:set-ignore-mouse resumes when the pointer moves on.
  let restoreFocusable = null;
  if (surface === 'strip') {
    try {
      if (typeof win.isFocusable === 'function' && !win.isFocusable()) {
        win.setFocusable(true);
        restoreFocusable = () => {
          restoreFocusable = null;
          // Only back to false if the strip still WANTS false — collapseStrip
          // owns that flag while collapsed, expandStrip while expanded.
          try { if (!win.isDestroyed() && state.pillViewMode !== 'expanded') win.setFocusable(false); } catch {}
        };
      }
    } catch {}
  }
  const onClosed = () => { if (restoreFocusable) restoreFocusable(); };
  menu.once('menu-will-close', onClosed);
  const pos = {};
  if (Number.isFinite(params.x) && Number.isFinite(params.y)) { pos.x = params.x; pos.y = params.y; }
  menu.popup({ window: win, ...pos, callback: onClosed });
}

// ── UI SCALE ────────────────────────────────────────────────────────────────
// The overlay is laid out in CSS pixels throughout, so on a 34" ultrawide or a
// 42" 4K at 1x it renders at laptop size and is genuinely hard to read.
// setZoomFactor scales layout, type and spacing together — the one lever that
// fixes this without rewriting ~30 stylesheets. lib/uiScale.js decides HOW MUCH
// from the display's DIP extent (see the reasoning there); this just applies it.
const _uiScale = require('./uiScale');

/** Recompute and apply, for whichever display the window is currently on. */
function applyUiScale(win, store) {
  if (!win || win.isDestroyed()) return 1;
  let zoom = 1;
  try {
    const { screen } = require('electron');
    const b = win.getBounds();
    const display = screen.getDisplayMatching(b);
    zoom = _uiScale.resolveZoom(store ? store.get('uiScaleMode', _uiScale.UI_SCALE_AUTO) : _uiScale.UI_SCALE_AUTO, display);
  } catch { zoom = 1; }
  try {
    if (win.webContents.getZoomFactor() !== zoom) {
      win.webContents.setZoomFactor(zoom);
      console.log(`[uiscale] zoom → ${zoom}`);
    }
  } catch {}
  return zoom;
}

/**
 * Keep the zoom correct for the life of the window.
 *
 * Three triggers, and all three are load-bearing:
 *   - every page load, because Chromium resets the zoom factor on navigation;
 *   - moving the window, because dragging from a laptop screen to a 42" is the
 *     exact moment the answer changes;
 *   - display-metrics-changed, for resolution or scaling changes in place.
 * The move handler is debounced: `moved` fires continuously through a drag and
 * the answer only matters where it lands.
 */
function _wireUiScale(win, store) {
  const apply = () => applyUiScale(win, store);
  win.webContents.on('did-finish-load', apply);
  let moveTimer = null;
  win.on('moved', () => { clearTimeout(moveTimer); moveTimer = setTimeout(apply, 250); });
  let onMetrics = null;
  try {
    const { screen } = require('electron');
    onMetrics = () => apply();
    screen.on('display-metrics-changed', onMetrics);
    win.on('closed', () => {
      clearTimeout(moveTimer);
      try { screen.removeListener('display-metrics-changed', onMetrics); } catch {}
    });
  } catch {}
}

/** Settings wrote a new preference — apply it now. Returns what was applied. */
function setUiScaleMode(store, mode) {
  const m = (mode === _uiScale.UI_SCALE_AUTO || mode === 'auto') ? _uiScale.UI_SCALE_AUTO : Number(mode);
  try { store.set('uiScaleMode', Number.isFinite(m) ? m : _uiScale.UI_SCALE_AUTO); } catch {}
  return applyUiScale(state.mainWindow, store);
}

// The context picker window sits INSIDE the strip's rect, so any strip
// moveTop()/setAlwaysOnTop re-assert covers it — the open menu "vanishes"
// (occluded, not closed) and the user's next click reads as an outside-click.
// Whenever the strip is re-raised, re-raise the picker last so it stays on top.
// CHECK-BEFORE-SET: only setAlwaysOnTop when the flag genuinely dropped
// (isAlwaysOnTop() reads the live style on both platforms), and on macOS
// re-add all-Spaces right after — setAlwaysOnTop resets NSWindow
// collectionBehavior (drops canJoinAllSpaces), which would strand the picker
// on one Space while the strip follows. The cheap moveTop stays unconditional.
function _keepContextPickerAboveStrip() {
  const cp = state.contextPickerWindow;
  if (cp && !cp.isDestroyed() && cp.isVisible()) {
    try {
      if (!cp.isAlwaysOnTop()) {
        cp.setAlwaysOnTop(true, 'screen-saver', 2);
        if (process.platform === 'darwin') cp.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      }
      cp.moveTop();
    } catch {}
  }
}

// ── macOS: force overlay windows to stay visible ─────────────────────────────
// moveTop() calls [NSWindow orderFront:] to keep windows above tiled/maximized apps.
// Restore the Dock icon WITHOUT activating the app. dock.show() calls
// [NSApp activate] under the hood — and activating an app whose overlay window
// lives on another Space makes macOS SWITCH to that Space. A 5s dock.show()
// re-assert loop was therefore yanking multi-desktop users back to the
// overlay's desktop within seconds of every Space switch.
// setActivationPolicy('regular') flips the demoted (accessory) policy back —
// dock icon returns, no activation, no Space switch.
// Branded dock icon, loaded once and reused on every restore. Without re-applying
// it, setActivationPolicy('regular') brings the icon back as the DEFAULT bundle
// icon — which on an unpackaged dev run renders as a white-bordered placeholder,
// so the Dock icon flickered to a white box every time a panel window (the strip)
// demoted/restored the app.
let _dockIconImg;
function _brandedDockIcon() {
  if (_dockIconImg === undefined) {
    try {
      // A company's app (ADR 0037) wears its own app icon on the Dock (the
      // build's tile, else its logo), never QuickMind's.
      const own = require('./brand').appImage(path.join(__dirname, '..', 'assets', 'icons', 'dock-icon.png'));
      const img = own ? nativeImage.createFromPath(own) : null;
      _dockIconImg = (img && !img.isEmpty()) ? img : null;
    } catch { _dockIconImg = null; }
  }
  return _dockIconImg;
}

// NO app.dock.show() fallback anywhere in here: dock.show() runs an async
// activation dance (activates com.apple.dock, TransformProcessType ~1s later,
// re-activates the app) — it is activation-CAPABLE and yanks Spaces. On
// Electron 33 and later setActivationPolicy always exists, so the restore never needs it.
/**
 * Put the anchor grids back in every Space.
 *
 * THE THING THAT KEPT UNDOING IT. setActivationPolicy resets NSWindow's
 * collectionBehavior, and collectionBehavior is what carries canJoinAllSpaces
 * and fullScreenAuxiliary — the two bits that let a window paint over a
 * fullscreen app. So every dock-icon restore silently evicted the grid from
 * fullscreen Spaces, and the log said so twice, 1.3s after the grid came up:
 *
 *   [winmgr] anchor grid up — allWorkspaces=true onTop=true
 *   [winmgr] dock icon restored by poll (event path missed a demotion)
 *
 * The strip already had `_reassertStripSpace` for exactly this reason. The
 * grid never got one, so it was the only always-on-top window in the app
 * whose Space membership nothing ever restored.
 */
function reassertAnchorOverlaySpace() {
  if (process.platform !== 'darwin' || !state.anchorOverlays) return;
  for (const w of state.anchorOverlays.values()) {
    if (!w || w.isDestroyed()) continue;
    try {
      w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      w.setAlwaysOnTop(true, 'screen-saver', 0);
    } catch { /* window going away */ }
  }
}

function ensureDockIcon() {
  if (process.platform !== 'darwin' || !app.dock) return;
  try {
    if (app.dock.isVisible()) return; // icon present — nothing to restore
    if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('regular');
    // …and immediately give back what that call just took away.
    reassertAnchorOverlaySpace();
    // Re-assert the branded icon so the restore doesn't leave macOS showing the
    // default (white-bordered) bundle icon.
    const img = _brandedDockIcon();
    if (img) { try { app.dock.setIcon(img); } catch {} }
    // Any occurrence of this line means an event-driven assertRegularPolicy
    // call site missed a demotion — the poll is a backstop, not the cure.
    console.log('[winmgr] dock icon restored by poll (event path missed a demotion)');
  } catch {}
}

// PROACTIVE variant of ensureDockIcon, wired to the strip's show/focus/expand/
// collapse-settle transitions. When the strip (a type:'panel' window) becomes
// the key window, macOS can auto-demote the whole app to
// NSApplicationActivationPolicyAccessory — which BOTH hides the app's ordinary
// windows (the overlay appears to "minimize") AND drops the Dock icon.
// CHECK-BEFORE-SET: app.dock.isVisible() is the real getter for the current
// policy, so the steady state (already regular) makes ZERO native calls —
// unconditional setActivationPolicy churn was itself resizing the Dock's icon
// strip and feeding the display-metrics-changed storm. When a demotion DID
// land, this also re-shows an overlay the demotion hid (nothing else ever
// re-shows it — a demotion-hidden overlay was permanent until a manual tray
// click), unless the user deliberately hid it (state._overlayUserHidden).
function assertRegularPolicy(reason = 'unknown') {
  if (process.platform !== 'darwin') return;
  try {
    if (app.dock && app.dock.isVisible()) return; // already regular — zero native calls
    if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('regular');
    reassertAnchorOverlaySpace();   // same reset, same repair — see the helper
    if (app.dock) {
      const img = _brandedDockIcon();
      if (img) { try { app.dock.setIcon(img); } catch {} }
    }
    console.log(`[winmgr] activation policy restored (was accessory) — trigger: ${reason}`);
    if (state.mainWindow && !state.mainWindow.isDestroyed() && !state.mainWindow.isVisible() &&
        !state.mainWindow.isMinimized() && !state._overlayUserHidden) {
      state.mainWindow.showInactive();
      console.log('[winmgr] re-promoted: restored overlay window');
    }
  } catch {}
}

// The pill and strip used to be two windows with two different re-assert
// strategies: the pill (short-lived, fresh each command) could safely re-run
// setAlwaysOnTop every tick, but the strip (long-lived, all-Spaces) could NOT —
// setAlwaysOnTop resets NSWindow collectionBehavior (drops canJoinAllSpaces),
// which re-pins an all-Spaces window to the Space it last asserted on and yanks
// the user back to it. Now that they're the same window, permanently all-Spaces
// (see createPillWindow), it must ALWAYS use the gentler strip strategy —
// moveTop() only, never setAlwaysOnTop() — regardless of collapsed/expanded.
function _forceMacOverlayVisible() {
  if (process.platform !== 'darwin') return;
  const win = state.miniStripWindow;
  // Don't fight a morph or a settling Space transition with native re-ordering
  // (moveTop on the key window mid-transition is the same yank class as
  // setAlwaysOnTop — see the always-on-top-changed handler), and don't re-raise
  // a strip that's already frontmost AND focused. The gates also cover the
  // context-picker re-raise below (same yank class). The collapsed, unfocused,
  // non-transition case keeps its per-tick moveTop — that's what holds the pill
  // above fullscreen apps.
  if (state.stripMorphing) return;
  if (Date.now() < (state._spaceTransitionUntil || 0)) return;
  if (win && !win.isDestroyed() && win.isFocused()) return;
  if (win && !win.isDestroyed() && win.isVisible()) {
    win.moveTop();
  }
  _keepContextPickerAboveStrip();
}
function _applyNativeMacOverlay() { _forceMacOverlayVisible(); }
function _makeNonActivatingPanel() {}

// ── macOS strip vibrancy shadow state ────────────────────────────────────────
// setVibrancy has no getter, so track the last value we applied and skip the
// native call when nothing changed (check-before-set) — the old unconditional
// setVibrancy(null) every 2s while collapsed (the app's steady state, forever)
// was a prime suspect for the idle display-metrics-changed storm. `force`
// exists for the hard null→hud rebuild, whose whole point is re-applying the
// same value to rebuild a detached NSVisualEffectView.
let _lastStripVib = null;
// Armed by the events known to detach the strip's effect view (Space switch /
// display change / wake); consumed by the 2s guard, which rebuilds ONLY then.
let _vibDirty = false;
function _setStripVib(win, val, force) {
  // ONE GATE, NOT SEVEN. Every caller of this function (the 2s guard, the hard
  // reset, the Space/display/wake handlers, and both morph settles) is
  // neutralised here rather than at each call site — the alternative is the same
  // condition written seven times, which is exactly how this subsystem grew four
  // bugs from two copies of one thing drifting apart.
  //
  // WHY IT MUST BE MUTUALLY EXCLUSIVE: Electron's setVibrancy installs its OWN
  // NSVisualEffectView filling the whole window rect, and no mask of ours can
  // clip it. Leaving both live gives exactly the "two layers of glass" the
  // Windows side spent a round chasing, with the unmasked one winning.
  //
  // DELIBERATELY NOT DELETED. Whether the private backdrop still detaches on a
  // Space switch when the app owns the effect view is UNMEASURED — if it does,
  // the rebuild machinery below is still needed, re-pointed at the native path.
  // Deleting it first would break the glass in a way that only shows up after a
  // Space switch, which is the hardest kind of regression to attribute.
  if (backdrop.isNativeShape(win)) return;
  if (!force && val === _lastStripVib) return;
  _lastStripVib = val;
  try { win.setVibrancy(val); } catch {}
}

// ── Windows: keep overlay windows above fullscreen/borderless apps ───────────
// setAlwaysOnTop was applied ONCE at window creation, but Windows silently
// drops or out-races the topmost flag over time: any app asserting topmost
// later wins the z-order race (borderless-fullscreen apps do this constantly),
// and lock/unlock, display sleep, or DPI changes can strip it — which is why
// the pill vanished behind fullscreen apps "after some time". Re-asserting is
// a cheap SetWindowPos, so re-pin every ~3s and on wake/unlock. (Limit: true
// EXCLUSIVE-fullscreen games bypass the compositor entirely — nothing can draw
// over those; borderless/"windowed fullscreen" is what this fixes.)
let _lastWinAssert = 0;
function _forceWinOverlayVisible(force = false) {
  if (process.platform !== 'win32') return;
  const now = Date.now();
  if (!force && now - _lastWinAssert < 3000) return;
  _lastWinAssert = now;
  for (const w of [state.miniStripWindow, state.magicDotWindow, state.notifWindow, state.transformsWindow, state.accountWindow]) {
    if (w && !w.isDestroyed() && w.isVisible()) {
      try { w.setAlwaysOnTop(true, 'screen-saver', 1); w.moveTop(); } catch {}
    }
  }
  _keepContextPickerAboveStrip();
}

// Windows-specific icon paths. Use the multi-size .ico for the window/taskbar
// icon (not a single 256px PNG) so Windows renders the crisp, DPI-correct
// embedded frame instead of downscaling one big PNG to ~24px (which looked blurry).
const WIN_ICON_PATH      = path.join(__dirname, '..', 'icons', 'icon-win.ico');
const WIN_TRAY_ICON_PATH = path.join(__dirname, '..', 'icons', 'tray-win-rounded.ico');

// Load Win32 WCA (SetWindowCompositionAttribute) for consistent acrylic that never
// changes colour between "active" and "inactive" window states.
let _winRgn = null;
if (process.platform === 'win32') {
  try {
    const _k = require('koffi');
    const _u = _k.load('user32.dll');

    // ACCENT_POLICY struct (16 bytes, fully packed, no natural-alignment gaps)
    const _AP = _k.struct('_AP_QM_WM', {
      AccentState:   'uint32',
      AccentFlags:   'uint32',
      GradientColor: 'uint32',
      AnimationId:   'uint32',
    });

    // WINDOWCOMPOSITIONATTRIBDATA (x64: uint32 + 4-byte pad + ptr(8) + size_t(8) = 24 bytes)
    const _WCA = _k.struct('_WCA_QM_WM', {
      Attribute: 'uint32',
      pvData:    _k.pointer(_AP),
      cbData:    'uint64',
    });

    const _gdi = _k.load('gdi32.dll');
    const _dwm = _k.load('dwmapi.dll');

    // DWM_BLURBEHIND struct (x64): dwFlags(4) fEnable(4) hrgnBlur(8) fTransitionOnMaximized(4) pad(4)
    const _BB = _k.struct('_BB_QM_WM', {
      dwFlags:                'uint32',
      fEnable:                'int32',
      hrgnBlur:               'intptr',
      fTransitionOnMaximized: 'int32',
    });

    _winRgn = {
      setWca:             _u.func('__stdcall', 'SetWindowCompositionAttribute', 'int', ['intptr', _k.pointer(_WCA)]),
      getWindowLong:      _u.func('__stdcall', 'GetWindowLongW', 'int', ['intptr', 'int']),
      setWindowLong:      _u.func('__stdcall', 'SetWindowLongW', 'int', ['intptr', 'int', 'int']),
      setWindowPos:       _u.func('__stdcall', 'SetWindowPos', 'int', ['intptr', 'intptr', 'int', 'int', 'int', 'int', 'uint32']),
      createRoundRectRgn: _gdi.func('__stdcall', 'CreateRoundRectRgn', 'intptr', ['int','int','int','int','int','int']),
      deleteObject:       _gdi.func('__stdcall', 'DeleteObject', 'int', ['intptr']),
      setWindowRgn:       _u.func('__stdcall', 'SetWindowRgn', 'int', ['intptr','intptr','int']),
      redrawWindow:       _u.func('__stdcall', 'RedrawWindow', 'int', ['intptr','intptr','intptr','uint32']),
      dwmSetAttr:         _dwm.func('__stdcall', 'DwmSetWindowAttribute', 'int', ['intptr', 'uint32', _k.pointer('uint32'), 'uint32']),
      dwmBlurBehind:      _dwm.func('__stdcall', 'DwmEnableBlurBehindWindow', 'int', ['intptr', _k.pointer(_BB)]),
    };
    console.log('[wca] koffi loaded OK');
  } catch (_e) { console.error('[wca] koffi load FAILED:', _e.message); _winRgn = null; }
}

// Kill switch for the native koffi "glass" path (WCA acrylic + DWM blur-behind +
// GDI region clipping). A 0xc0000005 access-violation crash inside ntdll.dll
// (heap corruption) during early startup was traced to this native FFI path on
// some Windows 11 24H2 machines. Disabling it falls back to Electron's own
// backdrop + CSS — the effect is purely cosmetic. Controlled by env
// (QM_NO_NATIVE_GLASS=1) or the 'disableNativeGlass' store key (tray toggle).
let _glassDisabled = process.env.QM_NO_NATIVE_GLASS === '1';
function setGlassDisabled(v) { _glassDisabled = !!v; if (v) console.log('[wca] native glass DISABLED (safe mode)'); }
function isGlassDisabled() { return _glassDisabled; }

// Apply WCA acrylic accent policy — makes the blur consistent regardless of
// whether the window is the active (foreground) window or not.
function _applyWcaAccentPolicy(win) {
  if (_glassDisabled) return;
  if (!_winRgn || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    // AccentState 4 = ACCENT_ENABLE_ACRYLICBLURBEHIND
    // Provides acrylic blur on supported GPUs. On unsupported GPUs (e.g. Intel Arc
    // at HiDPI), the API succeeds but produces no visual blur — the strip falls
    // back to a clean semi-transparent dark panel via CSS --bg.
    const ap  = { AccentState: 4, AccentFlags: 0, GradientColor: wcaTint(), AnimationId: 0 };
    const res = _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
    // console.log('[wca] SetWindowCompositionAttribute result=', res, '(1=ok)');
    // Kill the system backdrop HERE too, not just in _clearWcaAccentPolicy.
    // DWM re-evaluates the backdrop on every window-style refresh, and the
    // expand path does three in a row (_restoreExpandedChrome's setResizable +
    // setMinimumSize/setMaximumSize) — so Mica comes back and composites UNDER
    // the acrylic. That is two glass materials stacked: the panel reads darker
    // and muddier, intermittently, and is correct only on the very first open
    // (the one right after the ready-to-show kill). Same bug as 77886d2, which
    // established that what actually paints is the backdrop, not the accent.
    _killSystemBackdrop(win);
  } catch (_e) { console.error('[wca] error:', _e.message); }
}

// Disable the acrylic accent policy (AccentState 0 = ACCENT_DISABLED). Mirrors
// _hardResetStripVibrancy's macOS collapsed-pill fix: the pill/strip window is
// now on-screen in both view states, and the collapsed pill is a mostly-empty
// transparent window — acrylic blur across its whole rect (not just the tiny
// capsule) is the Windows equivalent of the macOS gray-block bug.
// Windows 11 22H2+ gives windows a SYSTEM BACKDROP (Mica) by default. Mica is
// wallpaper/accent tinted — it renders as a light panel across the whole window
// rect, so on the mostly-empty collapsed pill it shows up as a white box (or a
// PINK one on a red-accent desktop). It sits BEHIND whatever the accent policy
// does, which is why toggling accent states only ever changed the box's colour.
// createOverlayWindow already kills it for the dashboard (see _applyGlass);
// the pill/strip window never did. DWMWA_SYSTEMBACKDROP_TYPE=38, DWMSBT_NONE=1.
function _killSystemBackdrop(win) {
  if (_glassDisabled) return;
  if (!_winRgn?.dwmSetAttr || !win || win.isDestroyed()) return;
  if (process.platform !== 'win32') return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    _winRgn.dwmSetAttr(hwnd, 38, [1], 4);
  } catch (_e) { console.error('[dwm] backdrop-none error:', _e.message); }
}

function _clearWcaAccentPolicy(win) {
  if (_glassDisabled) return;
  if (!_winRgn || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    // AccentState 0 = ACCENT_DISABLED — genuinely "no accent". (An earlier
    // attempt used ACCENT_ENABLE_TRANSPARENTGRADIENT with a zero colour; with
    // no colour supplied DWM falls back to the user's SYSTEM ACCENT, which
    // painted the pill box pink on a red-accent desktop. Disabled is correct;
    // what was actually painting is the system backdrop — see
    // _killSystemBackdrop, called alongside this.)
    const ap = { AccentState: 0, AccentFlags: 0, GradientColor: 0, AnimationId: 0 };
    _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
    _killSystemBackdrop(win);
  } catch (_e) { console.error('[wca] clear error:', _e.message); }
}

// Apply blur-behind to exactly the 30px rounded rect region using the older
// DwmEnableBlurBehindWindow API, which accepts a custom HRGN.
// This clips the blur precisely to the panel shape with no corner bleed.
function _applyBlurBehindRegion(win) {
  if (_glassDisabled) return;
  if (!_winRgn?.dwmBlurBehind || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    const [w, h] = win.getSize();
    const diam = 48; // CSS --r: 24px → ellipse diameter 48
    const hRgn = _winRgn.createRoundRectRgn(0, 0, w + 1, h + 1, diam, diam);
    // DWM_BB_ENABLE (0x1) | DWM_BB_BLURREGION (0x2) = 3
    const res = _winRgn.dwmBlurBehind(hwnd, [{ dwFlags: 3, fEnable: 1, hrgnBlur: hRgn, fTransitionOnMaximized: 0 }]);
    console.log(`[blur] DwmEnableBlurBehindWindow result=${res} (0=ok)`);
    _winRgn.deleteObject(hRgn); // DwmEnableBlurBehindWindow does NOT take ownership
  } catch (_e) { console.error('[blur] error:', _e.message); }
}

// Tell DWM to clip the window (including its acrylic layer) to Windows 11's
// system-defined rounded corners. This is the only API that clips DWM effects.
// DWMWA_WINDOW_CORNER_PREFERENCE = 33, DWMWCP_DONOTROUND = 1
// Let DWM own the rounding — DWMWCP_ROUND clips acrylic + content together.
// DWMWA_WINDOW_CORNER_PREFERENCE = 33, DWMWCP_ROUND = 2
function _applyDwmRoundedCorners(win, round = true) {
  if (_glassDisabled) return;
  if (!_winRgn?.dwmSetAttr || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    // DWMWA_WINDOW_CORNER_PREFERENCE: 2 = DWMWCP_ROUND, 1 = DWMWCP_DONOTROUND.
    // DWM rounds (and outlines) the WINDOW RECT — which is only the right shape
    // when the content fills it. For the COLLAPSED pill the rect is a mostly
    // empty 300x130 while the visible capsule is a ~45px CSS sliver, so
    // rounding it drew a big ghost rectangle around the pill (the Windows
    // "white box"). Collapsed passes round=false and lets CSS own the shape.
    const DWMWCP = round ? 2 : 1;
    const res = _winRgn.dwmSetAttr(hwnd, 33, [DWMWCP], 4);
    // console.log(`[dwm] DwmSetWindowAttribute DWMWCP_ROUND result=${res} (0=ok)`);SetWindowCompositionAttribute result
  } catch (_e) { console.error('[dwm] error:', _e.message); }
}

// Clip the window to a rounded rectangle using SetWindowRgn.
// This removes the sharp rectangular edge the DWM compositor renders.
// Uses physical pixels (scaleFactor-aware) since SetWindowRgn works in device coords.
function _applyWindowClipRegion(win) {
  if (_glassDisabled) return;
  if (!_winRgn?.setWindowRgn || !win || win.isDestroyed()) return;
  try {
    const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const sf = display.scaleFactor;
    const pw = Math.round(bounds.width * sf);
    const ph = Math.round(bounds.height * sf);
    const diam = Math.round(48 * sf); // CSS --r: 24px → diameter 48, scaled
    const hRgn = _winRgn.createRoundRectRgn(0, 0, pw + 1, ph + 1, diam, diam);
    _winRgn.setWindowRgn(hwnd, hRgn, 1);
    // setWindowRgn takes ownership of hRgn — do NOT delete it
    console.log(`[clip] SetWindowRgn applied: ${pw}x${ph} diam=${diam} sf=${sf}`);
  } catch (_e) { console.error('[clip] error:', _e.message); }
}

// Strip-specific: acrylic + DONOTROUND + SetWindowRgn clip.
// Used after strip resize — does NOT use DWMWCP_ROUND.
//
// GATED ON THE BACKDROP at the FUNCTION, not at each call site, because one of
// the call sites is `ipc/strip.js` (the strip-resize handler) and this is the
// only place that can cover it. Running WCA acrylic on a window that already
// has the composition backdrop stacks two glass systems on one window: DWM
// composites the system backdrop UNDER our acrylic and the panel reads darker
// and muddier — the exact Mica-under-acrylic bug _applyWcaAccentPolicy's own
// comment documents. One engine per window.
function _applyStripClipRegion(win) {
  if (backdrop.isNativeShape(win)) return;
  _applyWcaAccentPolicy(win);
  _applyDwmRoundedCorners(win);
}

// Re-apply acrylic + rounded corners after window resize.
// SetWindowRgn is intentionally skipped — it uses physical (device) pixels but
// Electron's getSize() returns logical pixels, causing a sizing mismatch at
// HiDPI (e.g. 150% scaling). DWMWCP_ROUND handles corner clipping natively
// on Windows 11, and CSS border-radius handles visual rounding.
function _applyRoundedRegion(win) {
  if (backdrop.isNativeShape(win)) return;   // same one-engine rule as above
  _applyWcaAccentPolicy(win);
  _applyDwmRoundedCorners(win);
}

// The main window's size: most of the screen, capped (lib/mainWindowSize.js).
const { DEFAULT_WINDOW_BOUNDS, defaultMainWindowSize, centeredWithin, grownMainWindowBounds } = require('./mainWindowSize');

// Sign-in hands over to the main window, still hidden here, and it opens at
// its own size from the first frame: the size it had (createOverlayWindow
// restored it), or on a first sign-in the default size, centred where the
// sign-in window is. It used to take the sign-in window's bounds, show, and
// then grow, which read as a second step after logging in.
function placeMainWindowAfterSignIn(store, signInBounds, hadSavedBounds) {
  const win = state.mainWindow;
  if (!win || win.isDestroyed() || hadSavedBounds || !signInBounds) return;
  const workArea = screen.getDisplayMatching(signInBounds).workArea;
  const b = centeredWithin(signInBounds, defaultMainWindowSize(workArea), workArea);
  win.setBounds(b);
  store.set('windowBounds', b);
  store.set('mainWindowGrown', true);
}

const PILL_W = 300, PILL_H = 130;
/** The collapsed window is ONE SQUARE (300x300) at EVERY anchor.
 *
 *  It used to turn on end for the vertical anchors (300x130 ⇄ 130x300), and
 *  that footprint swap was the unfixable seam: it crosses main, the renderer
 *  and the native layer, none of which can be frame-synced, so every
 *  orientation change flashed a half-swapped pill (three field reports, three
 *  failed patches — an atomic class flip, an off-screen fade, a drag freeze
 *  that made things worse). The window is INVISIBLE; only the glass capsule
 *  and the DOM have a shape. A square holds the horizontal pill, the vertical
 *  pill and everything between, so orientation is now a pure shape ease on
 *  the CSS ladder + glass-follow — the exact mechanism that makes the hover
 *  bar⇄pill ease read as liquid. Nothing resizes, nothing races. Busy labels
 *  and toasts still widen the window as before. */
function _pillWinSize() {
  return { w: PILL_W, h: PILL_W };
}
// The expanded panel's corner radius. MUST match .surface.is-panel /
// body.qm-winmorph .surface in css/surface-morph.css — the composition glass
// and the CSS panel are two shapes stacked on the same pixels, so a mismatch
// shows as a crescent of bare, untinted glass in each corner. That is exactly
// the artifact DWM's own ~8px rounding used to produce against this 24px CSS
// arc; attaching the backdrop with a square shape would reintroduce it in a
// different guise.
const PANEL_RADIUS = 24;

// ── THE STRIP IS ONE FIXED SIZE. NOT USER-RESIZABLE. ─────────────────────────
// Wider than tall by design. Change these two numbers to re-size the strip;
// everything (the morph target, the stage, the reveal maths, the window's
// min/max) derives from them, so there is exactly one place to edit.
const PANEL_W = 430;
const PANEL_H = 470;

// ── USER-SCALABLE PANEL ───────────────────────────────────────────────────────
// PANEL_W/PANEL_H are the DESIGN size (100%). The user can scale the whole
// panel from Settings → Mini-strip; the strip's CSS is `100vw` / `100vh - 8px`
// (surface-morph.css `.surface.is-panel`), so every child reflows from the
// window alone and nothing else has to know the number.
//
// One multiplier rather than independent width/height: the panel's layout —
// header, conversation column, input bar — is tuned at this aspect ratio, and
// letting the two drift produces a squashed or stretched strip rather than a
// bigger one. Range is deliberately narrow for the same reason.
// THE SLIDER NO LONGER SHOWS THESE NUMBERS. It used to, and "80% to 140%" read
// as arbitrary because as a label it was: a factor of a hidden reference,
// spanning a range with no visible ends. The control speaks in position now —
// 0% is this floor, 100% is the ceiling below (src/shared/strip-scale.js does
// the conversion, and a test pins that its pair still matches this one). So
// these two are free to be whatever sizes actually work.
const STRIP_SCALE_MIN = 0.8;
// Tuned by feel across four passes, settling at 1.358. Must equal
// src/shared/strip-scale.js SCALE_MAX (a test holds the pair). The display
// cap keeps the last word on pixels.
const STRIP_SCALE_MAX = 1.358;
const STRIP_SCALE_DEFAULT = 1;

function _clampScale(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return STRIP_SCALE_DEFAULT;
  return Math.min(STRIP_SCALE_MAX, Math.max(STRIP_SCALE_MIN, n));
}

/** The strip's live panel size: the design size × the user's scale, capped to
 *  the display it will open on. The cap is what keeps a 140% panel from hanging
 *  off a small laptop screen — an over-large strip must be impossible, not
 *  merely discouraged. */
function _panelSize(store, display, scaleOverride) {
  let scale = STRIP_SCALE_DEFAULT;
  // `scaleOverride` exists so a live slider drag can size the panel WITHOUT
  // first writing the value to the store. electron-store writes to disk on
  // every set, and the drag used to do two of those per tick.
  if (Number.isFinite(scaleOverride)) scale = _clampScale(scaleOverride);
  else { try { scale = _clampScale(store && store.get('stripScale', STRIP_SCALE_DEFAULT)); } catch {} }
  const wa = ((display || _pillDisplay()).workArea) || { width: 1e4, height: 1e4 };
  return {
    w: Math.round(Math.min(PANEL_W * scale, Math.max(PANEL_W * STRIP_SCALE_MIN, wa.width - 32))),
    h: Math.round(Math.min(PANEL_H * scale, Math.max(PANEL_H * STRIP_SCALE_MIN, wa.height - 32))),
  };
}

// Kept only as the morph's transient floor — Mercury's stage and the collapse
// tween must briefly leave the window BELOW the resting size, and setMinimumSize
// clamps that. They are no longer a user-resize floor (the strip is fixed).
const STRIP_MIN_W = 380;
const STRIP_MIN_H = 280;

// ── Pill ⇄ strip morph ────────────────────────────────────────────────────
// The strip doesn't fade in at its resting spot — it GROWS out of the pill,
// and shrinks back into it on close. Perf-critical design: the OS window's
// bounds are NEVER tweened (resizing a window per-frame forces a full
// viewport relayout every tick — that's what made the first version laggy).
// Instead the window snaps ONCE to a rect covering both the pill and the
// strip's resting spot, and the entire morph runs as a single GPU-composited
// CSS transition on the content inside it (see 'strip-morph' in
// src/strip/ipc-handlers.js). When the transition ends, the renderer arms a
// one-shot resize compensator and main snaps the window to its real bounds —
// the compensator clears the transform in the SAME frame the resize paints,
// so the swap is pixel-identical and invisible. Falls back to the old
// opacity fade for the first-ever reveal (cold GPU) or an explicit no-morph
// caller (see _revealStrip).
//
// Both directions animate the SAME window's own bounds now — there is no
// second "pill" BrowserWindow to read a target rect from or hand a squash/
// stretch reaction to. _pillCapsuleRect()/_fullPillRect() below compute where
// the collapsed pill sits deterministically (display + PILL_W/PILL_H), the
// same bottom-center placement the old separate pill window always used
// (see pillPositionFor). The squash/stretch reaction plays on the collapsed
// pill's own DOM element via a same-window renderer call
// (window._qm_pillBubble) instead of the old 'pill-bubble' IPC to a second
// window — see the onMorph handler in src/strip/ipc-handlers.js.

// Which display the collapsed pill is currently anchored to — mirrors
// startFloatingPillDisplayTracking's bottom-center placement, falling back to
// the cursor's current display (or primary) before that tracker has run yet.
function _pillDisplay() {
  try {
    if (state.floatingPillLastDisplayId != null) {
      const d = screen.getAllDisplays().find(d => d.id === state.floatingPillLastDisplayId);
      if (d) return d;
    }
  } catch {}
  try { return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()); } catch {}
  return screen.getPrimaryDisplay();
}

// The full collapsed-window rect (300×130). This is what the single window's
// actual bounds are set to once collapsed — before the merge this was simply
// a second, always-alive BrowserWindow's own bounds; now it's computed the
// same way that window was always positioned (pillPositionFor).
/**
 * Send to the strip renderer, deferring until the page has actually loaded.
 * The renderer's listeners live in a deferred module bundle; a send that lands
 * before they attach is dropped FOREVER (Electron doesn't queue). That's how a
 * boot-time auto-expand under load left the window at strip size with the
 * collapsed pill still rendered inside it — the window resized, the DOM never
 * got the message. Every view-mode/morph signal goes through here.
 */
function _sendWhenLoaded(win, channel, payload) {
  if (!win || win.isDestroyed()) return;
  try {
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => {
        try { if (!win.isDestroyed()) win.webContents.send(channel, payload); } catch {}
      });
    } else {
      win.webContents.send(channel, payload);
    }
  } catch {}
}

function _fullPillRect() {
  const display = _pillDisplay();
  const { x, y } = pillPositionFor(display);
  const s = _pillWinSize();
  return { x, y, width: s.w, height: s.h };
}

// ── The COLLAPSED pill's glass ──────────────────────────────────────────────
//
// While expanded the surface IS the window, so the backdrop is attached with a
// full-window shape and `PANEL_RADIUS` and there is nothing to compute. While
// COLLAPSED the window is a mostly-empty 300x130 rect whose visible pill is a
// small CSS element bottom-centred inside it — so a full-bleed backdrop paints
// acrylic across the whole thing (that is why the material used to be forced to
// 'none' here). The fix is not to hide the glass but to SHAPE it: give the
// composition clip the pill's own capsule and the glass becomes the pill.
//
// The capsule is not one rect. The surface rides a size ladder — bar 46x7,
// the open pill 132x46 (hovered, dictation, command, processing, error), a busy pill
// whose width is measured per phase label in the renderer — so the shape has to
// FOLLOW THE RUNG. `state.pillRung` is the renderer's live mirror of exactly
// that (see the `pill-rung` IPC handler in ipc/pill.js), and every place that
// can change the rung, the measured width, or the window's own box calls
// _applyCollapsedGlass again.

/**
 * The pill's capsule for the current rung, in WINDOW-relative DIPs, ready for
 * `backdrop.setShape`.
 *
 * `bounds` is the pill WINDOW's rect in screen coordinates — normally
 * `win.getBounds()`, but callers that are about to move the window pass the
 * bounds they are about to set, so the clip is already correct on the frame the
 * window changes size instead of one frame behind it.
 *
 * @param {{x,y,width,height}} bounds  pill window rect, SCREEN space
 * @returns {{x:number,y:number,w:number,h:number,radius:number}}
 */
// The collapsed ladder's own box transition, mirrored for the glass so the two
// halves of one capsule cannot move at different speeds. Keep in step with
// `.surface { transition: width .30s var(--qm-ladder-ease) }` and
// `:root { --qm-ladder-ease }` in css/surface-morph.css.
//
// 300ms on a gentler ease-out (2026-10-25: "from when it's silent to when it
// semi expands… the frame rate is slow… it's laggy"). The 500ms ease-out-quint
// put 60 of the hover's 80px of growth into six frames and then crept under a
// pixel a frame for 200ms; on Windows the pixel-snapped edge rings step
// through that creep. This curve spreads the travel over more frames (no
// frame moves more than 10px) and is still by 280ms.
const LADDER_MS = 300;
const LADDER_EASE = [0.33, 0.66, 0.4, 1];

/** Pre-eased, radius-clamped keyframes for a rung⇄rung glass ease.
 *
 *  Two keyframes + a native easing SHOULD be enough — but on Windows the rect
 *  insets and the corner radius run as SEPARATE composition animations, and the
 *  radius channel does not honour the curve the insets do. With the strong
 *  ease-out the box shrinks fast while the radius lags LINEARLY behind, so
 *  mid-flight radius > height/2 — and DWM does not clamp that: the top and
 *  bottom arcs fold into POINTS and the capsule renders as a lens/diamond for
 *  most of a pill→bar shrink (field video, Windows). macOS's CALayer mask
 *  clamps, which is why it never showed there.
 *
 *  So the curve is baked HERE: sample the ease at N points, clamp the radius
 *  against that frame's own box, and hand the native side a linear ride
 *  through them. No channel can desynchronise from another inside a segment
 *  short enough to matter. */
function _ladderAt(a, b, u) {
  const w = a.w + (b.w - a.w) * u;
  const h = a.h + (b.h - a.h) * u;
  return {
    x: a.x + (b.x - a.x) * u,
    y: a.y + (b.y - a.y) * u,
    w, h,
    radius: Math.max(0, Math.min(a.radius + (b.radius - a.radius) * u, w / 2, h / 2)),
  };
}
function _ladderFrames(a, b) {
  const N = 8;
  const frames = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    frames.push({ at: t, ..._ladderAt(a, b, surfaceGeometry.bezierY(LADDER_EASE, t)) });
  }
  return frames;
}

/** The rung ease on engines that cannot animate the corner radius: a 16ms
 *  setShape stepper from main.
 *
 *  Windows refuses the radius channels and does not clamp a held radius
 *  against the animating box (the diamond); a constant safe radius fixes that
 *  but reads as a SQUARE-cornered box while the hover pill grows (field video)
 *  — a 4.5px corner on a 134x48 capsule is not a capsule. The stepper computes
 *  the exact stadium per frame. Unlike the MERCURY morphs — which coincide
 *  with app-context collection storms and starved a main-driven animation to
 *  ~5fps — the hover ladder runs when main is IDLE, where the field log shows
 *  the stepper ticking smoothly (wroteTo:'ladder-stepper'). */
function _ladderStep(win, a, b, ms) {
  clearInterval(state._ladderStepTimer);
  // The rung's own duration when it declared one (the toast's 384ms), else the
  // ladder's — same rule as the compositor path above, so the two engines
  // cannot disagree about how long a rung change takes.
  const dur = Number.isFinite(ms) && ms > 0 ? ms : LADDER_MS;
  const steps = Math.max(2, Math.round(dur / 16));
  let i = 0;
  state._ladderStepTimer = setInterval(() => {
    if (win.isDestroyed() || state.stripMorphing) { clearInterval(state._ladderStepTimer); return; }
    i++;
    const u = surfaceGeometry.bezierY(LADDER_EASE, i / steps);
    try { backdrop.setShape(win, _ladderAt(a, b, u)); } catch {}
    if (i >= steps) clearInterval(state._ladderStepTimer);
  }, 16);
  return { ok: true, wroteTo: 'ladder-stepper' };
}


/** Whether the renderer should report the box FRAME BY FRAME on every
 *  collapsed rung (surface-state's _trackBoxToGlass, `glass:ladder-live`).
 *  Only the engine that cannot animate its clip's corner needs it: its rung
 *  ease used to be a 16ms main-process stepper, which is not aligned to the
 *  display and drifts whenever main is busy (measured: 31ms ticks under a
 *  light load). Slaved to the box, the glass rides the renderer's vsync and
 *  the exact stadium of each frame's box. macOS animates the radius itself
 *  and keeps its compositor key frames. */
function _ladderLiveWanted() {
  try { return !(backdrop.capabilities() || {}).animatesCornerRadius; } catch { return true; }
}

function _collapsedGlassShape(bounds, opts) {
  const r = state.pillRung;
  // Only the COLLAPSED ladder has a capsule. 'panel' (and anything unknown, or
  // no report yet) means the genuinely-resting bar — the same fallback
  // _surfaceRect makes, and the same one shapeForRung makes internally.
  // A REPORT IS ONE FACT, NOT THREE. The rung name and the two measurements
  // arrive together from one `reportSize()` and describe one surface; validating
  // the name while keeping the numbers is how the pill window filled with glass.
  //
  // `reportSize()` fires for EVERY rung, including 'panel' — which is not on the
  // collapsed ladder, so the name was correctly downgraded to 'bar'… while
  // w=411,h=746 (the expanded panel) sailed through. shapeForRung then clamps
  // only against the WINDOW, so a 300x130 pill window got a 294x132 capsule at
  // radius 66: a full-window stadium blob, exactly what the field capture shows
  // at the end of a collapse. It cleared itself on the next real rung report,
  // which is why it only happened "sometimes".
  const known = !!(r && r.rung && surfaceGeometry.RUNGS[r.rung]);
  const rung = known ? r.rung : 'bar';
  // `.pill.state-busy { max-width: calc(100vw - 8px) }` (collapsed-pill.css) is
  // the one cap the ladder cannot know: the busy pill is sized from a measured
  // label, and CSS holds it 8px inside the window however wide main makes that
  // window. Without mirroring it the glass runs 4px past the chrome on each
  // side of a wide busy pill. It is a no-op for every declared rung (the widest
  // is 132 in a >=300px window).
  const boxW = Number.isFinite(bounds && bounds.width) ? bounds.width : Number(bounds && bounds.w) || 0;
  const capW = Math.max(0, Math.round(boxW) - 8);
  // The SAME cap on height, for the same reason plus one more. shapeForRung
  // clamps a measurement to the WINDOW, and inflate() then adds 1px on every
  // side — so a measurement at the window's full height comes out 2px LARGER
  // than the window and the capsule is a full-bleed slab again. Capping both
  // axes 8px inside keeps the glass-leads-content rim inside the frame no matter
  // what a measured rung reports.
  const boxH = Number.isFinite(bounds && bounds.height) ? bounds.height : Number(bounds && bounds.h) || 0;
  const capH = Math.max(0, Math.round(boxH) - 8);
  // THE LADDER IS AUTHORITATIVE FOR EVERY RUNG THAT DECLARES A SIZE.
  //
  // Only TWO rungs are genuinely measured, and surface-state.js says which and
  // why: `busy` (width set per phase label) and `notify` (the toast's own text).
  // Every other rung — bar, pill, dictation, command, processing — has a declared
  // size in RUNGS, so a measurement can only ever agree with it or be wrong.
  //
  // It is wrong more often than it looks. reportSize() reads the LIVE DOM, so a
  // report that lands mid-morph carries the box as it is at that instant: observed
  // in the field as rung "bar" reported [397,723] (the PANEL) at the collapse
  // settle, which shapeForRung then clamped to the window and painted as a
  // 294x132 glass slab in a 300x130 window — the "second pill" wrapped around the
  // real one.
  //
  // Rejecting an unknown rung's measurements (the earlier fix) did not cover this:
  // 'bar' IS a known rung. The missing rule is that a measurement must be
  // PLAUSIBLE for the rung it claims, and for a declared rung the only plausible
  // value is the declared one.
  const measured = known && surfaceGeometry.isMeasuredRung(rung);
  // …AND THE MEASUREMENT STILL HAS TO BE PLAUSIBLE FOR A COLLAPSED RUNG.
  //
  // The rule above protects every DECLARED rung from a mid-morph report (the
  // "rung bar, reported [397,723]" slab). The measured rungs had no equivalent:
  // they have no declared size to be checked against, so a panel-sized report
  // arriving under the name `busy` was clamped to the window and painted as a
  // 294x122 slab — the same bug, one rung over, and only ever invisible because
  // those rungs are rarer.
  //
  // A collapsed rung is 46 tall, and a plausible measurement is a BAND around
  // that — both ends matter. `notify` is the only one that legitimately grows,
  // and only to two lines, so 3x the declared height is a ceiling every real
  // measurement clears and no panel ever does; and nothing on this ladder is
  // ever half a rung tall, so a 1x1 (a box measured before layout) is exactly
  // as wrong as a 397x723 and produces a 3px speck instead of a slab. Outside
  // the band the measurement is discarded and the ladder's own size is used,
  // exactly as it is for a declared rung.
  const declaredH = (surfaceGeometry.RUNGS[rung] || {}).h || 46;
  // …and only `notify` is measured in BOTH axes. For busy/processing the height
  // is the ladder's, so a stale mid-transition offsetHeight cannot cost us a
  // perfectly good width. See surfaceGeometry.measuresHeight.
  const useH = measured && surfaceGeometry.measuresHeight(rung);
  // TOO TALL POISONS THE WHOLE REPORT; too short poisons only the height.
  //
  // The two ways a height comes back wrong are not the same fact. ABOVE the
  // band means the report was taken while the surface was the PANEL — 397x723 —
  // so both numbers describe the panel and neither may be used. BELOW it means
  // the box is mid-ease up from the bar (186x7: the width is already the new
  // inline target and is correct, the height is just the bar's, still
  // animating), so only the axis we do not consume for this rung is affected.
  //
  // Collapsing the two into one "implausible" verdict threw away a perfectly
  // good width every time the pill grew — which is the `discarding implausible
  // processing measurement 186x7` line in the field log.
  const tooTall = measured && r.h > declaredH * 3;
  const plausibleH = !useH || (r.h >= declaredH / 2 && r.h <= declaredH * 3);
  if (tooTall) {
    console.warn(`[winmgr] discarding ${rung} measurement ${r.w}x${r.h} — a collapsed rung is ~${declaredH} tall, so this was read mid-morph; falling back to the ladder`);
  }
  // A WIDTH FLOOR, for the same reason. Nothing on the collapsed ladder is
  // narrower than the resting bar, so a report below it is a box measured
  // before it had a layout — the field log's `reported [2,46]`, painted as a
  // 4px glass tick for one frame at the start of every busy turn.
  const minW = (surfaceGeometry.RUNGS.bar || {}).w || 46;
  const wantW = (measured && !tooTall && r.w >= minW) ? Math.min(Math.round(r.w), capW) : undefined;
  const wantH = (useH && !tooTall && plausibleH && r.h > 0) ? Math.min(Math.round(r.h), capH) : undefined;

  // ── WHERE THE BOX IS COMING FROM, for the live samples that follow ────────
  // A rung report (not live) names the rung the box is going TO; the box it is
  // leaving is wherever the glass last was — the previous rung's size, or a
  // measured rung's last width — and the live samples between the two are
  // believed only inside that band (surfaceGeometry.liveBox). Judged against
  // the destination alone, a collapse's first sample (125 wide, on its way to
  // the 52 bar) was refused as implausible for the bar, and the glass snapped
  // to the sliver at frame one while the box took the whole ladder.
  if (!(opts && opts.live) && r && r.rung !== state._liveRung) {
    const g = state._lastGlassShape;
    // The glass's 1px lead, off each side (inflate(screenRect, 1) below).
    state._liveFrom = g ? { w: Math.max(0, g.w - 2), h: Math.max(0, g.h - 2) } : null;
    state._liveRung = r.rung;
  }

  // ── A LIVE SAMPLE OF A DECLARED RUNG IS THE BOX, THIS FRAME ───────────────
  // The ladder is still authoritative for where a declared rung LANDS; a live
  // sample (`r.live`, from the renderer's rAF tracker — see _ladderLiveWanted)
  // says where the box IS on its way there, and the glass is shaped to that
  // instead of eased on a clock of its own. Reported a frame ahead while
  // growing (surface-state._trackBoxToGlass), so it is clamped to the larger
  // end: the lead stops at the landing. Outside the band between the two
  // ends it was not read on this ladder (the panel, a box before layout) and
  // the declared size is used, as for any other report.
  let liveW, liveH;
  if (opts && opts.live && known && !measured && r.live) {
    const decl = surfaceGeometry.shapeForRung(rung, bounds, { anchor: _pillAnchor() });
    const box = surfaceGeometry.liveBox({ w: r.w, h: r.h }, state._liveFrom || decl, decl, { w: capW, h: capH });
    if (box) { liveW = box.w; liveH = box.h; }
  }

  const screenRect = surfaceGeometry.shapeForRung(rung, bounds, {
    w: liveW !== undefined ? liveW : wantW,
    h: liveH !== undefined ? liveH : wantH,
    anchor: _pillAnchor(),
  });
  // THE GLASS LEADS THE CONTENT — see surfaceGeometry.inflate for the full
  // argument. These two boxes are static rather than animating, but they are
  // still resolved by two different engines (Blink's layout vs the compositor's
  // clip at the live DPI scale) and can disagree by a pixel. Of the two ways to
  // be wrong, a hairline of acrylic just outside the capsule reads as a frosted
  // rim; the other one paints the pill's own 1px border onto the bare desktop.
  const shape = surfaceGeometry.toWindowSpace(surfaceGeometry.inflate(screenRect, 1), bounds);
  return {
    ...shape,
    // A STADIUM, not a rounded rect: radiusFor clamps the ladder's 999px to
    // min(w,h)/2, which is what makes a 46x7 sliver read as a capsule rather
    // than a bar with nicked corners.
    radius: surfaceGeometry.radiusFor(rung, shape.w, shape.h),
  };
}

// ── THE STRIP'S EDGE, DRAWN BY THE GLASS ─────────────────────────────────────
//
// Field report, twice: "while it is expanding there is no border", then, of the
// page-drawn line that rode the morph, "janky and jittery". The white hairline
// was CSS (`.bar-edge`) and the glass is the OS compositor's, and the two never
// land a frame together: mid-morph the line trailed the glass by a frame or
// two, which at Mercury's speed is tens of pixels. No page-side curve fixes
// that, so the glass draws the edge itself (native/qm-backdrop setEdge: bound
// to the Windows clip, riding the macOS mask's own animations) and the page
// draws none of it on that path (`--qm-css-edge`).
//
// ONE EDGE FOR BOTH. "Can we make the glow or color of the border of the mini
// strip and the silent pill be more consistent?" They had two CSS recipes: the
// sliver a 0.40 line with a 7px glow that filled most of its 9px, the strip a
// 0.30 line, a faint 10px glow and a top line only it had, both glows popping
// in after every morph, and on a pale wallpaper neither showed at all. Now one
// recipe, drawn by the glass for both (`style`): a dark hairline on the
// outermost point, which is what outlines the glass on a light desktop, a light
// one just inside it, and the light one's own soft glow, a point below it so
// it reads lit from above. Presence is all that differs: on or off.
//
// THE PILL TOO. "Can we add that same silhouette here when the pill is
// opened": the sliver's hover rung (mic, app, QuickMind) wore no edge, so the
// silhouette vanished the moment the sliver opened and came back when it
// closed. It wears the same one now, and since the edge is bound to the glass,
// it rides the hover's own grow and shrink instead of fading out and back.
//
// AND THE NOTIFICATIONS. "Make sure notifications from the pill and from the
// strip have this white border; it should be the same." The pill's toast
// (`notify`) is the sliver grown sideways, so it keeps the edge through the
// swell and back. Its tier colour still shows in its dot; the coloured rim it
// used to wear on that line steps aside wherever the glass draws the edge
// (`--qm-css-edge`, collapsed-pill.css). The strip's own notification needs
// nothing here: the shade grows the open strip's glass down (ipc/notifyBud.js
// setShape), and the panel's edge is bound to that glass, so it goes down with it.
//
// AND DICTATION. "We also need that border here for when dictation is in
// active mode in the pill": the recording capsule (confirm, waveform, cancel)
// and the "Transcribing…/Polishing…" capsule that follows it, the same 132x46,
// so the edge does not blink off the moment you stop talking. Not COMMAND's,
// listening or processing: its blue rim and glow are its edge. The rung report
// carries the mode for the one rung both share (surface-state.js reportSize).
// The page's hairline on those capsules steps aside for it (surface-morph.css).
const STRIP_EDGE = Object.freeze({
  bar: 1,           // the silent sliver wears the edge
  pill: 1,          // ...the pill it opens into on hover, the same edge
  notify: 1,        // ...the toast the pill grows into, the same edge
  dictation: 1,     // ...the dictation capsule, recording and then processing
  panel: 1,         // ...and so does the open strip: the same edge
  fadeOutMs: 120,   // leaving the sliver, as the CSS rim did (.12s)
  fadeInMs: 400,    // arriving on it (qm-bar-edge-in has the rim on by 45% of .9s)
  openMs: 180,      // the edge meeting the glass as the strip opens
  closeMs: 200,     // ...or leaving it, when a collapse lands on a rung without one
  style: Object.freeze({
    light: 0.36,      // the light hairline's alpha
    dark: 0.22,       // the dark outer hairline's
    glow: 0.9,        // the glow: the light line's own shadow, this strong
    glowRadius: 6,    // ...this soft (DIPs of blur, CSS-style)
    glowOffset: 1,    // ...and this far below it: lit from above
  }),
});

/** The edge's presence for a view and rung. The sliver, the pill it opens into
 *  on hover, the toast it grows into, dictation (recording, then processing),
 *  and the open strip wear one; every other rung has its own look and none:
 *  command (listening or processing, by `mode`), busy, an error.
 *
 *  THE OPEN STRIP WEARS IT FITTED TOO. Settled open on macOS 26 the glass is
 *  fitted to the panel (the settle in _runSurfaceMorph), and ours used to stand
 *  down there for Liquid Glass's own rim — which is a faint grey hairline, so
 *  the strip's white edge "changes to be lighter when it's fully expanded".
 *  Ours now stays on over the fitted glass: the same edge open as mid-morph,
 *  and the glass keeps its colour bleed inside it. */
function _stripEdgeTarget(view, rung, mode) {
  if (view === 'expanded') return STRIP_EDGE.panel;
  if (rung === 'bar') return STRIP_EDGE.bar;
  if (rung === 'pill') return STRIP_EDGE.pill;
  if (rung === 'notify') return STRIP_EDGE.notify;
  if (rung === 'dictation') return STRIP_EDGE.dictation;
  if (rung === 'processing') return mode === 'command' ? 0 : STRIP_EDGE.dictation;
  return 0;
}

/**
 * Set the glass's own edge on the strip window.
 *
 * Remembers the target, so the 3s guard tick and a run of identical rung
 * reports cost nothing — except with `from`, which always restarts (the morphs
 * use it to start from a known value). The FIRST call after an attach lands at
 * once: a fresh glass has no line, and fading one in at boot is noise. Each
 * success tells the page the glass draws the line, and it drops its own.
 * Returns false where the glass cannot draw it (older binary, no native glass);
 * the page then keeps its CSS line, exactly as before.
 */
function _setStripEdge(win, target, ms, extra) {
  if (!win || win.isDestroyed() || !backdrop.isNativeShape(win)) return false;
  const restart = !!(extra && Number.isFinite(extra.from));
  const first = state._stripEdge == null;
  if (!first && !restart && state._stripEdge === target) return true;
  const ok = backdrop.setEdge(win, {
    opacity: target, ms: first ? 0 : ms, style: STRIP_EDGE.style, ...(extra || {}),
  });
  if (!ok) return false;
  state._stripEdge = target;
  // On every real change, not once: a page that reloaded (crash recovery, a
  // dev reload) has lost the variable and would draw the edge twice. A few
  // messages a minute at most; the guard above already skips the repeats.
  state._stripEdgeCss = true;
  _sendWhenLoaded(win, 'glass:tint-css', { vars: { '--qm-css-edge': '0' } });
  return true;
}

/**
 * Put acrylic on the COLLAPSED pill, clipped to the pill's own capsule.
 *
 * Returns true only when the composition engine owns this window and the glass
 * was actually (re)applied. Every caller that also owns the renderer-facing
 * glass flag must treat `false` as "there is no glass here" and let the pill
 * fall back to its opaque chrome — on Windows 10, with QM_BACKDROP=0, with the
 * addon absent, on macOS, or under the kill switch, a translucent pill is an
 * INVISIBLE pill on a light desktop.
 *
 * The verdict comes from `backdrop.isNativeShape(win)` and nothing else; this
 * file never re-derives it from `process.platform`.
 *
 * NO MID-MORPH GUARD HERE — see `_applyCollapsedGlass` below, which is what
 * every caller outside the morph itself uses. The morph's own settle is the one
 * caller that legitimately runs while `state.stripMorphing` is still set: the
 * flag is now held until AFTER the settling setBounds (so the settle's resizes
 * stay invisible to the resize/moved/set-height handlers), and the capsule has
 * to be applied inside that window.
 */
function _setCollapsedGlass(win, boundsOverride, opts) {
  if (!win || win.isDestroyed()) return false;
  if (!backdrop.isNativeShape(win)) return false;
  if (state.pillViewMode === 'expanded') return false;

  let shape;
  try {
    shape = _collapsedGlassShape(boundsOverride || win.getBounds(), { live: !!(opts && opts.snapLive) });
  } catch { return false; }
  if (!(shape.w > 0) || !(shape.h > 0)) return false;

  // Material AND shape, in that order: material is the one property a later
  // shape refresh does not re-assert, and the collapsed path is reached from a
  // state where it may still be whatever expand left behind.
  //
  // The RESULT is logged once per session: "still black" survived a material
  // swap, and this return value (materialLive, reused, kind — or the silent
  // error) is the only witness to whether the compositor actually took it.
  const _matRes = backdrop.setMaterial(win, 'acrylic');
  if (!state._matLogged) {
    state._matLogged = true;
    console.log('[winmgr] mac/win material result', JSON.stringify(_matRes || null));
  }
  // One-shot, on the first LIVE material: run the slider once so the native
  // tint layer exists from the first paint. Boot ordering is otherwise a race
  // between settings-apply and this attach — lose it and the strip wears the
  // CSS shade until the first slider drag, with the native layer dark. Through
  // the public entry, which owns the platform split — this function decides on
  // isNativeShape alone and never on process.platform (backdrop-attach.test.js
  // holds it to that).
  if (!state._nativeTintSeeded) {
    state._nativeTintSeeded = true;
    setTimeout(() => { try { applyGlassTint(backdrop.GLASS_TINT.a); } catch {} }, 0);
  }

  // THE EDGE FOR THIS RUNG, on the glass (see STRIP_EDGE). Before the live
  // tracker's early return, so a tracked transition starts it too; it is bound
  // to the shape natively, so the ease below and every tracked sample carry
  // the line with them. Fades out quickly leaving the sliver or the pill for a
  // rung with its own look, and in gently coming back, as the CSS rim did. A
  // no-op when the target has not moved, so sliver ⇄ pill keeps it on.
  {
    const _edge = _stripEdgeTarget('collapsed', state.pillRung && state.pillRung.rung, state.pillRung && state.pillRung.mode);
    _setStripEdge(win, _edge, _edge > (state._stripEdge || 0) ? STRIP_EDGE.fadeInMs : STRIP_EDGE.fadeOutMs);
  }

  // ── LIVE TRACKER SAMPLES: SNAP, NEVER ANIMATE ─────────────────────────────
  // These are per-frame reads of the box's real rendered width (surface-state's
  // _trackBoxToGlass) during a measured-rung transition. The BOX is the only
  // animator; the mask is slaved to it one sample at a time — every earlier
  // scheme animated the mask separately (same duration, same curve) and the
  // two clocks drifted up to ~30px apart mid-ease, which the luminosity veil
  // turned into a visible "two things" seam (field video). No change-log per
  // sample (30+ per transition), no _glassAnim, no easing.
  if (opts && opts.snapLive) {
    // The box is the one animator from here: the rung report that preceded
    // these samples started the main-side ease (the stepper, on the engine
    // that asks for live samples), and a stepper still ticking under them
    // would write a second, drifting shape between every two of theirs.
    clearInterval(state._ladderStepTimer);
    let liveRes;
    try { liveRes = backdrop.setShape(win, shape); } catch { return false; }
    state._glassAnim = null;
    state._lastGlassShape = { x: shape.x, y: shape.y, w: shape.w, h: shape.h, radius: shape.radius };
    state._lastGlassSig = `${shape.w}x${shape.h}r${shape.radius}@${shape.x},${shape.y}`;
    return !!(liveRes && liveRes.ok);
  }

  // ── THE GLASS EASES WITH THE BOX, OR THEY ARE TWO OBJECTS ────────────────
  //
  // The CSS ladder TRANSITIONS the surface box (`width .50s var(--qm-ease)` in
  // surface-morph.css). setShape is INSTANT. So on every rung change the glass
  // snapped to the new size while the DOM box eased toward it for half a second —
  // two capsules of different sizes, one inside the other, on every hover.
  //
  // The field log proves the lag directly: reportSize() runs synchronously after
  // the class swap, so it measures the box BEFORE the transition, and every line
  // carries the PREVIOUS rung's size next to the new rung's name:
  //     {"rung":"pill","reported":[46,7]}    <- the bar's box
  //     {"rung":"bar","reported":[132,46]}   <- the pill's box
  //
  // So animate the glass over the SAME duration with the SAME curve. Both halves
  // then describe one object growing, which is the whole point of clipping the
  // material to the capsule in the first place.
  //
  // Two frames, `at` 0 and 1, because Core Animation requires a frame at 0
  // (capabilities().requiresFrameAtZero) and because there is no character to
  // express here — this is a size change, not a Mercury morph.
  // Gated on boundsOverride, NOT on state.stripMorphing. This function
  // deliberately has no mid-morph guard (see its docblock — the morph's own
  // settle is a legitimate caller while the flag is still set), and reading the
  // flag here would quietly re-introduce one.
  //
  // boundsOverride says exactly what is needed anyway: only the settle passes it,
  // and the settle must land INSTANTLY on the resting capsule — a 500ms ease
  // there would fight the Mercury animation that just finished.
  const _prev = state._lastGlassShape;
  // A TALL⇄WIDE CHANGE IS A CUT — ON THE GLASS TOO. The renderer SNAPS the box
  // across it (surface-state's .qm-cut): easing both axes drags a capsule
  // through a large near-square that radius 999 paints as a blob. Easing the
  // MASK through the same 520ms then leaves the acrylic as a drifting slab
  // beside an already-landed box — the field video's "double layer" next to
  // "Transcribing…".
  //
  // Derived from geometry so the two sides cannot disagree: an orientation flip
  // where BOTH axes move materially. The `> 8` on each axis is what keeps the
  // resting-bar → hovered-pill widen (7x46 → 132x46, height unchanged) on the
  // ladder — it flips orientation but is a pure width ease, and cutting it
  // would kill the side dock's signature motion. The renderer expresses the
  // same rule as TALL ⇄ WIDE rung sets.
  const _flip = _prev
    && ((_prev.w < _prev.h) !== (shape.w < shape.h))
    && Math.abs(_prev.w - shape.w) > 8
    && Math.abs(_prev.h - shape.h) > 8;
  // THE RENDERER'S CUT OUTRANKS THE GEOMETRIC PROXY. `_flip` infers a cut
  // from the shape delta (both axes > 8), and the vertical dock's bar⇄pill
  // slips through it — height moves ~6px — so the DOM cut in one frame while
  // this side eased the mask for 500ms: the field report's second capsule,
  // sweeping behind a landed pill. The renderer decides what is a cut (it is
  // the side that owns the rung semantics) and says so on the report; the
  // proxy stays for reports that predate the flag.
  const _rendererCut = !!(state.pillRung && state.pillRung.cut);
  // Over a pixel, not merely different: the settled report that follows a
  // live-tracked rung lands within rounding of the last sample, and easing
  // that hairline would restart the stepper for nothing.
  const _moved = (k) => Math.abs(_prev[k] - shape[k]) > 1;
  const _canEase = _prev && !boundsOverride && !_flip && !_rendererCut
    && (_moved('w') || _moved('h') || _moved('x') || _moved('y'));
  // CAPABILITY, not platform (the invariant this function keeps): engines that
  // cannot animate the corner radius (Windows DWM) get frames whose radius is
  // one constant, legal against every frame's box — the refused channel then
  // has nothing to get wrong, while the EDGES stay on the compositor (a
  // main-process stepper starved to ~5fps under morph-time load; see the
  // mercury launch for the full history). macOS animates the radius natively.
  const _radiusAnimates = (() => {
    try { return !!(backdrop.capabilities() || {}).animatesCornerRadius; } catch { return false; }
  })();
  clearInterval(state._ladderStepTimer);
  // ── A RESTARTED EASE STARTS WHERE THE MASK ACTUALLY IS ────────────────────
  // `_prev` is the last shape this function WROTE — the previous ease's
  // TARGET, not its current frame. Phase labels routinely land well inside
  // the 500ms ease (observed 9ms apart), and restarting from the target
  // TELEPORTED the mask to the end of ease A the instant ease B began — a
  // one-frame glass jump beside a box whose CSS transition retargets from its
  // live value. Interpolate the in-flight animation to find the real starting
  // shape; the box and the mask then retarget identically.
  const _nowMs = Date.now();
  let _from = _prev;
  const _ga = state._glassAnim;
  if (_canEase && _ga && _nowMs - _ga.t0 < _ga.ms) {
    const u = surfaceGeometry.bezierY(LADDER_EASE, (_nowMs - _ga.t0) / _ga.ms);
    _from = _ladderAt(_ga.a, _ga.b, u);
  }
  // ── THE RUNG'S OWN CLOCK, NOT ALWAYS THE LADDER'S ─────────────────────────
  //
  // `LADDER_MS` is the ladder's CSS transition (`.surface { width .50s }`), and
  // it is right for every rung that rides it. `notify` does NOT: the toast
  // declares `width 0.384s` on `.pill.is-notify` at a specificity that
  // deliberately outranks `.surface`, so easing its mask over 500ms left the
  // acrylic edge still creeping for 116ms after the content had settled —
  // reported as "it expands, but it's not fluid".
  //
  // So the report carries the duration the BOX is actually using, and the mask
  // matches it. One object, one clock, in both directions.
  const _rungMs = (() => {
    const rr = state.pillRung;
    const m = rr && Number.isFinite(rr.ms) ? Math.round(rr.ms) : 0;
    // Bounded: a bad number here would either freeze the mask or snap it.
    return m >= 80 && m <= 2000 ? m : LADDER_MS;
  })();
  state._glassAnim = _canEase ? { a: _from, b: shape, t0: _nowMs, ms: _rungMs } : null;
  const _res = _canEase
    ? (!_radiusAnimates
      ? _ladderStep(win, _from, shape, _rungMs)
      : backdrop.animateShape(win, { frames: _ladderFrames(_from, shape), ms: _rungMs, easing: 'linear' }))
    : backdrop.setShape(win, shape);
  state._lastGlassShape = { x: shape.x, y: shape.y, w: shape.w, h: shape.h, radius: shape.radius };

  // THE ONE NUMBER THAT SETTLES "why is the glass bigger than the pill".
  //
  // The capsule the pill wants is tiny (46x7 + a 1px glass lead = 48x9 in a
  // 300x130 window). If the glass reads as a slab, or as a second larger capsule
  // around the CSS one, then either this shape is wrong or the native side did
  // not apply it — and until now neither was visible from a log.
  //
  // Logged on CHANGE ONLY: this runs on every rung change and on a 3s guard tick,
  // so logging unconditionally would bury everything else. `wroteTo` is what the
  // native side says it actually wrote (nil ⇒ ok:false, so a no-op cannot pass as
  // a success — that lie was already found and fixed twice today).
  const _sig = `${shape.w}x${shape.h}r${shape.radius}@${shape.x},${shape.y}`;
  if (_sig !== state._lastGlassSig) {
    state._lastGlassSig = _sig;
    console.log('[winmgr] collapsed glass shaped ' + JSON.stringify({
      rung: (state.pillRung && state.pillRung.rung) || '(none reported)',
      reported: state.pillRung ? [state.pillRung.w, state.pillRung.h] : null,
      window: (() => { const b = boundsOverride || win.getBounds(); return [b.width, b.height]; })(),
      shape: [shape.x, shape.y, shape.w, shape.h],
      radius: shape.radius,
      ok: !!(_res && _res.ok),
      wroteTo: _res && _res.wroteTo,
      reason: _res && _res.reason,
      // The half that was invisible while "two things animating" was being
      // chased: did this write EASE the mask or SNAP it, over how long, from
      // where, and was the renderer's cut flag involved. Without these four the
      // log shows targets only, and a snap and a 500ms ease produce identical
      // lines.
      eased: !!_canEase,
      ms: _canEase ? _rungMs : 0,
      cut: !!_rendererCut,
      from: _from ? [Math.round(_from.w), Math.round(_from.h)] : null,
    }));
    // SAY IT OUT LOUD when a measured rung does not fit its window. This state
    // was already IN the line above — `reported [426,46]` next to
    // `window [300,130]` — and reading it required noticing that 426 > 300 - 8
    // across two fields, which nobody did for several rounds while the toast
    // shipped visibly clipped. The window clips PAINT and not layout, so
    // offsetWidth still reads 426 and no renderer-side check can see this;
    // pillNotify's `ensureFits` re-asks for room, and this line is how you know
    // whether it is being refused.
    try {
      const _b = boundsOverride || win.getBounds();
      const _r = state.pillRung;
      if (_r && surfaceGeometry.isMeasuredRung(_r.rung) && _r.w > _b.width - 8) {
        console.warn(`[winmgr] ${_r.rung} rung is ${_r.w}px wide in a ${_b.width}px window — clipped by ${_r.w - (_b.width - 8)}px`);
      }
    } catch {}
    // ── PAINT PROBE, once per rung per session (QM_DEVTOOLS only) ───────────
    // Written for the "the black background is still there" investigation: for
    // the state rungs it prints the DOM's computed paint (background/shadow/
    // opacity + class lists) next to the native material's own state, so
    // whichever layer owns an unexpected fill shows up. That investigation is
    // closed, and this injects script into the renderer — so it is now behind
    // the devtools flag rather than running in every packaged build.
    if (process.env.QM_DEVTOOLS === '1') try {
      const _rung = (state.pillRung && state.pillRung.rung) || '';
      if (/^(dictation|command|processing)$/.test(_rung)) {
        state._paintProbed = state._paintProbed || {};
        if (!state._paintProbed[_rung]) {
          state._paintProbed[_rung] = true;
          const js = `(() => {
            const p = document.querySelector('.pill');
            const cs = p ? getComputedStyle(p) : null;
            return JSON.stringify({
              body: document.body.className,
              pill: p ? p.className : '(no .pill)',
              bg: cs ? cs.backgroundColor : null,
              shadow: cs ? String(cs.boxShadow).slice(0, 120) : null,
              opacity: cs ? cs.opacity : null,
            });
          })()`;
          win.webContents.executeJavaScript(js)
            .then((r) => console.log(`[winmgr] paint probe (${_rung})`, r, '| native:', JSON.stringify({
              ok: !!(_res && _res.ok), wroteTo: _res && _res.wroteTo,
            })))
            .catch(() => {});
        }
      }
    } catch {}
  }

  // Tell the renderer the glass is live so the pill can go translucent. Only on
  // the flip — this runs on every rung change and on the 3s guard tick, and the
  // renderer already reconciles at boot through `strip:get-glass`.
  if (!state.stripGlass) {
    state.stripGlass = true;
    _sendWhenLoaded(win, 'strip-glass', true);
    // …and whether this engine wants the box reported frame by frame on the
    // collapsed ladder (see _ladderLiveWanted). Sent with the flag it depends
    // on, and re-sent wherever the flag is, so a reloaded renderer gets both.
    _sendWhenLoaded(win, 'glass:ladder-live', _ladderLiveWanted());
  }
  return true;
}

/**
 * `_setCollapsedGlass` for everyone who is NOT the morph.
 *
 * Never during a morph: the animation owns the window's box for those
 * ~500-620ms and the surface fills it, so the shape to hold is the full-window
 * one expand already set (window tween) or the key frame the compositor is
 * walking (Mercury). A static setShape landing in the middle of an
 * `animateShape` is the exact stomp the key-frame list exists to avoid.
 */
function _applyCollapsedGlass(win, boundsOverride, opts) {
  if (state.stripMorphing) return false;
  return _setCollapsedGlass(win, boundsOverride, opts);
}

/** Drop the renderer's glass flag — the pill must repaint its opaque chrome. */
function _clearGlassFlag(win) {
  // No glass, no glass-drawn edge: the page's line is the line again.
  if (state._stripEdgeCss) {
    state._stripEdgeCss = false;
    _sendWhenLoaded(win, 'glass:tint-css', { vars: { '--qm-css-edge': '1' } });
  }
  state._stripEdge = null;
  if (!state.stripGlass) return;
  state.stripGlass = false;
  _sendWhenLoaded(win, 'strip-glass', false);
  _sendWhenLoaded(win, 'glass:ladder-live', false);
}

/**
 * Re-shape the collapsed pill's glass to whatever rung it is on now.
 *
 * Exported for `ipc/pill.js`: the rung report (`pill-rung`) and the busy pill's
 * measured width are the two things that change the capsule, and both arrive
 * there. A no-op on every non-native path.
 */
function refreshPillGlass(snapLive) {
  try { _applyCollapsedGlass(state.miniStripWindow, null, snapLive ? { snapLive: true } : undefined); } catch {}
}

// Restore the window's EXPANDED (strip) interaction constraints after a
// collapsed→expanded morph settles.
function _restoreExpandedChrome(win, store) {
  // NOT EDGE-RESIZABLE. The strip is one size at a time — the user picks it
  // with the Settings slider, not by dragging an edge — so min AND max are
  // pinned to the CURRENT panel size. Pinning to the design constant instead
  // would snap a scaled strip back to 430x470 the moment a morph settled.
  const _p = _panelSize(store || state.stripStore);
  try { win.setResizable(false); } catch {}
  try { win.setMinimumSize(_p.w, _p.h); } catch {}
  try { win.setMaximumSize(_p.w, _p.h); } catch {}
  try { win.setIgnoreMouseEvents(false); } catch {}
}

// Restore the window's COLLAPSED (pill) interaction constraints after an
// expanded→collapsed morph settles — the fixed-size, click-through-by-default
// baseline the standalone pill window always had. The pill's own hover
// tracker (startFloatingPillDisplayTracking) takes it from here, flipping
// interactivity on/off as the cursor crosses its small hit-zone.
function _restoreCollapsedChrome(win) {
  try { win.setResizable(false); } catch {}
  try { const s = _pillWinSize(); win.setMinimumSize(s.w, s.h); win.setMaximumSize(s.w, s.h); } catch {}
  try { win.setIgnoreMouseEvents(true, { forward: true }); } catch {}
}

/** Return bottom-center position for the pill on a given display workArea. */
// `w` = the window's CURRENT width, not always PILL_W: the busy pill widens to
// fit its label (setPillBusyWidth), and centring a wider window with the PILL_W
// maths would shove it off-centre. Callers that hold the window pass its real
// width; everything else keeps the resting default.
// ── Surface window geometry ───────────────────────────────────────────────
// The renderer morphs ONE element between the pill and the panel (see
// css/surface-morph.css). CSS can only paint inside the OS window, so expand
// gives the window the strip's real bounds FIRST and the surface animates from
// pill-sized to filling it; collapse plays the morph at full size and takes
// the room back after. The window's bottom edge is unchanged between states,
// so the pill doesn't jump when the room above it appears.
function pillPositionFor(display, w) {
  const { x: dx, y: dy, width: dw, height: dh } = _placementArea(display);
  // ANCHOR-AWARE. The window hugs the anchored edge(s) of the work area flush
  // (the visual 8px breathing room comes from the pill's placement INSIDE the
  // window — CSS padding + shapeForRung's pad — exactly as the bottom always
  // worked). A centred axis is centred. Note what this gives the busy pill for
  // free: at h='left' the x never depends on `w`, so a widening label grows
  // rightward off a pinned left edge; at h='right' the right edge is pinned;
  // centred re-centres, as it always has. The window's resting size is the
  // ORIENTED one (vertical at the side-centre anchors).
  const s = _pillWinSize();
  const winW = Number.isFinite(w) && w > 0 ? w : s.w;
  const { fx, fy } = surfaceGeometry.anchorFrac(_pillAnchor());
  return {
    x: dx + Math.round(fx * (dw - winW)),
    y: dy + Math.round(fy * (dh - s.h)),
  };
}

// ── Follow the macOS Dock ────────────────────────────────────────────────────
//
// At a BOTTOM anchor the pill sits just above the Dock. The work area only
// knows the Dock's reserved space, so with an auto-hide Dock — or an app in
// fullscreen, where there is no Dock at all — the pill hovered at the height a
// visible Dock would need, and an auto-hide Dock sliding up did not make room.
// lib/macDockProbe reads where the Dock actually is; the bottom edge the pill
// (and the open strip) sit on is the screen's, minus whatever the Dock covers
// right now. When the Dock shows or hides, _followDock slides the window.
//
// Not the work area, and not display-metrics-changed: see _displaySig — that
// pair is the oscillator. The Dock's own frame never moves because we moved.
// No probe data (other platforms, no System Events grant, probe down) → the
// plain work area, exactly as before.
function _placementArea(display, anchor) {
  const wa = display.workArea;
  const a = anchor || _pillAnchor();
  if (process.platform !== 'darwin' || !a || a.v !== 'bottom') return wa;
  let inset = null;
  try {
    const probe = require('./macDockProbe');
    inset = probe.dockBottomInset(display, probe.current());
  } catch { inset = null; }
  if (inset == null) return wa;
  const bottom = display.bounds.y + display.bounds.height - inset;
  return { x: wa.x, y: wa.y, width: wa.width, height: Math.max(0, bottom - wa.y) };
}

let _dockGlide = null;
function _followDock() {
  if (process.platform !== 'darwin') return;
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  try { if (!win.isVisible()) return; } catch { return; }
  if (_pillAnchor().v !== 'bottom') return;
  // A morph owns the window's box, a drag or scale gesture owns its position.
  if (state.stripMorphing || state.pillDragging || state._stripDragLive || state._stripResizing || state._budLifting) return;
  let cur, toY;
  try {
    cur = win.getBounds();
    if (state.pillViewMode === 'collapsed') {
      toY = pillPositionFor(_pillDisplay(), cur.width).y;
    } else if (state.pillViewMode === 'expanded') {
      // The open strip shares the bar's bottom edge (_panelBoundsFromPill).
      const bar = _barRect();
      const area = _placementArea(_pillDisplay());
      toY = Math.round(Math.max(area.y, Math.min(bar.y + bar.height - cur.height, area.y + area.height - cur.height)));
    } else return;
  } catch { return; }
  if (Math.abs(toY - cur.y) < 2) return;
  if (_dockGlide) clearInterval(_dockGlide);
  state._dockFollowing = true;
  const fromY = cur.y, x = cur.x, steps = 12;          // ~190ms — the Dock's own pace
  let i = 0;
  _dockGlide = setInterval(() => {
    if (win.isDestroyed() || state.stripMorphing || state.pillDragging || state._stripDragLive) {
      clearInterval(_dockGlide); _dockGlide = null; state._dockFollowing = false; return;
    }
    i++;
    const e = 1 - Math.pow(1 - i / steps, 3);          // ease-out cubic
    try { win.setPosition(x, Math.round(fromY + (toY - fromY) * e)); } catch {}
    if (i >= steps) {
      clearInterval(_dockGlide); _dockGlide = null;
      state._dockFollowing = false;
      state._pillHoverRect = null;                     // hit-test the new spot
    }
  }, 16);
}

function _startDockFollow() {
  if (process.platform !== 'darwin' || state._dockFollowHooked) return;
  state._dockFollowHooked = true;
  try {
    const probe = require('./macDockProbe');
    probe.onChange(() => _followDock());
    probe.start();
    // A separate process: it must end with the app, not outlive it.
    try { app.on('will-quit', () => probe.stop()); } catch {}
  } catch (e) { console.warn('[winmgr] dock follow unavailable:', e.message); }
}

/** The pill's screen anchor — where it lives and where the strip blooms from.
 *  Held in state (loaded from the store at boot, written by the drag-snap);
 *  anything malformed collapses to the default bottom-centre. */
function _pillAnchor() {
  const a = state.pillAnchor;
  return a && typeof a === 'object' ? a : surfaceGeometry.DEFAULT_ANCHOR;
}

// ── Drag the pill, snap to the nearest anchor ────────────────────────────────
//
// A manual cursor-follow loop (transparent windows don't support
// -webkit-app-region: drag on Windows — same pattern as the magic dot). The
// renderer starts it from a mousedown+threshold on the pill; while it runs, the
// ANCHOR GRID overlay shows the 8 slots with the drop target lit; the release
// (uiohook mouseup, the renderer's own mouseup via endPillDrag, or a fuse —
// three independent stop signals, because a window glued to the cursor is the
// one unacceptable outcome) snaps the window to the nearest anchor, persists
// it, and glides it into place.
function startPillDrag(store) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  if (state.pillViewMode !== 'collapsed' || state.stripMorphing || state.pillDragging) {
    console.log(`[winmgr] pill drag REFUSED (view=${state.pillViewMode} morphing=${!!state.stripMorphing} dragging=${!!state.pillDragging})`);
    return;
  }
  state.pillDragging = true;
  const startCursor = screen.getCursorScreenPoint();
  const startBounds = win.getBounds();
  let overlayDisplay = null;
  try {
    overlayDisplay = screen.getDisplayNearestPoint(startCursor);
    _showAnchorOverlay(overlayDisplay, win.getBounds());
  } catch {}
  let lastHot = -1;
  let _ovTick = 0;
  const mover = setInterval(() => {
    if (win.isDestroyed()) { clearInterval(mover); state.pillDragging = false; _hideAnchorOverlay(); return; }
    try {
      const c = screen.getCursorScreenPoint();
      win.setPosition(startBounds.x + (c.x - startCursor.x), startBounds.y + (c.y - startCursor.y));
      // Follow the cursor across displays: the grid belongs to the display the
      // drop would land on.
      const d = screen.getDisplayNearestPoint(c);
      if (d && overlayDisplay && d.id !== overlayDisplay.id) {
        overlayDisplay = d;
        lastHot = -1;
        _showAnchorOverlay(d, win.getBounds());
      }
      // Light the slot the drop would choose — same maths as the snap itself.
      if (overlayDisplay) {
        const { nearest } = _anchorSpotsFor(overlayDisplay, win.getBounds());
        if (nearest !== lastHot) { lastHot = nearest; _hotAnchorOverlay(nearest); }
      }
      // The pill survives Space switches via a periodic moveTop + all-spaces
      // re-assert (_forceMacOverlayVisible). While dragging, the GRID gets the
      // same treatment — a mid-drag desktop switch must bring it along.
      // EVERY 3rd tick (~50ms), not every 20th (~320ms). This mirrors what the
      // pill itself needs — _forceMacOverlayVisible re-raises it every 150ms and
      // calls that "what holds the pill above fullscreen apps" — and the grid was
      // getting a fifth of that attention while being the thing that vanished.
      // moveTop is a window-server reorder, far cheaper than the executeJavaScript
      // the churn comment was really about (which is change-guarded separately).
      if ((++_ovTick % 3) === 0) {
        const ov = state._anchorOverlayActive;
        if (ov && !ov.isDestroyed()) {
          try {
            if (process.platform === 'darwin') ov.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
            if (!ov.isVisible()) ov.showInactive();
            ov.moveTop();
            win.moveTop();   // the pill rides above its grid
          } catch {}
        }
      }
    } catch {}
  }, 16);
  let stopped = false;
  let fuse = null;
  const stopDrag = () => {
    if (stopped) return; stopped = true;
    state._pillDragStop = null;
    clearInterval(mover);
    clearTimeout(fuse);
    try { const { uIOhook } = require('uiohook-napi'); uIOhook.off('mouseup', stopDrag); } catch {}
    _hideAnchorOverlay();
    _snapPillToNearestAnchor(store, win);
  };
  // Exposed so the renderer's own mouseup (ipc 'pill-drag-end' → endPillDrag)
  // can stop the drag even where uiohook is late or absent.
  state._pillDragStop = stopDrag;
  try {
    const { uIOhook } = require('uiohook-napi');
    uIOhook.on('mouseup', stopDrag);
  } catch { /* the renderer mouseup + fuse below still end the drag */ }
  // BACKSTOP, always armed: if no release signal ever arrives, the drag must
  // still end — a window glued to the cursor forever is far worse than a drag
  // that snaps a beat early on a machine in a broken state.
  fuse = setTimeout(stopDrag, 10000);
  console.log('[winmgr] pill drag started');
}

/** The renderer saw the mouseup (its window rides under the cursor for the
 *  whole drag, so it always does) — end the drag now. */
function endPillDrag() {
  try { if (typeof state._pillDragStop === 'function') state._pillDragStop(); } catch {}
}

// ── The anchor-grid overlay (anchor-overlay.html) ───────────────────────────
//
// ONE OVERLAY WINDOW PER DISPLAY, each created with its own monitor's workArea
// in the constructor and NEVER moved after that. The previous single-window
// design did hide → setBounds(other display's workArea) → showInactive on
// every monitor hop; a live cross-display setBounds is unreliable on Windows
// when the monitors have different DPI (the bounds land scaled or the window
// stays on the old display), and on macOS the rapid hide/show cycles coalesce
// — both field-reported as "the grid shows on monitor 1 but not on monitor 2,
// and back and forth doesn't work". A window pinned to its display at
// construction never crosses a DPI boundary, so a hop is simply: hide the old
// display's overlay, show the new one's.
function _ensureAnchorOverlay(display) {
  if (!state.anchorOverlays) state.anchorOverlays = new Map();
  _hookAnchorOverlayDisplayEvents();
  const d = display || screen.getPrimaryDisplay();
  let w = state.anchorOverlays.get(d.id);
  if (w && !w.isDestroyed()) return w;
  const wa = d.workArea;
  w = new BrowserWindow({
    x: wa.x, y: wa.y, width: wa.width, height: wa.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    focusable: false,
    hasShadow: false,
    fullscreenable: false,
    // The same NSPanel bracket every other overlay in this app carries, and the
    // only window-level difference between them and this one.
    //
    // `type: 'panel'` makes Electron build an NSPanel with
    // NSWindowStyleMaskNonactivatingPanel, and on macOS that is THE mechanism by
    // which a window is shown inside a fullscreen app's Space. A plain
    // NSWindow is simply not displayed there — collectionBehavior, window level
    // and moveTop are all irrelevant, because the window never becomes a
    // candidate for that Space at all.
    //
    // Proven, not assumed: with QM_GRID_DEBUG=1 the overlay paints solid red
    // across the whole display, and over a maximised app NOT ONE PIXEL of it
    // appeared. A legibility, z-order or throttling bug cannot hide a
    // full-screen red wash. Six fixes were aimed at paint and ordering on a
    // window that was never on that screen to begin with.
    //
    // minimizable/maximizable follow the same bracket: the pill's own creation
    // note explains that a frameless non-activating panel saying yes to either
    // makes AppKit build a standard window button it has nowhere to host.
    minimizable: false,
    maximizable: false,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    // backgroundThrottling OFF: Chromium throttles the renderer of a window it
    // believes is not visible, and a maximised app in front makes this one
    // occluded. A throttled renderer drops frame callbacks and stalls CSS
    // transitions — the grid's whole reveal. It is only ever on screen during a
    // drag, so there is nothing to save by throttling it.
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  // Up for the life of the app, so without this it was a second "QuickMind"
  // in the Dock menu's window list (lib/windowList.js).
  keepOutOfWindowList(w);
  try { w.setIgnoreMouseEvents(true); } catch {}
  // UNDER the pill: the dragged pill must render above the grid it is aimed at.
  try { w.setAlwaysOnTop(true, 'screen-saver', 0); } catch {}
  // Same Space rules as the pill itself — a drag on a fullscreen Space must
  // still show its grid.
  if (process.platform === 'darwin') {
    try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
  }
  try { w.loadFile(path.join(__dirname, '..', 'anchor-overlay.html')); } catch {}
  // QM_GRID_DEBUG=1 → paint the overlay solid red. See anchor-overlay.html.
  if (process.env.QM_GRID_DEBUG === '1') {
    w.webContents.once('did-finish-load', () => {
      try { w.webContents.executeJavaScript('window.__qmGridDebug(); undefined').catch(() => {}); } catch {}
    });
    console.log('[winmgr] anchor grid: PROOF MODE — the overlay will paint solid red while dragging');
  }
  // Up immediately, and STAY up — see _hideAnchorOverlay. It paints nothing
  // until a drag adds `body.on`, so an always-live transparent click-through
  // layer costs a compositor surface and nothing else. Shown once here, while
  // the app is on an ordinary Space, its all-Spaces membership is settled
  // before any fullscreen app exists to be shown into.
  w.webContents.once('did-finish-load', () => {
    try {
      if (w.isDestroyed()) return;
      w.showInactive();
      w.setAlwaysOnTop(true, 'screen-saver', 0);
      if (process.platform === 'darwin') {
        // skipTransformProcessType IS back, and the previous round's reasoning
        // for dropping it was wrong. Setting collectionBehavior directly does
        // work — the strip does exactly this and floats over fullscreen apps all
        // day. The transform is a legacy workaround, and asking for it here only
        // started a fight with the dock-icon poller, which restores the
        // activation policy and resets collectionBehavior right back.
        //
        // The membership was never hard to GRANT. It was that nothing put it
        // back after setActivationPolicy took it away — see
        // reassertAnchorOverlaySpace.
        w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
        console.log(`[winmgr] anchor grid up — allWorkspaces=${w.isVisibleOnAllWorkspaces()} onTop=${w.isAlwaysOnTop()}`);
      }
    } catch (e) { console.warn('[winmgr] anchor grid boot-show failed:', e.message); }
  });
  state.anchorOverlays.set(d.id, w);
  return w;
}

// Keep the per-display map honest as monitors come and go: a new display gets
// its overlay pre-built (so the first drag onto it never races the page load),
// a removed display's overlay is destroyed. Registered once, lazily, because
// the screen module needs app-ready.
let _anchorDisplayHooked = false;
function _hookAnchorOverlayDisplayEvents() {
  if (_anchorDisplayHooked) return;
  _anchorDisplayHooked = true;
  try {
    screen.on('display-added', (_e, d) => { try { _ensureAnchorOverlay(d); } catch {} });
    screen.on('display-removed', (_e, d) => {
      try {
        const w = state.anchorOverlays && state.anchorOverlays.get(d.id);
        if (w) {
          state.anchorOverlays.delete(d.id);
          if (state._anchorOverlayActive === w) state._anchorOverlayActive = null;
          if (!w.isDestroyed()) w.destroy();
        }
      } catch {}
    });
  } catch {}
}

/** Show the grid on `display`, chips computed from the SAME shapeForRung maths
 *  the snap lands with — each chip is the hover pill's capsule at that anchor.
 *  Any OTHER display's overlay is hidden immediately: on a monitor hop the old
 *  grid must vanish as the new one appears, never linger behind. */
function _showAnchorOverlay(display, pillBounds) {
  try {
    // A show CANCELS any in-flight hide: the previous drop's 220ms fade-out
    // timer must never fire into the NEXT drag and blank its grid mid-move —
    // field-reported as "sometimes it doesn't show me the snapping points".
    clearTimeout(state._anchorOverlayHideTimer);
    state._anchorOverlayHideTimer = null;
    const w = _ensureAnchorOverlay(display);
    state._anchorOverlayActive = w;
    state._anchorHotLast = null;   // fresh grid → first hot update always paints
    // The hop: hide every other display's overlay. Each window stays on its
    // own monitor for its whole life, so this is the ONLY cross-display work.
    for (const [, other] of state.anchorOverlays) {
      if (other !== w && !other.isDestroyed() && other.isVisible()) {
        try { other.webContents.executeJavaScript(`document.body.classList.remove('on'); undefined`).catch(() => {}); } catch {}
        try { other.hide(); } catch {}
      }
    }
    const wa = display.workArea;
    const { spots } = _anchorSpotsFor(display, pillBounds);
    const chips = spots.map((s) => {
      const rung = surfaceGeometry.shapeForRung('pill', { x: s.x, y: s.y, width: s.w, height: s.hh }, { anchor: { h: s.h, v: s.v } });
      return {
        x: Math.round(rung.x - wa.x), y: Math.round(rung.y - wa.y),
        w: Math.round(rung.w), h: Math.round(rung.h), r: 999,
      };
    });
    const push = () => {
      try {
        // A push deferred behind did-finish-load can outlive the drag it was
        // meant for — showing a grid with no drag on screen. Bail; the drag is
        // over and _hideAnchorOverlay has already run.
        if (!state.pillDragging) { console.log('[winmgr] anchor grid: drag already over — push skipped'); return; }
        // Same-display bounds re-assert only (workArea can shift when a dock/
        // taskbar moves). This window NEVER crosses a display — that was the
        // old single-window design, and its live cross-DPI setBounds is
        // exactly what broke the grid on the second monitor.
        w.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
        // ORDER MATTERS: setAlwaysOnTop resets NSWindow.collectionBehavior
        // (drops canJoinAllSpaces + fullScreenAuxiliary — see the pill's own
        // bracket in _applyStripMacOverlay), so ALL-WORKSPACES MUST COME
        // AFTER IT, never before-only. Ending on setAlwaysOnTop left the
        // overlay unable to join a fullscreen app's Space — field-reported as
        // "over a fullscreen app I don't get the snapping points, but on the
        // desktop I see them fine".
        try { w.setAlwaysOnTop(true, 'screen-saver', 0); } catch {}
        if (process.platform === 'darwin') {
          try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
        }
        if (!w.isVisible()) w.showInactive();   // belt & braces; normally already up
        // AFTER show as well: macOS applies the workspace collection behaviour
        // on the LIVE window — set only pre-show it can be dropped on the way
        // up, which is the "no grid on desktop 2" report. Same recipe as the
        // pill, which does hold across Spaces: alwaysOnTop first, all-spaces
        // LAST, so the collectionBehavior reset is always undone.
        try { w.setAlwaysOnTop(true, 'screen-saver', 0); } catch {}
        if (process.platform === 'darwin') {
          try { w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
        }
        // NOW RAISE IT. The two calls above get the window INTO a fullscreen
        // app's Space; neither puts it in FRONT of the app already sitting
        // there. Only moveTop does — the same thing the pill's own tick relies
        // on (see _forceMacOverlayVisible: "that's what holds the pill above
        // fullscreen apps"). Without it the grid went up BEHIND a maximised
        // window: on the pill's drag it surfaced 320ms later on the first
        // every-20th-tick re-assert, and on the STRIP's drag, which has no such
        // tick, it never surfaced at all. Reported as "the snapping points only
        // show on the desktop or with everything minimised".
        try { w.moveTop(); } catch {}
        // The pill rides above its own grid, exactly as it does on every drag
        // tick — but NEVER when it is the focused window. A native strip drag
        // holds focus, and moveTop on the key window mid-drag is the same yank
        // class the always-on-top handler is gated against; a natively dragged
        // window is already frontmost and needs no help.
        try {
          const p = state.miniStripWindow;
          if (p && !p.isDestroyed() && p.isVisible() && !p.isFocused()) p.moveTop();
        } catch {}
        w.webContents.executeJavaScript(`window.__qmSlots(${JSON.stringify(chips)}); undefined`).catch((e) => {
          console.warn('[winmgr] anchor grid: __qmSlots failed —', e.message);
        });
        // THE LINE THAT SHOULD HAVE EXISTED FROM THE START. Two rounds of
        // "the grid does not show" were diagnosed by reading code, because
        // nothing here said whether the window was shown, where, or with how
        // many chips. `visible` and `bounds` separate "never shown" from "shown
        // somewhere wrong" from "shown correctly and invisible" — three very
        // different bugs that all look identical from the outside.
        const b = w.getBounds();
        // allWorkspaces is the one that matters over a fullscreen app: if macOS
        // has dropped the collection behaviour, the window is simply not in that
        // Space and no amount of raising will put it there.
        let spaces = 'n/a';
        try { if (process.platform === 'darwin') spaces = String(w.isVisibleOnAllWorkspaces()); } catch {}
        console.log(`[winmgr] anchor grid shown — display=${display.id} chips=${chips.length} visible=${w.isVisible()} onTop=${w.isAlwaysOnTop()} allWorkspaces=${spaces} bounds=${b.x},${b.y} ${b.width}x${b.height}`);
      } catch (e) { console.warn('[winmgr] anchor grid push failed:', e.message); }
    };
    if (w.webContents.isLoading()) {
      // First drag of the session: the page is still loading, so the push waits
      // for it. If a drag ever ends before this fires, the grid never appears
      // and nothing said why.
      console.log('[winmgr] anchor grid: page still loading — push deferred');
      w.webContents.once('did-finish-load', push);
    } else push();
  } catch (e) { console.warn('[winmgr] anchor overlay failed:', e.message); }
}

function _hotAnchorOverlay(i) {
  const w = state._anchorOverlayActive;
  if (!w || w.isDestroyed()) return;
  // CHANGE-GUARDED: this fires per move event (~60Hz on a native strip drag,
  // per tick on the pill's own drag loop), and executeJavaScript is a
  // compile+eval round trip into the overlay's renderer per call. The hot
  // slot only actually changes a handful of times per drag — everything else
  // was main-thread churn in the middle of a live drag, part of the "strip
  // drag is jittery" report. Reset on show/hide so a fresh grid always paints
  // its first highlight.
  if (state._anchorHotLast === i) return;
  state._anchorHotLast = i;
  try { w.webContents.executeJavaScript(`window.__qmHot(${Number(i)}); undefined`).catch(() => {}); } catch {}
}

function _hideAnchorOverlay() {
  state._anchorHotLast = null;
  if (!state.anchorOverlays) return;
  const wins = [...state.anchorOverlays.values()].filter((w) => !w.isDestroyed() && w.isVisible());
  if (!wins.length) return;
  for (const w of wins) {
    try { w.webContents.executeJavaScript(`document.body.classList.remove('on'); undefined`).catch(() => {}); } catch {}
  }
  // Give the fade-out its 180ms, then actually hide the windows. Tracked so
  // the next show can cancel it — see _showAnchorOverlay.
  // NO w.hide(). The window stays up for the life of the app, fully transparent
  // and click-through when idle (`body.on` off ⇒ scrim and chips are opacity 0).
  //
  // Hiding it is what made the grid unreachable over a maximised app. A hidden
  // window has to JOIN the current Space when it is shown, and showing into a
  // fullscreen app's Space is exactly the transition that drops it behind —
  // which is why the pill, created visible at boot and never hidden, floats over
  // the same app all day. Established once while nothing is fullscreen, the
  // membership holds; re-established per drag, it does not.
  //
  // The 220ms timer stays as the CONTENT fade — `.on` is already off above, and
  // this is only here so a re-show inside the fade can cancel it.
  clearTimeout(state._anchorOverlayHideTimer);
  state._anchorOverlayHideTimer = setTimeout(() => {
    state._anchorOverlayHideTimer = null;
  }, 220);
}

/** The 8 anchor spots on a display, each with the window position the pill
 *  would rest at there (using THAT anchor's orientation), plus which is nearest
 *  to the given window rect. Shared by the snap and the drag overlay, so what
 *  the overlay highlights and where the drop lands can never disagree. */
function _anchorSpotsFor(display, b) {
  const spots = [];
  let nearest = 0, bestD = Infinity;
  for (const h of Object.keys(surfaceGeometry.ANCHOR_H)) {
    for (const v of Object.keys(surfaceGeometry.ANCHOR_V)) {
      if (h === 'center' && v === 'middle') continue;   // not a screen edge
      const { fx, fy } = surfaceGeometry.anchorFrac({ h, v });
      const wa = _placementArea(display, { h, v });   // bottom spots sit above the live Dock
      const vertical = surfaceGeometry.anchorOrientation({ h, v }) === 'vertical';
      const size = { w: PILL_W, h: PILL_W };   // one square window, every anchor
      const spot = {
        h, v, vertical,
        // The window's resting position at this anchor, with its orientation.
        x: wa.x + Math.round(fx * (wa.width - size.w)),
        y: wa.y + Math.round(fy * (wa.height - size.h)),
        w: size.w, hh: size.h,
        // The anchor POINT on the work area — kept for the overlay's chips.
        px: wa.x + fx * wa.width,
        py: wa.y + fy * wa.height,
      };
      // ── REACHABILITY-CORRECTED DISTANCE ──
      // Measured to where THIS window would REST at the anchor (its target
      // top-left for its own size), not to the bare anchor point on the edge.
      //
      // The point metric couldn't detect the strip at the TOP corners: the
      // 472-tall panel's centre can never get closer than ~236px to a top
      // corner point — macOS hard-stops a window below the menu bar — so
      // right-middle always beat right-top on distance and the corner "didn't
      // even get detected". The BOTTOM corners only worked because macOS lets
      // a window push off-screen downward. The target-rect metric is
      // reachability-corrected by construction: the target is inside the work
      // area, so a window parked at the corner IS at distance ~0. For the
      // square pill window the two metrics agree (every target is its centre
      // pulled in by the same half-size).
      const tx = wa.x + fx * Math.max(0, wa.width - b.width);
      const ty = wa.y + fy * Math.max(0, wa.height - b.height);
      const d = (tx - b.x) ** 2 + (ty - b.y) ** 2;
      if (d < bestD) { bestD = d; nearest = spots.length; }
      spots.push(spot);
    }
  }
  return { spots, nearest };
}

function _nearestAnchorTo(display, b) {
  const { spots, nearest } = _anchorSpotsFor(display, b);
  return spots[nearest];
}

/** Pick the nearest of the 8 anchors on the display the window was dropped on,
 *  persist it, and glide the window onto it (~160ms ease-out position tween —
 *  position-only moves are cheap; this is not the banned resize tween). */
function _snapPillToNearestAnchor(store, win) {
  try {
    const b = win.getBounds();
    const display = screen.getDisplayNearestPoint({
      x: Math.round(b.x + b.width / 2),
      y: Math.round(b.y + b.height / 2),
    }) || screen.getPrimaryDisplay();
    // A drop chooses the pill's SPOT (the anchor), never a screen: it goes on
    // following the mouse from screen to screen and sits at this spot on each
    // (see the tracker note in startFloatingPillDisplayTracking).
    state.floatingPillLastDisplayId = display.id;
    const best = _nearestAnchorTo(display, b);
    const _settleDrop = () => {
      state.pillDragging = false;
      // Fresh hover decision at the new spot; block an instant re-open so the
      // drop doesn't immediately pop the hover pill under a parked cursor.
      // Main's model only, same as the collapse reset — dropping the pill must
      // not shrink it out from under the cursor that just placed it. The tick
      // closes the renderer when the cursor actually leaves.
      state.pillHoverOpen = false;
      state.pillHoverSince = 0;
      state.pillHoverBlockedUntilLeave = true;
      try { win.webContents.send('pill-drag-ended'); } catch {}
      console.log(`[winmgr] pill snapped to anchor ${best.h}-${best.v}`);
    };
    // ONE glide for EVERY drop. The window never changes size (see
    // _pillWinSize), so an orientation change is just the anchor broadcast —
    // the renderer's ladder eases the capsule to its new form while the glass
    // follows the rung reports, exactly like a hover ease — plus this glide.
    setPillAnchor(store, { h: best.h, v: best.v });
    const fromX = b.x, fromY = b.y;
    const steps = 10;                      // 10 × 16ms ≈ 160ms
    let i = 0;
    const glide = setInterval(() => {
      if (win.isDestroyed()) { clearInterval(glide); state.pillDragging = false; return; }
      i++;
      const t = i / steps;
      const e = 1 - Math.pow(1 - t, 3);    // ease-out cubic
      try {
        win.setPosition(
          Math.round(fromX + (best.x - fromX) * e),
          Math.round(fromY + (best.y - fromY) * e),
        );
      } catch {}
      if (i >= steps) {
        clearInterval(glide);
        _settleDrop();
      }
    }, 16);
  } catch (e) {
    state.pillDragging = false;
    console.warn('[winmgr] pill snap failed:', e.message);
  }
}

/** Persist + apply a new anchor: state, store, the renderer's layout classes,
 *  and the collapsed window's placement/glass all move together. */
function setPillAnchor(store, anchor) {
  const h = anchor && surfaceGeometry.ANCHOR_H[anchor.h] !== undefined ? anchor.h : 'center';
  const v = anchor && surfaceGeometry.ANCHOR_V[anchor.v] !== undefined ? anchor.v : 'bottom';
  state.pillAnchor = { h, v };
  try { if (store) store.set('pillAnchor', state.pillAnchor); } catch {}
  const win = state.miniStripWindow;
  if (win && !win.isDestroyed()) {
    _sendWhenLoaded(win, 'pill-anchor', state.pillAnchor);
    // Re-shape the glass for the pill's new in-window placement immediately.
    // Re-POSITIONING is skipped mid-drag — the snap glide owns the window's
    // position there and a setBounds here would teleport it under the glide.
    if (state.pillViewMode === 'collapsed' && !state.stripMorphing) {
      try {
        if (state.pillDragging) {
          _applyCollapsedGlass(win);
        } else {
          const s = _pillWinSize();
          const { x, y } = pillPositionFor(_pillDisplay(), s.w);
          const b = { x, y, width: s.w, height: s.h };
          win.setMinimumSize(1, 1); win.setMaximumSize(0, 0);
          _applyCollapsedGlass(win, b);
          win.setBounds(b);
          win.setMinimumSize(s.w, s.h); win.setMaximumSize(s.w, s.h);
        }
      } catch {}
    }
  }
  console.log(`[winmgr] pill anchor: ${h}-${v}`);
}

/**
 * Grow (or restore) the COLLAPSED pill's window so a busy label fits on one
 * line. The pill renders at width:max-content but can never paint past its
 * window, so the renderer measures the content it wants and asks for that here.
 * Clamped to the resting width at the low end and to something that still reads
 * as a pill (and fits the display) at the high end. Collapsed-only: the
 * expanded strip owns its own bounds.
 */
const PILL_BUSY_MAX_W = 560;

/**
 * A busy-width request that lands mid-morph is DEFERRED, never dropped.
 *
 * Both sizers below refuse while `stripMorphing` is set (correctly — nothing may
 * resize the window under the morph driver), but refusing used to be the end of
 * it. The renderer's own retry only re-asks while the label is CLIPPED (window
 * too small); a request to SHRINK — a shorter phase label, or the `setBusyWidth(0)`
 * reset at turn end — had no second attempt anywhere. One collision with the
 * morph window and the busy pill's window (and, when the rung report was dropped
 * too, its glass capsule) stayed wide for the rest of the turn: the "massive
 * empty space beside the label" field bug.
 *
 * One slot, latest-wins: phases tick fast, and only the CURRENT label's width is
 * worth applying. Bounded — a morph is 620ms plus the settle hold, so 12 × 150ms
 * outlasts any legitimate morph; if the flag is somehow stuck, we stop rather
 * than poll forever.
 */
let _deferredBusyW = null;      // width to replay when the morph settles (0 = reset)
let _deferredBusyTimer = null;
function _deferBusyWidth(width) {
  _deferredBusyW = Math.max(0, Math.round(width || 0));
  if (_deferredBusyTimer) return;
  let tries = 0;
  const replay = () => {
    _deferredBusyTimer = null;
    const w = _deferredBusyW;
    if (w == null) return;                       // superseded by a direct apply
    if (state.stripMorphing) {
      if (++tries < 12) _deferredBusyTimer = setTimeout(replay, 150);
      else _deferredBusyW = null;
      return;
    }
    _deferredBusyW = null;
    if (w > 0) setPillBusyWidth(w); else resetPillWidth();
  };
  _deferredBusyTimer = setTimeout(replay, 150);
}

function setPillBusyWidth(width) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  // Expanded strip owns its own bounds — drop, don't defer: an expansion can
  // last minutes, and the collapse-during-turn path repaints busy and re-asks.
  if (state.pillViewMode !== 'collapsed') { _deferredBusyW = null; return; }
  if (state.stripMorphing) return _deferBusyWidth(width); // never fight a morph tween — replay at settle
  _deferredBusyW = null;   // a direct apply supersedes any parked request
  try {
    const display = _pillDisplay();
    const rest = _pillWinSize().w;
    const cap = Math.min(PILL_BUSY_MAX_W, Math.max(rest, display.workArea.width - 40));
    const w = Math.max(rest, Math.min(Math.round(width || 0), cap));
    const cur = win.getBounds();
    if (Math.abs(cur.width - w) < 2) {
      // The WINDOW is already there — no thrash. The PILL inside it may still
      // have changed width (a longer label that still fits the resting 300px),
      // so the glass capsule is re-shaped either way.
      _applyCollapsedGlass(win);
      return;
    }
    // min/max are pinned to the resting size by _restoreCollapsedChrome; relax
    // them to the new width or setBounds is clamped straight back.
    const sz = _pillWinSize();
    try { win.setMinimumSize(w, sz.h); } catch {}
    try { win.setMaximumSize(w, sz.h); } catch {}
    const { x, y } = pillPositionFor(display, w);
    // Shape the glass for the bounds we are ABOUT to set. The clip is
    // window-relative, so re-shaping afterwards would leave it centred for the
    // old width for a frame — a visible sideways jolt on every phase label.
    _applyCollapsedGlass(win, { x, y, width: w, height: sz.h });
    win.setBounds({ x, y, width: w, height: sz.h });
  } catch (e) { console.warn('[pill] busy width failed:', e.message); }
}
/**
 * Set the strip's size scale, LIVE.
 *
 * Driven by the Settings slider, which fires on every `input` event — the user
 * drags and the panel grows under the cursor, which is the only way to judge a
 * size. So this must be cheap and re-entrant: persist, then (if the strip is
 * actually open) resize the window in place.
 *
 * THE ANCHORED EDGE STAYS PUT. Growing a bottom-anchored strip must extend it
 * UPWARD, not push it off the bottom of the screen — the same invariant the
 * morph keeps. So the anchor fractions decide which edge is nailed down:
 * fx/fy of 0 hold the left/top, 1 hold the right/bottom, 0.5 grows both ways
 * about the centre. The result is clamped to the work area regardless.
 *
 * `preview` opens the strip first when it is collapsed: a size slider you
 * cannot see the effect of is the thing being asked for, backwards.
 */
// ── The scale drag ──────────────────────────────────────────────────────────
//
// A drag is a GESTURE, not a series of unrelated resizes, and treating it as
// the latter is what made it spasm.
//
// Every tick used to re-derive the new position from the window's LIVE bounds
// and then clamp the result into the work area. Near a screen edge — which is
// where an anchor puts the strip by definition — the clamp bit, the window
// landed somewhere the anchor did not ask for, and the NEXT tick read that
// clamped position as its new base. So the anchor point walked across the
// screen as you dragged, and dragging back down did not retrace the path it
// came up. The geometry was hysteretic, and it looked like it.
//
// The fix is to hold ONE anchor point for the whole gesture: capture the
// screen coordinate that should stay put on the first tick, derive every
// subsequent rect from it, and let the clamp affect the rect WITHOUT feeding
// back into the anchor. Same slider value always means the same window, in
// both directions.
//
// The gesture ends after a quiet period, and that is when the two disk writes
// happen — and when the size clamp is re-pinned. The old code did all of that
// on every tick: relax min/max, setBounds, re-pin min/max, two store.sets. Five
// native/disk operations per tick, four of which only need to be true when the
// drag is OVER. Cutting them to one setBounds is most of what stops the panel
// showing a torn frame with its right-hand column missing — every extra
// operation in the tick is another chance for the compositor to present a
// surface laid out for a size the window no longer is.
//
// ── AND THE ACTUAL JITTER ───────────────────────────────────────────────────
//
// None of the above is why it looked broken. The strip's type and spacing are
// FLUID: 28 rules across css/strip/* are `clamp(a, calc(b + var(--qm-vwb) * k),
// c)`, and `--qm-vwb` defaults to `100vw` — the window. So every resize
// re-resolved all 28, re-shaped every control, and re-line-broke the whole
// conversation. Sixty times a second, on the main thread, while the compositor
// was trying to present the frames.
//
// That is not a new discovery in this codebase. It is the "it shows the text
// and it expands it" symptom the window-tween morph already hit, and `_pin()`
// in src/strip/ipc-handlers.js is the fix that was written for it: pin the
// layer's box in px and freeze `--qm-vwb`, so the growing window REVEALS a
// laid-out panel instead of re-laying it out every frame. The scale slider
// never got that treatment.
//
// So a gesture is now bracketed. On `begin` the renderer pins its layout at the
// size it starts from; on every `live` tick it carries the difference on a
// compositor `transform: scale()` — no layout, no reflow, no clamp() sweep; on
// `end` it unpins and does ONE real relayout at the committed size.
//
// The window still resizes per tick, which is fine: the expensive half was
// never setBounds, it was the 28 clamps behind it.
const SCALE_GESTURE_IDLE_MS = 260;
let _scaleAnchor = null;      // { x, y } screen point held fixed for this drag
let _scaleCommit = null;      // { store, s, x, y } — the state to persist at rest
let _scaleIdleTimer = null;
let _scaleRelaxed = null;     // the window whose min/max this gesture unpinned
let _scaleBase = null;        // { w, h } the panel size the renderer pinned at
let _scaleDisplay = null;     // the display this gesture is happening on

/** Tell the strip renderer where a scale gesture is. Never throws. */
function _sendScaleGesture(win, payload) {
  try {
    if (win && !win.isDestroyed()) win.webContents.send('strip-scale-gesture', payload);
  } catch {}
}

// ── AND THE MOTION ITSELF ───────────────────────────────────────────────────
//
// Everything above made each individual update cheap and correct. It did not
// make the CHANGE smooth, because the window still jumped straight to whatever
// the slider last said. Sixty small jumps a second is not the same thing as
// gliding, and it never will be: the output is only ever as even as the input,
// and IPC ticks do not arrive on a metronome.
//
// So the window no longer follows the slider. It follows a value that CHASES
// the slider — an exponential ease, a fixed fraction of the remaining distance
// per frame. Two things fall out of that:
//
//   · A jump (clicking the track, arrow keys, releasing far from where you
//     started) becomes a glide instead of a snap. That is the "gradually
//     expanding" this was asked for.
//   · Irregular input stops mattering. Ticks can arrive early, late or bunched
//     and the follower still emits a smooth curve, because it only ever moves
//     a fraction of a gap it re-reads each frame. Output smoothness is
//     decoupled from input timing, which no amount of tuning the input could
//     achieve.
//
// It runs only while there is a gap to close, and stops itself the moment
// there isn't.
const SCALE_FOLLOW_MS = 16;        // one frame at 60Hz
const SCALE_FOLLOW_EASE = 0.22;    // fraction of the remaining gap per frame
const SCALE_SETTLED = 0.002;       // under this, snap and stop

let _scaleTarget = null;       // where the slider is
let _scaleCurrent = null;      // where the window actually is
let _scaleFollowTimer = null;
let _scaleWantsCommit = false;

function _stopScaleFollow() {
  if (_scaleFollowTimer) { clearInterval(_scaleFollowTimer); _scaleFollowTimer = null; }
}

function _scaleFollowTick() {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed() || _scaleTarget == null || _scaleCurrent == null) {
    _stopScaleFollow();
    return;
  }
  // A morph owns the window's box. Hold position and pick up where we left off.
  if (state.stripMorphing) return;

  const gap = _scaleTarget - _scaleCurrent;
  const done = Math.abs(gap) <= SCALE_SETTLED;
  _scaleCurrent = done ? _scaleTarget : _scaleCurrent + gap * SCALE_FOLLOW_EASE;
  _applyScaleRect(win, _scaleCurrent);

  if (!done) return;
  _stopScaleFollow();
  // Settle only once the motion has actually finished — unpinning mid-glide
  // would relayout into a box still moving.
  if (_scaleWantsCommit) {
    _scaleWantsCommit = false;
    if (_scaleIdleTimer) { clearTimeout(_scaleIdleTimer); _scaleIdleTimer = null; }
    _endScaleGesture();
  }
}

function _startScaleFollow() {
  if (_scaleFollowTimer) return;
  _scaleFollowTimer = setInterval(_scaleFollowTick, SCALE_FOLLOW_MS);
}

function _endScaleGesture() {
  _scaleIdleTimer = null;
  _scaleAnchor = null;
  // Re-pin the size clamp ONCE, at rest. It exists to hold the window still
  // between gestures, not during one.
  const relaxed = _scaleRelaxed;
  _scaleRelaxed = null;
  _scaleBase = null;
  _scaleDisplay = null;
  _scaleCurrent = null;
  _scaleTarget = null;
  _stopScaleFollow();
  if (relaxed && !relaxed.isDestroyed()) {
    try {
      const b = relaxed.getBounds();
      relaxed.setMinimumSize(b.width, b.height);
      relaxed.setMaximumSize(b.width, b.height);
    } catch {}
    // Unpin: ONE relayout, at the size that was actually committed.
    _sendScaleGesture(relaxed, { phase: 'end' });
  }
  const c = _scaleCommit;
  _scaleCommit = null;
  if (!c) return;
  try { c.store.set('stripScale', c.s); } catch {}
  if (Number.isFinite(c.x)) { try { c.store.set('stripPosition', { x: c.x, y: c.y }); } catch {} }
}

function setStripScale(store, scale, opts) {
  const s = _clampScale(scale);
  state.stripStore = store;

  // Persist at REST, not per tick — but never lose the value if the window is
  // gone or collapsed and the early returns below fire instead.
  //
  // The idle timer is a BACKSTOP, not the primary signal. Ending the gesture
  // 260ms after the last tick meant the unpin — and the one honest relayout it
  // triggers — landed a beat AFTER the user had already stopped moving, which
  // reads as the panel spontaneously resizing itself. `commit` comes from the
  // slider's own `change` event, so the settle happens when you let go.
  const wantsCommit = !!(opts && opts.commit);
  if (_scaleIdleTimer) clearTimeout(_scaleIdleTimer);
  _scaleCommit = { store, s, x: (_scaleCommit && _scaleCommit.x), y: (_scaleCommit && _scaleCommit.y) };
  _scaleIdleTimer = setTimeout(_endScaleGesture, SCALE_GESTURE_IDLE_MS);

  const win = state.miniStripWindow;
  const wantsPreview = !!(opts && opts.preview);

  if (!win || win.isDestroyed()) return s;
  if (state.pillViewMode !== 'expanded') {
    // Collapsed: nothing to resize — the next expand reads the new scale
    // through _panelBoundsFromPill. On an explicit preview, open it so the
    // user can see what they are choosing.
    if (wantsPreview && !state.stripMorphing) {
      // The expand reads the scale back out of the store, so it has to be
      // there before the morph starts rather than at the end of the gesture.
      try { store.set('stripScale', s); } catch {}
      try { expandStrip(store, { screenContext: '', mode: 'command' }); } catch {}
    }
    return s;
  }
  if (state.stripMorphing) return s;   // never fight a morph tween

  // Aim the follower. It is what actually moves the window, one eased step at
  // a time, so a tick that lands late or early changes only the destination.
  _scaleTarget = s;
  if (_scaleCurrent == null) {
    let from = s;
    try { from = _clampScale(store.get('stripScale', STRIP_SCALE_DEFAULT)); } catch {}
    _scaleCurrent = from;
  }
  if (wantsCommit) _scaleWantsCommit = true;
  _startScaleFollow();
  // One step now rather than waiting a frame for the interval's first tick.
  _scaleFollowTick();
  return s;
}

/**
 * Put the window (and the pinned panel's transform) at one scale value.
 *
 * Split out of setStripScale because it is now called by the follower rather
 * than by the slider: the slider names a destination, this draws a step.
 */
function _applyScaleRect(win, s) {
  const store = state.stripStore;
  if (!win || win.isDestroyed() || !store) return;
  try {
    const b = win.getBounds();
    // Resolved ONCE per gesture. The window cannot cross displays while a
    // slider is being dragged, and this is a real query on every tick.
    if (!_scaleDisplay) {
      _scaleDisplay = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    }
    const display = _scaleDisplay;
    const { w, h } = _panelSize(store, display, s);
    const { fx, fy } = surfaceGeometry.anchorFrac(_pillAnchor());

    // First tick of a gesture: the point that stays put is the anchor of the
    // rect we are starting from. Every later tick reuses it.
    if (!_scaleAnchor) {
      _scaleAnchor = { x: b.x + b.width * fx, y: b.y + b.height * fy };
    }

    // min/max are pinned to the OLD size by _restoreExpandedChrome — relax
    // them or setBounds is clamped straight back to it. ONCE per gesture:
    // _endScaleGesture re-pins. Doing it either side of every setBounds meant
    // three native size calls per tick instead of one, and each one is another
    // chance to present a surface laid out for a size the window no longer is.
    //
    // BEFORE the no-op check below, not after: the very first step of a glide
    // is often under 2px, and skipping the bracket there left the gesture
    // running with the layout unpinned and the clamp still on.
    if (_scaleRelaxed !== win) {
      try { win.setMinimumSize(1, 1); win.setMaximumSize(0, 0); } catch {}
      _scaleRelaxed = win;
      // FREEZE THE LAYOUT for the length of the gesture. The renderer pins its
      // box and its fluid-type basis at the size it is starting from; from here
      // the size change rides a compositor transform instead of 28 clamp()
      // re-resolutions and a full reflow per frame.
      _scaleBase = { w: b.width, h: b.height };
      _sendScaleGesture(win, { phase: 'begin', w: b.width, h: b.height });
    }

    if (Math.abs(w - b.width) < 1 && Math.abs(h - b.height) < 1) return;

    let x = Math.round(_scaleAnchor.x - w * fx);
    let y = Math.round(_scaleAnchor.y - h * fy);
    // Clamp the RECT. Deliberately not written back to `_scaleAnchor`: an
    // anchor that absorbs its own clamp is the drift this gesture exists to
    // stop.
    const wa = display.workArea;
    x = Math.max(wa.x, Math.min(x, wa.x + wa.width - w));
    y = Math.max(wa.y, Math.min(y, wa.y + wa.height - h));
    win.setBounds({ x, y, width: w, height: h });
    // The transform that makes the pinned panel fill the window it now sits in.
    if (_scaleBase && _scaleBase.w > 0 && _scaleBase.h > 0) {
      _sendScaleGesture(win, { phase: 'live', kx: w / _scaleBase.w, ky: h / _scaleBase.h });
    }
    if (_scaleCommit) { _scaleCommit.x = x; _scaleCommit.y = y; }
  } catch (e) {
    console.warn('[winmgr] strip scale failed:', e.message);
  }
}


/** Back to the resting 300px — called when the busy state ends (and before any
 *  expand, so the morph starts from the geometry _pillCapsuleRect assumes). */
function resetPillWidth() {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  if (state.pillViewMode !== 'collapsed') { _deferredBusyW = null; return; }
  // NEVER FIGHT A MORPH — the same guard setPillBusyWidth carries, and it was
  // missing here. `pillViewMode` flips to 'collapsed' when the shrink STARTS,
  // so for the whole morph this function was reachable (floating-btn.js
  // setBusyWidth(0) → ipc/pill.js → here) with only the view-mode check in
  // front of it. Under Mercury the window is the STAGE at that instant, so the
  // setMinimumSize/setMaximumSize/setBounds triple below would destroy the
  // stage mid-flight — and silently, because the resize logger is itself
  // suppressed while the flag is set. Deferred (0 = reset), not dropped: a
  // turn-end reset swallowed here left the window wide until the next morph.
  if (state.stripMorphing) return _deferBusyWidth(0);
  _deferredBusyW = null;   // a direct apply supersedes any parked request
  try {
    const sz = _pillWinSize();
    if (win.getBounds().width === sz.w) { _applyCollapsedGlass(win); return; }
    win.setMinimumSize(sz.w, sz.h);
    win.setMaximumSize(sz.w, sz.h);
    const { x, y } = pillPositionFor(_pillDisplay(), sz.w);
    // Same ordering as setPillBusyWidth — clip first, bounds second.
    _applyCollapsedGlass(win, { x, y, width: sz.w, height: sz.h });
    win.setBounds({ x, y, width: sz.w, height: sz.h });
  } catch (e) { console.warn('[pill] width reset failed:', e.message); }
}

// Hard display-geometry signature: the display SET, bounds, and scale — but
// deliberately NOT workArea. The pill is anchored at the workArea bottom,
// exactly where the auto-hide Dock lives, so a Dock slide-in/out both fires
// display-metrics-changed AND moves pillPositionFor's computed anchor >=2px —
// a self-sustaining oscillator (the idle re-anchor log spam, and the pill
// slowly creeping up/down). Re-anchoring compares this signature instead of
// reacting to event receipt: only a real monitor/resolution/scale change moves
// the pill. (A permanent Dock resize won't re-anchor until the next hard
// geometry change or expand/collapse cycle — accepted.)
let _lastDisplaySig = null;
function _displaySig() {
  try {
    return screen.getAllDisplays()
      .map(d => `${d.id}:${d.bounds.x},${d.bounds.y},${d.bounds.width},${d.bounds.height}@${d.scaleFactor}`)
      .sort().join('|');
  } catch { return null; }
}

/** Poll the cursor; while COLLAPSED, if it moved to a different monitor, snap
 *  the pill there. 150 ms (was 50 ms) — still imperceptible for a monitor
 *  hop, but a third of the always-on work. This poller runs for the app's
 *  entire lifetime, so its per-tick cost competes with the system-wide input
 *  hook for the main thread.
 *
 *  The display-hop follow and the hover-zone open/close below are COLLAPSED-
 *  only — chasing the cursor's monitor (or hit-testing a pill-sized hover
 *  zone) while the window is the full, in-use, EXPANDED strip would yank it
 *  out from under the user. Before the merge this was a moot distinction (the
 *  pill was a separate, always-pill-shaped window); the strip's own
 *  independent choreography never had this problem to begin with, since it
 *  only ever positions itself at open time (see expandStrip), not on a poll.
 *  The macOS/Windows overlay re-assertion below stays unconditional — the
 *  window needs to stay visible/on-top in both states. */
// ONE HOVER ZONE, TWO CALLERS. The hover tracker (below) and collapseStrip both
// answer the same question — "is the cursor snugly on the resting pill?" — and
// they MUST agree, or a collapse lands on one rung while the tracker eases to the
// other a few frames later: the visible "shrinks to a speck, then the pill pops
// in" two-step. Same 80x34 zone (the closed/trigger zone), same bottom-centred
// anchor, for both. `bounds` is the 300x130 pill window.
function _cursorOverCollapsedPill(bounds) {
  if (!bounds) return false;
  const z = _anchorZone(bounds, 80, 34);
  let cur;
  try { cur = screen.getCursorScreenPoint(); } catch { return false; }
  return cur.x >= z.x && cur.x <= z.x + z.w && cur.y >= z.y && cur.y <= z.y + z.h;
}

/** A zone rect hugging the pill's ANCHORED corner/edge of its window — the
 *  same placement rule as the pill itself (shapeForRung), so the zone always
 *  covers where the pill actually paints, whatever the anchor.
 *
 *  `rotate` decides whether the zone stands on end at a side-centre anchor, and
 *  it must match WHAT THE ZONE IS COVERING:
 *
 *   · the CLOSED/trigger zone covers the RESTING BAR, which does rotate (a 7x46
 *     sliver against the screen edge) → rotate:true.
 *   · the OPEN/hysteresis zone covers the HOVERED PILL and the rungs it leads to
 *     (dictation/command), and those are HORIZONTAL at every anchor now →
 *     rotate:false.
 *
 *  Getting that wrong is a real bug, not a detail: rotated, the open zone was
 *  100px wide while the pill it is supposed to cover is 132px wide, so moving
 *  the cursor onto the far control — the dictation button — left the zone and
 *  collapsed the pill "as if I am out of bounds". */
function _anchorZone(bounds, zoneW, zoneH, rotate = true) {
  const { fx, fy } = surfaceGeometry.anchorFrac(_pillAnchor());
  const vertical = rotate && surfaceGeometry.anchorOrientation(_pillAnchor()) === 'vertical';
  const zw = vertical ? zoneH : zoneW;
  const zh = vertical ? zoneW : zoneH;
  return {
    x: bounds.x + fx * (bounds.width - zw),
    y: bounds.y + fy * (bounds.height - zh),
    w: zw, h: zh,
  };
}


// ── Pill hover open/close (Option A) ────────────────────────────────────────
// Driven from the REAL cursor position rather than renderer forwarded mouse
// events, which are unreliable through the click-through window (they caused
// the pill to not open, or to open then immediately close itself). The renderer
// just obeys this boolean.
//
// The zone is STATE-DEPENDENT (hysteresis), all relative to the bottom-center of
// the window where the pill renders:
//   • collapsed → SNUG around the tiny silent pill, so the cursor must be
//     essentially on it to expand — not 90px away.
//   • open → GENEROUS, covering the expanded pill and the meeting/hotkey badges
//     above it, so moving onto that content doesn't collapse it.
//
// ON ITS OWN CLOCK. This used to live inside the 150ms housekeeping tick, which
// is the right cadence for re-homing a displaced window and the wrong one for
// answering a cursor: the pill noticed you had arrived up to 150ms late, and
// the 140ms intent delay then resolved somewhere between 140ms and 290ms,
// differently every time. That jitter is what read as "running at 10fps" — the
// expand itself is CSS and a compositor clip and was never the slow part.
//
// One native call per tick (the cursor) hit-tested against a rect the slow tick
// already read. Everything expensive — getAllDisplays, pillPositionFor,
// getBounds, the topmost re-assert — stays at 150ms.
const PILL_HOVER_POLL_MS = 20;
/** Cursor must dwell this long before the pill opens, so passing by does not
 *  trigger it. An ACTUAL 100ms (once 140, and before that 140-290ms of poll
 *  granularity): the snug 80x34 zone is crossed in well under 100ms by a
 *  cursor on its way somewhere else, and the 40ms taken off here is the first
 *  40ms of "it's laggy" — nothing at all moved for 140ms after the cursor
 *  arrived. */
const PILL_HOVER_INTENT_MS = 100;

/** Push the hover boolean to the renderer, deduped against what it was LAST
 *  TOLD — not against main's own `pillHoverOpen`.
 *
 *  The two are not the same thing and that difference is the whole point.
 *  `pillHoverOpen` is main's model and several places reset it without being
 *  able to notify anyone (collapseStrip, mid-morph; the drag drop settle).
 *  `pillHoverSent` is the renderer's `pillHovered` as far as main knows, so it
 *  is the only correct thing to compare against when deciding whether a message
 *  is needed. Keeping them separate is what lets the tick push its answer every
 *  time without either spamming IPC at 50Hz or going silent when main's flag
 *  happens to already read the value it is about to send. */
function _pushPillHover(win, open) {
  const next = !!open;
  if (state.pillHoverSent === next) return;
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('pill-hover', next);
    state.pillHoverSent = next;
  } catch { /* window mid-teardown — a fresh window boots the renderer at false */ }
}

/** Is the cursor over the OPEN strip? Pushed to the renderer, which holds the
 *  auto-dismiss countdown while it is (src/strip/fade.js). The same reason as
 *  the pill's hover above: mouseenter/mouseleave and :hover are unreliable
 *  through this click-through window, and the first cut of the countdown
 *  trusted them — the strip neither minimized nor showed its bar. The open
 *  strip's window IS the panel (the surface is the window less 8px at the
 *  bottom), so the hit test is the window's own rect. Deduped like
 *  _pushPillHover: one message per transition, not one per 20ms tick. */
function _stripHoverTick(win) {
  let b;
  try { b = win.getBounds(); } catch { return; }
  let c;
  try { c = screen.getCursorScreenPoint(); } catch { return; }
  const over = c.x >= b.x && c.x < b.x + b.width && c.y >= b.y && c.y < b.y + b.height - 8;
  if (state.stripHoverSent === over) return;
  try {
    win.webContents.send('strip-hover', over);
    state.stripHoverSent = over;
  } catch { /* mid-teardown */ }
}

function _pillHoverTick() {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) return;
  // The same guards the housekeeping tick carries, for the same reasons: a
  // morph owns the window's box, and a drag owns its position.
  if (state.stripMorphing || state.pillDragging) return;
  if (state.pillViewMode === 'expanded') { _stripHoverTick(win); return; }
  // Not open: the next open starts from a fresh push.
  state.stripHoverSent = null;
  if (state.pillViewMode !== 'collapsed') return;

  // Its OWN rect, refreshed on its own slow schedule. The window does not
  // resize on hover — a rung change is CSS plus a compositor clip, never
  // setBounds — so a rect this age is exact for hit-testing, and re-reading it
  // every 20ms would put back the per-tick cost this split exists to remove.
  // Still cheaper than before: one getBounds per 250ms, where the old loop did
  // three per 150ms.
  const nowRect = Date.now();
  let b = state._pillHoverRect;
  if (!b || nowRect - (state._pillHoverRectAt || 0) > 250) {
    try {
      b = win.getBounds();
      state._pillHoverRect = b;
      state._pillHoverRectAt = nowRect;
    } catch { if (!b) return; }
  }

  let cursor;
  try { cursor = screen.getCursorScreenPoint(); } catch { return; }

  let overPill;
  if (state.pillHoverOpen) {
    // NOT rotated: the hovered pill and the dictation/command rungs it leads
    // to (all 132x46) are horizontal at EVERY anchor, so a zone standing on
    // end here would be 100px wide around a 132px pill — the far control would
    // sit outside its own hover zone.
    const z = _anchorZone(b, 180, 100, false);
    overPill = cursor.x >= z.x && cursor.x <= z.x + z.w &&
               cursor.y >= z.y && cursor.y <= z.y + z.h;
  } else {
    overPill = _cursorOverCollapsedPill(b);
  }

  const nowTs = Date.now();
  // Right after a collapse the cursor is usually still parked where the pill
  // lands. Opening on THAT would be the "collapse, then a pill pops back"
  // second motion — so a fresh collapse blocks the open until the cursor leaves
  // the zone once (`pillHoverBlockedUntilLeave`, set in collapseStrip). A
  // deliberate hover — leave, come back — clears the block below and opens.
  if (overPill && state.pillHoverBlockedUntilLeave) {
    // Hold: parked-since-collapse, not a deliberate hover yet.
  } else if (overPill) {
    if (!state.pillHoverSince) state.pillHoverSince = nowTs;
    if (!state.pillHoverOpen && nowTs - state.pillHoverSince >= PILL_HOVER_INTENT_MS) {
      state.pillHoverOpen = true;
      _pushPillHover(win, true);
    }
  } else {
    state.pillHoverBlockedUntilLeave = false;   // cursor left → next hover is deliberate
    state.pillHoverSince = 0;
    // UNCONDITIONAL, not `if (state.pillHoverOpen)`. That guard asked whether
    // MAIN thinks the pill is open, and used the answer to decide what to tell
    // the RENDERER — which is only sound while the two agree. They don't after a
    // collapse: collapseStrip resets pillHoverOpen on its own (it must — the
    // window is mid-morph and cannot take a rung change), so main says closed
    // while the renderer still holds `pillHovered = true` from before the strip
    // opened. The guard then reads its own stale-free flag, concludes there is
    // nothing to close, and never sends the `false` that would clear the
    // renderer's. Result: the next hover reaches expandPill(), hits its
    // `if (pillHovered) return`, and is SWALLOWED — the reported "I have to move
    // the cursor away and back once or twice before it pops up". Push the state
    // instead of inferring it; `_pushPillHover` dedupes against what the
    // renderer was actually last told, so this stays one message per transition
    // and not one per 20ms tick.
    state.pillHoverOpen = false;
    _pushPillHover(win, false);
  }
}

function startFloatingPillDisplayTracking() {
  if (state.floatingPillTrackInterval) return;
  _startDockFollow();
  state.pillHoverOpen = false;   // reset hover state so a fresh window opens on first hover
  state.pillHoverSince = 0;
  // Monitor unplug / resolution change: the cursor-hop tracker below only fires
  // when the cursor CROSSES displays, so dropping from multi-monitor to one
  // (HDMI yanked) strands the pill at coordinates that no longer exist —
  // Windows then dumps it at the top-left. Re-anchor to a live display whenever
  // the display set or geometry changes (collapsed only — see function doc;
  // the expanded strip had no such recovery before the merge either).
  if (!state._displayChangeHooked) {
    state._displayChangeHooked = true;
    _lastDisplaySig = _displaySig();
    const resnap = () => setTimeout(() => {
      try {
        if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;
        if (state.pillViewMode !== 'collapsed') return;
        // Re-shape the collapsed pill's glass FIRST, before the signature guard
        // below returns early: the composition clip is expressed in DIPs and the
        // native layer applies the LIVE scale factor, so a DPI change moves the
        // capsule out from under the pill even when nothing about the pill's own
        // rung or position changed.
        _applyCollapsedGlass(state.miniStripWindow);
        // workArea-only delta (auto-hide Dock / menu-bar slide) — deliberately
        // ignored; see _displaySig for why reacting to those oscillates the pill.
        const sig = _displaySig();
        if (sig === _lastDisplaySig) return;
        _lastDisplaySig = sig;
        const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) || screen.getPrimaryDisplay();
        state.floatingPillLastDisplayId = display.id;
        const cur = state.miniStripWindow.getBounds();
        // Centre for the window's CURRENT width — a busy-widened pill must not
        // be re-centred with the resting-width maths (that pushes it off-centre).
        const { x, y } = pillPositionFor(display, cur.width);
        // No-op guard: 'display-metrics-changed' can fire spuriously (observed
        // firing repeatedly on a single-monitor machine with nothing actually
        // changing). Calling setPosition unconditionally fires a native 'move'
        // event even when landing on the SAME coordinates — skipping the no-op
        // call keeps event feedback loops broken at their source.
        if (Math.abs(cur.x - x) < 2 && Math.abs(cur.y - y) < 2) return;
        state.miniStripWindow.setPosition(x, y);
        console.log(`[winmgr] move reason=resnap -> ${x},${y} display=${display.id}`);
      } catch { /* window mid-teardown — next change re-anchors */ }
    }, 500); // let the OS settle the new display geometry first
    try {
      // display-added/removed also arm the vibrancy rebuild — a monitor change
      // is one of the events known to detach the strip's effect view.
      screen.on('display-removed', () => { _vibDirty = true; resnap(); });
      screen.on('display-added',   () => { _vibDirty = true; resnap(); });
      screen.on('display-metrics-changed', resnap);
    } catch {}
  }
  // Sleep/lock cycles are the classic topmost-strippers on Windows — re-pin
  // immediately on wake/unlock instead of waiting for the next throttled tick.
  if (process.platform === 'win32' && !state._overlayPowerHooked) {
    state._overlayPowerHooked = true;
    try {
      const { powerMonitor } = require('electron');
      powerMonitor.on('resume',        () => _forceWinOverlayVisible(true));
      powerMonitor.on('unlock-screen', () => _forceWinOverlayVisible(true));
    } catch {}
  }
  // The fast clock: cursor in, boolean out. See _pillHoverTick.
  if (!state.pillHoverPollInterval) {
    state.pillHoverPollInterval = setInterval(_pillHoverTick, PILL_HOVER_POLL_MS);
  }
  state.floatingPillTrackInterval = setInterval(() => {
    if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) {
      clearInterval(state.floatingPillTrackInterval);
      state.floatingPillTrackInterval = null;
      if (state.pillHoverPollInterval) {
        clearInterval(state.pillHoverPollInterval);
        state.pillHoverPollInterval = null;
      }
      state._pillHoverRect = null;
      return;
    }
    // Never run during a morph. collapseStrip flips pillViewMode to 'collapsed'
    // at the START of the 500ms shrink, so without this the poller spends the
    // whole collapse treating a still-panel-sized window as a pill: it can
    // hit-test a hover and call expandPill(), which drops .is-bar — and with it
    // the rule that keeps the bar's opaque chrome from painting across the
    // whole window — flashing pill chrome and buttons over the shrinking panel.
    // On multi-monitor it can also setPosition() mid-tween, fighting the tween.
    if (state.stripMorphing) return;
    // …nor during a drag: the drag loop owns the window's position, and a
    // cursor-hop re-home or a hover open/close mid-drag fights it.
    if (state.pillDragging) return;
    const collapsed = state.pillViewMode === 'collapsed';
    const cursor = screen.getCursorScreenPoint();
    // Single-monitor setups can't hop displays — skip the display lookup.
    // THE PILL FOLLOWS THE MOUSE from screen to screen, at its anchor on each
    // (2026-11-05: "when I move my cursor to different monitors, the pill would
    // follow there, expand over there, and work as usual"). From 2026-08-19 a
    // drop pinned its monitor and this stood down while that monitor was
    // connected; a drop is the only way to choose the pill's spot, so everyone
    // who had ever placed it lost the follow for good. A drop now chooses the
    // spot, never a screen (pill-follows-cursor.test.js drives it).
    if (collapsed && screen.getAllDisplays().length > 1) {
      const display = screen.getDisplayNearestPoint(cursor);
      if (display.id !== state.floatingPillLastDisplayId) {
        state.floatingPillLastDisplayId = display.id;
        const { x, y } = pillPositionFor(display, state.miniStripWindow.getBounds().width);
        state.miniStripWindow.setPosition(x, y);
        console.log(`[winmgr] move reason=cursor-hop -> ${x},${y} display=${display.id}`);
      }
    }
    // macOS: force overlay windows to stay visible above maximized/tiled/fullscreen windows
    if (process.platform === 'darwin') {
      _forceMacOverlayVisible();
    }
    // Windows: re-assert the topmost flag (throttled to ~3s inside the helper).
    _forceWinOverlayVisible();
    if (!collapsed) return; // hover-zone open/close below only makes sense pill-sized

    // ── THE ANCHOR IS AN INVARIANT, NOT A SUGGESTION ─────────────────────────
    // A resting collapsed pill lives at its anchor, full stop. If ANY path
    // parks the window elsewhere (a native drag that bypassed the hand-off, a
    // failed snap, an OS restore), re-home it within a tick. Every legitimate
    // collapsed placement goes through pillPositionFor, so a >2px divergence is
    // by definition a bug being repaired, not a fight with a feature. Skipped
    // while a drag or morph owns the position (guarded above).
    {
      const cur = state.miniStripWindow.getBounds();
      const want = pillPositionFor(_pillDisplay(), cur.width);
      // NEVER repair while the cursor is inside the window: a mousedown-drag
      // that has armed but not yet handed off to startPillDrag would be yanked
      // straight back — field-reported at the top anchors as "it won't move".
      // Repair is for a window someone ELSE displaced, and that is only
      // knowable once the cursor is away from it.
      const overWin = cursor.x >= cur.x && cursor.x < cur.x + cur.width &&
                      cursor.y >= cur.y && cursor.y < cur.y + cur.height;
      if (!overWin && (Math.abs(cur.x - want.x) > 2 || Math.abs(cur.y - want.y) > 2)) {
        // Damped: around boot the window server can lag setPosition by several
        // ticks (field log: five identical rehomes in 1.5s). One attempt per
        // 600ms to the same target is repair, not a fight.
        const now = Date.now();
        const same = state._rehomeLast && state._rehomeLast.x === want.x && state._rehomeLast.y === want.y;
        if (!same || now - state._rehomeLast.at > 600) {
          state._rehomeLast = { x: want.x, y: want.y, at: now };
          try {
            state.miniStripWindow.setPosition(want.x, want.y);
            // `from` names the displacement — a sustained loop here means some
            // OTHER writer keeps moving the window and must be found by name.
            console.log(`[winmgr] move reason=off-anchor-rehome from ${cur.x},${cur.y} -> ${want.x},${want.y}`);
          } catch {}
        }
      }
    }

    // Notify renderer only on the transition from inside → outside (not every tick)
    const b = state.miniStripWindow.getBounds();
    const inside = cursor.x >= b.x && cursor.x < b.x + b.width &&
                   cursor.y >= b.y && cursor.y < b.y + b.height;
    if (!inside && state.floatingPillWasInside) state.miniStripWindow.webContents.send('pill-cursor-outside');
    state.floatingPillWasInside = inside;

    // Hover open/close is answered on its own, much faster clock — see
    // _pillHoverTick, which keeps its own rect. Anything that MOVES the window
    // above invalidates that rect so the next hover test re-reads it.
    if (state._pillHoverRectAt && state._pillHoverRect &&
        (state._pillHoverRect.x !== b.x || state._pillHoverRect.y !== b.y)) {
      state._pillHoverRectAt = 0;
    }
  }, 150);
}

// ══ The single pill⇄strip window ═══════════════════════════════════════════
// Created once, persists for the app's life (only ever destroyed on logout —
// see destroyPillWindow — or app quit). Boots COLLAPSED (pill-sized,
// non-focusable, click-through) with the full strip feature set already
// wired up (preload, vibrancy, WCA/DWM, resize persistence, etc.) so that
// expandStrip() below never has to build a second window — it just resizes
// and re-focuses this one.
function createPillWindow(store) {
  // The store, reachable from the handful of places that need the user's panel
  // size but are not handed one — the morph's settle hook (_restoreExpandedChrome)
  // runs deep inside a driver that never took a store parameter.
  state.stripStore = store;
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) return;
  // Never show the pill during onboarding — it stays hidden until the user
  // finishes (complete-onboarding creates it). A mid-onboarding settings/cloud
  // sync must not bring it up early.
  if (state.isOnboarding()) return;

  // The saved screen anchor decides where the pill boots and where every
  // derived shape hangs from — load it BEFORE the first pillPositionFor call.
  try {
    const savedAnchor = store.get('pillAnchor');
    if (savedAnchor && typeof savedAnchor === 'object') {
      state.pillAnchor = {
        h: surfaceGeometry.ANCHOR_H[savedAnchor.h] !== undefined ? savedAnchor.h : 'center',
        v: surfaceGeometry.ANCHOR_V[savedAnchor.v] !== undefined ? savedAnchor.v : 'bottom',
      };
    }
  } catch { /* default anchor */ }

  // The pill boots on the screen the mouse is on, at its anchor, and follows
  // the mouse from there (startFloatingPillDisplayTracking). A screen a drop
  // stored before 2026-11-05 ('pillDisplayId') pinned the pill there and
  // turned the follow off for good: forget it.
  let display = screen.getPrimaryDisplay();
  try { display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) || display; } catch { /* primary */ }
  try { store.delete('pillDisplayId'); } catch { /* nothing stored */ }
  const { x, y } = pillPositionFor(display);
  state.floatingPillLastDisplayId = display.id;

  // Pre-create the anchor grid overlays, hidden, once boot has settled — one
  // per display, EVERY display. Created lazily on the first drag it LOSES THE
  // RACE: a sub-500ms drag ended before the window had loaded, so no grid ever
  // appeared — field-reported as "sometimes I can just freely move it". The
  // same race applies per-monitor: the first hop onto monitor 2 must find its
  // overlay already loaded. Pre-loaded, showInactive is instant.
  setTimeout(() => { try { for (const d of screen.getAllDisplays()) _ensureAnchorOverlay(d); } catch {} }, 3000);

  const isMac = process.platform === 'darwin';
  // floatingBtnEnabled toggles the COLLAPSED pill's visibility (see
  // setPillVisible) without tearing the singleton down — but on a fresh boot
  // there's nothing to hide-after-the-fact, so honor it at creation too.
  const startVisible = store.get('floatingBtnEnabled', true) !== false;
  state.pillHiddenWhenIdle = !startVisible;
  state.pillViewMode = 'collapsed';

  const _bootSize = _pillWinSize();   // oriented — vertical at side-centre anchors
  state.miniStripWindow = new BrowserWindow({
    width:  _bootSize.w,
    height: _bootSize.h,
    x,
    y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,       // collapsed baseline — expandStrip flips these on
    // Both of these default to TRUE. A frameless non-activating NSPanel that
    // says yes to either makes AppKit build a standard window button it has
    // nowhere to host — -[NSThemeFrame _updateButtons] → newZoomButton shows up
    // in this app's crash reports. (That turned out NOT to be what trapped the
    // permission coach — see lib/permissionCoach.js — but asking AppKit for a
    // button this window cannot have is still wrong, and all three of the
    // app's NSPanels agree on it.)
    minimizable: false,
    maximizable: false,
    fullscreenable: false,  // CRITICAL for macOS: prevents NSWindowCollectionBehaviorFullScreenPrimary
    focusable: false,       // collapsed baseline — expandStrip flips this on before the morph starts
    show: startVisible,
    hasShadow: false,
    // roundedCorners MUST stay default (true) on macOS — it rounds the window
    // frame AND the NSVisualEffectView added by setVibrancy, so the expanded
    // strip's glass gets rounded corners. The merge inherited the old pill's
    // roundedCorners:false (the pill's visible capsule is pure CSS, nowhere
    // near the window corners, so it never mattered there) — which is exactly
    // why the expanded strip came back with SQUARE glass corners.
    thickFrame: false,
    minWidth: _bootSize.w, minHeight: _bootSize.h,
    maxWidth: _bootSize.w, maxHeight: _bootSize.h,
    // NO vibrancy at creation — the window always boots collapsed, and the
    // collapsed pill is a mostly-empty transparent window with just a tiny
    // solid-color capsule. macOS vibrancy paints the material across the
    // WHOLE window rect, not just where CSS content sits — turning it on
    // here made the empty margin around the capsule render as a flat gray
    // block. Vibrancy is switched on only while expanded (see expandStrip/
    // _settleMorph/_fadeInStrip) and off again on collapse.
    // visualEffectState:'active' IS set, though — it's inert while vibrancy is
    // null (collapsed), and it makes the runtime setVibrancy('hud') on expand
    // keep the glass fully saturated even when the strip is NOT the key window.
    // Without it the state defaults to 'followWindow' and the glass mutes to a
    // flat panel the moment the user clicks away (returning on re-focus).
    ...(isMac ? { type: 'panel', visualEffectState: 'active' } : {}),
    webPreferences: {
      preload:              path.join(__dirname, '..', 'preload-strip.js'),
      contextIsolation:     true,
      nodeIntegration:      false,
      backgroundThrottling: false,
    },
  });
  const win = state.miniStripWindow;
  keepOutOfWindowList(win);   // the strip is not a window to pick from the Dock (lib/windowList.js)
  _restoreCollapsedChrome(win); // establishes the click-through baseline (setIgnoreMouseEvents etc.)
  _lastStripVib = null; // fresh window boots with no vibrancy — resync the shadow
  _vibDirty = false;

  // Block navigation from the window (safety net for accidental link clicks)
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // Right-click on the expanded strip's text — the same menu the overlay gets.
  attachContextMenu(win, store, 'strip');

  // Forward the renderer's logs to the main terminal.
  //
  // WARNINGS AND ERRORS ALWAYS. This used to pass only `[tts]` and `[status]`,
  // which meant an EXCEPTION in this window reached nobody without DevTools —
  // and the pill's notifier lives here. When it fails to install, every pill
  // notification for the whole session is silently dropped, main's log shows
  // the notification being sent, and there is nothing anywhere saying it was
  // never drawn. Three rounds of a field report went into rediscovering that.
  // A renderer this important does not get to fail quietly.
  win.webContents.on('console-message', ({ level, message, lineNumber: line, sourceId }) => {
    const m = typeof message === 'string' ? message : String(message == null ? '' : message);
    if (level === 'warning' || level === 'error') {
      const file = sourceId ? String(sourceId).split('/').pop() : '';
      const where = file ? ` (${file}:${line})` : '';
      console.log(`[strip:${level === 'error' ? 'error' : 'warn'}]`, m + where);
      return;
    }
    // `[meetings]` joins the list because the meeting pill's visibility now
    // depends on hover, and "the timer never appeared" is a log-level question
    // (which state, hovered or not) rather than an exception.
    if (m.includes('[tts]') || m.includes('[status]') || m.includes('[qn]') || m.includes('[meetings]')) console.log('[strip]', m);
  });

  // ── macOS choreography ── applies regardless of collapsed/expanded now —
  // before the merge this all lived on the strip's OWN window and only ran
  // while "the strip" existed; the pill had its own smaller, short-lived
  // version (_applyMacOverlay, now retired). The window is on-screen and
  // all-Spaces at all times post-merge, so it needs the fuller version
  // permanently, not just while expanded.
  //
  // HARD vibrancy reset — null→hud rebuilds the NSVisualEffectView. A soft
  // re-assert of the same value revives the dashboard window but provably NOT
  // an all-Spaces panel: after a Space switch its effect view is detached and
  // only the rebuild brings the glass back.
  const _hardResetStripVibrancy = () => {
    if (!isMac || win.isDestroyed()) return;
    // Vibrancy is expanded-only — see the creation-options comment. Collapsed
    // just needs to make sure it stays off (a Space switch etc. can't turn it
    // ON while collapsed, only fail to turn it off).
    if (state.pillViewMode !== 'expanded') { _setStripVib(win, null); return; }
    _setStripVib(win, null, true); _setStripVib(win, 'hud', true);
  };
  // The heavy z-order re-assert. CHECK-BEFORE-SET on isAlwaysOnTop() (a real
  // Electron getter): when macOS restored the level itself, this makes zero
  // native calls. skipTransformProcessType — WITHOUT it, every
  // setVisibleOnAllWorkspaces call executes an app-WIDE accessory demotion
  // (Browser::DockHide → TransformProcessType(UIElement)); the collection
  // behaviors that float the panel over fullscreen Spaces are applied either way.
  const _applyStripMacOverlay = () => {
    if (!isMac || win.isDestroyed()) return;
    if (!win.isAlwaysOnTop()) {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setAlwaysOnTop(true, 'screen-saver', 1);
      // setAlwaysOnTop resets NSWindow.collectionBehavior (drops canJoinAllSpaces)
      // — this second call exists to undo that reset. Never shadow-skip it.
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      console.log('[winmgr] deferred overlay re-assert: alwaysOnTop re-applied');
    }
    // No vibrancy leg: it recovers via the dirty-flag rebuild in the 2s guard —
    // the event paths that reach this heavy pass (always-on-top-changed, wake,
    // display changes) all arm _vibDirty themselves; the boot/did-finish-load
    // calls aren't detach events and must not arm it.
  };
  // Lighter re-assert for the 'show' event and mid-transition moments:
  // all-Spaces + vibrancy ONLY, NEVER setAlwaysOnTop — see
  // _forceMacOverlayVisible's comment for why.
  const _reassertStripSpace = () => {
    if (!isMac || win.isDestroyed()) return;
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // Vibrancy is expanded-only (see creation-options comment) — this was
    // firing unconditionally on every 'show' event, undoing the
    // collapsed-state gate elsewhere at random (every reposition briefly
    // turned the gray-glass block back on).
    if (state.pillViewMode !== 'expanded') { _setStripVib(win, null); return; }
    _setStripVib(win, 'hud');
  };
  // Deferred heavy pass: the window's z-order LEVEL still needs re-asserting
  // after a Space transition or an intentional main-window activation — but
  // only once the transition has finished, so setAlwaysOnTop no longer yanks.
  // If it fires while a transition/activation is still settling, it re-arms
  // ONCE (300ms) rather than running mid-flight; if that retry is still too
  // early, the next always-on-top-changed event schedules a fresh pass.
  // KEY-WINDOW GATE: the yank precondition is "setAlwaysOnTop on the KEY
  // window mid-transition" — and rapid consecutive swipes are event-silent
  // (the alwaysOnTop flag is already false, so no 'changed' event re-arms
  // _spaceTransitionUntil), so the timestamp checks alone can't protect a
  // swipe that overlaps the retry. While the strip is key it is frontmost
  // anyway (the level re-assert gains nothing), so never run the heavy pass
  // on a focused strip: defer to 'blur', when it can no longer be followed.
  const _scheduleDeferredStripOverlay = () => {
    if (state._stripOverlayRestoreTimer) return;
    let retried = false;
    const fire = () => {
      state._stripOverlayRestoreTimer = null;
      if (win.isFocused()) {
        win.once('blur', () => { if (!win.isDestroyed()) _scheduleDeferredStripOverlay(); });
        return;
      }
      if (_isMainActivationInFlight() || Date.now() < (state._spaceTransitionUntil || 0)) {
        if (!retried) {
          retried = true;
          state._stripOverlayRestoreTimer = setTimeout(fire, 300);
        }
        return;
      }
      if (isMac) _applyStripMacOverlay();
    };
    state._stripOverlayRestoreTimer = setTimeout(fire, 900);
  };
  win.once('closed', () => {
    if (state._stripOverlayRestoreTimer) { clearTimeout(state._stripOverlayRestoreTimer); state._stripOverlayRestoreTimer = null; }
  });

  // Creation-time z-order: ONE explicit, ungated triple. The window is CREATED
  // alwaysOnTop:true, but the constructor option only applies the default
  // 'floating' level (NSFloatingWindowLevel, NOT screen-saver) — and
  // isAlwaysOnTop() reads true from birth, so the check-before-set gates in
  // _applyStripMacOverlay/expandStrip would shadow-skip the screen-saver
  // upgrade forever. A one-shot creation transition stays ungated; after this
  // runs, isAlwaysOnTop()===true genuinely implies the screen-saver level
  // (every setter path applies it), making those gates semantically correct.
  // Runs BEFORE the always-on-top-changed handler is wired, so it can't
  // self-trigger.
  if (isMac) {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    // setAlwaysOnTop resets NSWindow.collectionBehavior (drops canJoinAllSpaces)
    // — this second call exists to undo that reset. Never shadow-skip it.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  } else win.setAlwaysOnTop(true, 'screen-saver', 1);

  // Re-assert always-on-top when the OS demotes it (macOS fullscreen/Space
  // transitions, or Windows silently dropping the topmost flag).
  win.on('always-on-top-changed', (_, isOnTop) => {
    if (isOnTop || win.isDestroyed()) return;
    if (isMac) {
      // NEVER setAlwaysOnTop synchronously here: this event fires mid-Space-
      // transition (a swipe away from the focused all-Spaces strip), and
      // setAlwaysOnTop resets NSWindow.collectionBehavior — the window
      // momentarily drops canJoinAllSpaces, gets pinned to a concrete home
      // Space, and macOS follows its key window there, snapping the user
      // back. Light re-assert now; the heavy pass runs deferred, once the
      // transition has settled (see _scheduleDeferredStripOverlay).
      state._spaceTransitionUntil = Date.now() + 1000;
      _vibDirty = true;
      _reassertStripSpace();
      _scheduleDeferredStripOverlay();
      return;
    }
    win.setAlwaysOnTop(true, 'screen-saver', 1);
  });

  if (isMac) {
    // Re-assert all-Spaces + vibrancy on show WITHOUT setAlwaysOnTop.
    // 'show' is rare post-merge (the floatingBtnEnabled hide/show toggle and
    // the pillHiddenWhenIdle collapse path) and hard-rebuilds the glass —
    // coming back from a hide cycle often lands with a dead effect view.
    // NO 'move' hook: all-Spaces is a persistent NSWindow property a move
    // doesn't clear — the old per-move re-assert fired setVisibleOnAllWorkspaces
    // ~60Hz during morphs and on every resnap, pure churn.
    win.on('show', () => { assertRegularPolicy('show'); _reassertStripSpace(); _vibDirty = true; _hardResetStripVibrancy(); });
    // A focusable panel demotes the app to accessory the moment it becomes
    // key (hides ordinary windows + drops the Dock icon) — re-assert
    // 'regular' on 'focus', with one deferred recheck to cover AppKit landing
    // the demotion asynchronously after the isVisible() read.
    win.on('focus', () => {
      assertRegularPolicy('focus');
      setTimeout(() => assertRegularPolicy('focus-recheck'), 250);
    });
    if (!state._stripVibrancyPowerHooked) {
      state._stripVibrancyPowerHooked = true;
      try {
        const { powerMonitor } = require('electron');
        powerMonitor.on('resume',        () => { _vibDirty = true; _hardResetStripVibrancy(); });
        powerMonitor.on('unlock-screen', () => { _vibDirty = true; _hardResetStripVibrancy(); });
      } catch {}
    }
    // 2s guard: while collapsed (the app's steady state) the shadow keeps this
    // at ZERO native calls; while expanded it rebuilds the glass ONLY when a
    // Space/display/wake event armed the dirty flag — the old unconditional
    // setVibrancy churn here every 2s, forever, was a prime suspect for the
    // idle display-metrics-changed storm.
    const _vibrancyGuard = setInterval(() => {
      if (win.isDestroyed()) { clearInterval(_vibrancyGuard); return; }
      if (!win.isVisible()) return;
      // Never touch glass mid-morph. collapseStrip sets pillViewMode to
      // 'collapsed' at the START of the 500ms shrink, but the window is still
      // panel-sized and glass is only dropped when the tween lands. A tick
      // inside that window would strip the vibrancy early, leaving the panel's
      // translucent fill with nothing behind it — washed out.
      if (state.stripMorphing) return;
      // Vibrancy is expanded-only — see the creation-options comment.
      if (state.pillViewMode !== 'expanded') { _setStripVib(win, null); return; }
      if (_vibDirty) {
        _vibDirty = false;
        // THE NATIVE PATH OWNS THIS WINDOW: every _setStripVib inside the hard
        // reset no-ops, so claiming "vibrancy rebuilt" is a log line describing
        // work that did not happen — the third time today a success-shaped
        // message turned out to be measuring nothing. The composition engine
        // re-asserts itself (native/qm-backdrop hooks the same screen events and
        // calls reassert), so there is genuinely nothing to do here.
        if (backdrop.isNativeShape(win)) {
          console.log('[winmgr] vibrancy dirty flag cleared — native path owns the glass, nothing rebuilt');
          return;
        }
        _hardResetStripVibrancy();
        console.log('[winmgr] vibrancy rebuilt (dirty after Space/display/wake event)');
      }
    }, 2000);
    win.once('closed', () => clearInterval(_vibrancyGuard));
  }

  // Re-assert overlay flags after content loads, and push the settings/
  // theme/context the renderer needs for its very first paint (its own
  // init() also pulls most of this — see strip-init.js — this push is what
  // additionally keeps it live-updated later via strip-settings-updated etc.).
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed()) return;
    if (isMac) { _applyStripMacOverlay(); _makeNonActivatingPanel(win); }
    _forceMacOverlayVisible();
    setTimeout(() => {
      if (win.isDestroyed()) return;
      const stripSettings = { ...STRIP_DEFAULTS, ...store.get("stripSettings", {}) };
      win.webContents.send("strip-settings-updated", stripSettings);
      win.webContents.send("strip-theme-changed", state.currentAppTheme);
      // The screen anchor drives the renderer's layout (which corner the pill
      // hugs inside its window, badge/toast direction, the panel layer's pin).
      win.webContents.send("pill-anchor", _pillAnchor());
      if (state.recentApps && state.recentApps.length) {
        const ctx = { apps: state.recentApps, currentFocusedExe: state.currentFocusedExe || null };
        win.webContents.send("pill-app-context", ctx);
        win.webContents.send("strip-app-context", ctx);
      }
      if (state.lastImportedConversationMeta && Array.isArray(state.lastConversation) && state.lastConversation.length) {
        win.webContents.send("conversation-loaded", {
          id: state.lastImportedConversationMeta.id,
          title: state.lastImportedConversationMeta.title || "",
          source: state.lastImportedConversationMeta.source || "",
          messageCount: Math.floor(state.lastConversation.length / 2),
          conversationHistory: state.lastConversation,
        });
      }
    }, 200);
  });

  // Apply native effects only after the surface is ready.
  //
  // TWO GATES, NOT ONE, and the split is the whole point. This block used to be
  // a single `if (process.platform === "win32")` wrapping BOTH the WCA/DWM glass
  // path and the composition-backdrop attach. That was correct when the backdrop
  // was Windows-only, and became the reason macOS silently never got it: the
  // addon built, loaded, reported engineAvailable:true — and `attach` was never
  // called, so isNativeShape stayed false, Mercury declined with "not on the
  // composition engine", and the strip fell back to the old window tween. From
  // the outside that is indistinguishable from the module failing to load.
  //
  //   · _applyWcaForViewMode / _killSystemBackdrop / _applyDwmRoundedCorners and
  //     the 3s WCA guard are Windows-ONLY. There is no accent policy, no Mica and
  //     no DWM rounding on macOS.
  //   · _attachBackdrop is PLATFORM-NEUTRAL. native/qm-backdrop resolves to
  //     Windows.UI.Composition on win32 and NSVisualEffectView + a CALayer mask
  //     on darwin, behind one identical contract.
  //
  // Acrylic is expanded-only on the WCA path, same reasoning as the macOS
  // vibrancy gate above — the collapsed pill is a mostly-empty window and WCA
  // acrylic paints its whole rect, not just the tiny capsule. The composition
  // backdrop has no such limit: it is CLIPPED to the capsule, which is what gives
  // the collapsed pill real glass for the first time.
  // ── the COMPOSITION glass for the current view mode — BOTH platforms ──────
  //
  // This lived inside _applyWcaForViewMode, i.e. inside the win32 gate, which is
  // where it did not belong: it is about the composition engine, not about WCA.
  // On macOS that made it the no-op stub, so after attach NOTHING ever clipped
  // the glass to the pill's capsule — the window kept the full-bleed 300x130
  // shape attach installs, which is the grey slab behind the collapsed pill.
  // "Sometimes", because a later rung report or morph settle would eventually
  // shape it.
  //
  // Returns true when the composition engine owns this window, so the WCA path
  // can use it as its own bail-out and there is ONE verdict, not two.
  const _applyNativeGlassForViewMode = () => {
    if (win.isDestroyed() || !backdrop.isNativeShape(win)) return false;
    // pillViewMode flips to 'collapsed' when the shrink STARTS, so a tick landing
    // inside the morph would shape a still-panel-sized window to the pill.
    if (state.stripMorphing) return true;
    try {
      // The collapsed pill gets acrylic too — SHAPED to the pill's own capsule
      // (see _collapsedGlassShape) rather than the mostly-empty 300x130 window,
      // so the glass IS the pill instead of a slab behind it.
      if (state.pillViewMode === 'expanded') backdrop.setMaterial(win, 'acrylic');
      else _applyCollapsedGlass(win);
    } catch {}
    return true;
  };

  const IS_WIN_GLASS = process.platform === "win32";
  // Hoisted to function scope with a NO-OP default, because the ready-to-show
  // handler below is now platform-neutral and still has to call it on Windows.
  // Left as a block-scoped const inside the gate it would be a ReferenceError off
  // win32 the moment the window is ready — and `node --check` does not catch
  // that, only runtime does.
  let _applyWcaForViewMode = () => {};
  if (IS_WIN_GLASS) {
    _applyWcaForViewMode = () => {
      // ONE GLASS ENGINE PER WINDOW. When the composition backdrop owns this
      // window, every WCA/DWM call below is not merely redundant, it is
      // actively wrong: the accent policy + system backdrop composite
      // UNDERNEATH our acrylic visual (see _applyWcaAccentPolicy's note about
      // Mica creeping back on style refreshes — _restoreExpandedChrome fires
      // three in a row on every expand), so the panel reads darker and muddier
      // and only looks right on the very first open.
      //
      // Gating HERE rather than at the interval below is deliberate: the
      // verdict is per-window and stable, but it CAN go false at runtime (the
      // tray kill switch detaches everything). When that happens the 3s guard
      // is what quietly puts WCA glass back on the strip instead of leaving it
      // bare — so the timer keeps running and the branch lives inside.
      // ONE copy of this, above, shared with macOS. A truthy return means the
      // composition engine owns the window and no WCA/DWM call below may run.
      if (_applyNativeGlassForViewMode()) return;
      // Same mid-morph guard as the mac vibrancy tick: pillViewMode flips to
      // 'collapsed' when the shrink STARTS, so a guard tick landing inside the
      // 500ms would clear acrylic off a still-panel-sized window.
      if (state.stripMorphing) return;
      const expanded = state.pillViewMode === 'expanded';
      if (expanded) _applyWcaAccentPolicy(win);
      else {
        _clearWcaAccentPolicy(win);
        // NO GLASS BEHIND THE COLLAPSED PILL ON THIS PATH — WCA acrylic paints
        // the whole window rect, which is exactly why it is cleared here. Say
        // so, or a renderer left holding body.qm-glass (the backdrop owned this
        // window until the tray kill switch detached it mid-session) keeps the
        // pill translucent over nothing and it disappears against a light
        // desktop. The idle affordance is 46x7; it cannot afford to be subtle.
        _clearGlassFlag(win);
      }
      // Corner preference follows the same gate: the expanded strip fills its
      // rect (round it), the collapsed pill does not (never round it).
      _applyDwmRoundedCorners(win, expanded);
    };
  }

  // ── Composition backdrop — BOTH platforms ────────────────────────────────
  // Deliberately OUTSIDE the win32 gate above. `backdrop` is the app's single
  // choke point and already resolves the right engine per platform; gating the
  // attach on win32 is what kept macOS on the old tween while every diagnostic
  // insisted the engine was available.
  {
    // ── Composition backdrop (migration step 2: ATTACH ONLY) ────────────────
    // Claim the window's non-topmost DirectComposition layer and paint acrylic
    // on it, BEHIND the web content. The Mercury clip animation owns the shape;
    // the backdrop visual fills the window via RelativeSizeAdjustment{1,1}, so
    // it simply tracks the morph.
    //
    // A failure here is not a failure of the window: `attach` never throws, and
    // `isNativeShape` stays false, so every gate above and below falls through
    // to the WCA path exactly as it did before this existed. The strip is never
    // left with no glass at all.
    const _attachBackdrop = () => {
      if (win.isDestroyed()) return false;
      const res = backdrop.attach(win, {
        material: 'acrylic',
        // Mica paints the WHOLE window rect underneath our layer — the "white
        // box" (pink on a red-accent desktop) the collapsed pill has been
        // fighting for months. Killed at attach AND re-asserted by the native
        // module on every shape refresh, because DWM re-evaluates it on every
        // window-style change.
        killSystemBackdrop: true,
        // We own the corners now; DWM's rounding would clip and outline the
        // WINDOW RECT on top of our shape.
        disableDwmRounding: true,
        // A freshly created RectangleClip is all-zero — left/top/right/bottom
        // all 0 — which clips the visual away entirely and looks exactly like
        // the addon failing to load. The module defaults to full bleed, but
        // pass the shape explicitly so that is a decision and not a default.
        // w/h are OMITTED on purpose: the native side then resolves them from
        // the LIVE client rect instead of from a size JS supplies, which is
        // what keeps it correct at 125/150% DPI (SPIKE FACT 9).
        shape: { x: 0, y: 0, radius: PANEL_RADIUS },
      });
      const native = backdrop.isNativeShape(win);
      // A fresh glass has no edge drawn on it yet; forget the last one set, so
      // the next rung or morph lays it down instead of skipping as unchanged.
      state._stripEdge = null;
      if (native) {
        // Explicit, even though attach already applied it: material is the one
        // property a later setShape/refresh does not re-assert, so saying it
        // once here means the acrylic state is written down rather than
        // inherited from an option default.
        backdrop.setMaterial(win, 'acrylic');
        // ENGINE-AGNOSTIC. This used to print only hwnd/osBuild/hostBackdropFallback
        // — all undefined on darwin, so JSON.stringify dropped every key and the
        // line read `strip window on the composition engine {}`. The fields that
        // matter most on macOS were computed by the native side and thrown away
        // here: contentViewIsVisualEffect (are we nested INSIDE Electron's own
        // unmasked effect view?), subviewIndex (are we really below the page?),
        // and maskOnContainer (did the mask land where the mode asked?).
        //
        // Whitelisted rather than dumped whole, and undefined keys are dropped, so
        // each platform prints its own diagnosis and neither prints noise.
        const _diag = {};
        for (const k of ['hwnd', 'osBuild', 'hostBackdropFallback',
                         'contentViewClass', 'contentViewIsVisualEffect',
                         'subviewIndex', 'subviewCount', 'hasMask', 'maskOnContainer',
                         'materialLive', 'reduceTransparency', 'geometry']) {
          if (res && res[k] !== undefined) _diag[k] = res[k];
        }
        console.log('[backdrop] strip window on the composition engine', JSON.stringify(_diag));
        // Shouted, not logged: nesting inside an existing NSVisualEffectView means
        // a full-rect material no mask of ours can clip, which reads as a second
        // layer of glass under the panel.
        if (res && res.contentViewIsVisualEffect) {
          console.warn('[backdrop] WARNING: contentView IS an NSVisualEffectView — our masked view is nested inside an UNMASKED full-rect material. Expect a doubled/unclipped glass look.');
        }
      } else if (res && res.reason && res.reason !== 'unsupported-platform') {
        // Never silent: "the backdrop did nothing" with no reason is the exact
        // failure mode this whole subsystem is built to avoid.
        console.log(`[backdrop] not attached to strip window (${res.reason}) — falling back to WCA glass`);
      }
      return native;
    };
    win.once("ready-to-show", () => {
      // Backdrop FIRST: whether it took the window decides whether any of the
      // WCA path below runs at all. This call is the one that must happen on
      // BOTH platforms.
      const _native = _attachBackdrop();
      // SHAPE THE GLASS NOW. attach installs a full-bleed shape; without this the
      // collapsed pill window keeps it and reads as a grey slab until something
      // else happens to re-shape it.
      _applyNativeGlassForViewMode();
      // Everything from here down is Windows-only — there is no accent policy,
      // no Mica and no DWM rounding to fight on macOS. The composition glass
      // still needs the same re-assert cadence the WCA guard gives Windows,
      // because macOS drops composition state on Space switches and wake too.
      if (!process.platform.startsWith('win')) {
        if (_native) {
          const _nativeGuard = setInterval(() => {
            if (win.isDestroyed()) { clearInterval(_nativeGuard); return; }
            if (win.isVisible()) { try { _applyNativeGlassForViewMode(); } catch {} }
          }, 3000);
          win.once('closed', () => clearInterval(_nativeGuard));
          win.on('show', () => { try { _applyNativeGlassForViewMode(); } catch {} });
        }
        return;
      }
      if (!_native) _killSystemBackdrop(win);   // before anything else can paint
      _applyWcaForViewMode();
      // WCA acrylic guard — DWM silently drops the accent policy on virtual
      // desktop switches (and lock/DPI/display events).
      const _wcaGuard = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(_wcaGuard); return; }
        if (win.isVisible()) { try { _applyWcaForViewMode(); } catch {} }
      }, 3000);
      win.once('closed', () => clearInterval(_wcaGuard));
      win.on('show', () => { try { _applyWcaForViewMode(); } catch {} });
      // NOTE: intentionally no WS_EX_NOACTIVATE — the expanded strip has a
      // text input that must be able to take keyboard focus.
    });
  }

  // Always fully opaque — the opacity setting only ever applied to mainWindow.
  win._targetOpacity = 1;
  win.setOpacity(1);
  win.once("ready-to-show", () => win.setOpacity(1));
  win.webContents.once("did-finish-load", () => {
    win.setOpacity(1);
    win.webContents.send("strip-opacity-mode", "solid");
  });

  win.loadFile(path.join(__dirname, '..', 'mini-strip.html'));
  _lockWindowOpen(win);

  // Track whether a resize drag is in progress — dragging the top/left edge
  // moves position and size simultaneously; clamping position mid-resize
  // fights the OS and shrinks the window.
  let _stripResizing = false;
  win.on('will-resize', () => { _stripResizing = true; state._stripResizing = true; });

  win.on('resize', () => {
    if (state.stripMorphing) return;
    // The shade is growing the window a frame at a time (ipc/notifyBud.js) and
    // will give every pixel back. Nothing here should run against a rect that
    // is mid-animation.
    if (state._budLifting) return;
    // A live scale drag is sixty of these a second, and every one of them
    // would write a line to stdout from the main thread while the compositor
    // is trying to present. The gesture's own commit does the reconciling.
    if (_scaleRelaxed === win) return;
    if (win.isDestroyed()) return;
    const [w, h] = win.getSize();
    console.log(`[strip-resize] ${w} × ${h}`);
    // RECONCILE THE GLASS SHAPE AGAINST THE WINDOW THAT ACTUALLY EXISTS.
    //
    // The capsule is normally applied from collapseStrip's settle callback, but
    // that callback is not guaranteed to run: a superseding morph drops the
    // pending step, and the callback itself early-returns if the view mode
    // flipped mid-flight. Either way the
    // window shrinks to pill size while the glass still holds the PANEL's
    // full-window shape — which paints a ~300x130 rounded acrylic slab where
    // the pill should be, until the 3s guard happens to tick.
    //
    // Every one of those paths ends in a resize, so reconciling here catches
    // all of them at the moment the window settles rather than up to 3s later.
    // Cheap and idempotent: _applyCollapsedGlass no-ops unless the backdrop
    // owns this window and it is genuinely collapsed and not mid-morph.
    if (state.pillViewMode !== 'expanded') {
      try { _applyCollapsedGlass(win); } catch {}
    }
  });

  // Clamp position / persist size+position — EXPANDED only. Collapsed moves
  // are the pill's own display-hop follow (startFloatingPillDisplayTracking),
  // not a user drag of the strip, and collapsed is fixed-size/non-resizable
  // so 'resized' can't fire there from user action anyway — the explicit
  // guard is for the display-hop 'moved' events specifically.
  win.on('moved', () => {
    if (_stripResizing) return;
    if (state.stripMorphing) return;
    if (state.pillViewMode !== 'expanded') return;
    if (win.isDestroyed()) return;
    // NEVER DURING A LIVE DRAG OR THE SNAP GLIDE. On macOS 'moved' is an
    // ALIAS of 'move' (Electron docs), so this handler ran on EVERY move
    // event for the whole drag: a synchronous store.set — a JSON write to
    // DISK — at ~60Hz on the main thread, plus a workArea clamp whose
    // setPosition fought the native app-region drag session at the screen
    // edges. Together: the "strip drag is jittery/wonky" field report, while
    // the pill (whose drag loop main owns outright) stayed smooth. The
    // clamp is unnecessary mid-drag (the drop glides onto an anchor's panel
    // rect, which is inside the work area by construction) and the position
    // is persisted ONCE at the drop (_stripDrop). This handler still covers
    // programmatic moves — display hops, restores — where it belongs.
    // `_budLifting` — the shade is growing the strip window upward to make room
    // for its band (ipc/notifyBud.js), and will give the space straight back.
    // Persisting that would walk the strip up the screen one notification at a
    // time, and each session would start higher than the last.
    if (_stripDragLive || state._stripSnapApplying || state._budLifting || state._dockFollowing) return;
    const bounds = win.getBounds();
    const display = screen.getDisplayNearestPoint({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
    const { x: wx, y: wy, width: ww, height: wh } = display.workArea;
    const newX = Math.max(wx, Math.min(bounds.x, wx + ww - bounds.width));
    const newY = Math.max(wy, Math.min(bounds.y, wy + wh - bounds.height));
    if (Math.abs(newX - bounds.x) > 2 || Math.abs(newY - bounds.y) > 2) win.setPosition(newX, newY);
    store.set('stripPosition', { x: bounds.x, y: bounds.y });
  });

  // ── DRAGGING THE OPEN STRIP RE-ANCHORS IT — with the same grid ─────────────
  //
  // The strip header is a native -webkit-app-region drag, so main only sees
  // 'move' events streaming while the user drags. Each burst shows the anchor
  // grid with the nearest slot lit (the SAME _anchorSpotsFor oracle as the pill
  // drag). The DROP is caught two ways: the global uiohook mouseup (instant —
  // this is what makes the landing feel connected to the release) with a 400ms
  // move-silence debounce as the fallback where the hook is unavailable. The
  // old debounce-only flow read as "it sits still, then snaps": a 350ms dead
  // wait, then a teleport. Now the release GLIDES the strip onto the anchor's
  // panel rect (~180ms ease-out, position-only — same feel as the pill snap).
  let _stripDragTimer = null;
  let _stripOvTick = 0;
  let _stripDragLive = false;
  let _stripDragDisplayId = null;
  let _stripGlide = null;
  let _stripHookArmed = false;   // did uiohook take the mouseup? governs the fallback's fuse
  const _stripDrop = () => {
    if (!_stripDragLive) return;
    _stripDragLive = false; state._stripDragLive = false;
    clearTimeout(_stripDragTimer);
    try { const { uIOhook } = require('uiohook-napi'); uIOhook.off('mouseup', _stripDrop); } catch {}
    _hideAnchorOverlay();
    try {
      if (win.isDestroyed() || state.pillViewMode !== 'expanded' || state.stripMorphing) { state.pillDragging = false; return; }
      const b2 = win.getBounds();
      const d2 = screen.getDisplayNearestPoint({ x: b2.x + b2.width / 2, y: b2.y + b2.height / 2 });
      // The spot, never the screen: the pill follows the mouse (as the pill's own drop).
      state.floatingPillLastDisplayId = d2.id;
      const best = _nearestAnchorTo(d2, b2);
      setPillAnchor(store, { h: best.h, v: best.v });
      const to = _panelBoundsFromPill(store);
      // GLIDE, not teleport: position-only steps (the strip is fixed-size).
      state._stripSnapApplying = true;
      clearInterval(_stripGlide);
      const steps = 11;                     // 11 × 16ms ≈ 180ms
      let i = 0;
      _stripGlide = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(_stripGlide); state._stripSnapApplying = false; state.pillDragging = false; return; }
        i++;
        const e = 1 - Math.pow(1 - i / steps, 3);
        try { win.setPosition(Math.round(b2.x + (to.x - b2.x) * e), Math.round(b2.y + (to.y - b2.y) * e)); } catch {}
        if (i >= steps) {
          clearInterval(_stripGlide);
          setTimeout(() => { state._stripSnapApplying = false; }, 80);
          state.pillDragging = false;
          // Persist ONCE, here — the per-move persist in 'moved' is skipped
          // for the whole drag (it was a 60Hz disk write on macOS, where
          // 'moved' aliases 'move').
          try { store.set('stripPosition', { x: to.x, y: to.y }); } catch {}
          console.log(`[winmgr] strip snapped to anchor ${best.h}-${best.v}`);
        }
      }, 16);
    } catch (e) {
      state.pillDragging = false;
      console.warn('[winmgr] strip snap failed:', e.message);
    }
  };
  win.on('move', () => {
    if (state.stripMorphing || state.pillViewMode !== 'expanded') return;
    if (state._stripSnapApplying || win.isDestroyed()) return;
    const b = win.getBounds();
    const display = screen.getDisplayNearestPoint({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    if (!_stripDragLive) {
      _stripDragLive = true; state._stripDragLive = true;
      _stripDragDisplayId = display.id;
      state.pillDragging = true;   // lets _showAnchorOverlay's deferred push run
      _showAnchorOverlay(display, b);
      // The release lands the instant the button comes up.
      _stripHookArmed = false;
      try { const { uIOhook } = require('uiohook-napi'); uIOhook.on('mouseup', _stripDrop); _stripHookArmed = true; } catch {}
    } else if (display.id !== _stripDragDisplayId) {
      // Monitor hop mid-drag: the grid follows the strip. Shown once at drag
      // start it stayed on the FIRST display — "when I move it to the other
      // monitor, I don't see the grid".
      _stripDragDisplayId = display.id;
      _showAnchorOverlay(display, b);
    }
    const { nearest } = _anchorSpotsFor(display, b);
    _hotAnchorOverlay(nearest);
    // The strip's drag had NO re-assert at all — the pill's drag loop at least
    // re-raised the grid periodically, and this path never did, so a grid that
    // slipped behind a fullscreen app here could never climb back. `move` fires
    // continuously during a native drag, so counting them gives the same
    // periodic raise without a second timer.
    if ((++_stripOvTick % 3) === 0) {
      const ov = state._anchorOverlayActive;
      if (ov && !ov.isDestroyed()) {
        try {
          if (process.platform === 'darwin') ov.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
          ov.moveTop();
        } catch {}
      }
    }
    clearTimeout(_stripDragTimer);
    // THE FALLBACK'S FUSE DEPENDS ON WHO CATCHES THE RELEASE. With the uiohook
    // mouseup armed, move-silence is only a safety net for a MISSED hook event
    // — but at 400ms it was a hair trigger: hold the strip still mid-drag for
    // 400ms (deciding where to put it) and the snap fired WHILE THE BUTTON WAS
    // STILL DOWN, gliding the strip out from under the live native drag
    // session — the OS then fights the glide, and the user drags it back: the
    // "wonky/jittery" strip drag. 1500ms of held stillness after a missed
    // mouseup is the rare case the net exists for. No hook → the debounce IS
    // the release detector, so it keeps the tight 400ms.
    _stripDragTimer = setTimeout(_stripDrop, _stripHookArmed ? 1500 : 400);
  });

  win.on('resized', () => {
    _stripResizing = false; state._stripResizing = false;
    if (state.stripMorphing) return;
    // THE SHADE MUST NOT BE PERSISTED, and this is the door the `move` guard
    // does not cover. Every frame of the band's swell is a resize, and this
    // handler both CLAMPS the position (a 56px-taller window has less room, so
    // it drags the strip up mid-animation, fighting notifyBud's setBounds) and
    // SAVES the result — which walks the strip up the screen one notification
    // at a time and starts each session higher than the last. The same reason
    // `move` checks it; the shade just also changes the size.
    if (state._budLifting) return;
    if (state.pillViewMode !== 'expanded') return;
    if (win.isDestroyed()) return;
    // THE STRIP IS FIXED-SIZE — no stripSize is ever persisted. A user drag can
    // no longer fire this (the window is not resizable); only a stray
    // programmatic resize reaches here, and its only job is to keep the window
    // on-screen and re-assert the glass. NEVER save the size.
    const bounds = win.getBounds();
    const display = screen.getDisplayNearestPoint({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
    const { x: wx, y: wy, width: ww, height: wh } = display.workArea;
    const newX = Math.max(wx, Math.min(bounds.x, wx + ww - bounds.width));
    const newY = Math.max(wy, Math.min(bounds.y, wy + wh - bounds.height));
    if (newX !== bounds.x || newY !== bounds.y) win.setPosition(newX, newY);
    store.set('stripPosition', { x: newX, y: newY });
    // No-op when the composition backdrop owns this window — the gate lives
    // inside _applyStripClipRegion so ipc/strip.js's resize path is covered by
    // the same decision.
    if (process.platform === 'win32') _applyStripClipRegion(win);
  });

  win.on('closed', () => {
    // Release the composition target FIRST. It holds COM objects bound to an
    // HWND that no longer exists; leaving them behind leaks on every
    // logout→login (which destroys and recreates this window) and hands the
    // next attach a stale entry. Idempotent, safe on a destroyed window, and a
    // no-op when nothing was ever attached.
    try { backdrop.detach(win); } catch {}
    state.miniStripWindow = null;
    state.stripUserHeight = null;
    state.pillViewMode = 'collapsed';
    // Reset with the window, or the get-glass boot pull answers a freshly
    // recreated window with the OLD window's state.
    state.stripGlass = false;
    clearInterval(state.floatingPillTrackInterval);
    state.floatingPillTrackInterval = null;
    if (state.pillHoverPollInterval) {
      clearInterval(state.pillHoverPollInterval);
      state.pillHoverPollInterval = null;
    }
    state._pillHoverRect = null;
    // The renderer died with the window; the next one boots `pillHovered`
    // false, so the mirror has to say false too — otherwise the first real
    // close after a recreate is deduped away as "already sent".
    state.pillHoverSent = false;
    stopStripCursorTracking();
  });

  startFloatingPillDisplayTracking();
  startStripCursorTracking();
}

// True teardown — only on logout or app quit now that the window is
// otherwise persistent (see createPillWindow). Replaces the old
// destroyFloatingBtnWindow(); the strip half doesn't get a separate destroy
// any more since there's no separate strip window left to destroy.
function destroyPillWindow() {
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
    // Detach BEFORE close, not only in the 'closed' handler: this is the
    // logout path, and it is the one that recreates the window immediately
    // afterwards on the next sign-in. Releasing the composition target while
    // the HWND is still alive is the clean ordering; the 'closed' handler stays
    // as the backstop for every other way this window can die.
    try { backdrop.detach(state.miniStripWindow); } catch {}
    state.miniStripWindow.close();
  }
}

// floatingBtnEnabled toggle: hide/show the COLLAPSED pill in place, without
// tearing the singleton down (it's persistent now — destroying it would also
// take the strip's availability down with it, a real behavior change from
// when this setting only ever touched a dedicated pill window). If the
// window is currently EXPANDED — the user is mid-conversation — don't yank
// it away; just remember to stay hidden the next time it collapses (checked
// in _settleMorph's close branch via state.pillHiddenWhenIdle).
function setPillVisible(visible, store) {
  state.pillHiddenWhenIdle = !visible;
  if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) {
    if (visible && store) createPillWindow(store);
    return;
  }
  if (state.pillViewMode !== 'collapsed') return; // deferred to the next collapse settle
  if (visible) state.miniStripWindow.show();
  else state.miniStripWindow.hide();
}

function notifyFloatingBtn(btnState) {
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
    state.miniStripWindow.webContents.send('floating-btn-state', { state: btnState });
  }
}

function createTray(store) {
  // Idempotent: createTray is called on startup (main.js) AND again on every
  // sign-in completion (ipc/auth.js), because a logout→login cycle re-runs
  // onboarding. Without this guard each call did `state.tray = new Tray(...)`,
  // ORPHANING the previous tray — its icon lingers in the system tray and the JS
  // reference is overwritten so it can never be .destroy()'d — so N auth cycles
  // stacked N tray icons (the "4 QuickMind icons in the tray" bug). Tear down any
  // existing tray first so repeat calls replace the icon instead of adding one.
  if (state.tray) {
    try { state.tray.destroy(); } catch {}
    state.tray = null;
  }
  const isWin = process.platform === 'win32';
  if (isWin) {
    // Hand Windows the multi-size .ico path directly so it picks the crisp,
    // DPI-correct embedded size — instead of us downscaling a 256px PNG to 22px
    // (which looked blurry and smeared the rounded corners).
    // A company's app (ADR 0037): ITS app icon, never QuickMind's tray icon.
    // Its build's .ico as it is (lib/brand.js appIco: every size drawn at its
    // size, the logo itself with no tile behind it, 2026-11-09), else an older
    // build's square picture shrunk to 32 (appImage), else nothing.
    const _brand = require('./brand');
    if (_brand.isEnterprise()) {
      const ico = _brand.appIco();
      const own = ico ? null : _brand.appImage(null);
      const img = own ? nativeImage.createFromPath(own) : null;
      state.tray = new Tray(ico || (img && !img.isEmpty() ? img.resize({ width: 32, height: 32, quality: 'best' }) : nativeImage.createEmpty()));
    } else {
      state.tray = new Tray(WIN_TRAY_ICON_PATH);
    }
  } else {
    // A company's app (ADR 0037): its logo in the menu bar, in colour (a
    // template image is a silhouette, and a logo is not one).
    const _companyLogo = require('./brand').logoFile();
    // No logo in a company's app: an empty slot, never QuickMind's glyph.
    const _quickmindGlyph = require('./brand').isEnterprise() ? null : path.join(__dirname, '..', 'icons', 'icon-black-transparent.png');
    const _src = _companyLogo || _quickmindGlyph;
    const icon = _src ? nativeImage.createFromPath(_src).resize({ width: _companyLogo ? 18 : 22, height: _companyLogo ? 18 : 22 }) : nativeImage.createEmpty();
    if (process.platform === "darwin" && !_companyLogo && _src) icon.setTemplateImage(true);
    state.tray = new Tray(icon);
  }

  // The menu: lib/trayMenu.js says what it holds, lib/trayController.js keeps
  // it current and does what each item says (Wispr Flow's menu, QuickMind's
  // items). A click opens it on macOS; on Windows a click opens QuickMind and
  // a right-click the menu.
  require('./trayController').attach(state.tray, store, {
    activateOverlay: () => activateOverlay(),
    expandStrip: () => expandStrip(store, { screenContext: "", mode: "command" }),
    // Troubleshooting toggle (Windows): the native acrylic "glass" uses Win32
    // FFI that crashed (ntdll 0xc0000005) on some Windows 11 24H2 machines.
    // Turning it off falls back to a plain dark window. Relaunches to apply.
    setGlass: (on) => {
      store.set("disableNativeGlass", !on);
      setGlassDisabled(!on);
      // ONE toggle has to turn off ALL native window effects — a user who hit
      // it because the app was crashing must not get half of them back. This
      // also DETACHES any live composition target before the relaunch below.
      try { backdrop.setDisabled(!on); } catch {}
      require('./relaunch').relaunchApp();
    },
    quit: () => {
      try { require('./crashLog').breadcrumb('tray Quit clicked → app.quit()'); } catch {}
      state.isQuitting = true;
      app.quit();
    },
  });
}


// Tray-click / "Show QuickMind" path. Routed through activateMainWindow so the
// tray arms _mainActivationUntil too — it previously didn't, so the Space
// switch a tray click triggers could still be yanked back by the strip's
// deferred heavy re-assert.
function activateOverlay() {
  if (!activateMainWindow()) return;
  state.mainWindow.webContents.send("overlay-activated", {});
}

function createOnboardingWindow(store) {
  if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
    state.onboardingWindow.show();
    state.onboardingWindow.focus();
    return;
  }
  const display = screen.getPrimaryDisplay();
  const { width: sw, height: sh } = display.workAreaSize;

  // The onboarding UI is a fixed 1320×920 design canvas (the frosted "app
  // window") that the renderer scales to fit. Size the OS window to that scaled
  // canvas — with a comfortable screen margin — so the canvas fills the window
  // edge-to-edge (no letterbox) and the native acrylic shows only behind the
  // rounded card, never as a blurred halo around it.
  const CANVAS_W = 1320;
  const CANVAS_H = 920;
  const MARGIN = 120;
  const scale = Math.min((sw - MARGIN) / CANVAS_W, (sh - MARGIN) / CANVAS_H, 1);
  let onboardingWidth = Math.max(640, Math.round(CANVAS_W * scale));
  let onboardingHeight = Math.max(440, Math.round(CANVAS_H * scale));
  onboardingWidth &= ~1;
  onboardingHeight &= ~1;

  const isMac = process.platform === 'darwin';
  // Scale factor used to render the 1320×920 canvas crisply via CSS zoom.
  const uiScale = Math.min(onboardingWidth / CANVAS_W, onboardingHeight / CANVAS_H);

  // LIQUID GLASS here too (macOS 26): the sign-in and onboarding screens are the
  // first window a new user sees, so they wear the same material as the app they
  // open into. The SAME decision as the main window (liquidGlass.decide: the
  // setting, Reduce transparency, the safety nets), made the same way: the
  // window is created transparent and without vibrancy, and the glass goes in
  // before the page loads. No store (an old caller) means the old material.
  const _lg = (isMac && store) ? liquidGlass.decide(store) : { use: false };
  let useLiquidGlass = !!_lg.use;

  state.onboardingWindow = new BrowserWindow({
    width: onboardingWidth,
    height: onboardingHeight,
    x: Math.round((sw - onboardingWidth) / 2),
    y: Math.round((sh - onboardingHeight) / 2),
    frame: false,
    // macOS: OPAQUE window + vibrancy + hiddenInset → macOS natively rounds the
    // whole window (no square vibrancy layer behind the card) exactly like the
    // dashboard/overlay. Windows: transparent + WCA acrylic + DWM rounded corners.
    // Liquid Glass: transparent, and NO vibrancy — with both, the vibrancy
    // wins and the glass reads as plain blur (same rule as the main window).
    transparent: !isMac || useLiquidGlass,
    backgroundColor: '#00000000',
    resizable: false,
    show: false, // show after content loads to avoid flash
    hasShadow: true, // mac native shadow; Windows shadow comes from DWM
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', ...(useLiquidGlass ? {} : { vibrancy: 'hud', visualEffectState: 'active' }) }
      // A company's app keeps its exe's own icon (the company's) on the
      // taskbar: QuickMind's .ico here would override it (ADR 0037).
      : { titleBarStyle: 'hidden', ...(require('./brand').isEnterprise() ? {} : { icon: WIN_ICON_PATH }) }),
    webPreferences: {
      preload: path.join(__dirname, "..", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // macOS: hide the native traffic-light buttons — the design uses its own
  // minimal top-right controls. The window still rounds natively (hiddenInset).
  if (isMac) { try { state.onboardingWindow.setWindowButtonVisibility(false); } catch {} }

  // The glass goes in before the page loads. FAILED TO ATTACH: the window is
  // transparent with nothing behind it, so fall back to the vibrancy in this
  // same launch and turn automatic off on this Mac, exactly as the main window
  // does (createOverlayWindow).
  if (useLiquidGlass && liquidGlass.apply(state.onboardingWindow) < 0) {
    useLiquidGlass = false;
    try { state.onboardingWindow.setVibrancy('hud'); } catch { /* window mid-teardown */ }
    liquidGlass.blockAuto(store, 'the glass failed to attach');
    console.warn('[liquid-glass] onboarding: failed to attach — using the standard material');
  }
  // For the crash breaker, as the main window records it: a new user's first
  // launch is all onboarding, and a crash there must count against the glass.
  if (isMac && store) { try { store.set('liquidGlassInUse', useLiquidGlass); } catch { /* store unwritable: the breaker just misses this launch */ } }
  if (isMac) console.log(`[liquid-glass] onboarding ${useLiquidGlass ? 'ON' : 'off'} (${_lg.mode || 'n/a'}: ${_lg.reason || 'no store'})`);

  // Windows: render the glass exactly like the dashboard/strip — WCA acrylic for
  // the blur + DWMWCP_ROUND for native rounded corners, then a non-client
  // recomposition kick (SWP_FRAMECHANGED) so DWM actually applies the rounding
  // on this borderless window (without it the corners stay square until a
  // resize/activation). DWM rounds at the Windows system radius (~8–10px), so
  // the CSS card radius is matched to that (.is-win .ob-window).
  const _applyOnboardingGlass = () => {
    if (process.platform !== 'win32' || _glassDisabled || !_winRgn) return;
    _applyWcaAccentPolicy(state.onboardingWindow);
    _applyDwmRoundedCorners(state.onboardingWindow);
    try {
      const hwnd = Number(state.onboardingWindow.getNativeWindowHandle().readBigInt64LE(0));
      // SWP_NOSIZE|NOMOVE|NOZORDER|NOACTIVATE|FRAMECHANGED = 0x37
      _winRgn.setWindowPos(hwnd, 0, 0, 0, 0, 0, 0x37);
    } catch {}
  };

  state.onboardingWindow.webContents.once("did-finish-load", async () => {
    if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
      // Render the fixed 1320×920 canvas crisply by zooming the whole page to
      // fit (real re-rasterization — NOT a CSS transform, which blurs text).
      state.onboardingWindow.webContents.setZoomFactor(uiScale);
      // The card takes the app's shade at the slider's position, over Liquid
      // Glass (with the glass's corner radius) and over the vibrancy alike
      // (liquidGlass.onboardingCardCss): at the default, 0, the bare glass.
      // Inserted BEFORE show, so the first frame is already the finished card.
      if (isMac) {
        // The same tint the app shows (an old default reads as today's, ipc/settings.js).
        let _t = backdrop.MAC_OVERLAY_ALPHA_USER_DEFAULT;
        if (store) { try { _t = require('../ipc/settings').glassTintFor(store); } catch { /* the default */ } }
        try { await state.onboardingWindow.webContents.insertCSS(liquidGlass.onboardingCardCss(_t, { liquid: useLiquidGlass })); } catch { /* the card keeps its own fill */ }
        if (!state.onboardingWindow || state.onboardingWindow.isDestroyed()) return;
      }
      _applyOnboardingGlass();
      state.onboardingWindow.show();
      state.onboardingWindow.focus();
      // Second pass after the first frame is presented (DWM applies acrylic lazily).
      setTimeout(_applyOnboardingGlass, 120);
      // Re-assert the vibrancy; never over Liquid Glass, where it would bury it.
      if (isMac && !useLiquidGlass) try { state.onboardingWindow.setVibrancy('hud'); } catch {}
    }
  });

  state.onboardingWindow.loadFile(path.join(__dirname, "..", "onboarding.html"));
  _lockWindowOpen(state.onboardingWindow);
}

function createOverlayWindow(store) {
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    state.mainWindow.show();
    state.mainWindow.focus();
    return;
  }
  const display = screen.getPrimaryDisplay();
  const { width: sw, height: sh } = display.workAreaSize;

  // Restore last saved bounds, or fall back to centered defaults.
  const saved = store.get("windowBounds");
  const { width: defaultW, height: defaultH } = defaultMainWindowSize(display.workArea);
  let winW, winH, winX, winY;
  if (saved && saved.width && saved.height) {
    // Clamp to current screen dimensions in case the monitor changed.
    winW = Math.min(Math.max(saved.width,  720), sw);
    winH = Math.min(Math.max(saved.height, 500), sh);
    // Ensure the window is at least partially on-screen.
    winX = Math.max(0, Math.min(saved.x, sw - 100));
    winY = Math.max(0, Math.min(saved.y, sh - 100));
    // ONCE: a window still at sign-up size (see defaultMainWindowSize) grows to
    // the default. A size chosen after this is kept, however small.
    if (!store.get('mainWindowGrown')) {
      const grown = grownMainWindowBounds({ x: winX, y: winY, width: winW, height: winH }, display.workArea);
      if (grown) {
        ({ x: winX, y: winY, width: winW, height: winH } = grown);
        store.set('windowBounds', grown);
      }
      store.set('mainWindowGrown', true);
    }
  } else {
    winW = defaultW;
    winH = defaultH;
    winX = Math.round((sw - winW) / 2);
    winY = Math.round((sh - winH) / 2);
  }

  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";
  // Windows 11 (build 22000+) supports Electron's native backgroundMaterial
  // (DWM acrylic). That lets the dashboard be a REAL window — no transparency —
  // so it participates in Snap (drag-to-top maximize, edge snapping, Win11 snap
  // layouts) while keeping the glass look. Transparent windows are excluded
  // from Snap/tiling by the OS, which is why the old window never felt native.
  // Windows 10 has no backgroundMaterial → keep the legacy transparent+WCA path.
  const isWin11 = isWin && (() => {
    try { return parseInt(require('os').release().split('.')[2] || '0', 10) >= 22000; }
    catch { return false; }
  })();
  const useNativeWindow = isMac || isWin11;
  // LIQUID GLASS (macOS 26; lib/liquidGlass.js). ON BY DEFAULT where it works:
  // the setting is automatic until the user picks, and decide() also says no
  // when a safety net has turned automatic off on this Mac. Read once, here:
  // the window must be CREATED transparent and without vibrancy for it, so
  // switching it is a restart. It only says yes when the native module has
  // actually loaded, since a transparent window with no glass behind it would
  // be invisible.
  const _lg = isMac ? liquidGlass.decide(store) : { use: false };
  let useLiquidGlass = !!_lg.use;
  state.mainWindowLiquidGlass = useLiquidGlass;
  // The strip follows the SAME decision, so the app and the strip are always
  // the same material (they must look identical).
  try { backdrop.setMacLiquidGlass(useLiquidGlass); } catch {}
  if (isMac) console.log(`[liquid-glass] ${useLiquidGlass ? 'ON' : 'off'} (${_lg.mode}: ${_lg.reason})`);

  // Recorded for the crash breaker: dirty sessions only count against Liquid
  // Glass when they ran with it (lib/liquidGlass.js noteLaunchOutcome).
  if (isMac) { try { store.set('liquidGlassInUse', useLiquidGlass); } catch {} }
  // Liquid Glass: created HIDDEN and shown at ready-to-show (below), so the
  // first frame on screen already has the page painted over the glass, not a
  // beat of bare glass and then the tint and content arriving on it.
  const _revealAtReady = isMac && useLiquidGlass;
  // Windows 11's glass (lib/winMainGlass.js), decided before the window exists
  // so the page can be tagged before its first paint, like Liquid Glass.
  const _winGlassMode = isWin11 ? require('./winMainGlass').winMainGlassMode() : null;
  state.mainWindow = new BrowserWindow({
    width:     winW,
    height:    winH,
    x:         winX,
    y:         winY,
    minWidth:  720,
    minHeight: 500,
    frame: false,
    // Native path (macOS / Win11): opaque OS-managed window — Snap, tiling and
    // native animations work. The glass comes from vibrancy / backgroundMaterial.
    // Legacy path (Win10): transparent + WCA acrylic, as before.
    transparent: !useNativeWindow || useLiquidGlass,
    backgroundColor: '#00000000',
    hasShadow: isWin11 ? true : (isWin ? false : true),
    thickFrame: isWin,  // restores native Windows minimize/maximize animations
    alwaysOnTop: store.get("alwaysOnTop"),
    skipTaskbar: false,
    resizable: true,
    minimizable: true,
    maximizable: true,
    // Win11 native-glass path: create HIDDEN, apply the WCA acrylic to the
    // live hwnd, THEN show — so the very first frame DWM presents already has
    // the glass and no recomposition/activation is needed (the launch-time
    // "solid until clicked" bug). Other platforms show immediately as before.
    show: !isWin11 && !_revealAtReady,
    // macOS: traffic lights inset into content area.
    // Windows: NO titleBarOverlay — it forces an opaque backing that kills acrylic.
    //          Custom HTML window controls are used instead.
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset",
          trafficLightPosition: { x: 13, y: 16 },
          // Liquid Glass and vibrancy are two material views in the same place;
          // with both, the vibrancy wins and the glass reads as plain blur.
          ...(useLiquidGlass ? {} : { vibrancy: 'hud', visualEffectState: 'active' }),
          // maximizable:false disables "zoom" (work-area fill) so the green
          // button exclusively triggers native macOS fullscreen — the window
          // enters its own Space and the dock + menu bar are properly hidden.
          maximizable: false,
        }
      : (require('./brand').isEnterprise() ? {} : { icon: WIN_ICON_PATH })),
    ...(isWin11 ? { backgroundMaterial: 'acrylic' } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The page tags <html> with qm-liquid-glass before its first paint
      // (platform-detect.js, via preload's electronAPI.liquidGlass), so the
      // lighter tint is there from frame one rather than swapping in after load.
      ...(useLiquidGlass ? { additionalArguments: ['--qm-liquid-glass'] } : {}),
      // The strip's engine: the page paints no ground of its own over it
      // (platform-detect.js tags <html> qm-win-glass; css/overlay/01-tokens.css).
      ...(_winGlassMode === 'composition' ? { additionalArguments: ['--qm-win-glass'] } : {}),
    },
  });

  const opacity = Math.min(1, Math.max(0.1, store.get("opacity", 1.0)));
  state.mainWindow.setOpacity(opacity);
  if (useLiquidGlass) {
    // A transparent window hides the traffic lights unless told otherwise.
    try { state.mainWindow.setWindowButtonVisibility(true); } catch {}
    // The glass goes in now, before the page loads, so the first frame the
    // window shows already has it. It needs only the native view, which
    // exists as soon as the BrowserWindow does. (apply also holds the focused
    // look across focus changes; see backdrop.pinGlassLook.)
    //
    // FAILED TO ATTACH: the window is transparent with nothing behind it, so
    // fall back to the old material in this same launch rather than show an
    // invisible window, and stop automatic mode on this Mac.
    if (liquidGlass.apply(state.mainWindow) < 0) {
      useLiquidGlass = false;
      state.mainWindowLiquidGlass = false;
      try { store.set('liquidGlassInUse', false); } catch {}
      try { state.mainWindow.setVibrancy('hud'); } catch {}
      try { backdrop.setMacLiquidGlass(false); } catch {}
      liquidGlass.blockAuto(store, 'the glass failed to attach');
      // The page was tagged before its first paint; untag it so it wears the
      // vibrancy's tint, not Liquid Glass's lighter one.
      state.mainWindow.webContents.once('dom-ready', () => {
        try { state.mainWindow.webContents.executeJavaScript("document.documentElement.classList.remove('qm-liquid-glass')"); } catch {}
      });
      console.warn('[liquid-glass] failed to attach — this launch uses the standard material');
    }
  }
  if (_revealAtReady) {
    const _mw = state.mainWindow;
    let _revealed = false;
    const _reveal = () => {
      if (_revealed) return;
      _revealed = true;
      try { if (!_mw.isDestroyed() && !_mw.isVisible()) _mw.show(); } catch {}
    };
    _mw.once('ready-to-show', _reveal);
    // Failsafe: a renderer that never reports ready must not leave the app
    // with no window.
    setTimeout(_reveal, 1500);
  }
  state.mainWindow.loadFile(path.join(__dirname, '..', 'overlay.html'));
  _lockWindowOpen(state.mainWindow);
  _wireUiScale(state.mainWindow, store);
  attachContextMenu(state.mainWindow, store, 'overlay');

  // Guards the launch wake-up resize cycle so its transient grown bounds are
  // not persisted by the saveBounds handler below.
  let _suppressBoundsSave = false;

  // Win11 native window: backgroundMaterial:'acrylic' keeps the page's backing
  // transparent without the transparent:true flag that breaks Snap. Under
  // Electron 33 the system backdrop itself was buggy (DWM dropped it across
  // maximize/restore and left the window black), so this block DISABLED it and
  // drew WCA acrylic (SetWindowCompositionAttribute, AccentState 4) instead.
  // Electron fixed the backdrop, and under Electron 43 that override is what
  // turned the window black. Electron's acrylic is now the default; the WCA
  // path stays behind QM_WIN_MAIN_GLASS=wca. See lib/winMainGlass.js.
  if (isWin11) {
    const DWMWA_SYSTEMBACKDROP_TYPE = 38;
    const DWMSBT_NONE = 1;

    // ── WHICH GLASS (lib/winMainGlass.js) ────────────────────────────────────
    // Electron's own acrylic by default. The WCA override below is what made
    // this window black under Electron 43 (black focused, grey unfocused, at
    // every tint), so it now runs only when asked for (QM_WIN_MAIN_GLASS=wca).
    // 'composition' puts the strip's engine behind the page; if that engine
    // will not attach, Electron's acrylic is left in place.
    let _mainGlass = _winGlassMode;
    if (_mainGlass === 'composition' && !_glassDisabled) {
      let attached = false;
      try {
        backdrop.attach(state.mainWindow, {
          material: 'acrylic',
          killSystemBackdrop: true,
          // Windows keeps the rounded corners and the shadow; the glass is
          // clipped to the same 8px corner (square when maximized, below).
          disableDwmRounding: false,
          shape: { x: 0, y: 0, radius: WIN11_MAIN_RADIUS },
        });
        attached = backdrop.isNativeShape(state.mainWindow);
        if (attached) backdrop.setMaterial(state.mainWindow, 'acrylic');
      } catch (e) { console.warn('[acrylic] composition attach failed:', e.message); }
      if (attached) {
        const _shapeForState = () => {
          try {
            if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
            backdrop.setShape(state.mainWindow, { x: 0, y: 0, radius: state.mainWindow.isMaximized() ? 0 : WIN11_MAIN_RADIUS });
          } catch { /* the next resize re-applies it */ }
        };
        state.mainWindow.on('maximize', _shapeForState);
        state.mainWindow.on('unmaximize', _shapeForState);
      } else {
        _mainGlass = 'system';
      }
    } else if (_mainGlass === 'composition') {
      _mainGlass = 'system';
    }
    // Fell back: the page was tagged before its first paint; untag it so it
    // keeps its own ground over Electron's acrylic.
    if (_winGlassMode === 'composition' && _mainGlass !== 'composition') {
      try { state.mainWindow.webContents.executeJavaScript("document.documentElement.classList.remove('qm-win-glass')"); } catch { /* the reload re-tags from the mode */ }
    }
    state.mainWindowGlassMode = _mainGlass;
    console.log(`[acrylic] main window glass: ${_mainGlass}`);

    const _applyGlass = (label = '') => {
      // Only the old override draws here; Electron's acrylic and the
      // composition engine own the glass themselves.
      if (_mainGlass !== 'wca') return;
      try {
        if (_glassDisabled) return;
        if (!_winRgn || !state.mainWindow || state.mainWindow.isDestroyed()) return;
        const hwnd = Number(state.mainWindow.getNativeWindowHandle().readBigInt64LE(0));
        // Kill the unreliable system backdrop (it dies after maximize anyway —
        // removing it guarantees one consistent look at every stage)...
        const rDwm = _winRgn.dwmSetAttr(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, [DWMSBT_NONE], 4);
        // ...and render glass with WCA acrylic, which is state-change-proof.
        const ap = { AccentState: 4, AccentFlags: 0, GradientColor: wcaTint(), AnimationId: 0 };
        const rWca = _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
        // WCA acrylic squares off Win11's default rounded corners — re-assert
        // DWMWCP_ROUND so the overlay stays rounded (mirrors the strip). DWM drops
        // this across maximize/restore, so it's re-applied with the glass.
        _applyDwmRoundedCorners(state.mainWindow);
        // Force non-client recomposition so the accent change paints immediately.
        // SWP_NOSIZE|SWP_NOMOVE|SWP_NOZORDER|SWP_NOACTIVATE|SWP_FRAMECHANGED = 0x37
        const rSwp = _winRgn.setWindowPos(hwnd, 0, 0, 0, 0, 0, 0x37);
        if (label) console.log(`[acrylic] apply(${label}) dwm=${rDwm}(0=ok) wca=${rWca}(1=ok) swp=${rSwp}(1=ok)`);
      } catch (e) { console.error('[acrylic] WCA glass apply failed:', e.message); }
    };
    const _reapplyGlass = () => {
      setTimeout(_applyGlass, 60);
      setTimeout(_applyGlass, 350); // second pass for DWM's lazy recomposition
    };
    // For a maximize / restore / un-minimize: NOTHING until the OS animation is
    // over. `_applyGlass` ends in SWP_FRAMECHANGED, and a frame change while
    // DWM is animating is what cut the animation short (see the wake cycle
    // below: interrupting it "made the user's first real maximize snap
    // instantly"). The 60ms pass `_reapplyGlass` makes landed squarely inside
    // the ~250ms maximize, and read as a hitch. So: once just after the
    // animation, once more for DWM's lazy recomposition.
    const MAX_ANIM_MS = 300;
    const _reapplyGlassAfterAnim = () => {
      setTimeout(_applyGlass, MAX_ANIM_MS + 20);
      setTimeout(_applyGlass, MAX_ANIM_MS + 400);
    };

    // DWM suspends acrylic rendering DURING the maximize/restore animation —
    // for ~300ms the window shows raw transparency over whatever is behind it.
    // Mask it: snap to an opaque surface matching the tinted-glass colour for
    // the transition, then fade back to glass once the blur is rendering again.
    let _shieldToken = 0;
    const _setBg = (bg, fade) => {
      try {
        const wc = state.mainWindow.webContents;
        return wc.executeJavaScript(`
          (() => {
            const el = document.documentElement;
            el.style.transition = ${fade ? "'background 240ms cubic-bezier(0.4, 0, 0.2, 1)'" : "'none'"};
            el.style.background = '${bg}';
          })();`, true);
      } catch { return Promise.resolve(); }
    };
    // The glass returns as soon as it is rendering again: just after the
    // first post-animation re-apply (MAX_ANIM_MS + 20) has painted, on a
    // symmetric 240ms curve. It used to hold the solid until 550ms and then
    // snap back over 160ms, a visible second step well after the window had
    // stopped moving.
    const SHIELD_HOLD_MS = MAX_ANIM_MS + 80;
    const _shieldTransition = () => {
      const token = ++_shieldToken;
      _setBg('rgb(17, 17, 22)', false);
      setTimeout(() => {
        if (token !== _shieldToken) return; // a newer transition took over
        _setBg('transparent', true);
      }, SHIELD_HOLD_MS);
    };
    // Snap to opaque NOW with no scheduled fade — used right before a minimize so
    // the shrink-to-taskbar animation (acrylic suspended) plays over solid, not
    // raw transparency. The restore handler fades glass back afterward. Resolves
    // only AFTER the solid has actually PAINTED (double rAF) — Windows captures
    // the window bitmap for the collapse animation a frame after minimize() is
    // called, so the caller must not minimize until the opaque pixel is on screen.
    state._shieldMainWindowSolid = () => {
      _shieldToken++;
      try {
        return state.mainWindow.webContents.executeJavaScript(`
          new Promise((resolve) => {
            const el = document.documentElement;
            el.style.transition = 'none';
            el.style.background = 'rgb(17, 17, 22)';
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          });`, true).catch(() => {});
      } catch { return Promise.resolve(); }
    };
    const _onStateChange = () => { _shieldTransition(); _reapplyGlassAfterAnim(); };

    // ── First-launch sequence ───────────────────────────────────────────────
    // The window is created HIDDEN (show:false above). Apply the glass to the
    // live hwnd NOW — before DWM ever presents a frame — then show. The first
    // visible frame already has the acrylic, so no recomposition or user click
    // is needed. After showing, run one programmatic activation cycle
    // (blur→focus, the exact thing a user click does) as a final guarantee —
    // observed behavior: activation reliably wakes the accent when nothing
    // else does.
    _applyGlass('pre-show');
    state.mainWindow.once('ready-to-show', () => {
      _applyGlass('ready-to-show');
      const targetOpacity = Math.min(1, Math.max(0.1, store.get("opacity", 1.0)));
      // Electron's acrylic and the composition engine are on from the first
      // frame: there is no accent to wake, so no hidden maximize/restore cycle.
      if (_mainGlass !== 'wca') {
        try {
          if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
          state.mainWindow.setOpacity(targetOpacity);
          state.mainWindow.show();
        } catch { /* the 3s failsafe below shows it */ }
        return;
      }
      // Show the window INVISIBLE (opacity 0). It must be composed for the
      // accent to wake, but the user must not see the maximize wake cycle. The
      // window is revealed (opacity → target) only AFTER the cycle finishes,
      // already back at its normal size — so the user sees it appear ONCE,
      // settled, never the maximize/restore jank.
      state.mainWindow.setOpacity(0);
      try { state.mainWindow.show(); } catch {}
      _reapplyGlass();                       // t+60ms, t+350ms

      let _revealed = false;
      const _reveal = () => {
        if (_revealed) return;
        _revealed = true;
        try {
          if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
          _applyGlass('reveal');
          state.mainWindow.setOpacity(targetOpacity);
        } catch {}
      };

      // Wake the WCA acrylic with the maximize→restore cycle — the ONLY trigger
      // that works (tested: glass passes, minimize cycle, resize, RedrawWindow,
      // hide→show all leave it black). Let each leg complete (~320ms) so DWM's
      // transition isn't interrupted mid-flight — interrupting it corrupted the
      // animation state and made the user's first real maximize snap instantly.
      // The whole cycle runs while the window is invisible (opacity 0), then
      // _reveal() brings it up at its normal size.
      setTimeout(() => {
        try {
          if (!state.mainWindow || state.mainWindow.isDestroyed() || !state.mainWindow.isVisible() || state.mainWindow.isMaximized()) { _reveal(); return; }
          state.mainWindow.maximize();
          setTimeout(() => {
            try {
              if (!state.mainWindow || state.mainWindow.isDestroyed()) { _reveal(); return; }
              state.mainWindow.unmaximize();
              setTimeout(_reveal, 320); // let the restore transition fully complete, then show
            } catch { _reveal(); }
          }, 320);                         // let the maximize transition fully complete
        } catch (e) {
          console.error('[acrylic] invisible max-cycle failed:', e.message);
          _reveal();
        }
      }, 60);
      // Failsafe: whatever happens, never leave the window invisible.
      setTimeout(() => {
        try {
          if (state.mainWindow && !state.mainWindow.isDestroyed() && state.mainWindow.getOpacity() < 0.1) {
            _reveal();
          }
        } catch {}
      }, 1400);
      setTimeout(() => _applyGlass('t+1600'), 1600);
      setTimeout(() => _applyGlass('t+3000'), 3000);
    });
    // Failsafe: if ready-to-show never fires (renderer hiccup), show anyway.
    setTimeout(() => {
      try {
        if (state.mainWindow && !state.mainWindow.isDestroyed() && !state.mainWindow.isVisible()) {
          _applyGlass('failsafe-show');
          state.mainWindow.show();
        }
      } catch {}
    }, 3000);
    // ── THE OVERLAY'S CONSOLE REACHES THE TERMINAL ──────────────────────────
    // The strip window has had this since a renderer SyntaxError swallowed every
    // pill notification for a whole session and left no trace anywhere. The MAIN
    // window never got the same treatment, so an exception in the overlay — the
    // window that owns Meetings, Chats, Notes, Settings and the meeting
    // MediaRecorders — reached nobody without opening DevTools.
    //
    // That is how "I click Record Meeting and nothing happens" arrived with a
    // main-process log that contained no `meeting:start` line and no error
    // either: the click died in this renderer, and this renderer had no voice.
    // `[meetings]` is passed at log level too, because the interesting half of
    // that path is deliberate, non-error reporting about which guard fired.
    state.mainWindow.webContents.on('console-message', ({ level, message, lineNumber: line, sourceId }) => {
      const m = typeof message === 'string' ? message : String(message == null ? '' : message);
      if (level === 'warning' || level === 'error') {
        const file = sourceId ? String(sourceId).split('/').pop() : '';
        const where = file ? ` (${file}:${line})` : '';
        console.log(`[overlay:${level === 'error' ? 'error' : 'warn'}]`, m + where);
        return;
      }
      if (m.includes('[meetings]')) console.log('[overlay]', m);
    });
    state.mainWindow.webContents.on('did-finish-load', _reapplyGlass);
    state.mainWindow.on('show', _reapplyGlass);
    state.mainWindow.on('focus', () => _applyGlass());
    // NO GLASS SWITCHING BY SIZE. `_macGlassForSize` lived here across six
    // builds — driven by `maximize`, then `enter-full-screen`, then bounds —
    // and `[winmgr] main glass` never appeared in a single field log. The
    // colour cast it chased is transmission, fixed as one number in
    // css/overlay/01-tokens.css; a window that changes material as it resizes
    // was solving the wrong problem and shipping an inconsistency of its own.
    state.mainWindow.on('maximize',   _onStateChange);
    state.mainWindow.on('unmaximize', _onStateChange);
    state.mainWindow.on('restore',    _onStateChange);
    // THE FILLED-SCREEN CLASS DOES NOT LIVE HERE. It did, for two builds, and
    // like `_macGlassForSize` before it, it never ran on the platform it was
    // written for: this whole block is `if (isWin11)`. See `_updateFilledClass`
    // below, outside the platform branches, with a log line that proves it.
    // (The console-message / did-finish-load / show / focus registrations that
    // sat here were byte-for-byte duplicates of the ones ~50 lines up, so every
    // glass re-apply ran twice on Win11.)
    // Solid (no fade) when minimized so it stays opaque while hidden; the
    // 'restore' handler above fades glass back when it comes up again.
    state.mainWindow.on('minimize',   () => state._shieldMainWindowSolid && state._shieldMainWindowSolid());
    // Back from the tray (hideMainToTray painted it solid before the hide):
    // solid while Windows brings it in, then the glass, as after a restore.
    // Without this it came back opaque, nothing having lifted the solid.
    state.mainWindow.on('show', () => {
      if (!state._mainShieldedForHide) return;
      state._mainShieldedForHide = false;
      _onStateChange();
    });
    state.mainWindow.once('closed',   () => { state._shieldMainWindowSolid = null; });
  }

  // Windows 10 legacy path: WCA acrylic on the transparent window (native
  // backgroundMaterial doesn't exist there). Same WCA_GLASS_TINT as the strip.
  if (isWin && !isWin11) {
    state.mainWindow.once("ready-to-show", () => {
      if (_winRgn && !_glassDisabled && state.mainWindow && !state.mainWindow.isDestroyed()) {
        try {
          const hwnd = Number(state.mainWindow.getNativeWindowHandle().readBigInt64LE(0));
          const ap = { AccentState: 4, AccentFlags: 0, GradientColor: wcaTint(), AnimationId: 0 };
          _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
        } catch (e) { console.error('[wca-overlay]', e.message); }
      }
      _applyDwmRoundedCorners(state.mainWindow);
    });
  }

  // Persist window bounds whenever the user moves or resizes.
  // _suppressBoundsSave guards the launch wake-up resize cycle (grow→shrink)
  // so the transient grown size is never persisted.
  const saveBounds = () => {
    if (_suppressBoundsSave) return;
    if (!state.mainWindow || state.mainWindow.isDestroyed() || state.mainWindow.isMaximized() || state.mainWindow.isMinimized()) return;
    // …and NOT while fullscreen. The green button fires `resized` with the
    // whole display as the frame, so quitting from fullscreen used to persist
    // that as the windowed size and the next launch opened screen-sized. It
    // was merely ugly before; now `_updateFilledClass` would also put the
    // fullscreen class on that restored — and genuinely windowed — window.
    try { if (state.mainWindow.isFullScreen()) return; } catch {}
    store.set("windowBounds", state.mainWindow.getBounds());
  };
  state.mainWindow.on("resized", saveBounds);
  state.mainWindow.on("moved",   saveBounds);

  // ── FILLED-SCREEN CLASS — EVERY PLATFORM, OUTSIDE EVERY BRANCH ────────────
  // `html.qm-fullscreen` is what css/overlay squares the .app's corners on and
  // raises the tint's opacity on. It is toggled HERE, at function scope, on
  // purpose: the previous two builds registered it inside `if (isWin11)`, the
  // same block where `_macGlassForSize` had already spent six builds never
  // running on macOS, and both shipped as "literally no change". The log line
  // is the receipt — if `[winmgr] filled` is not in the field log, this did
  // not run, and no amount of CSS tuning will help.
  //
  // What "filled" is, measured from the recording (macOS 26, green button):
  //   · TRUE fullscreen — `maximizable:false` makes the green button enter a
  //     Space of its own (menu bar and Dock gone), so `isFullScreen()` and
  //     enter/leave-full-screen ARE live here. Tiling was a wrong guess.
  //   · Electron already squares the NSVisualEffectView's own mask in
  //     fullscreen (UpdateVibrancyRadii(true) at will-enter), so the rounded
  //     inset with vibrancy-only corners in the video was the .app's CSS
  //     radius alone — this class is the whole fix for the corners.
  //   · Size is still checked as a fallback so a maximize/zoom/tile that fills
  //     the display without the fullscreen style gets the same treatment.
  // Bounds only — no style-mask query. This is what the transition detector
  // below keys on, because during the exit animation the frame is already the
  // windowed one while the fullscreen style bit may not have cleared yet; a
  // detector that consulted isFullScreen() would see "still fullscreen" at the
  // one moment that matters and never arm.
  const _boundsFillKind = () => {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) return null;
    try {
      const wb = w.getBounds();
      const d = screen.getDisplayMatching(wb);
      const near = (r) => wb.width >= r.width - 6 && wb.height >= r.height - 6;
      // A window can only match the display's FULL bounds (menu-bar row and
      // all) by being fullscreen — a drag cannot put it there.
      if (near(d.bounds)) return 'fullscreen';
      if (near(d.workArea)) return 'maximized';
    } catch {}
    return null;
  };
  // Style OR bounds — for the class, either signal means "fills the screen".
  const _fillKind = () => {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) return null;
    try {
      if (w.isFullScreen()) return 'fullscreen';
      if (w.isMaximized()) return 'maximized';
    } catch {}
    return _boundsFillKind();
  };
  let _lastFilled = null;
  let _lastFsKind = null;
  const _updateFilledClass = (why) => {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) return;
    const kind = _fillKind();
    const filled = kind !== null;
    if (filled !== _lastFilled) {
      _lastFilled = filled;
      console.log(`[winmgr] filled=${filled} (${kind || 'windowed'}, ${why})`);
      w.webContents.executeJavaScript(
        `try{document.documentElement.classList.toggle('qm-fullscreen', ${filled ? 'true' : 'false'});}catch(e){}`, true
      ).catch(() => {});
    }
    return kind;
  };
  state.mainWindow.on('resize',            () => _updateFilledClass('resize'));
  state.mainWindow.on('maximize',          () => _updateFilledClass('maximize'));
  state.mainWindow.on('unmaximize',        () => _updateFilledClass('unmaximize'));
  state.mainWindow.on('enter-full-screen', () => _updateFilledClass('enter-full-screen'));
  state.mainWindow.on('leave-full-screen', () => _updateFilledClass('leave-full-screen'));
  // Re-assert on load — a reload while filled would otherwise drop the class.
  state.mainWindow.webContents.on('did-finish-load', () => { _lastFilled = null; _updateFilledClass('load'); });

  // ── THE MAIN WINDOW'S MATERIAL, REBUILT ───────────────────────────────────
  // One place for "put the glass back", whichever glass this window has:
  // Liquid Glass when that trial is on (re-applied, square in fullscreen,
  // rounded otherwise), else the vibrancy torn down and re-added, which is the
  // cure for macOS detaching the effect view. Calling setVibrancy on a Liquid
  // Glass window would put the old material back over the new one.
  const _rebuildMainGlass = (w) => {
    if (!w || w.isDestroyed()) return;
    if (state.mainWindowLiquidGlass) {
      liquidGlass.apply(w, { radius: _fillKind() ? 0 : liquidGlass.LIQUID_GLASS_RADIUS });
      return;
    }
    try { w.setVibrancy(null); w.setVibrancy('hud'); } catch {}
  };

  // ── macOS FULLSCREEN TRANSITION SHIELD ────────────────────────────────────
  // The recording shows the window LIGHT GREY for the entire exit animation and
  // ~100ms past it — VS Code's dark editor sat right behind, so that grey is
  // not the desktop leaking; it is the behind-window vibrancy with no backdrop
  // to sample while the Space is mid-switch, showing through the 14% the tint
  // transmits. The enter has the same crossfade ghost. Same class of problem
  // Win11 solves with `_shieldTransition` (DWM suspends acrylic during its
  // animation): paint the <html> ground SOLID in the tint's colour for the
  // duration, then fade it back to transparent once the glass is live again.
  // Under a solid ground the .app's tint composites to exactly rgb(18,18,18)
  // at any alpha, so the swap is invisible except for the frost returning.
  //
  // TIMING is the whole trick. `enter-full-screen`/`leave-full-screen` are
  // emitted from windowDID{Enter,Exit}FullScreen — the END of the animation —
  // and Electron exposes no will-* events. But AppKit sets the window's FINAL
  // frame at the START of the transition and animates a scaled copy (the video
  // shows the windowed layout, scaled up, crossfading with the fullscreen
  // snapshot), so `resize` fires once, up front, with the destination bounds.
  // A resize that flips the window between "fills the screen" and "does not"
  // is therefore the start signal; the did-event plus a settle is the end.
  //
  // FILLED, not literally display-sized. A notched MacBook's fullscreen frame
  // can stop below the camera housing, which reads as workArea rather than
  // display bounds — keying strictly on 'fullscreen' would leave the shield
  // dead on exactly those machines. The cost of the looser test is that a
  // hand-drag to work-area size looks the same, so it is paired with a jump
  // guard: a fullscreen transition moves both axes at once by a lot, a drag
  // moves an edge a few pixels per frame.
  let _fsShieldUp = false;
  // A vibrancy rebuild asked for mid-transition is DEFERRED, not dropped —
  // see `_hardResetVibrancy`, which is the case this flag exists for.
  let _vibrancyResetPending = false;
  if (isMac) {
    let _shieldTok = 0;
    const _setGround = (bg, fadeMs) => {
      const w = state.mainWindow;
      if (!w || w.isDestroyed()) return;
      try {
        w.webContents.executeJavaScript(
          `(() => { const el = document.documentElement;
             el.style.transition = ${fadeMs ? `'background ${fadeMs}ms ease'` : "'none'"};
             el.style.background = '${bg}'; })();`, true
        ).catch(() => {});
      } catch {}
    };
    const _shieldOn = (why) => {
      const tok = ++_shieldTok;
      _fsShieldUp = true;
      console.log(`[winmgr] fullscreen shield ON (${why})`);
      _setGround('rgb(18,18,18)', 0);
      // Failsafe — never leave the ground solid if the did-event never comes.
      setTimeout(() => { if (tok === _shieldTok) _shieldOff('failsafe'); }, 1800);
    };
    const _shieldOff = (why) => {
      if (!_fsShieldUp) return;
      const tok = ++_shieldTok;
      // Let the Space transition finish drawing (the grey tail after the
      // animation in the recording) before the glass fades back in.
      setTimeout(() => {
        if (tok !== _shieldTok) return;
        _fsShieldUp = false;
        console.log(`[winmgr] fullscreen shield off (${why})`);
        // A rebuild that came in mid-transition happens NOW, while the ground
        // is still solid — the one moment a new, backdrop-less effect view is
        // invisible. Then the ground fades and the glass is already live.
        if (_vibrancyResetPending) {
          _vibrancyResetPending = false;
          const w = state.mainWindow;
          if (w && !w.isDestroyed()) {
            console.log('[winmgr] deferred vibrancy rebuild');
            _rebuildMainGlass(w);
          }
        } else if (state.mainWindowLiquidGlass) {
          // Liquid Glass's corner radius is fixed when the view is added, so a
          // fullscreen entry or exit re-adds it, square or rounded to match,
          // while the ground is still solid and the swap cannot be seen.
          _rebuildMainGlass(state.mainWindow);
        }
        _setGround('transparent', 220);
      }, 200);
    };
    let _lastBounds = (() => { try { return state.mainWindow.getBounds(); } catch { return null; } })();
    _lastFsKind = _boundsFillKind();
    state.mainWindow.on('resize', () => {
      const kind = _boundsFillKind();
      const wasFilled = _lastFsKind !== null;
      const isFilled  = kind !== null;
      _lastFsKind = kind;
      let bounds = null;
      try { bounds = state.mainWindow.getBounds(); } catch {}
      const prev = _lastBounds;
      _lastBounds = bounds;
      if (wasFilled === isFilled) return;
      // THE JUMP GUARD. AppKit hands us the destination frame in one step, so
      // both axes move together and by a lot. A hand-drag crosses the same
      // threshold one edge at a time, a few pixels per frame — and shielding
      // that would flatten the glass for the failsafe's full 1.8s over a
      // resize that has no transition to hide.
      if (prev && bounds) {
        const jumped = Math.abs(bounds.width - prev.width) > 64
                    && Math.abs(bounds.height - prev.height) > 64;
        if (!jumped) return;
      }
      _shieldOn(isFilled ? 'entering' : 'exiting');
    });
    state.mainWindow.on('enter-full-screen', () => { _lastFsKind = _boundsFillKind() || 'fullscreen'; _shieldOff('entered'); });
    state.mainWindow.on('leave-full-screen', () => { _lastFsKind = _boundsFillKind(); _shieldOff('left'); });
  }

  // macOS: re-assert dock presence when the overlay is minimized.
  // When a transparent window is minimized, macOS may demote the app's
  // activation policy to Accessory (removing the dock icon) because no
  // regular NSWindow is visually on-screen. ensureDockIcon() fixes this
  // (activation-free — never dock.show()).
  if (isMac) {
    state.mainWindow.on('minimize', () => {
      ensureDockIcon(); // activation-free dock restore (see helper)
    });

    // macOS silently detaches the NSVisualEffectView on Space/display
    // transitions, sleep/wake, and GPU resets — the overlay's glass turns into
    // a SOLID slab until relaunch. Cure: hard null→hud toggle (rebuilds the
    // effect view) on the events most likely to have killed it: restore,
    // re-show, wake, unlock. (No soft re-assert loop any more — re-applying
    // the same value every 5s never cured a detached view and was co-suspect
    // for the idle display-metrics-changed churn.)
    //
    // NOT during a fullscreen transition. Electron emits `show` from
    // windowDidChangeOcclusionState, and the occlusion flips while a Space is
    // switching — so this used to tear the effect view down and rebuild it in
    // the middle of the animation, a fresh view with no backdrop yet, under a
    // window the shield is trying to keep steady.
    //
    // DEFERRED, NOT DROPPED. A Space switch is one of the transitions that
    // detaches the view in the first place, so a plain `return` here would
    // skip the rebuild in precisely the case this function was written for and
    // leave the window a solid slab until the next wake or unlock. The shield
    // runs it on release instead, while the ground is still opaque.
    // ONE REBUILD, UNDER A COVER (2026-10-06). Coming back from the Dock emits
    // BOTH 'restore' and 'show' (occlusion), and each tore the effect view
    // down and rebuilt it in the open: null, then a fresh view with no backdrop
    // yet, twice in a row, right as the window landed. That is the flicker on
    // un-minimize. The rebuild stays (it is the cure for the solid slab), but:
    //   · the burst coalesces into one rebuild;
    //   · on a visible window the <html> ground goes solid in the tint's colour
    //     first and is confirmed painted, the view is rebuilt underneath, and
    //     the ground fades back over 240ms once the new view has a backdrop.
    //     Under a solid ground the swap is invisible (see the fullscreen
    //     shield above), so what shows is the frost returning, not a flicker.
    let _rebuildQueued = false;
    let _rebuildTok = 0;
    const _paintGround = (bg, fadeMs) => {
      const w = state.mainWindow;
      if (!w || w.isDestroyed()) return Promise.resolve();
      try {
        return w.webContents.executeJavaScript(`new Promise((resolve) => {
          const el = document.documentElement;
          el.style.transition = ${fadeMs ? `'background ${fadeMs}ms cubic-bezier(0.4, 0, 0.2, 1)'` : "'none'"};
          el.style.background = '${bg}';
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        })`, true).catch(() => {});
      } catch { return Promise.resolve(); }
    };
    const _hardResetVibrancy = () => {
      const w = state.mainWindow;
      if (!w || w.isDestroyed()) return;
      // NOT FOR LIQUID GLASS. This cure is for NSVisualEffectView, which macOS
      // detaches on minimize, Space switches and sleep. NSGlassEffectView does
      // not, and running it anyway was the "starts solid, then does the liquid
      // glass" on every launch and un-minimize: the ground went solid
      // rgb(18,18,18), the glass view was torn down and re-added (re-sampling
      // the backdrop), and the solid faded out ~360ms later. The strip never
      // ran it, which is why the strip never did it. Fullscreen still re-adds
      // the glass for its square/rounded corners, under its own shield
      // (_shieldOff).
      if (state.mainWindowLiquidGlass) return;
      if (_fsShieldUp) { _vibrancyResetPending = true; return; }
      if (_rebuildQueued) return;            // restore + show: one rebuild, not two
      _rebuildQueued = true;
      const tok = ++_rebuildTok;
      setTimeout(async () => {
        _rebuildQueued = false;
        const win = state.mainWindow;
        if (!win || win.isDestroyed()) return;
        if (_fsShieldUp) { _vibrancyResetPending = true; return; }
        let visible = false;
        try { visible = win.isVisible() && !win.isMinimized(); } catch {}
        if (visible) await _paintGround('rgb(18,18,18)', 0);
        _rebuildMainGlass(win);
        if (!visible) return;
        setTimeout(() => {
          if (tok !== _rebuildTok || _fsShieldUp) return;   // a newer rebuild or a fullscreen shield owns the ground
          _paintGround('transparent', 240);
        }, 120);
      }, 80);
    };
    state.mainWindow.on('restore', _hardResetVibrancy);
    state.mainWindow.on('show',    _hardResetVibrancy);
    // Any show — including the restore-net's showInactive — means the overlay
    // is no longer deliberately hidden.
    state.mainWindow.on('show', () => { state._overlayUserHidden = false; });
    // Power hooks are app-global — register once even if the window is recreated.
    if (!state._mainVibrancyPowerHooked) {
      state._mainVibrancyPowerHooked = true;
      try {
        const { powerMonitor } = require('electron');
        powerMonitor.on('resume',        _hardResetVibrancy);
        powerMonitor.on('unlock-screen', _hardResetVibrancy);
      } catch {}
    }
  }

  state.mainWindow.on("close", (e) => {
    if (!state.isQuitting) {
      e.preventDefault();
      // On Windows: off the taskbar, still running in the tray (hideMainToTray,
      // 2026-11-09; it minimized before, which kept it on the taskbar).
      // On macOS: hide (standard macOS tray-app pattern).
      if (process.platform === "win32") {
        hideMainToTray(store);
      } else {
        // Deliberate hide — the re-promotion restore-net (assertRegularPolicy)
        // must not resurrect it. Cleared by any show or intentional activation.
        state._overlayUserHidden = true;
        state.mainWindow.hide();
      }
    }
  });

}

// STRIP_DEFAULTS is needed by createPillWindow/expandStrip
const STRIP_DEFAULTS = {
  autoDismiss:   true,
  dismissDelay:  5,
  autoReplace:   false,
  autoCopy:      false,
  // OFF, like every other default for it (main.js `stripAlwaysShow: false`,
  // the Settings tab's `alwaysShow: false`). This one said true, and every read
  // and save merges over it, so "always show" was on for everyone who never
  // touched it, and it switches auto-dismiss off: the strip never minimized.
  alwaysShow:    false,
  opacity:       96,
  stripHotkey:   "",
  modeHotkey:    "",
  aiVoiceMode:   false,
  chips: ["Summarize","Explain","Rewrite professionally","Fix grammar","Make it shorter","Draft a reply"],
};

// Compute the strip's target resting bounds — same sizing/positioning logic
// the old fresh-creation branch of createMiniStripWindow used (saved size or
// a 450×900 default; saved position, or the cursor's current display).
// Extracted so it can be shared by every expand path (morph or fade) instead
// of assuming — as that old code could — that the window's OWN current
// bounds already sat at the resting spot (they're the collapsed pill's while
// this window is collapsed, not the strip's).
function _stripRestingBounds(store) {
  const cursorPoint = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursorPoint);
  const { x: dx, y: dy, width: sw, height: sh } = display.workArea;

  // ONE SIZE AT A TIME — the design size scaled by the user's Settings slider,
  // never an edge-drag. Clean up any stale `stripSize` left by the old
  // free-resizable strip so it can never resurrect a wrong size.
  try { if (store.get('stripSize')) store.delete('stripSize'); } catch {}
  const _panel = _panelSize(store, display);
  const stripWidth  = _panel.w;
  const stripHeight = _panel.h;
  state.stripUserHeight = null;
  const MARGIN = 16;
  const savedPos = store.get('stripPosition');
  let x, y;
  if (savedPos && typeof savedPos.x === 'number' && typeof savedPos.y === 'number') {
    const disp = screen.getDisplayNearestPoint({ x: savedPos.x + stripWidth / 2, y: savedPos.y + stripHeight / 2 });
    const { x: wx, y: wy, width: ww, height: wh } = disp.workArea;
    x = Math.max(wx, Math.min(savedPos.x, wx + ww - stripWidth));
    y = Math.max(wy, Math.min(savedPos.y, wy + wh - stripHeight));
  } else {
    // DEFAULT: directly above the pill — bottom-centred, bottom edge on the
    // work area — so the surface morph grows straight up out of where the pill
    // sat. Anchor-aware: the strip rests against whichever screen edge(s) the
    // pill is anchored to, so the fade/no-morph paths land in the same spot the
    // Mercury morph does (_panelBoundsFromPill). A saved position (branch
    // above) still wins: if the user has dragged the strip somewhere, that's
    // their choice, not ours.
    const { fx, fy } = surfaceGeometry.anchorFrac(_pillAnchor());
    x = dx + Math.round(fx * (sw - stripWidth));
    y = dy + Math.round(fy * (sh - stripHeight));
  }
  return { x, y, width: stripWidth, height: stripHeight };
}

// ── Window-morph engine ───────────────────────────────────────────────────
// The WINDOW is the animating box. Native acrylic/vibrancy paints the whole
// window rect, so the only way to have real glass through the entire morph is
// for the window to BE the shape at every frame. The renderer keeps the
// surface filling the window and animates only cheap properties (radius,
// colour); the panel's content is pinned at its FINAL size so it is revealed
// by the growing window instead of relaying out per frame.
/** The bar's real on-screen rect — where the resting sliver actually paints
 *  inside the pill window (bottom-centred, 8px above the window's bottom).
 *  The morph starts and ends here so the hand-off to/from the normal pill
 *  window is pixel-identical and therefore invisible. */
function _barRect() {
  const p = _fullPillRect();
  // pad MATCHES #collapsedView's padding-bottom, so this is the bar's true
  // on-screen rect. Do not drop it to share the panel's bottom edge: the 8px
  // of bottom drift that removes is far less visible than the 8px JUMP it
  // introduces at the hand-off to/from the normal pill window, which is the
  // invariant this function exists to hold.
  // shapeForRung is the one source of the anchored placement (pad hugging the
  // anchored edge(s), centred axes centred) — the bar is just its 'bar' rung.
  const s = surfaceGeometry.shapeForRung('bar', p, { anchor: _pillAnchor() });
  return { x: s.x, y: s.y, width: s.w, height: s.h };
}

/**
 * The rect the surface ACTUALLY occupies right now — the morph's true start.
 *
 * _barRect() is the resting 46x7 sliver, and expand used it unconditionally.
 * But almost nobody opens from the resting bar: hovering puts the surface on
 * the 132x46 pill rung, and command/dictation/busy are 132x46 or wider. So the
 * first thing an open did was snap the window DOWN to 46x7 — destroying the
 * pill the user had just clicked — and only then start growing. That is the
 * "it's two separate things" report: the pill never becomes the panel, it is
 * deleted and replaced by something that grows in its place.
 *
 * Falls back to the bar when no rung has been reported, which is also the
 * genuinely-resting case.
 */
function _surfaceRect() {
  const r = state.pillRung;
  if (!r || !(r.w > 0) || !(r.h > 0) || r.rung === 'bar' || r.rung === 'panel') return _barRect();
  const p = _fullPillRect();
  // Anchored inside the pill window, like the bar — shapeForRung is the one
  // source of that placement (pad on the anchored edge(s), centred axes
  // centred), and the live rung's measured size rides through as overrides.
  const s = surfaceGeometry.shapeForRung(r.rung, p, { w: r.w, h: r.h, anchor: _pillAnchor() });
  return { x: s.x, y: s.y, width: s.w, height: s.h };
}

// THE PER-FRAME WINDOW-RESIZE TWEEN IS DELETED. It resized the OS window ~30
// times a second and was the janky, stuttery animation this whole subsystem
// exists to replace. The pill/strip morph is Mercury and ONLY Mercury (a
// composition-clip animation on the GPU); where the native backdrop is
// unavailable the morph SNAPS to the target instead (see _runSurfaceMorph's
// `else`), which is instant, never stuttery. Its helpers went with it.

/**
 * Panel bounds ANCHORED TO THE PILL: same bottom edge, centred on the pill's
 * centre, using the strip's saved SIZE. This is what makes the morph read —
 * the surface is bottom-anchored inside its window, so opening a window that
 * shares the pill's bottom edge leaves the pill visually untouched and the
 * panel grows straight up out of it.
 *
 * Using the strip's saved POSITION instead (the old behaviour) teleported the
 * window to that corner first, so the panel appeared there fully formed and
 * the "grows out of the pill" animation was invisible — the exact symptom
 * reported. Size is still honoured; only the opening position is the pill's.
 */
function _panelBoundsFromPill(store) {
  // ONE SIZE AT A TIME — the design size scaled by the user's Settings slider
  // and capped to this display, so a scaled-up strip still opens on-screen.
  const _panel = _panelSize(store, _pillDisplay());
  const w = _panel.w;
  const h = _panel.h;
  const wa = _placementArea(_pillDisplay());
  // SHARE THE BAR'S ANCHOR POINT, not the pill window's. _barRect is the bar's
  // true on-screen rect — anchored inside the window with its 8px pad — so
  // placing the panel by the SAME anchor point keeps the shared edge(s)
  // stationary across the morph (the old bottom-edge invariant, generalized:
  // a top-anchored panel shares the bar's top edge and grows down, a
  // middle-left one shares its left edge and grows right, vertically centred).
  const anchor = _pillAnchor();
  const { fx, fy } = surfaceGeometry.anchorFrac(anchor);
  const bar = _barRect();
  const ax = bar.x + fx * bar.width;
  const ay = bar.y + fy * bar.height;
  return {
    x: Math.round(Math.max(wa.x, Math.min(ax - fx * w, wa.x + wa.width - w))),
    y: Math.round(Math.max(wa.y, Math.min(ay - fy * h, wa.y + wa.height - h))),
    width: w,
    height: h,
  };
}

// ── MERCURY — the composition-path morph ──────────────────────────────────
//
// EVERYTHING BELOW IS NATIVE-PATH ONLY. On macOS, Windows 10, `QM_BACKDROP=0`,
// a missing addon or the kill switch there is no composition clip to animate,
// so the morph SNAPS to the target instead — `backdrop.isNativeShape(win)` is
// the single gate, and `_mercuryFor` returns null for every one of those.
//
// THE INVERSION: the old engine tweens the WINDOW ~30x/second because native
// acrylic paints the whole window rect, so the window has to BE the shape.
// The composition clip removes that constraint, so here the window is sized
// ONCE — to a STAGE big enough for every key frame, including a neck 2.4x
// taller than the pill and a flood 4% past the panel — and is not touched
// again until the morph settles. Two animators then walk one curve inside it:
// the DWM compositor (the backdrop's RectangleClip) and Blink (a `clip-path`
// WAAPI animation on `.surface`). Neither derives its own numbers;
// `lib/surfaceGeometry.js` resolves them once and this file hands `glass` to
// the compositor and `css` to the renderer.
//
// The glass list is the CSS list inflated by 1px (surfaceGeometry.inflate), so
// the two engines' inevitable sub-frame disagreement reads as an acrylic rim
// rather than strip text on the bare desktop.

/** How much bigger than its own endpoints the stage may get before Mercury
 *  hands the morph back to the window tween. See the check in _mercurySpec. */
// A cross-monitor collapse spans both screens — ratio 9-10x the panel — and is
// genuine travel Mercury cannot describe. But a TALL same-monitor morph (the
// strip opened high, the pill resting at the display bottom) legitimately hits
// ~2.2x, and rejecting that dropped it to an instant snap — an inconsistent,
// no-animation jump next to every other morph. 4x cleanly separates the two:
// well above any ordinary morph, well below a real screen-spanning trip.
const MERCURY_STAGE_MAX = 4;

/**
 * The morph character in effect — `QM_MORPH` if it names a known one, else
 * Mercury. Read live so it can be switched with a restart, no rebuild. Logged
 * once so the choice is visible in the field logs next to `mercury glass ok`.
 */
let _loggedMorphChar = null;
function _morphCharacter() {
  const want = String(process.env.QM_MORPH || '').trim().toLowerCase();
  const name = surfaceGeometry.CHARACTER_NAMES.includes(want) ? want : surfaceGeometry.DEFAULT_CHARACTER;
  if (name !== _loggedMorphChar) {
    _loggedMorphChar = name;
    try { console.log(`[winmgr] morph character: ${name}${want && want !== name ? ` (QM_MORPH="${want}" not recognised)` : ''}`); } catch {}
  }
  return name;
}

/**
 * Resolve Mercury for one morph, or null to fall back to the window tween.
 *
 * Null on every non-composition path, and on geometry that cannot be animated
 * (a zero-sized endpoint, a display that could not be read) — the caller then
 * SNAPS the window to the target (there is no clip to animate without glass).
 */
function _mercurySpec(win, from, to, mode, opts) {
  // Every `return null` here silently hands the morph back to the window tween,
  // which is why a half-Mercury session reads as "sometimes wonky" with nothing
  // in the log to explain it. Name the reason instead of guessing from the
  // outside. One line per bail, only when it actually bails.
  const _bail = (why, extra) => {
    try { console.log(`[winmgr] mercury declined (${mode}) — ${why}` + (extra ? ' ' + JSON.stringify(extra) : '')); } catch {}
    return null;
  };
  if (!backdrop.isNativeShape(win)) return _bail('not on the composition engine');
  const o = opts && typeof opts === 'object' ? opts : {};
  const f = { x: from.x, y: from.y, w: from.width, h: from.height };
  const t = { x: to.x, y: to.y, w: to.width, h: to.height };
  if (!(f.w > 0) || !(f.h > 0) || !(t.w > 0) || !(t.h > 0)) return _bail('zero-sized endpoint', { f, t });
  // The character has to be resolved BEFORE the stage — the stage is sized to
  // contain that character's key frames (Glide overshoots slightly more than
  // Mercury), so passing the wrong one under-sizes it and the clip pokes.
  const character = o.character || _morphCharacter();
  let stage = o.stage || null;
  if (!stage) {
    let workArea = null;
    try { workArea = _placementArea(_pillDisplay()); } catch { workArea = null; }
    try { stage = surfaceGeometry.morphStageRect(f, t, workArea, { character, anchor: _pillAnchor() }); } catch { return _bail('stage maths threw'); }
    if (!stage || !(stage.width > 0) || !(stage.height > 0)) return _bail('stage has no area');
    // A morph that TRAVELS rather than grows — a strip the user dragged into a
    // corner, collapsing back into the bottom-centred pill — needs a stage
    // covering the union of both ends, which balloons to most of the screen
    // (1720x1005 for a 450-wide strip 625px off-centre). Hand those back to the
    // window tween, for two reasons: a screen-sized transparent always-on-top
    // window for 620ms is a real cost, and a long translation is not what
    // Mercury describes anyway — the tween's centre/bottom lerp is the right
    // picture for travel. An ordinary morph is ~1.07 of its own panel.
    //
    // ONLY FOR A FRESH STAGE. An interrupt REUSES one that was already vetted,
    // and its live start box is mid-character (a 66px neck at worst), so
    // re-running this against that would reject every interrupt — and bailing
    // to the tween mid-Mercury is the one thing worse than a large stage: the
    // window would be tweened out from under a running compositor animation.
    const endArea = Math.max(f.w * f.h, t.w * t.h);
    if (endArea > 0 && stage.width * stage.height > endArea * MERCURY_STAGE_MAX) {
      // The usual cause is a MULTI-MONITOR hop: the panel was placed relative to
      // the pill on one display and the pill has since moved to another, so the
      // union of the two ends spans both screens. That is a translation, not a
      // morph, and Mercury has nothing to say about it.
      return _bail('stage too large — this is travel, not growth', {
        stage: [stage.width, stage.height],
        ratio: +(stage.width * stage.height / endArea).toFixed(2),
        max: MERCURY_STAGE_MAX,
        from: [f.x, f.y, f.w, f.h],
        to: [t.x, t.y, t.w, t.h],
      });
    }
  }
  if (!stage || !(stage.width > 0) || !(stage.height > 0)) return null;
  // The content box is the BIG end — what the renderer pins the strip layer at,
  // and what the content fade is bracketed against. On an interrupt it is
  // carried forward from the morph being replaced, because the live start box
  // is somewhere in the middle and says nothing about the panel's size.
  const content = o.content || (mode === 'expand' ? to : from);
  let k;
  try {
    k = surfaceGeometry.mercuryKeyframes(f, t, {
      stage: { x: stage.x, y: stage.y, w: stage.width, h: stage.height },
      mode,
      // The pill end's radius is the ladder's stadium clamp; the panel end's is
      // PANEL_RADIUS, the same 24px the CSS panel uses.
      fromRadius: Number.isFinite(o.fromRadius) ? o.fromRadius
        : (mode === 'expand' ? surfaceGeometry.radiusFor('pill', f.w, f.h) : PANEL_RADIUS),
      toRadius: Number.isFinite(o.toRadius) ? o.toRadius
        : (mode === 'expand' ? PANEL_RADIUS : surfaceGeometry.radiusFor('bar', t.w, t.h)),
      content: { w: content.width, h: content.height },
      skipApproach: !!o.skipApproach,
      ms: o.ms,
      anchor: _pillAnchor(),
      // THE MORPH CHARACTER. Mercury ships by default; QM_MORPH=swell (or any
      // other name in surfaceGeometry.CHARACTERS) selects a different one so the
      // feel can be compared live without a code change. An interrupt reuses the
      // character it was started with (carried on `o.character`).
      character,
    });
  } catch { return null; }
  if (!k || !Array.isArray(k.glass) || k.glass.length < 2) return null;
  return { ...k, stage, mode, content, resume: !!o.resume };
}

/**
 * Mercury for this morph, seeded from whatever is actually on screen.
 *
 * A morph already in flight (re-expanding mid-collapse) is NOT restarted from
 * `from`: the clip is somewhere in the middle of the previous character, and
 * the native module exposes no way to READ it back (`metrics()` reports the
 * client rect and the DPI, nothing else). So the live silhouette is
 * reconstructed from the spec this process issued, the replacement is seeded
 * there, and — the payoff of playing a collapse backwards — the SAME stage is
 * reused, so an interrupt issues no `setBounds` at all.
 */
function _mercuryFor(win, from, to, mode) {
  const prev = state._morphSpec;
  if (!prev || !state.stripMorphing) return _mercurySpec(win, from, to, mode, null);
  const t = prev.ms > 0 ? Math.max(0, Math.min(1, (Date.now() - prev.t0) / prev.ms)) : 1;
  let live = null;
  try { live = surfaceGeometry.mercuryAt(prev.frames, t); } catch { live = null; }
  if (!live || !(live.w > 0) || !(live.h > 0)) return _mercurySpec(win, from, to, mode, null);
  const start = {
    x: prev.stage.x + live.x, y: prev.stage.y + live.y,
    width: live.w, height: live.h,
  };
  // DO NOT NECK TWICE. Past the neck already, a fresh Mercury would pinch the
  // live box back down to 44% of its own width (the neck) and then 70% (the
  // climb) before opening — the interrupt reads as a stutter rather than as a
  // change of mind. Dropping both leaves the flood and the settle, which is
  // exactly the right character for one: surge, overshoot slightly, settle.
  const restH = Math.min(from.height, to.height);
  const _char = _morphCharacter();
  return _mercurySpec(win, start, to, mode, {
    stage: prev.stage,
    content: prev.content,
    resume: true,
    skipApproach: live.h > restH * 1.5,
    fromRadius: live.radius,
    character: _char,
    ms: surfaceGeometry.characterFor(_char).resumeMs,
  });
}

/** The `surface-morph` `begin` payload — the renderer animates THESE numbers,
 *  it does not re-derive any of them. */
function _mercuryPayload(spec, mode, w, h, restRung) {
  return {
    phase: 'begin',
    mode,
    engine: 'mercury',
    // The content pin, unchanged in meaning from the window-tween payload.
    w, h,
    // Which rung the CONTENT box must land on when this collapse settles — the
    // SAME rung the glass is shrinking to (state.pillRung). Without it the
    // renderer always collapsed content to 'bar' while the glass went to the
    // pill, and a separate hover ladder then grew content back to the pill: the
    // two-step. Undefined on expand (the renderer goes to the panel).
    restRung,
    ms: spec.ms,
    easing: spec.cssEasing,
    stage: { w: spec.stage.width, h: spec.stage.height },
    // How far the big end's anchor point sits from the STAGE's anchor point,
    // per axis and SIGNED ({x, y}). The renderer's pinned layer translates by
    // it. Zero/zero in every ordinary morph (both ends share the anchor);
    // non-zero only when they don't (a dragged strip, a work-area clamp).
    lift: spec.stage.lift || { x: 0, y: 0 },
    frames: spec.css,
    fade: spec.fade,
    reveal: spec.reveal,
    resume: !!spec.resume,
  };
}

/**
 * Size the window to the STAGE — once, for the whole morph — and seat the clip
 * on Mercury's first key frame.
 *
 * THE `setShape` HERE IS NOT DECORATIVE. `native/qm-backdrop` hangs a debounced
 * refresh off the window's own `resize`, which 40ms later re-applies the stored
 * shape if the client rect moved. After `animateShape` the stored shape is the
 * LAST key frame, so without this the refresh would fire 40ms into a 620ms
 * morph and snap the clip straight to the target. `setShape` writes the entry's
 * metrics as a side effect, so the pending refresh sees an unchanged rect and
 * returns early — and it also removes the one frame of stale capsule clip
 * between `SetWindowPos` and the compositor's next composition.
 *
 * A RESUME sets no bounds at all (the stage is unchanged, which is the whole
 * reason a collapse plays its timeline backwards) and therefore must not
 * setShape either — that would stomp the animation it is trying to continue.
 */
function _startMercuryStage(win, spec) {
  if (spec.resume) return;
  const s = spec.stage;
  try { win.setBounds({ x: s.x, y: s.y, width: s.width, height: s.height }); } catch {}
  const k0 = spec.glass[0];
  if (k0) {
    const shape = { x: k0.x, y: k0.y, w: k0.w, h: k0.h, radius: k0.radius };
    try { backdrop.setShape(win, shape); } catch {}
  }
}

/**
 * Retire whatever morph is in flight, whichever engine ran it.
 *
 * MUST be called by every new morph, INCLUDING one that falls back to the
 * window tween. A Mercury settle that fires part-way through a tween would
 * re-apply the previous morph's resting shape and bounds on top of the live
 * one; a tween still stepping `setBounds` would trample the stage frame by
 * frame. The two engines are mutually exclusive, so starting either one stops
 * the other.
 */
function _supersedeMercury() {
  state._morphSeq = (state._morphSeq || 0) + 1;
  if (state._morphTimer) { clearTimeout(state._morphTimer); state._morphTimer = null; }
  if (state._surfTween) { clearTimeout(state._surfTween); state._surfTween = null; }
  state._morphSpec = null;
  return state._morphSeq;
}

/**
 * Hand the key frames to the compositor and arm the settle.
 *
 * NOTHING IN THIS PROCESS RUNS PER FRAME — that is the entire point. The eight
 * clip animations (4 edges + 4 radii) live on the DWM compositor thread; this
 * side only waits out the duration and then swaps the resting shape in.
 */
function _runMercury(win, spec, onSettle) {
  const seq = _supersedeMercury();
  state._morphSpec = {
    frames: spec.frames, stage: spec.stage, content: spec.content,
    ms: spec.ms, mode: spec.mode, t0: Date.now(),
  };
  // WINDOWS resumes an interrupt by DROPPING the frame at 0: with no start key
  // frame the compositor animates from the property's CURRENT value, so the
  // second leg continues from mid-neck instead of snapping to a start it has
  // already left.
  //
  // CORE ANIMATION HAS NO EQUIVALENT and refuses keyTimes[0] != 0 outright
  // (capabilities().requiresFrameAtZero). That costs nothing here, because a
  // resume spec's frame 0 ALREADY IS the live shape — _resumeSpec builds its
  // `start` from surfaceGeometry.mercuryAt(prev.frames, t) — so keeping the frame
  // is correct and differs from the live value by at most a rounding seam.
  //
  // Gated on the capability rather than on process.platform: the engine says what
  // it needs, and this file stays free of platform branches.
  const _dropZero = spec.resume && !backdrop.capabilities().requiresFrameAtZero;
  const _frames = _dropZero ? spec.glass.slice(1) : spec.glass;
  try {
    // REPORT THE VERDICT. This call used to be `try { … } catch {}` with the
    // return value dropped — and animateShape returns { ok:false, reason } when
    // it REJECTS a frame list (bad offsets, too many frames, a NaN). Discarding
    // that meant a morph could log "(mercury)" from start to finish while the
    // compositor animated nothing at all, which is indistinguishable from the
    // old engine to anyone watching the screen. Never swallow the one answer
    // that says whether the animation actually happened.
    // ENGINES THAT CANNOT ANIMATE THE CORNER RADIUS get frames whose radius is
    // CONSTANT AND SAFE. History of this line: the native fallback holds the
    // roundest endpoint's radius (24px) and trusts a render-time clamp that
    // build 26200 does not perform — the held radius folds the shrinking clip
    // into a lens/diamond (field videos). A main-process stepper fixed the
    // geometry but starved during morphs (expand triggers app-context
    // collection: get-open-apps, icon extraction, tab pollers — the log shows
    // them landing exactly at morph time) and played at ~5fps — the precise
    // failure the compositor animation exists to avoid. So: the EDGES stay on
    // the compositor (smooth under any main-thread load), and every frame's
    // radius is pre-set to one constant that is legal against EVERY frame's
    // box — the broken channel then has nothing to get wrong. Cost: corners
    // read slightly less round mid-morph; the settle lands the exact shape.
    const _radiusAnimates2 = (() => {
      try { return !!(backdrop.capabilities() || {}).animatesCornerRadius; } catch { return false; }
    })();
    // …AND A SECOND CLIP CARRIES THE ROUND CORNER. That "slightly less round"
    // was the sliver's ~4.5px on the whole panel for the whole morph — "the
    // borders are sharp and not rounded", once the glass drew its own edge.
    // The corner clip rides frames inflated so the full radius is always legal
    // (surfaceGeometry.cornerClipFrames), the glass is where the two clips
    // overlap, and wherever the box is big enough the corner clip IS the box:
    // round corners from ~10ms into an open until the close is nearly a sliver.
    // Split points are added to the box's frames too, without moving its path:
    // the bezier is CUT there, not restarted, so position and speed run on
    // unbroken — this is not the mid key frame that read as two motions.
    let _box = _frames;
    let _corner;
    if (!_radiusAnimates2) {
      const _R = Math.max(spec.glass[0].radius, spec.glass[spec.glass.length - 1].radius);
      const _cc = surfaceGeometry.cornerClipFrames(spec.glass, _R);
      _box = _dropZero ? _cc.frames.slice(1) : _cc.frames;
      _corner = _dropZero ? _cc.corner.slice(1) : _cc.corner;
    }
    const _sendFrames = _radiusAnimates2 ? _frames : (() => {
      const safe = Math.max(0, Math.min(...spec.glass.map((f) => Math.min(f.w, f.h) / 2)));
      return _box.map((f) => ({ ...f, radius: Math.min(f.radius, safe) }));
    })();
    const r = backdrop.animateShape(win, {
      // OMIT THE KEY FRAME AT 0 ON AN INTERRUPT. With no frame at 0 a
      // composition animation starts from the property's CURRENT value, which
      // is what makes the second leg continue from mid-neck instead of
      // snapping back to a start it has already left (qm-backdrop README).
      frames: _sendFrames,
      ...(_corner ? { cornerFrames: _corner } : {}),
      ms: spec.ms,
      easing: spec.easing,
    });
    if (!r || r.ok !== true) {
      // `failedStep` + `hr` are the two fields that separate "the frame list is
      // malformed" from "the compositor refused a legal-looking call", and
      // which of the four native steps refused it. Without them the reason
      // string was one word for five different causes.
      console.log(`[winmgr] mercury glass REJECTED (${spec.mode})`, JSON.stringify({
        reason: (r && (r.reason || r.detail)) || 'no result',
        step: r && r.failedStep,
        hr: r && r.hr,
        settled: r && r.settledToLastFrame,
        refused: r && r.refusedProps,
        frames: _frames.length,
        first: _frames[0],
        land: _frames[1],
        ms: spec.ms,
      }));
    } else {
      // One line, once per morph. Frame 1 is the LANDING frame (the panel on
      // expand, the hold on collapse) — the bloom is a single eased segment now,
      // deliberately without a mid key frame (a mid frame restarts the easing
      // and reads as two motions — the measured "double expansion").
      const n = _frames[Math.min(1, _frames.length - 1)];
      console.log(`[winmgr] mercury glass ok (${spec.mode})`, JSON.stringify({
        frames: _frames.length, ms: spec.ms,
        land: n && [Math.round(n.w), Math.round(n.h)],
        stage: [spec.stage.width, spec.stage.height],
        // The frames ran, but on a FLATTENED curve — the native easing was out
        // of the compositor's legal range and had to be degraded. Mercury's
        // character lives partly in the curve, so this is a quiet downgrade
        // that must not be invisible.
        ...(r.easingClamped ? { easingClamped: true } : {}),
        ...(r.easingLinearised ? { easingLinearised: true } : {}),
        // A partial commit: some clip properties animate, others were refused
        // and jumped straight to their destination. Names which.
        ...(r.refusedProps ? { refused: r.refusedProps, animated: r.animatedProps } : {}),
        // The round corner ran on its own clip — or why it did not.
        ...(_corner ? { cornerClip: !!r.cornerClip, ...(r.cornerFramesIgnored ? { cornerFramesIgnored: r.cornerFramesIgnored } : {}) } : {}),
      }));
      // ── QM_MORPH_PROBE=1 — read the mask's LIVE on-screen shape mid-morph ──
      //
      // The "ok" line above says what we SUBMITTED. It cannot say what the
      // compositor is drawing — and a keyframe animation that renders linear
      // instead of easing looks identical from here. So sample the mask's
      // presentation layer mid-segment (~40%) and at the landing (~80%): if
      // width at 40% is well ahead of the pill→panel straight line (the strong
      // ease-out leads), the character is truly on screen. Off by default; this
      // is the one question the logs could not answer.
      if (process.env.QM_MORPH_PROBE === '1' && typeof backdrop.probe === 'function') {
        const _lo = _frames[0], _hi = _frames[_frames.length - 1];
        const _lerpW = (t) => Math.round(_lo.w + (_hi.w - _lo.w) * t);   // the straight line
        for (const [label, t] of [['mid', 0.40], ['land', 0.80]]) {
          setTimeout(() => {
            try {
              const p = backdrop.probe(win);
              if (p && p.ok) {
                console.log(`[winmgr] morph probe ${spec.mode}@${t}`, JSON.stringify({
                  live: [Math.round(p.w), Math.round(p.h)], radius: Math.round(p.radius),
                  animating: p.animating, hasAnim: p.hasAnim,
                  ifLinear: _lerpW(t),   // what the width WOULD be on a straight line
                }));
              } else {
                console.log(`[winmgr] morph probe ${spec.mode}@${t} — ${(p && p.reason) || 'no result'}`);
              }
            } catch { /* diagnostic only */ }
          }, Math.round(spec.ms * t));
        }
      }
    }
  } catch (e) {
    console.log(`[winmgr] mercury glass THREW (${spec.mode})`, e && e.message);
  }
  state._morphTimer = setTimeout(() => {
    state._morphTimer = null;
    if (seq !== state._morphSeq) return;      // a newer morph owns the window
    state._morphSpec = null;
    try { onSettle(); } catch {}
  }, spec.ms);
}

// ── ONE MORPH, BOTH DIRECTIONS ────────────────────────────────────────────
//
// expandStrip and collapseStrip used to hand-write the same sequence twice and
// they drifted, badly. Expand grew every fix — a live-rung start box, a
// min/max relax before the box moves, an engine fork at the settle, the morph
// flag cleared AFTER the settling setBounds. Collapse kept the pre-Mercury
// body: a settle with no engine parameter (hence the field log's
// `collapse settled (surface morph)` on a run that was demonstrably Mercury),
// the flag cleared on its FIRST line — which un-gated the old window tween's
// resize backstop, so the settle's own chrome+bounds restore logged
// `[strip-resize] 300 × 130` and re-ran `_applyCollapsedGlass` against a
// STAGE-sized window with pill-relative coordinates.
//
// So: one implementation. Everything that touches the window's box, the morph
// flag, the `surface-morph` messages, the engine choice and the settle ORDERING
// lives here, with `mode` as the only difference. The two callers keep only
// what is genuinely direction-specific and hand it in as hooks.
//
// THE OLD ENGINE IS UNTOUCHED BY THIS. `_mercuryFor` returns null on every
// non-composition path (`backdrop.isNativeShape(win)` inside `_mercurySpec` is
// the single gate — never `process.platform`), and this function then SNAPS the
// window to the target. macOS, Windows 10, `QM_BACKDROP=0`, a missing addon and
// the tray kill switch all take that instant path — there is no glass to morph.

/**
 * How long past the settling `setBounds` the morph flag is held.
 *
 * That call — and the `setResizable`/`setMinimumSize`/`setMaximumSize` triple
 * in front of it — emits its own `resized`/`moved`, and EVERY handler that must
 * not react to a morph-produced rect guards on `state.stripMorphing`: the
 * resize backstop (which logs `[strip-resize]` and re-shapes the collapsed
 * glass), the stripSize/stripPosition persistence, `strip:set-height`,
 * `setPillBusyWidth`/`resetPillWidth`. Clearing the flag first is what let a
 * Mercury collapse run all of them against a stage-sized window.
 */
const MORPH_SETTLE_HOLD_MS = 60;

/**
 * Run one surface morph, either direction, either engine.
 *
 * @param {BrowserWindow} win
 * @param {'expand'|'collapse'} mode
 * @param {{x,y,width,height}} from  the box on screen RIGHT NOW
 * @param {{x,y,width,height}} to    the box to land on
 * @param {object} hooks
 *   `beforeBox(mercury)`  — focus/chrome/click-through, before the window's box moves
 *   `afterBox(mercury)`   — anything that needs the box already set (show/opacity)
 *   `afterBegin(mercury)` — glass, once the renderer has been told to start
 *   `settle(mercury)`     — the direction's own glass + chrome + landing bounds,
 *                           run with the morph flag STILL SET
 *   `afterSettle(mercury)`— post-landing bookkeeping
 * @returns {object|null} the Mercury spec, or null if the window tween ran
 */
function _runSurfaceMorph(win, mode, from, to, hooks) {
  const h = hooks || {};
  // THE SHADE CANNOT SURVIVE A MORPH. While the band is out the strip window is
  // up to 56px taller than the panel it believes it is, and every rect a morph
  // computes — the stage, the clip key frames, the collapse's `from` — would be
  // built from that. Restored here rather than at each call site because this is
  // the one function BOTH directions go through, and it runs before the box
  // moves. Lazily required: ipc/ loads after lib/, and this is the only edge
  // between them. See ipc/notifyBud.js.
  try { require('../ipc/notifyBud').abort('morph'); } catch { /* ignore */ }
  const expand = mode === 'expand';
  const wantView = expand ? 'expanded' : 'collapsed';
  // MERCURY on the composition path; null everywhere else, and the window tween
  // below is then reached completely unchanged.
  const mercury = _mercuryFor(win, from, to, mode);
  // AFTER _mercuryFor, which reads the morph it is replacing. Retires it for
  // both engines — see _supersedeMercury.
  _supersedeMercury();
  console.log(`[winmgr] ${mode} start (${mercury ? 'mercury' : 'instant (no native glass)'})`);
  state.stripMorphing = true;
  // Liquid Glass goes back to the bled frame for the morph: the mask animates,
  // and a glass fitted to the old shape would show its rim cut mid-animation.
  try { backdrop.setGlassFit(win, false); } catch {}
  // THE EDGE THROUGH THE MORPH (STRIP_EDGE). Bound to the glass's shape, so set
  // once here it rides the stage and every key frame below with no further
  // call. Open: toward the panel's edge from wherever it is (already on off the
  // sliver, the pill or a toast; quickly from a rung without one), so the line
  // is there as the glass blooms. Close: FROM the panel's edge, which the open
  // strip wears fitted or not, to the landing rung's: over the whole morph onto
  // a rung that wears it, quickly onto one without.
  // collapseStrip pinned the landing rung before calling.
  try {
    if (expand) {
      _setStripEdge(win, STRIP_EDGE.panel, STRIP_EDGE.openMs);
    } else {
      const _land = _stripEdgeTarget('collapsed', state.pillRung && state.pillRung.rung, state.pillRung && state.pillRung.mode);
      const _ms = _land > 0 && mercury ? mercury.ms : STRIP_EDGE.closeMs;
      _setStripEdge(win, _land, _ms, { from: STRIP_EDGE.panel });
    }
  } catch { /* the page keeps its line */ }
  if (h.beforeBox) { try { h.beforeBox(mercury); } catch {} }
  // RELAX THE SIZE CONSTRAINTS BEFORE THE BOX MOVES — both directions.
  // Windows clamps setBounds to the window's own min/max, and both engines need
  // to leave the range the settled state pins: the tween walks down to the
  // bar's 46x7 (below `_restoreExpandedChrome`'s 380x280 floor) and Mercury's
  // stage is ~4% wider than the panel (past the 635 ceiling for a wide strip).
  // Expand always did this; collapse never did, so a collapse stage was
  // silently clamped and every clip coordinate inside it was then wrong.
  // `_restoreExpandedChrome`/`_restoreCollapsedChrome` re-pin the range.
  try { win.setMinimumSize(1, 1); win.setMaximumSize(0, 0); } catch {}
  // THE BOX. The ONLY place a morph sizes the window: Mercury sizes it ONCE, to
  // the stage, and never again until the settle; the tween starts it at `from`
  // and steps it ~30x/second from there.
  if (mercury) _startMercuryStage(win, mercury);
  else if (expand) { try { win.setBounds(from); } catch {} }
  if (h.afterBox) { try { h.afterBox(mercury); } catch {} }
  state.pillViewMode = wantView;
  // The content pin is the BIG end in both directions — what the renderer holds
  // the strip layer at so the animating box REVEALS already-laid-out content
  // instead of relaying it out every frame. Under Mercury it comes off the
  // spec's own content box, which on an interrupt is carried forward from the
  // morph being replaced (the live start box is mid-character and says nothing
  // about the panel's size).
  const pin = mercury ? mercury.content : (expand ? to : from);
  // On collapse, the resting rung is decided (collapseStrip pinned state.pillRung
  // just before calling); the renderer lands its content box on THAT rung, not a
  // hardcoded bar, so glass and content settle as one shape.
  const restRung = expand ? undefined : (state.pillRung && state.pillRung.rung);
  _sendWhenLoaded(win, 'surface-morph', mercury
    ? _mercuryPayload(mercury, mode, pin.width, pin.height, restRung)
    : { phase: 'begin', mode, w: pin.width, h: pin.height, restRung });
  // CARRY THE RESTING RUNG HERE TOO. This channel's _setViewMode fires AFTER the
  // morph's — and without the rung it defaulted to 'bar', silently clobbering a
  // dictation-collapse back to the 7px sliver a beat after it had correctly
  // landed on the 132x46 listening pill (issue 7: still collapsed to a silent
  // pill until hover, even with the rung pinned). Same rung both callers, so
  // whichever wins, the answer is the listening pill.
  _sendWhenLoaded(win, 'strip-view-mode', { mode: wantView, restRung });
  if (h.afterBegin) { try { h.afterBegin(mercury); } catch {} }

  const _settled = (engine) => {
    if (win.isDestroyed() || state.pillViewMode !== wantView) { state.stripMorphing = false; return; }
    const merc = engine === 'mercury';
    // 1. GLASS + CHROME + THE LANDING BOUNDS — with the flag still SET, so not
    //    one of those resizes reaches a handler written for the other engine.
    if (h.settle) { try { h.settle(merc); } catch (e) { console.warn(`[winmgr] ${mode} settle failed:`, e.message); } }
    // SETTLED OPEN: Liquid Glass exactly the panel, so macOS draws its rim and
    // the colour bleed (the blue at the top, the green at the bottom) at the
    // strip's real edges, as on the main window. The CSS panel edge stands
    // down for it (--qm-panel-edge-on, css/collapsed-pill.css): on a window
    // without the glass-drawn edge, the system's rim is the edge.
    //
    // THE GLASS-DRAWN EDGE DOES NOT. It used to be set to 0 here when fitted,
    // and Liquid Glass's own rim is a faint grey hairline, so the white edge
    // that rode the whole open went pale the moment it landed ("the border
    // white thing changes to be lighter when it's fully expanded").
    // The rims sit above the fitted glass in the same host, so leaving them on
    // is the whole fix: the edge is the same open as mid-morph.
    if (expand) {
      let fitted = false;
      try { fitted = backdrop.setGlassFit(win, true); } catch {}
      try { win.webContents.send('glass:tint-css', { vars: { '--qm-panel-edge-on': fitted ? '0' : '1' } }); } catch {}
    }
    // 2. Only NOW tell the renderer the morph is over. The renderer's
    //    `_mercRelease` cancels the fill:'forwards' clip on receipt, so sending
    //    this before the window has landed unclips the surface while the window
    //    is still the stage. Expand always sent it after its setBounds;
    //    collapse sent it two statements early.
    _sendWhenLoaded(win, 'surface-morph', { phase: 'end', mode });
    // 3. The flag LAST, on a delay — see MORPH_SETTLE_HOLD_MS.
    setTimeout(() => { state.stripMorphing = false; }, MORPH_SETTLE_HOLD_MS);
    console.log(`[winmgr] ${mode} settled (${engine})`);
    if (h.afterSettle) { try { h.afterSettle(merc); } catch {} }
  };

  if (mercury) {
    _runMercury(win, mercury, () => _settled('mercury'));
  } else {
    // ── THE OLD WINDOW-RESIZE TWEEN IS GONE. ONE ANIMATION: MERCURY. ──────────
    //
    // This branch is reached ONLY when Mercury cannot run at all — the native
    // backdrop is absent for this window (Windows 10 below build 22000,
    // QM_BACKDROP=0, the addon failed to load, or the glass kill switch). There
    // is no composition CLIP to animate then; the window itself is the shape,
    // and the only way to "animate" it was to resize the OS window ~30 times a
    // second — the janky, stuttery tween that this whole subsystem exists to
    // replace and that fired constantly on a multi-monitor desktop.
    //
    // So it does NOT animate here — it SNAPS. An instant, clean cut to the
    // target is strictly better than a stutter, and on every machine that has
    // the native glass (Windows 11, macOS) this branch is never taken and the
    // morph is always Mercury.
    try { win.setBounds(to); } catch { /* ignore */ }
    _settled('instant');
  }
  return mercury;
}

function _deliverPendingStripUserMessage(win) {
  if (!state._pendingStripUserMessage) return;
  const _raw = state._pendingStripUserMessage;
  state._pendingStripUserMessage = null;
  // A bare string is the voice path's transcript (ipc/pill.js) — the bubble
  // for an answer main is already streaming. An object adds `run`: the
  // right-click "Ask QuickMind" (attachContextMenu), a question the strip must
  // SEND itself. Same channel, one delivery point.
  const payload = typeof _raw === 'string' ? { transcript: _raw } : { ..._raw };
  if (!payload.transcript) return;
  console.log(`[windowManager] delivering pending strip-user-message: "${String(payload.transcript).slice(0, 40)}"${payload.run ? ' (run)' : ''}`);
  const send = () => { if (!win.isDestroyed()) win.webContents.send('strip-user-message', payload); };
  // A send into a still-loading renderer is dropped on the floor; the window
  // loads once at boot, so this only ever matters in the first second.
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
  else send();
}

// Replaces the on-demand createMiniStripWindow(...) — the singleton already
// exists (created at startup by createPillWindow), so this ensures it (a
// safety net, not the common path), pushes the screenContext/mode payload
// it used to pass at construction time via IPC instead, and runs the
// collapsed→expanded morph (or fade — see _revealStrip).
function expandStrip(store, { screenContext = "", mode = "command", hidden = false, noMorph = false } = {}) {
  // Capture the app that currently has focus before the strip takes over.
  // This is used by pasteIntoLastApp so Replace always goes to the right app
  // regardless of whether the strip gains keyboard focus (e.g. when user types in it).
  // NOT for hidden pre-warm-shaped calls: there's nothing to paste back to yet.
  if (!hidden) captureLastFocusedApp();

  if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) {
    createPillWindow(store);
    if (!state.miniStripWindow) return; // onboarding in progress, or creation failed
  }
  const win = state.miniStripWindow;

  if (screenContext) win.webContents.send("strip-screen-context", screenContext);
  if (mode) win.webContents.send("strip-mode", mode);

  // `hidden: true` used to mean "pre-warm a fresh window in the background so
  // the real open moments later has no boot delay." The singleton always
  // exists now, so there's nothing left to pre-warm — this branch is kept
  // only so old {hidden:true} call sites (a couple of hotkey pre-warm calls)
  // don't need to change: the context above is still pushed, the window is
  // just never asked to visually expand.
  if (hidden) return;

  if (state.pillViewMode === 'expanded') {
    // Already open — bring it forward / restore if minimized, mirroring the
    // old "already visible" branch. isAlwaysOnTop() gate: the flag is normally
    // still set (created alwaysOnTop:true), so this is usually zero native
    // calls — when it genuinely dropped (e.g. the paste flow's deliberate
    // setAlwaysOnTop(false)), the bracket runs as before. The second
    // all-Spaces call undoes setAlwaysOnTop's collectionBehavior reset.
    if (win.isMinimized()) win.restore();
    if (!win.isAlwaysOnTop()) {
      if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      win.setAlwaysOnTop(true, "screen-saver", 1);
      if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    win.webContents.send("strip-state-changed", { open: true }); // keep the pill's stripOpen flag in sync
    // Re-assert glass on a repeat open. A renderer that missed the original
    // push had no other way to recover — this branch never re-sent it, so the
    // opaque pre-glass fill stayed up for the rest of the session.
    _sendWhenLoaded(win, 'strip-glass', !!state.stripGlass);
    _sendWhenLoaded(win, 'glass:ladder-live', !!state.stripGlass && _ladderLiveWanted());
    pushAppContextToStrip();
    _deliverPendingStripUserMessage(win);
    return;
  }

  if (win.isMinimized()) win.restore();
  if (!win.isAlwaysOnTop()) {
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setAlwaysOnTop(true, "screen-saver", 1);
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  // WINDOW-MORPH: the WINDOW is the animating box, so native glass covers
  // exactly the visible shape at every frame — acrylic from frame one, with no
  // solid phase to cross-fade out of. The renderer keeps the surface filling
  // the window and pins the panel at its final size, so the growing window
  // REVEALS already-laid-out content (that per-frame relayout is what made the
  // earlier attempt at this laggy).
  // The shape ON SCREEN, not the resting bar — see _surfaceRect. Starting from
  // the bar snapped the window to a 7px sliver and destroyed the pill the user
  // just clicked, before any animation began.
  const from = _surfaceRect();
  const to = _panelBoundsFromPill(store);
  _runSurfaceMorph(win, 'expand', from, to, {
    beforeBox: (mercury) => {
      // RELEASE THE COLLAPSED CAPSULE CLIP FIRST, before the window is resized.
      // While collapsed the composition clip is the pill's own capsule,
      // expressed in WINDOW-relative coordinates for a 300x130 window. The
      // setBounds below makes the window the pill's rect (46x7 … 132x46), and a
      // stale capsule clip sits almost entirely outside that — the glass would
      // blink out for the first frames of every open. Back to full bleed here;
      // the window is the shape for the whole morph, exactly as before.
      //
      // Mercury does its own release, against the STAGE rather than the pill's
      // rect — see _startMercuryStage.
      if (!mercury && backdrop.isNativeShape(win)) {
        try { backdrop.setShape(win, { x: 0, y: 0, radius: PANEL_RADIUS }); } catch {}
      }
      try { win.setFocusable(true); } catch {}
      _restoreExpandedChrome(win);                   // chrome first (Win32 ordering)
    },
    afterBox: () => {
      try { win.setOpacity(win._targetOpacity ?? 1); } catch {}
      win.showInactive();
    },
    afterBegin: (mercury) => {
      // Glass ON NOW — the window IS the shape, so there is no surrounding rect
      // to over-paint and therefore no solid phase at all.
      // On the composition backdrop the glass is ALREADY on and already covers
      // the window at every frame (the visual fills it via
      // RelativeSizeAdjustment), so there is nothing to turn on here — and
      // turning WCA on anyway would stack a second glass system under it. macOS
      // vibrancy is untouched: isNativeShape is false off win32, by
      // construction.
      if (process.platform === 'darwin') _setStripVib(win, 'hud');
      else if (process.platform === 'win32' && !backdrop.isNativeShape(win)) { try { _applyWcaAccentPolicy(win); _applyDwmRoundedCorners(win, true); } catch {} }
      // Native path: turn the glass ON here rather than waiting up to 3s for the
      // guard tick. See the interim note in _applyWcaForViewMode — while
      // collapsed the material is 'none' so a full-window backdrop doesn't paint
      // glass across the mostly-empty pill window.
      //
      // The SHAPE half is skipped under Mercury: an animation is already running
      // by now, and a static setShape mid-flight is exactly the stomp the
      // key-frame list exists to avoid. _startMercuryStage already turned the
      // material on.
      else if (backdrop.isNativeShape(win)) {
        try {
          backdrop.setMaterial(win, 'acrylic');
          // Round the GLASS to the same arc the CSS panel uses, or the corners
          // show bare square glass outside the panel's 24px curve.
          if (!mercury) backdrop.setShape(win, { x: 0, y: 0, radius: PANEL_RADIUS });
        } catch {}
      }
      // _sendWhenLoaded, NOT a bare send: on the FIRST expand the renderer is
      // often still loading, and a bare send is dropped on the floor. The
      // renderer then never sets body.qm-glass, so the panel keeps its opaque
      // pre-glass fill and the strip reads as a flat dark box instead of glass —
      // for the whole session, since nothing re-sends until the next expand.
      state.stripGlass = true;
      _sendWhenLoaded(win, 'strip-glass', true);
      _sendWhenLoaded(win, 'glass:ladder-live', _ladderLiveWanted());
    },
    settle: (mercury) => {
      if (mercury) {
        // GLASS FIRST, BOUNDS SECOND — and the shape is the coordinate-free
        // full-bleed literal, whose omitted w/h the native side resolves against
        // the LIVE client rect. That is what makes the swap safe: it is correct
        // for the stage before the resize AND for the panel after it, so the
        // worst case is one frame of acrylic slightly LARGER than the content (a
        // rim). Bounds first would offset the clip by (to − stage) inside the
        // new window and paint strip text onto the bare desktop, which is the
        // one direction that must never happen.
        try { backdrop.setShape(win, { x: 0, y: 0, radius: PANEL_RADIUS }); } catch {}
      }
      try { win.setBounds(to); } catch {}            // land exactly on target
    },
  });
  // The reveal makes the window focusable — catch the panel-key accessory
  // demotion the moment the expand kicks off, not just at the settle.
  assertRegularPolicy('expand');
  // Keep the pill renderer's stripOpen flag in sync for EVERY open path (hotkey,
  // command auto-open, alwaysShow) — not just the pill's own app-icon click.
  // Without this the flag desynced and the app-icon needed two clicks: the first
  // fired a no-op close (flag stuck true), only the second actually opened.
  win.webContents.send("strip-state-changed", { open: true });
  win.webContents.send("strip-animate-in");
  pushAppContextToStrip();
  _deliverPendingStripUserMessage(win);
}

// Replaces the old close paths (toggleMiniStrip's close branch, close-strip /
// minimize-strip IPC, pill-close-strip) — shrinks the window back into the
// pill via the morph. `animateOut` is the hotkey toggle's 'strip-animate-out'.
//
// `tidy` sends 'strip-closed' once the window has landed: the strip drops what
// belonged to that opening (the attached file, which main drops here too, the
// status line, the fade timer) and KEEPS THE CHAT. It used to be `reset`,
// which sent 'strip-reset' and emptied the thread, and the reopen rebuilt it
// from the server's active conversation, which a strip chat never sets: "it
// opened a new chat. empty chat" (2026-11-04, lib/stripChat.js). Closing never
// ends a chat now; the + does.
function collapseStrip(store, { tidy = false, animateOut = false, onCollapsed } = {}) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) { if (onCollapsed) onCollapsed(); return; }
  if (state.pillViewMode !== 'expanded') { if (onCollapsed) onCollapsed(); return; } // already collapsed
  // BEFORE `_fromNow` below, not just inside `_runSurfaceMorph`. The collapse
  // reads the strip's live bounds several lines from here to decide where the
  // animation starts, and an open shade makes that rect 56px too tall.
  try { require('../ipc/notifyBud').abort('collapse'); } catch { /* ignore */ }
  if (animateOut) win.webContents.send("strip-animate-out");
  // The box on screen right now, and the pill-end shape to land on.
  //
  // `_surfaceRect()`, NOT `_barRect()` — the SAME endpoint helper expand starts
  // from. Expand was fixed to use the live rung and collapse never was, so the
  // two directions did not describe the same pill: a collapse whose ladder is
  // about to settle on a hovered 132x46 or a wider busy rung animated the clip
  // to the resting 46x7 anyway and then snapped at the settle. `_surfaceRect`
  // falls back to `_barRect` for the panel/unknown rung, which is the ordinary
  // case, so this is the bar exactly when the bar is right.
  const _fromNow = win.getBounds();
  // ── ONE ANIMATION: COLLAPSE IN PLACE, ALWAYS MERCURY ────────────────────────
  //
  // The old window-resize tween only ever appeared because a CROSS-MONITOR
  // collapse — strip on display A, the pill's resting display now B (the cursor
  // hopped while the strip was open) — makes Mercury's stage span BOTH screens,
  // which _mercurySpec rejects as "travel, not growth" and hands to the tween.
  // That is the janky animation, and it fired constantly on a multi-monitor
  // desktop.
  //
  // So the collapse is pinned to the display the STRIP IS ON: `from` and `to`
  // then share a monitor, the stage is an ordinary ~1.07x of the panel, and
  // Mercury runs every time. The pill rests on the monitor you were working on;
  // the cursor-follow re-homes it to another display later when it is idle,
  // which is a plain move, not a morph. `_surfaceRect`/`_fullPillRect` read
  // `_pillDisplay()`, which honours this id first.
  try {
    const _c = _fromNow;
    const _d = screen.getDisplayNearestPoint({
      x: Math.round(_c.x + _c.width / 2),
      y: Math.round(_c.y + _c.height / 2),
    });
    if (_d) state.floatingPillLastDisplayId = _d.id;
  } catch { /* fall back to whatever _pillDisplay resolves */ }

  // ── DECIDE THE RESTING SIZE ONCE, SO THE MORPH AND THE SETTLE AGREE ──────────
  //
  // "It becomes a big pill, then a small pill." The collapse used to animate the
  // glass down to `_surfaceRect()` — the rung the pill was on BEFORE the strip
  // opened, often the 132x46 hovered pill (stale, because the renderer stops
  // reporting rungs while expanded). Then the settle, 360ms later, shaped the
  // glass INSTANTLY from `state.pillRung` as it is NOW — the 46x7 bar when the
  // cursor is not on the pill. Two different targets, and the settle is a hard
  // snap: the box lands as a big pill and jumps to a small one.
  //
  // The resting size is knowable right here: is the cursor over where the pill
  // will land? If yes it rests as the hovered pill; if no, as the bar. Decide it
  // ONCE, pin `state.pillRung` to it (the renderer is silent through the morph,
  // so nothing overwrites it), and BOTH the morph target below AND the settle's
  // `_setCollapsedGlass` read that same rung. They can no longer disagree, so
  // there is no second step. A later hover change eases bar⇄pill on the ladder,
  // which is a smooth transition, not this snap.
  try {
    // BAR STRAIGHT TO PANEL. A close always lands on the resting BAR, never the
    // hover-pill — the pill is a DELIBERATE hover, not an automatic bracket of
    // the close. The old code pinned the pill whenever the cursor happened to be
    // where it lands, so a collapse became panel→bar (Mercury) and then, 0.9s
    // later, bar→pill (the hover ladder) because the cursor never moved — the
    // "shrinks small, then a pill pops back" two-step, straight out of the logs.
    // Read from the ladder, not repeated here — this was the third place the
    // bar's size was written down, and it silently disagreed with the other two
    // the moment the sliver was resized.
    //
    // …UNLESS DICTATION IS STILL LIVE. Closing the strip mid-dictation used to
    // land on this bar like any other close, shrinking the box to the 7px sliver
    // while the mic kept running — so the live waveform was invisible until a
    // hover re-rendered the pill (issue 7: "does not appear until I hover"). The
    // renderer is already in LISTENING (it resists the hover-collapse), so the
    // only thing missing was the resting SHAPE: pin the matching 132x46 listening
    // rung and glass + content both land as the dictation pill, on screen at
    // once. It self-corrects to the bar when dictation ends — onStripMicIdle →
    // IDLE reports the bar rung straight back.
    // `pillListening` is the RENDERER'S own LISTENING state, and the only signal
    // that covers every recording path — dictation AND command, however started.
    // The two flags beside it are narrower (the hotkey's floatingPillRecording,
    // the command mic's stripMicRecording) and are kept only as a belt: the
    // strip's dictation button sets neither, which is why the pill used to
    // collapse to a silent sliver until a hover woke it.
    const _dictating = !!(state.pillListening || state.floatingPillRecording || state.stripMicRecording);
    state.pillRung = _dictating
      ? { rung: 'dictation', ...surfaceGeometry.RUNGS.dictation }
      : { rung: 'bar', ...surfaceGeometry.RUNGS.bar };
    // MAIN'S MODEL ONLY — the renderer is deliberately NOT told here, because a
    // `pill-hover false` lands as collapsePill() → QMSurface.setState('bar') on
    // a window this morph currently owns. It is told by the hover tick instead,
    // the moment the cursor is genuinely off the pill, and `pillHoverSent`
    // remembers across this gap that the renderer still holds `true`.
    state.pillHoverOpen = false;
    state.pillHoverSince = 0;
    // …and BLOCK the tracker from re-opening the pill until the cursor actually
    // LEAVES the zone. Otherwise the tracker re-detects the still-parked cursor
    // on its next tick and eases bar→pill again — the same second motion. Once
    // the cursor leaves and returns, that is a deliberate hover and the pill
    // eases open on its own (one motion), which is the behaviour we want to keep.
    state.pillHoverBlockedUntilLeave = true;
  } catch { /* leave the live rung; worst case is the old behaviour */ }
  const _pillTo = _surfaceRect();
  _runSurfaceMorph(win, 'collapse', _fromNow, _pillTo, {
    beforeBox: (mercury) => {
      try { win.setFocusable(false); } catch {}
      if (mercury) {
        // The stage is wider and taller than the panel and mostly empty; clicks
        // in that margin must fall through rather than land on the strip
        // window. _restoreCollapsedChrome re-asserts the same thing at the
        // settle.
        try { win.setIgnoreMouseEvents(true, { forward: true }); } catch {}
      }
    },
    settle: (mercury) => {
      const want = _fullPillRect();
      // The shrink has landed on the pill's exact rect, so glass can go now —
      // dropping it earlier would have shown a hard-edged panel mid-shrink.
      if (process.platform === 'darwin') _setStripVib(win, null);
      else if (process.platform === 'win32' && !backdrop.isNativeShape(win)) { try { _clearWcaAccentPolicy(win); _applyDwmRoundedCorners(win, false); } catch {} }
      // NATIVE PATH: the glass does not go out with the panel. The composition
      // visual stays attached (detaching per morph would rebuild the whole tree
      // twice a minute) and is RE-SHAPED to the collapsed pill's capsule, which
      // is what gives the resting/hovered pill the same acrylic as the strip.
      //
      // ORDER MATTERS ON WINDOWS: _restoreCollapsedChrome calls
      // setResizable(false), and that re-applies the window style — which
      // restores the size Windows remembered from before, silently undoing a
      // setBounds made just before it. That is exactly what stranded the
      // collapsed window at the strip's size (380x280 in the field log) with
      // the pill's bottom edge off-screen. Chrome first, bounds second.
      //
      // GLASS vs BOUNDS IS FORKED BY ENGINE — the mirror of expand's rule, in
      // the opposite order, because the collapsed shape is NOT coordinate-free
      // (it is a capsule at an offset inside a 300x130 window) and the two
      // engines leave the window at very different sizes here:
      //
      //  · WINDOW TWEEN — the window is the 46x7 bar. A pill-relative capsule
      //    applied first falls OUTSIDE that box, so it simply is not drawn:
      //    the documented cheap artefact, a frame of missing glass, and the
      //    clip is already correct the instant the window grows to 300x130.
      //  · MERCURY — the window is the STAGE, hundreds of px in both axes. The
      //    same pill-relative capsule lands INSIDE it, far from the pill: a
      //    misplaced 46x7 acrylic sliver floating in the middle of the screen.
      //    That is the artefact the field capture shows. Setting the bounds
      //    first instead leaves the last key frame's stage-relative clip on a
      //    window that is now 300x130 — and because the stage reaches far
      //    ABOVE the pill, that clip sits below the new window's bottom edge
      //    and is not drawn either. Same cheap artefact, one frame, then the
      //    capsule lands.
      if (mercury) {
        _restoreCollapsedChrome(win);
        try { win.setBounds(want); } catch {}
        if (!_setCollapsedGlass(win, want)) _clearGlassFlag(win);
      } else {
        if (!_setCollapsedGlass(win, want)) _clearGlassFlag(win);
        _restoreCollapsedChrome(win);
        try { win.setBounds(want); } catch {}
      }
      // ALWAYS restore opacity. The retired settle carried this with a hard-won
      // note: a window left at opacity 0 is isVisible() yet fully transparent,
      // so every later toggle acts on an invisible window and reads as a dead
      // hotkey — exactly the "I can't see the pill" symptom.
      try { win.setOpacity(win._targetOpacity ?? 1); } catch {}
      if (process.platform === 'darwin') assertRegularPolicy('collapse-settle');
    },
    afterSettle: () => {
      // THE TIDY-UP LANDS HERE, NOT AT THE START OF THE COLLAPSE.
      //
      // It clears the file badge ("[file] Cleared" in the log). When this was
      // the reset that emptied the thread, sending it up front made the WAAPI
      // content fade ramp 1→0 over an ALREADY EMPTY panel: a blank glass box
      // did the neck and the drop. Once the window has landed, nothing the
      // fade is bracketed for changes under it.
      //
      // Only reached when this collapse was not superseded — re-expanding
      // mid-shrink is a change of mind.
      if (tidy) { try { win.webContents.send('strip-closed'); } catch {} }
      // Keeps the pill renderer's stripOpen flag in sync — without it the pill's
      // app icon needs two clicks to reopen (the first fires a no-op close).
      try { win.webContents.send('strip-state-changed', { open: false }); } catch {}
      // If the pill is meant to be on screen, make sure it actually IS. A window
      // that got hidden earlier (or never re-shown) stays hidden forever
      // otherwise, which presents exactly as "the pill is gone".
      if (!state.pillHiddenWhenIdle && !win.isVisible()) { try { win.showInactive(); } catch {} }
      console.log('[winmgr] collapse landed ' + JSON.stringify({
        bounds: win.getBounds(),
        visible: win.isVisible(),
        opacity: win.getOpacity(),
        hiddenWhenIdle: !!state.pillHiddenWhenIdle,
      }));
      // …and re-assert once more after the style change has definitely settled:
      // on Windows the restore can land a tick AFTER setResizable returns, so a
      // single setBounds isn't always the last word. Deliberately longer than
      // MORPH_SETTLE_HOLD_MS so _applyCollapsedGlass's mid-morph guard is open
      // again by the time this runs.
      setTimeout(() => {
        if (win.isDestroyed() || state.pillViewMode !== 'collapsed') return;
        const want = _fullPillRect();
        const got = win.getBounds();
        if (got.width !== want.width || got.height !== want.height) {
          try { win.setBounds(want); } catch {}
          console.log(`[winmgr] pill bounds re-asserted ${got.width}x${got.height} \u2192 ${want.width}x${want.height}`);
        }
        // The window's box is the capsule's frame of reference, so any re-assert
        // has to re-shape the glass with it.
        _applyCollapsedGlass(win);
      }, 80);
      // floatingBtnEnabled was turned off while the strip was open — setPillVisible
      // defers the hide until the collapse lands, which is now.
      if (state.pillHiddenWhenIdle) { try { win.hide(); } catch {} }
      if (onCollapsed) { try { onCollapsed(); } catch {} }
    },
  });
}

function isMainWindowVisible() {
  return state.mainWindow && state.mainWindow.isVisible() && !state.mainWindow.isMinimized();
}

// Replaces toggleMiniStrip. Was keyed off win.isVisible() to tell collapsed
// from expanded — that no longer works now the window is on-screen in both
// states, so this uses state.pillViewMode instead (kept in sync by
// expandStrip/collapseStrip and the morph settle).
function togglePill(store) {
  if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) {
    // Capture selected text before creating the singleton so the user's app
    // still has focus when the Ctrl+C keystroke fires. Shouldn't normally
    // happen — createPillWindow runs at startup — but expandStrip's own
    // lazy-create covers it either way.
    state.pendingScreenContextPromise = getSelectedText().then(sel => sel || null);
    expandStrip(store, { screenContext: "", mode: "command" });
    return;
  }
  if (state.pillViewMode === 'expanded') {
    // Recovery: a wedged morph can leave the window shown but fully
    // transparent. To the user the strip is CLOSED — toggling an invisible
    // window forever reads as a dead hotkey. Reveal it instead of hiding.
    if (state.miniStripWindow.getOpacity() < 0.05) {
      try { state.miniStripWindow.setOpacity(state.miniStripWindow._targetOpacity ?? 1); } catch {}
      state.miniStripWindow.webContents.send("strip-animate-in");
      pushAppContextToStrip();
      return;
    }
    collapseStrip(store, { tidy: true, animateOut: true });
  } else {
    // Capture selected text before the strip gains focus — the user's app is
    // still active at this point. showInactive() keeps the strip non-focused.
    state.pendingScreenContextPromise = getSelectedText().then(sel => sel || null);
    expandStrip(store, { screenContext: "", mode: "command" });
  }
}

// True while an intentional main-window activation (from an all-Spaces surface
// like the strip or pill) is settling. The strip's always-on-top-changed
// handler checks this to avoid the setAlwaysOnTop re-assert that would relocate
// the strip to its home Desktop and bounce the user off the Space they were
// just switched to.
function _isMainActivationInFlight() {
  return typeof state._mainActivationUntil === 'number' && Date.now() < state._mainActivationUntil;
}

// Show + focus the main window for navigation kicked off from an all-Spaces
// surface (a strip rule/note card, the floating pill's View buttons). The main
// window lives on its OWN Desktop, so focusing it makes macOS switch Spaces —
// which is what we want. We arm _isMainActivationInFlight FIRST so the strip's
// always-on-top-changed handler, fired by that same Space switch, re-asserts
// all-Spaces without setAlwaysOnTop and doesn't yank the user straight back to
// the strip's home Desktop. Returns false if there's no live main window.
/**
 * The main window's × and Alt+F4 on Windows (2026-11-09): off the taskbar,
 * still running in the tray. "if a user hits the "x" button, it should remove
 * the app from the list of apps on the bottom windows opened app. but continue
 * to run on the running apps visible on the app tray". It minimized before ("so
 * the app stays accessible without forcing the user to hunt through the system
 * tray"), which kept its button on the taskbar. Every way back shows it: a
 * click on the tray icon (activateMainWindow), the app's shortcut or exe again
 * (ipc/auth.js second-instance), the hotkeys. With no tray to come back to it
 * minimizes, as before. macOS and Linux keep their own close.
 *
 * The glass goes solid first, as for a minimize (DWM suspends acrylic while it
 * animates a window away); 'show' lifts it (createOverlayWindow). The first
 * time, the tray says the app is still running: Windows 11 tucks a new tray
 * icon under the ^ by the clock, where nobody looks for an app that vanished.
 */
async function hideMainToTray(store) {
  const win = state.mainWindow;
  if (!win || win.isDestroyed()) return;
  const tray = state.tray;
  const trayUp = !!tray && !(typeof tray.isDestroyed === 'function' && tray.isDestroyed());
  if (state._shieldMainWindowSolid) {
    try { await state._shieldMainWindowSolid(); } catch {}
  }
  if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
  if (!trayUp) { state.mainWindow.minimize(); return; }
  if (state._shieldMainWindowSolid) state._mainShieldedForHide = true;
  state.mainWindow.hide();
  _sayStillRunning(store);
}

function _sayStillRunning(store) {
  try {
    if (!store || store.get('trayHintShown')) return;
    if (!state.tray || typeof state.tray.displayBalloon !== 'function') return;
    const brand = require('./brand');
    state.tray.displayBalloon({
      title: brand.text('QuickMind is still running'),
      content: brand.text('Its icon is in the system tray by the clock (under ^ if you do not see it). Click it to open QuickMind; right-click it to quit.'),
      iconType: 'none',
      noSound: true,
      respectQuietTime: true,
    });
    store.set('trayHintShown', true);
  } catch (e) { console.warn('[tray] the still-running notice failed:', e && e.message); }
}

function activateMainWindow() {
  if (!state.mainWindow || state.mainWindow.isDestroyed()) return false;
  if (process.platform === 'darwin') state._mainActivationUntil = Date.now() + 1200;
  state._overlayUserHidden = false; // an intentional activation ends any deliberate hide
  if (state.mainWindow.isMinimized()) state.mainWindow.restore();
  state.mainWindow.show();
  state.mainWindow.focus();
  return true;
}

/**
 * Repaint the glass on every live surface with a NEW alpha, without a restart.
 *
 * The tint was tunable already — `QM_GLASS_TINT=r,g,b,a` and relaunch — because
 * it is "a judgement about pixels on a machine I cannot see". A slider is that
 * same judgement with the relaunch taken out, which is the difference between
 * finding the right number and giving up around the third restart.
 *
 * ONE ENGINE PER WINDOW, never both. A window on the composition backdrop gets
 * its sprite re-sent; a window on WCA gets its accent policy re-applied.
 * Painting both is how you end up with two glass layers stacked on one surface,
 * which is a bug this codebase has already paid for once.
 *
 * macOS took a different route rather than a no-op. The MATERIAL there really
 * is a name (NSVisualEffectMaterialPopover) with no alpha — but the shade the
 * eye actually reads is a CSS colour on top of it, and that is an ordinary
 * number. So darwin drives the same slider through the renderer instead, and
 * the row is live on both platforms. See `_applyMacGlassTint`.
 */
function applyGlassTint(alpha) {
  if (process.platform === 'darwin') return _applyMacGlassTint(alpha);
  const a = backdrop.setGlassAlpha(alpha);
  if (process.platform !== 'win32') return a;
  for (const win of [state.mainWindow, state.miniStripWindow]) {
    if (!win || win.isDestroyed()) continue;
    // Electron's own acrylic (lib/winMainGlass.js) has no tint to set, and the
    // WCA accent pushed onto it is what turned the window black.
    if (win === state.mainWindow && state.mainWindowGlassMode === 'system') continue;
    try {
      if (backdrop.isNativeShape(win)) backdrop.setMaterial(win, 'acrylic');
      else _applyWcaAccentPolicy(win);
    } catch { /* a window mid-teardown repaints itself on next show */ }
  }
  return a;
}

/**
 * macOS leg of the glass slider — pushes the shade to the two renderers that
 * own it, because on darwin the tint lives in CSS rather than in a window
 * attribute (backdrop.js, "the shade is CSS" note).
 *
 * The overlay and the strip get DIFFERENT alphas, related by a fixed ratio:
 * `macStripAlpha` keeps the documented gap between a full window and a 300px
 * capsule instead of forcing one number onto two very different surfaces.
 *
 * Fire-and-forget `send`, not `invoke`, for the same reason the Windows leg is
 * one-way: this runs on every frame of a drag and a repaint needs nothing back.
 */
function _applyMacGlassTint(alpha) {
  // 0..1 (lib/glassShade.js); 0 is the bare glass.
  const glassShade = require('./glassShade');
  const _t = glassShade.clampT(alpha);
  const a = _t === null ? backdrop.MAC_OVERLAY_ALPHA_DEFAULT : _t;
  // Remember it in the one place every OTHER reader looks. The Windows leg has
  // always called setGlassAlpha and the mac leg never did, so _glassTint.a —
  // which applyNativeTint and macStripShadeCss read — held the DEFAULT alpha on
  // mac no matter where the slider stood. Invisible while nothing on mac read
  // it; the native tint reads it.
  backdrop.setGlassAlpha(a);
  const push = (win, payload) => {
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send('glass:tint-css', payload); } catch { /* mid-teardown */ }
  };
  // The overlay has ONE ground (--bg-base); the strip has three, and which one
  // is on screen depends on body.qm-glass. See backdrop.macStripVars.
  // The FINISHED colour, through the same function as the strip, so the two
  // are identical by construction; `alpha` is the dark part alone, which the
  // fullscreen rule in css/overlay/01-tokens.css derives from.
  const _mainShade = glassShade.shade(a, { liquid: !!state.mainWindowLiquidGlass });
  push(state.mainWindow, { css: glassShade.css(a, { liquid: !!state.mainWindowLiquidGlass }), alpha: _mainShade.darkA });

  // ── NATIVE FIRST, CSS AS THE FALLBACK ─────────────────────────────────────
  // For windows on the composition engine the tint now lives INSIDE the glass
  // (backdrop.applyNativeTint): a colour layer under the same mask as the
  // blur, so the two cannot desynchronise — the whole "two things on the pill"
  // family becomes unbuildable rather than fixed. When the native layer takes
  // the colour, the CSS shade for that window is pushed as TRANSPARENT — the
  // var stays DEFINED, which is what routes every `var(--qm-glass-shade, X)`
  // fallback in the stylesheets to "paint nothing" instead of to X. A window
  // whose binary predates setTint keeps the CSS shade, byte for byte.
  const stripNative = backdrop.applyNativeTint(state.miniStripWindow);
  if (state._lastNativeTintOk !== stripNative) {
    state._lastNativeTintOk = stripNative;
    console.log(`[winmgr] native glass tint ${stripNative ? 'ACTIVE — CSS shade disarmed (pushed transparent)' : 'unavailable — CSS shade in charge'}`);
  }
  const stripVars = backdrop.macStripVars(a);
  if (stripNative) stripVars['--qm-glass-shade'] = 'transparent';
  push(state.miniStripWindow, { vars: stripVars });

  // The acrylic popups are strip-sized, so they take the strip's shade — by
  // the same native-first rule, one window at a time. A popup on Liquid Glass
  // (liquidGlass.applyToPopup) has no vibrancy to hold a native tint: it wears
  // the main window's ground in CSS, through the variables its page reads.
  for (const w of [state.notifWindow, state.contextPickerWindow, state.transformsWindow, state.accountWindow]) {
    if (w && !w.isDestroyed() && w._qmLiquidGlass) { push(w, { vars: liquidGlass.popupVars(a) }); continue; }
    const native = backdrop.applyNativeTint(w);
    push(w, { vars: { '--qm-glass-shade': native ? 'transparent' : glassShade.css(a, { liquid: backdrop.isMacLiquidGlass() }) } });
  }
  return a;
}

module.exports = {
  attachContextMenu,
  applyGlassTint,
  ensureDockIcon,
  reassertAnchorOverlaySpace,
  assertRegularPolicy,
  setPillBusyWidth,
  resetPillWidth,
  setStripScale,
  setUiScaleMode,
  applyUiScale,
  STRIP_SCALE_MIN,
  STRIP_SCALE_MAX,
  STRIP_SCALE_DEFAULT,
  refreshPillGlass,
  activateMainWindow,
  hideMainToTray,
  PILL_W,
  PILL_H,
  STRIP_DEFAULTS,
  DEFAULT_WINDOW_BOUNDS,
  placeMainWindowAfterSignIn,
  pillPositionFor,
  // Where the pill is on screen right now: the Assistant's hand leaves from it
  // and comes back to it (ipc/assistant.js).
  pillScreenRect: () => _surfaceRect(),
  setPillAnchor,
  startPillDrag,
  endPillDrag,
  startFloatingPillDisplayTracking,
  createPillWindow,
  destroyPillWindow,
  setPillVisible,
  notifyFloatingBtn,
  createTray,
  activateOverlay,
  createOnboardingWindow,
  createOverlayWindow,
  expandStrip,
  collapseStrip,
  isMainWindowVisible,
  togglePill,
  applyRoundedRegion: _applyRoundedRegion,
  applyStripClipRegion: _applyStripClipRegion,
  // _fadeInStrip/_morphInStrip/_morphOutStrip are no longer exported: every
  // former external caller went through the old createMiniStripWindow/
  // toggleMiniStrip/pill-open-strip/pill-close-strip paths, which are now
  // expandStrip/collapseStrip/togglePill (exported below) — those are the
  // only entry points that should ever kick off a morph, so the raw tween
  // primitives stay internal.
  _applyNativeMacOverlay,
  setGlassDisabled,
  isGlassDisabled,
  // Apply native acrylic (WCA + DWM rounded corners) to an arbitrary window —
  // used by the context-picker window so it matches the strip/overlay glass.
  // opts.noRound skips DWM rounded corners (which also drops the DWM corner
  // shadow) — used by the small memory dock so it relies on its CSS border-radius.
  applyAcrylic: (win, opts) => { try { _applyWcaAccentPolicy(win); if (!(opts && opts.noRound)) _applyDwmRoundedCorners(win); } catch {} },
  // Remove WCA acrylic so the window honors plain transparency again. Used by
  // windows that collapse to a small click-through state (e.g. the QuickDot dot)
  // — without this the frosted rectangle would linger behind the tiny dot.
  clearAcrylic: (win) => {
    if (!_winRgn || !win || win.isDestroyed()) return;
    try {
      const hwnd = Number(win.getNativeWindowHandle().readBigInt64LE(0));
      // AccentState 0 = ACCENT_DISABLED → no blur, fully transparent.
      const ap = { AccentState: 0, AccentFlags: 0, GradientColor: 0, AnimationId: 0 };
      _winRgn.setWca(hwnd, [{ Attribute: 19, pvData: [ap], cbData: 16 }]);
    } catch (_e) { console.error('[wca] clear error:', _e.message); }
  },
};

// ── RETIRED — kept for the isSupported()==false fallback, see qm-backdrop migration ──
// The legacy two-window pill⇄strip "spring flight" morph engine was deleted
// (superseded by the surface morph: css/surface-morph.css + surface-state.js,
// driven directly by expandStrip/collapseStrip). _fadeInStrip was its non-morph
// reveal path and is preserved VERBATIM below — it is the intended degraded
// fallback for when the backdrop surface reports isSupported() === false.
// Restoring it also needs: 'strip-view-mode' (still live in preload-strip.js and
// the renderer's onViewMode handler) and _sendWhenLoaded/_setStripVib/
// _applyWcaAccentPolicy/_applyDwmRoundedCorners/STRIP_MIN_W — all still present.
//
// /** Smooth fade-in, used to reveal the single window as the EXPANDED strip
//  *  (see _revealStrip — the cold-GPU first reveal, or an explicit noMorph
//  *  caller like a launch-time "always show strip"). Unlike the morph, a fade
//  *  doesn't tween bounds at all — `to` (the strip's target resting bounds) is
//  *  applied once, up front, while the window is momentarily invisible (the
//  *  same "opacity 0 while I move it" trick the morph uses, just without a
//  *  per-frame flight). */
// let _fadeInTimer = null;
// function _fadeInStrip(to) {
//   const win = state.miniStripWindow;
//   if (!win || win.isDestroyed()) return;
//   if (_fadeInTimer) { clearInterval(_fadeInTimer); _fadeInTimer = null; }
//
//   const targetOpacity = win._targetOpacity ?? 1;
//   win.setOpacity(0);
//   // Borrow the morph guard while repositioning invisibly, so the resize/moved
//   // handlers don't mistake this one-time placement for a user drag/resize —
//   // mirrors _settleMorph's own trailing clear.
//   state.stripMorphing = true;
//   try { win.setFocusable(true); } catch {}
//   try { win.setResizable(true); } catch {}
//   try { win.setMinimumSize(STRIP_MIN_W, STRIP_MIN_H); } catch {}
//   try { win.setMaximumSize(635, 1020); } catch {}
//   try { win.setIgnoreMouseEvents(false); } catch {}
//   if (to) { try { win.setBounds(to); } catch {} }
//   state.pillViewMode = 'expanded';
//   // No 'strip-morph' messages ride the fade path — this dedicated signal is
//   // what flips the renderer's DOM from the collapsed pill to the strip (see
//   // onViewMode in ipc-handlers.js).
//   _sendWhenLoaded(win, 'strip-view-mode', 'expanded');
//   win.showInactive();
//   setTimeout(() => { state.stripMorphing = false; }, 150);
//
//   let op = 0;
//   _fadeInTimer = setInterval(() => {
//     if (!win || win.isDestroyed()) { clearInterval(_fadeInTimer); _fadeInTimer = null; return; }
//     op = Math.min(op + 0.08, targetOpacity);
//     win.setOpacity(op);
//     if (op >= targetOpacity) {
//       clearInterval(_fadeInTimer);
//       _fadeInTimer = null;
//       // Re-assert vibrancy after fade — macOS compositor drops it during setOpacity animation
//       if (process.platform === 'darwin') _setStripVib(win, 'hud');
//       else if (process.platform === 'win32') try { _applyWcaAccentPolicy(win); _applyDwmRoundedCorners(win, true); } catch {}
//     }
//   }, 16);
// }
