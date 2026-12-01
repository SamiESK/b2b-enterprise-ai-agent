'use strict';

/**
 * permissionCoach.js — the "drag QuickMind into the list" helper bar.
 *
 * macOS has three grants QuickMind needs that have NO prompt API — the user
 * lands in System Settings and must act by hand (toggle the app on, or add it
 * with "+"/drag): Accessibility, Screen Recording, Full Disk Access. For
 * those, opening the pane and hoping is terrible UX. This module floats a
 * small always-on-top bar at the bottom of the screen while the pane is open:
 *
 *   ┌──────────────────────────────────────────┐
 *   │ ↑  Drag to the list above            ✕   │
 *   │    to allow Accessibility                │
 *   │  ┌────────────────────────────────────┐  │
 *   │  │ [icon] QuickMind                   │  │   ← native file-drag of the
 *   │  └────────────────────────────────────┘  │     .app bundle (startDrag)
 *   └──────────────────────────────────────────┘
 *
 * Dropping the chip on the pane's list adds the app (System Settings accepts
 * an app-bundle drop in every TCC list). A 900ms poll watches the grant —
 * however it happens, drag OR toggle — then the bar flips to a success toast
 * ("Accessibility enabled — You can close System Settings.") and dismisses
 * itself. Consents that ARE native popups (mic, Automation, Speech) never
 * show this bar; the OS dialog is already the right UX there.
 *
 * The bar is pure presentation + one drag source. It never grants anything
 * itself and polls with the same no-prompt status reads the rest of the app
 * uses — showing it can't trigger a consent dialog.
 */

const path = require('path');

/** What System Settings calls the Screen Recording pane on this macOS. */
function _screenPaneName() {
  try {
    const major = parseInt(String(require('os').release()).split('.')[0], 10);
    if (major >= 24) return 'Screen & System Audio Recording';   // macOS 15+
  } catch {}
  return 'Screen Recording';
}

// Which permissions get a coach, what the bar says, and how to poll the grant
// without prompting. Keys are the app's permission kinds (permissionGuard /
// check-permissions vocabulary). Anything not listed here is popup-style and
// must never show the bar.
const COACH = {
  accessibility: {
    label: 'Accessibility',
    granted() {
      try { return require('electron').systemPreferences.isTrustedAccessibilityClient(false); }
      catch { return false; }
    },
  },
  screen: {
    // The pane was renamed in macOS 15 (Darwin 24) to say what it also gates:
    // the system-audio capture that hears the other side of a meeting. The bar
    // must say what the Settings window says, or the user looks for a row that
    // is not there.
    label: _screenPaneName(),
    // ── THE GRANT CANNOT BE SEEN BY THE PROCESS THAT ASKED FOR IT ────────────
    // macOS binds Screen Recording at process start. Drop the app into the
    // list and this very check keeps returning 'denied' for the whole life of
    // the process — macOS shows its own "quit and reopen" prompt for exactly
    // this reason. So the poll below can never succeed, the bar never flips to
    // its success toast, and the onboarding card keeps saying "Grant access"
    // no matter how many times you drag it in ("it doesn't actually allow the
    // permission, it still asks me to grant permission again").
    //
    // Nothing in-process can fix that. The bar offers a Restart button
    // instead, and the new process reads the grant that is already there.
    relaunch: true,
    granted() {
      try { return require('electron').systemPreferences.getMediaAccessStatus('screen') === 'granted'; }
      catch { return false; }
    },
  },
  fullDisk: {
    label: 'Full Disk Access',
    relaunch: true,   // same story — TCC evaluates FDA at process start
    // No status API either — probe protected files, same recipe as
    // ipc/auth.js's _hasFullDiskAccess (duplicated on purpose: auth.js keeps
    // its probe private and this module must stay requireable on its own).
    granted() {
      if (process.platform !== 'darwin') return true;
      const fs = require('fs');
      const os = require('os');
      const probes = [
        path.join(os.homedir(), 'Library', 'Messages', 'chat.db'),
        path.join(os.homedir(), 'Library', 'Application Support', 'com.apple.TCC', 'TCC.db'),
        path.join(os.homedir(), 'Library', 'Safari', 'Bookmarks.plist'),
      ];
      for (const p of probes) {
        try { if (fs.existsSync(p)) { fs.closeSync(fs.openSync(p, 'r')); return true; } } catch {}
      }
      return false;
    },
  },
};

let _win = null;
let _kind = null;
let _poll = null;
let _autoClose = null;
let _openTimer = null;   // the deferred build — see showPermissionCoach
let _freshWindow = false;   // this call created the window ⇒ its page is NOT up yet
let _ipcWired = false;

/** The bundle QuickMind itself lives in — QuickMind.app packaged, the patched
 *  dev Electron.app otherwise. */
function _ownBundlePath() {
  const m = process.execPath.match(/^(.*?\.app)\/Contents\/MacOS\//);
  return m ? m[1] : process.execPath;
}

/** Dev runs are TCC-attributed to the app that spawned the terminal (VS Code,
 *  Terminal…) — macOS's RESPONSIBLE-PROCESS rule. Dragging the Electron
 *  bundle in adds a row whose toggle doesn't govern the dev process at all
 *  ("I am testing this with VS Code, so the permissions don't match"). Walk
 *  the ancestor processes for the outermost .app bundle; that is the identity
 *  the grant has to land on. */
function _responsibleBundlePath() {
  try {
    const { execSync } = require('child_process');
    let pid = process.ppid;
    for (let hop = 0; hop < 12 && pid && pid > 1; hop++) {
      const out = execSync(`ps -o ppid=,comm= -p ${pid}`, { encoding: 'utf8' }).trim();
      const m2 = out.match(/^(\d+)\s+(.*)$/s);
      if (!m2) break;
      const m = m2[2].trim().match(/^(.*?\.app)\//);
      if (m && m[1] !== _ownBundlePath()) return m[1];
      pid = parseInt(m2[1], 10);
    }
  } catch {}
  return null;
}

/** What the drag hands System Settings. Packaged → always our own bundle.
 *  Dev → the responsible ancestor app when there is one, else our bundle
 *  (double-clicked dev Electron has no ancestor app and IS the identity). */
function _targetBundlePath() {
  try { if (require('electron').app.isPackaged) return _ownBundlePath(); } catch {}
  return _responsibleBundlePath() || _ownBundlePath();
}

/** The name System Settings shows for a bundle: its DISPLAY name, not its
 *  folder name — the patched dev Electron.app is displayed as "QuickMind"
 *  (patch-electron-icon.js), and the chip must say what the row will say. */
function _displayNameFor(bundle) {
  const { execSync } = require('child_process');
  for (const key of ['CFBundleDisplayName', 'CFBundleName']) {
    try {
      const v = execSync(`/usr/libexec/PlistBuddy -c "Print :${key}" "${bundle}/Contents/Info.plist"`, { encoding: 'utf8' }).trim();
      if (v) return v;
    } catch {}
  }
  return bundle.endsWith('.app') ? path.basename(bundle, '.app') : 'QuickMind';
}

// The current drag target, resolved once per show so the chip, the drag, and
// the success toast can never disagree mid-flow.
let _target = null;
let _targetName = 'QuickMind';
let _targetIconImg = null;   // NativeImage for the native drag ghost
let _targetIconUrl = null;   // data URL for the chip <img>
let _granted = false;

function _prepTarget() {
  _target = _targetBundlePath();
  _targetName = _displayNameFor(_target);
  _targetIconImg = null;
  _targetIconUrl = null;
  // The chip wears the TARGET app's icon (VS Code when VS Code is what gets
  // granted) — a QuickMind icon on a VS Code drag would promise the wrong row.
  //
  // ── OUR OWN BUNDLE NEVER GOES THROUGH LaunchServices ───────────────────────
  // We SHIP this icon. Asking macOS to look it up is strictly worse: a
  // freshly-installed, unsigned build is not registered with LaunchServices
  // the first time someone opens it — precisely when this bar exists to be
  // seen — and an unregistered bundle resolves to the system's stand-in.
  // (app.getFileIcon is worse still: on macOS it answers for the file's TYPE,
  // the generic application icon for every .app, registered or not.)
  //
  // Reading the bundled asset is synchronous, always correct, full resolution,
  // and cannot trap. It also matches permission-coach.html's own fallback
  // <img>, so the chip never flickers from one icon to another.
  //
  // The lookup below is kept ONLY for the dev case, where the grant lands on
  // some OTHER app (VS Code, Terminal) whose icon we genuinely cannot know.
  if (_target === _ownBundlePath()) {
    try {
      const { nativeImage } = require('electron');
      // A company's app drags ITS icon into the list (lib/brand.js appImage).
      const own = require('./brand').appImage(path.join(__dirname, '..', 'assets', 'icons', 'dock-icon.png'));
      const img = own ? nativeImage.createFromPath(own) : null;
      if (img && !img.isEmpty()) {
        _targetIconImg = img;
        _targetIconUrl = img.resize({ width: 128, height: 128 }).toDataURL();
      }
    } catch {}
    return;
  }

  // The dev target's icon comes from the verified macOS resolver
  // (lib/macCapture.js resolveMacAppIcon): the bundle's own .icns, else
  // LaunchServices through AppleScript, each checked against the system's
  // stand-in. Not app.getFileIcon — on macOS that answers for the file's
  // content TYPE, the generic application icon for every .app, so a VS Code
  // grant wore a white square here (the same mistake Insights' app lists
  // exposed, 2026-10-25). That call was also THE CRASH once: asked for
  // size:'large' it trips a NOTREACHED on a thread-pool worker in packaged
  // builds, which took four attempts to find because the trap lands wherever
  // the main thread happens to be a few milliseconds later.
  // permission-coach.test.js keeps that history and pins 'large' out of every
  // file that runs on darwin.
  const target = _target;
  (async () => {
    try {
      const { resolveMacAppIcon } = require('./macCapture');
      const got = await resolveMacAppIcon(target);
      if (!got || !got.dataUrl || target !== _target) return;   // null: the resolver could not verify one; stale: a later _prepTarget
      const { nativeImage } = require('electron');
      const img = nativeImage.createFromDataURL(got.dataUrl);
      if (!img || img.isEmpty()) return;
      _targetIconImg = img;
      _targetIconUrl = img.resize({ width: 64, height: 64 }).toDataURL();
      _sendState(_granted);   // re-render with the real icon
    } catch {}
  })();
}

function _dragIcon() {
  if (_targetIconImg && !_targetIconImg.isEmpty()) return _targetIconImg.resize({ width: 64, height: 64 });
  const { nativeImage } = require('electron');
  const own = require('./brand').appImage(path.join(__dirname, '..', 'assets', 'icons', 'dock-icon.png'));
  const img = own ? nativeImage.createFromPath(own) : nativeImage.createEmpty();
  // startDrag requires an icon; oversized ones render as a huge ghost.
  return img.isEmpty() ? img : img.resize({ width: 64, height: 64 });
}

// ── THE CRASH FUSE ──────────────────────────────────────────────────────────
// Showing this bar has taken the packaged app down with a Chromium NOTREACHED
// (a hard SIGTRAP — no exception, nothing to catch). A user cannot be left
// with a "give permissions" button that kills the app every time they press
// it, so a marker file is dropped when the flow starts and removed once it has
// survived. A marker still on disk at the next launch means the last attempt
// never finished, and the coach permanently stands down. The permission flow
// itself is untouched: the explainer dialog and the Settings pane are what do
// the work; the coach is only the drag-helper bar on top of them.
//
// ── THE SETTLE DELAY IS THE WHOLE POINT ─────────────────────────────────────
// The first version of this fuse armed immediately before `new BrowserWindow`
// and cleared immediately after, and it never once caught the crash — because
// the crash was NOT on the main thread. It was an async icon load trapping on
// a Chromium thread-pool worker milliseconds later, long after the "safe"
// clear had already run.
//
// So the fuse now spans the whole flow and only clears after the bar has been
// up and alive for FUSE_SETTLE_MS. Anything that kills us inside that window —
// on any thread, sync or async — leaves the marker behind.
//
// Same shape as backdrop.js's unclean-shutdown force-disable, deliberately.
// To re-arm after a fix ships, delete the file the log names.
const FUSE_SETTLE_MS = 5000;
let _fuseSettle = null;

function _fusePath() {
  return path.join(require('electron').app.getPath('userData'), 'coach-window.fuse');
}
function _appVersion() {
  try { return require('electron').app.getVersion(); } catch { return '0'; }
}
/**
 * The step recorded by the attempt that never came back, or null.
 *
 * SCOPED TO THE BUILD THAT TRIPPED IT. A fuse means "this build kills the app
 * here", not "this app is cursed" — and installing a new build is precisely
 * the moment that stops being true. A sticky marker that outlived its bug
 * would silently suppress the bar in a fixed build and read as a second,
 * phantom failure. A version mismatch therefore clears it and re-arms.
 */
function _fuseTripped() {
  let raw;
  try { raw = require('fs').readFileSync(_fusePath(), 'utf8').trim(); } catch { return null; }
  if (!raw) return null;
  const [ver, ...rest] = raw.split('|');
  if (ver !== _appVersion()) {
    console.log(`[coach] fuse from a different build (${ver} ≠ ${_appVersion()}) — clearing and re-arming`);
    _clearFuse();
    return null;
  }
  return rest.join('|') || 'unknown step';
}
/** Record the build and what we are about to attempt, so the next launch can
 *  say which build died and where. */
function _armFuse(step) {
  try { require('fs').writeFileSync(_fusePath(), `${_appVersion()}|${step} @ ${new Date().toISOString()}`); } catch {}
}
function _clearFuse() {
  clearTimeout(_fuseSettle); _fuseSettle = null;
  try { require('fs').unlinkSync(_fusePath()); } catch {}
}

function _stopTimers() {
  clearInterval(_poll); _poll = null;
  clearTimeout(_autoClose); _autoClose = null;
  // The pending build too: hiding the bar must cancel a window that has been
  // scheduled but not yet created, or it pops up seconds after being dismissed.
  clearTimeout(_openTimer); _openTimer = null;
}

function hidePermissionCoach() {
  _stopTimers();
  // Reaching a dismissal at all means the flow survived — never leave the fuse
  // armed behind a bar the user actually saw and closed.
  _clearFuse();
  _kind = null;
  _hideHighlight();
  const w = _win; _win = null;
  try { if (w && !w.isDestroyed()) w.destroy(); } catch {}
}

// ── The arrow and the highlight (lib/permissionHighlight.js) ────────────────
// Drawn only once System Settings has been FOUND and the bar is on screen:
// never on a guess about where the list is. Gone with the bar, and the moment
// the grant lands.
function _syncHighlight() {
  try {
    if (!_anchor || !_kind || _granted || !_win || _win.isDestroyed() || !_win.isVisible()) return;
    require('./permissionHighlight').showHighlight(_anchor, _win.getBounds(), _targetName);
  } catch (e) { console.warn(`[coach] highlight failed: ${e && e.message}`); }
}
function _hideHighlight() {
  try { require('./permissionHighlight').hideHighlight(); } catch { /* decoration only */ }
}

function _wireIpc() {
  if (_ipcWired) return;
  _ipcWired = true;
  const { ipcMain } = require('electron');

  // ── A CLEAN QUIT IS NOT A CRASH ────────────────────────────────────────────
  // The fuse cannot tell "the app died on a background thread" from "the app
  // exited normally" — both leave the marker behind — and for the ONE kind of
  // permission this bar exists for, exiting normally inside the settle window is
  // the DESIGNED path: Screen Recording is bound at process start, so granting it
  // ends with the user pressing Restart (perm-coach-restart, right below). That
  // relaunch happens seconds after the bar appears, well inside FUSE_SETTLE_MS.
  //
  // Which is exactly what happened here:
  //     1.0.960|screen: settling after show @ 2026-09-04T19:17:58.544Z
  // followed by every later attempt logging "STOOD DOWN — a previous attempt
  // never came back", for the rest of that install's life. The bar worked once,
  // the user granted the permission, the app relaunched to apply it, and that
  // success is what disabled the feature.
  //
  // A SIGTRAP never gets to run this handler; a quit always does. So clearing a
  // still-pending settle on before-quit keeps the guard aimed at real crashes
  // and takes the app's own restart out of the blast radius.
  try {
    require('electron').app.on('before-quit', () => {
      if (_fuseSettle) {
        console.log('[coach] clean quit inside the settle window — clearing the fuse (not a crash)');
        _clearFuse();
      }
    });
  } catch {}

  ipcMain.on('perm-coach-drag', (e) => {
    // The renderer preventDefault()s its HTML5 dragstart and hands the gesture
    // to us: a NATIVE file drag of the target app bundle, which System
    // Settings' permission lists accept as "add this app".
    try { e.sender.startDrag({ file: _target || _ownBundlePath(), icon: _dragIcon() }); } catch (err) {
      console.warn('[perm-coach] startDrag failed:', err.message);
    }
  });
  ipcMain.on('perm-coach-close', () => hidePermissionCoach());
  ipcMain.on('perm-coach-restart', () => {
    // The ONLY way a Screen Recording / Full Disk grant reaches this app.
    // quit(), not exit(): the before-quit handlers stamp the session clean, and
    // exiting hard would register as a crash and trip the backdrop's
    // unclean-shutdown breaker on the way back up.
    console.log(`[coach] ${_kind}: restarting to apply the grant`);
    // Our restart, not the user quitting: a this-run-only sign-in survives it.
    try { require('./authRemember').keepForRestart(); } catch { /* best effort */ }
    try {
      const { app } = require('electron');
      app.relaunch();
      app.quit();
    } catch (e) { console.warn('[coach] relaunch failed:', e && e.message); }
  });
}

function _sendState(granted) {
  if (!_win || _win.isDestroyed() || !_kind) return;
  _granted = !!granted;
  if (_granted) _hideHighlight();
  const payload = {
    kind: _kind,
    label: COACH[_kind].label,
    appName: _targetName,
    icon: _targetIconUrl,
    granted: !!granted,
    // Screen Recording and Full Disk Access are bound at process start, so
    // this process can never observe its own new grant — the bar has to offer
    // a restart instead of waiting for a poll that will never flip.
    relaunch: !!COACH[_kind].relaunch,
  };
  try { _win.webContents.send('perm-coach-state', payload); } catch {}
}

// Where System Settings is, once the probe has found it. Null until then, and
// null forever if the probe cannot answer — _place falls back cleanly.
let _anchor = null;
let _anchorTries = 0;

// ── THE WINDOW IS SIZED TO THE CARD, NEVER PADDED ───────────────────────────
// It is transparent, but transparent is not click-through: any spare height
// above the card would sit invisibly over the System Settings window and eat
// the clicks meant for it. So the frame tracks the content exactly, and the
// kinds that show the extra restart row get a taller one.
const COACH_W = 620;
const COACH_H = 196;
const COACH_H_RELAUNCH = 272;
function _cardHeight(kind) {
  return (kind && COACH[kind] && COACH[kind].relaunch) ? COACH_H_RELAUNCH : COACH_H;
}

/**
 * Park the bar under the System Settings window.
 *
 * Bottom-centre OF THE DISPLAY is the wrong place: Settings usually opens left
 * of centre, which makes the drag a long diagonal across the screen. Centred
 * on the Settings window and just below its bottom edge turns it into a short
 * push straight up into the list.
 *
 * Everything is clamped into the work area, so a Settings window near the
 * bottom of the screen (no room beneath it) leaves the bar sitting at the
 * bottom edge — still horizontally aligned with the list, which is the half
 * that matters. Without an anchor we are exactly where we were before.
 */
function _place(win) {
  const { screen } = require('electron');
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const wa = d.workArea;
  // Re-size before measuring: the window outlives a single kind (a retarget
  // reuses it), so a bar that grew a restart row for Screen Recording must
  // shrink again for Accessibility.
  try { win.setSize(COACH_W, _cardHeight(_kind)); } catch {}
  const [w, h] = win.getSize();

  let x, y;
  if (_anchor) {
    x = Math.round(_anchor.x + (_anchor.w - w) / 2);
    y = Math.round(_anchor.y + _anchor.h + 12);
  } else {
    x = Math.round(wa.x + (wa.width - w) / 2);
    y = Math.round(wa.y + wa.height - h - 28);
  }
  x = Math.max(wa.x + 8, Math.min(x, wa.x + wa.width - w - 8));
  y = Math.max(wa.y + 8, Math.min(y, wa.y + wa.height - h - 8));
  win.setPosition(x, y);
}

/**
 * Look for the Settings window, and keep looking for a moment.
 *
 * `/usr/bin/open` returns as soon as LaunchServices accepts the request, not
 * when the window is on screen, so the first probe often runs too early —
 * especially on a cold Settings launch. A few spaced retries cost nothing (the
 * probe is a short-lived child process) and are the difference between
 * anchoring and silently falling back to screen-centre.
 *
 * @param {() => void} onFound  called each time the anchor improves
 */
function _probeAnchor(onFound) {
  if (process.platform !== 'darwin') return;
  const { findWindow, SETTINGS_APP_NAMES } = require('./macWindowProbe');
  const attempt = () => {
    if (_anchorTries >= 4 || !_kind) return;
    _anchorTries += 1;
    findWindow(SETTINGS_APP_NAMES, (b) => {
      if (b) {
        _anchor = b;
        console.log(`[coach] anchored to ${b.owner} ${b.w}x${b.h}@${b.x},${b.y}`);
        try { onFound(); } catch {}
        return;
      }
      setTimeout(attempt, 450);
    });
  };
  attempt();
}

/**
 * Show (or retarget) the coach bar for one manual-add permission. Call it
 * right after opening the matching System Settings pane. No-op off-macOS, for
 * popup-style kinds, and when the grant is already in place.
 */
function showPermissionCoach(kind) {
  if (process.platform !== 'darwin') return;
  const spec = COACH[kind];
  if (!spec) return;   // popup-style consents never get the bar
  try { if (spec.granted()) return; } catch {}
  _wireIpc();
  _stopTimers();
  _kind = kind;
  _granted = false;
  // A fresh flow re-finds Settings: it may have been moved, closed and
  // reopened, or be showing a different pane on a different display.
  _anchor = null;
  _anchorTries = 0;
  _hideHighlight();   // drawn again once this flow finds the window

  // ── NEVER BUILD THE WINDOW IN THE SAME TICK AS THE SETTINGS OPEN ──────────
  //
  // Every caller does this, synchronously, in one block:
  //
  //     shell.openExternal('x-apple.systempreferences:…');   // not awaited
  //     showPermissionCoach('accessibility');                // → new BrowserWindow
  //
  // `openExternal` hands off to LaunchServices, which does a SYNCHRONOUS XPC
  // round trip on its own queue (com.apple.launchservices.open-queue) to
  // launch System Settings. Constructing a BrowserWindow right behind it puts
  // AppKit into -[NSWindow initWithContentRect:…] while that cross-process
  // open is still in flight — and on a packaged build that is where it died:
  //
  //     Exception Type: EXC_BREAKPOINT (SIGTRAP) … brk 0   ← a Chromium CHECK
  //     Thread 0 CrBrowserMain: -[NSWindow _commonInitFrame:…] ← this window
  //     Thread 1 launchservices.open-queue: xpc_…send_message_with_reply_sync
  //
  // So the whole build-and-show is deferred off this turn of the run loop.
  // The 250ms also buys better behaviour than a bare setImmediate: Settings is
  // actually on screen by then, so the bar appears OVER the pane it is coaching
  // rather than under a window that has not opened yet.
  //
  // `_prepTarget()` moves with it deliberately — it shells out to PlistBuddy
  // and reads the bundle icon, and doing that while LaunchServices holds the
  // main thread's attention is the same class of hazard.
  clearTimeout(_openTimer);
  _openTimer = setTimeout(() => {
    _openTimer = null;
    // Re-check: the user may have granted it, or asked for a different pane,
    // in the 250ms we waited.
    if (_kind !== kind) return;
    try { if (spec.granted()) return; } catch {}
    _build(kind, spec);
  }, 250);
}

/** Build (or retarget) and reveal the bar. Never called synchronously from a
 *  caller that has just opened System Settings — see showPermissionCoach. */
function _build(kind, spec) {
  // The fuse covers the WHOLE flow, not just the window construction — the
  // crash that made it necessary was an async worker-thread trap that a
  // narrowly-scoped fuse sailed straight past. See the fuse block above.
  const tripped = _fuseTripped();
  if (tripped) {
    console.warn(`[coach] ${kind}: STOOD DOWN — a previous attempt never came back (at: ${tripped}). The Settings pane still opens; only the drag-helper bar is disabled. Delete ${_fusePath()} to re-arm.`);
    return;
  }
  _armFuse(`${kind}: preparing target`);

  // Breadcrumbs: a Chromium NOTREACHED() is a hard trap with no JS stack, so
  // the last line printed is the closest thing to a stack we get. Treat them
  // as a hint, NOT proof: a trap on a background thread lands wherever the
  // main thread happens to be, which is exactly how this flow produced three
  // wrong diagnoses before the crash reports' faulting-thread name gave it up.
  console.log(`[coach] ${kind}: preparing target`);
  _prepTarget();

  if (!_win || _win.isDestroyed()) {
    const { BrowserWindow, screen } = require('electron');

    // ── WHY THIS OPTION SET IS COPIED, NOT COMPOSED ──────────────────────────
    //
    // Constructing this window trapped the packaged app three separate times:
    //
    //     [coach] screen: creating window
    //     [FATAL:check.cc(361)] Check failed: false.   ← Chromium NOTREACHED
    //     zsh: trace trap
    //
    // ~1ms after the "creating window" breadcrumb, so it dies INSIDE
    // `new BrowserWindow(...)`. NOTREACHED is a hard trap: no JS exception, no
    // stack, nothing to catch. Two guesses at which option caused it (the
    // LaunchServices race, then the zoom button) were both wrong, and each
    // cost a full build/install/retest cycle to disprove.
    //
    // So this stops guessing. The app has two OTHER frameless non-activating
    // NSPanels that have never once trapped — the mini strip
    // (lib/windowManager.js) and the context picker (ipc/contextPicker.js).
    // The options below are the strip's set, verbatim, because a set that is
    // known to construct is worth more than a set that is individually
    // reasoned about. Every difference the coach actually needs is applied
    // AFTER construction, one call at a time, each with its own breadcrumb.
    //
    // If it still traps, the last line printed names the exact step — the
    // constructor, or the one setter that did it. Do not "tidy" a post-
    // construction setter back into this literal.
    const W = COACH_W, H = _cardHeight(kind);
    // The strip passes explicit x/y; so do we, rather than leaning on
    // Electron's default placement (one fewer thing that differs). _place()
    // re-runs this at reveal, so an unavailable screen module is not fatal.
    let pos = null;
    try {
      const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      pos = { x: Math.round(wa.x + (wa.width - W) / 2), y: Math.round(wa.y + wa.height - H - 28) };
    } catch {}

    console.log(`[coach] ${kind}: creating window`);
    _armFuse(`${kind}: creating window`);
    _win = new BrowserWindow({
      width: W,
      height: H,
      ...(pos || {}),
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,      // clicks + drags still land; focus never steals
      show: false,
      hasShadow: false,      // the card paints its own shadow
      // NON-ACTIVATING PANEL — the whole point of the bar is dragging INTO
      // System Settings. A plain window's mousedown ACTIVATES the app, raising
      // every QuickMind window over the very pane the user is aiming at
      // ("the main app comes on top and blocks me, I have to minimize it").
      // NSPanel with the nonactivating mask (Electron type:'panel', same as
      // the strip) takes the click AND the drag without activating anything.
      // `visualEffectState` rides along for no reason other than that the
      // strip passes it — this set is a copy, deliberately.
      ...(process.platform === 'darwin' ? { type: 'panel', visualEffectState: 'active' } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, '..', 'preload-permission-coach.js'),
      },
    });
    require('./windowList').keepOutOfWindowList(_win);   // not a window of its own (lib/windowList.js)
    console.log(`[coach] ${kind}: window created`);

    // ── DELTAS FROM THE PROVEN SET — one call, one breadcrumb, each ──────────
    // `movable:false` is the only option the coach wants that the strip does
    // not pass. It is defensive (the card has no drag region, so nothing can
    // move it anyway), which is exactly why it is not worth risking inside the
    // constructor. If the next crash log ends at "applying movable:false",
    // this line is the culprit and can simply be deleted.
    const _step = (label, fn) => {
      console.log(`[coach] ${kind}: applying ${label}`);
      try { fn(); } catch (e) { console.warn(`[coach] ${kind}: ${label} failed: ${e && e.message}`); }
    };
    _step('movable:false', () => _win.setMovable(false));

    // Above System Settings, on whatever Space it's on. ORDER MATTERS:
    // setAlwaysOnTop resets NSWindow.collectionBehavior, so all-workspaces
    // must come AFTER it (same invariant as the anchor grid overlay).
    try { _win.setAlwaysOnTop(true, 'screen-saver', 0); } catch {}
    try { _win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch {}
    const created = _win;
    created.on('closed', () => { if (_win === created) { _win = null; _stopTimers(); } });
    console.log(`[coach] ${kind}: loading page`);
    _freshWindow = true;
    try { _win.loadFile(path.join(__dirname, '..', 'permission-coach.html')); } catch {}
  }

  const w = _win;

  // Find System Settings while the page loads. Two things ride on this being
  // started HERE rather than at reveal: the probe is a child process and takes
  // a moment, and the page load takes a moment too — running them concurrently
  // means the anchor is usually ready by the time we would show anything, so
  // the bar appears in its final place instead of hopping there afterwards.
  _probeAnchor(() => { try { if (!w.isDestroyed() && _win === w) { _place(w); _syncHighlight(); } } catch {} });

  const reveal = () => {
    if (!w || w.isDestroyed() || _win !== w) return;
    _place(w);
    _sendState(false);
    try { if (!w.isVisible()) w.showInactive(); } catch {}
    // Not "did we call show" — WHAT IS ACTUALLY ON SCREEN. An invisible bar and
    // a bar placed off the work area look identical from the caller's side, and
    // "shown" alone cannot tell them apart.
    let where = '?';
    try { const b = w.getBounds(); where = `${b.width}x${b.height}@${b.x},${b.y} visible=${w.isVisible()}`; } catch {}
    console.log(`[coach] ${_kind}: shown — ${where}`);
    // Being on screen is not yet proof of survival — the crash this fuse
    // exists for fired from a background thread, and could still land after
    // the bar was up. Only a bar that has stayed alive for the settle window
    // counts as a clean run.
    _armFuse(`${_kind}: settling after show`);
    clearTimeout(_fuseSettle);
    _fuseSettle = setTimeout(() => { _fuseSettle = null; _clearFuse(); }, FUSE_SETTLE_MS);
    // Inside the settle window on purpose: if building the layer ever crashed
    // the app, the fuse is still armed and the next launch stands down.
    _syncHighlight();
  };
  // ── NEVER TRUST isLoading() ON A WINDOW YOU JUST CREATED ────────────────────
  // `loadFile()` is asynchronous: it queues the navigation and returns, and for
  // the first load isLoading() can still read FALSE in that same tick. Asking
  // it here therefore took the `else reveal()` branch and revealed a page that
  // had not loaded — so `_sendState()` fired before the preload had registered
  // its listener, the card never received its content, and a transparent
  // 620x196 window was shown containing nothing. An invisible bar, from code
  // that logged "shown".
  //
  // A window we created this call ALWAYS waits for did-finish-load. isLoading()
  // is only consulted for the retarget case, where the page is already up and
  // the answer is meaningful.
  if (_freshWindow) { _freshWindow = false; w.webContents.once('did-finish-load', reveal); }
  else if (w.webContents.isLoading()) w.webContents.once('did-finish-load', reveal);
  else reveal();

  // Watch for the grant — drag-drop or hand-toggle, either way the bar flips
  // to its success toast and bows out on its own.
  _poll = setInterval(() => {
    try {
      if (!_win || _win.isDestroyed()) { _stopTimers(); return; }
      if (!spec.granted()) return;
      _stopTimers();
      // THE GRANT IS PROOF OF SURVIVAL. Clear the fuse HERE, not 4.5s later when
      // the toast auto-closes: the grant is the moment the bar has demonstrably
      // done its job with the app still alive, and for `relaunch: true` kinds it
      // is immediately followed by the user pressing Restart. Waiting meant the
      // quit landed inside the settle window and the fuse stayed armed — see the
      // note on before-quit below.
      _clearFuse();
      _sendState(true);
      _autoClose = setTimeout(() => hidePermissionCoach(), 4500);
    } catch {}
  }, 900);
}

module.exports = { showPermissionCoach, hidePermissionCoach, _screenPaneName };
