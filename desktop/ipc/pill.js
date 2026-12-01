'use strict';

const { ipcMain, clipboard } = require('electron');
const state = require('../lib/appState');
const { setDictationRecording } = require('../lib/dictationState');
const { screenContextDisplay, resolveScreenContextForWorkspace, captureScreenContextFromActiveWindow, extractText, captureWindows, captureDisplays } = require('../lib/screenCapture');
const { getSelectedText, pasteTextAndRestoreClipboard } = require('../lib/clipboard');
const { captureLastFocusedApp, getFocusedAppName, extractTabTitle, shouldContinueConversation } = require('../lib/focusTracker');
const { pool: deepgramPool } = require('../lib/deepgramStream');
const ownField = require('../lib/ownFieldDictation');
const { micFirst } = require('../lib/micFirst');

// ── Active Deepgram stream ───────────────────────────────────────────────────
let _activeStream = null;

// ── Route a finished dictation into the strip's OWN note ─────────────────────
//
// The strip is a non-activating NSPanel: it can hold the caret (the note's
// contenteditable is key) WITHOUT its app becoming frontmost. So the normal
// dictation paste — activate the frontmost app, ⌘V — lands in whatever sits
// behind the strip (the editor the user came from), never the note they are
// looking at. Dictating into an open note pasted into VS Code / iMessage / the
// last focused app; the note's own listening waveform pulsed over text that was
// going somewhere else entirely.
//
// When main believes the note is the target (state.stripNoteIsDictationTarget,
// mirrored from the renderer on every focus change), it offers the text to the
// note FIRST. The renderer re-checks the caret is genuinely still there — the
// mirror can be a beat stale — inserts at the caret if so, and replies whether
// it took it. Anything less than a clean "yes" (note lost focus, window gone,
// renderer silent) resolves false and the caller pastes exactly as before, so
// the transcript is never dropped.
let _noteInsertSeq = 0;
const NOTE_INSERT_TIMEOUT_MS = 250;
function _routeDictationToStripNote(text) {
  return new Promise((resolve) => {
    const win = state.miniStripWindow;
    if (!state.stripNoteIsDictationTarget || !text || !win || win.isDestroyed()) {
      return resolve(false);
    }
    const id = ++_noteInsertSeq;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ipcMain.removeListener('strip:dictation-inserted', onReply);
      resolve(ok);
    };
    const onReply = (_e, msg) => { if (msg && msg.id === id) finish(!!msg.ok); };
    ipcMain.on('strip:dictation-inserted', onReply);
    // A renderer that never answers must not swallow the text — fall back to the
    // paste rather than waiting forever.
    const timer = setTimeout(() => finish(false), NOTE_INSERT_TIMEOUT_MS);
    try { win.webContents.send('dictation:insert-into-note', { id, text }); }
    catch { finish(false); }
  });
}

/**
 * Take down the strip's listening/processing capsule.
 *
 * Deliberately unconditional: `strip-show-processing` is an explicit push, so
 * the hide has to be one too. It used to be neither — the capsule came down as
 * a side effect of the `strip-user-message` bubble, which is queued only when
 * there IS a transcript and delivered only when windowManager expands the
 * strip. Three subsystems had to agree, in order, for a spinner to stop, and
 * when they didn't the user's only way out was restarting the app.
 */
function _clearStripBusyCapsule() {
  const w = state.miniStripWindow;
  if (w && !w.isDestroyed()) {
    try { w.webContents.send('strip-hide-listening'); } catch { /* window going away */ }
  }
}

// ── Cancelled-dictation undo ─────────────────────────────────────────────────
// Set by `deepgram:hold`, read by the toast's Restore action, and dropped when
// the toast expires. Exactly one is held at a time — a second cancel replaces
// the first, because an undo that reaches back past the last thing you did is
// not an undo.
let _cancelledDictation = null;      // { text, confidence, appName }
let _cancelledDictationTimer = null;
const CANCEL_UNDO_MS = 9000;         // the toast's whole life; the text dies with it

function _dropCancelledDictation() {
  if (_cancelledDictationTimer) { clearTimeout(_cancelledDictationTimer); _cancelledDictationTimer = null; }
  _cancelledDictation = null;
}

// ── Field context + dictation history ─────────────────────────────────────────
// Captured when recording starts, used by cleanup LLM for context-aware formatting.
let _pendingFieldContext = null;   // Promise<string> — resolves to text before cursor
let _lastRawTranscript = null;    // Raw Deepgram output before cleanup — for fix tracking
let _lastProcessingMs = null;     // transcribe+clean duration of the last dictation (analytics)
let _capturedAppName = '';         // App name captured at recording start (before focus shifts)
let _dictationHistory = [];        // last 3 dictation outputs for continuity
const DICTATION_HISTORY_MAX = 3;
const DICTATION_HISTORY_TTL_MS = 120_000; // expire entries older than 2 min

// ── Pill notifications ───────────────────────────────────────────────────────
//
// THE PILL IS THE TOAST. `notify()` is main's one door into the pill-hosted
// notification system (lib/pillNotify.js owns the tiers, the queue and the
// sizing; this side only sends). It replaces reaching for a second
// BrowserWindow, an OS `Notification`, or a per-source IPC channel for anything
// the user is already looking at.
//
// ── WHAT IT DOES *NOT* REPLACE ──────────────────────────────────────────────
// The Electron `Notification`s in ipc/reminders.js, ipc/dailyBrief.js and
// lib/clipboard.js survive on purpose: they reach the user with the app hidden,
// which the pill cannot do. lib/permissionGuard.js's native dialogs survive too
// — they can open a macOS Settings pane and are rate-limited to once per boot,
// and a prettier pill tier would be a weaker guarantee. Mirror those here; do
// not delete them.
const pillNotify = require('../lib/pillNotify');

/** id → callback, registered when an ACTIONABLE item is pushed and consumed by
 *  the `pill-notify-action` handler below. Bounded: an id is deleted the moment
 *  it fires, and a push with actions replaces any handler under the same id. */
const _notifyHandlers = new Map();
const NOTIFY_HANDLER_MAX = 32;

/** Is the notification sound switched off? Read live rather than cached: the
 *  Settings toggle writes the store directly, and a cached copy here would keep
 *  chiming until the next restart. `register()` hands us the store. */
let _store = null;
function _notifySoundOff() {
  try { return _store && _store.get('notificationSound') === false; } catch { return false; }
}

/**
 * Show a notification on the pill.
 *
 * @param {object} item  `{ tier, title, sub, icon, tone, key, actions[], expiresIn }`
 *        — see `lib/pillNotify.normalize`. `tier` is one of
 *        ambient|informational|actionable|failure (with the aliases the rest of
 *        the codebase already speaks: 'error', 'info', 'ok').
 * @param {function} [onAction]  called with the pressed action's id.
 * @returns {string|null} the item id, or null if there was nowhere to show it.
 */
function notify(item, onAction) {
  // FOUR SILENT EARLY RETURNS used to live here, which meant "main never sent
  // it" and "the renderer never showed it" were the same absence in the log —
  // and that is precisely the report this instrumentation was added for. The
  // renderer answers with `[notify] <id> → <route>`; this is the other half.
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) { console.log('[notify] dropped — no strip window'); return null; }
  let normalized;
  try { normalized = pillNotify.normalize(item); }
  catch (e) { console.log('[notify] dropped — normalize threw:', e && e.message); return null; }
  if (!normalized.title) { console.log('[notify] dropped — no title'); return null; }
  // THE VOICE'S VETO, decided here because the setting lives in the store.
  // Stamping it on the item beats a new IPC channel plus a settings mirror in
  // the strip renderer: one read, travels with the item, and is therefore
  // correct even for a notification that was queued before the user changed it.
  // Default ON — `!== false`, so an unset key means the sound plays.
  if (_notifySoundOff()) normalized.silent = true;

  if (typeof onAction === 'function' && normalized.actions.length) {
    // Oldest-first eviction. An unbounded map here would be a slow leak fed by
    // every actionable notification the user ignored.
    if (_notifyHandlers.size >= NOTIFY_HANDLER_MAX) {
      const oldest = _notifyHandlers.keys().next().value;
      if (oldest !== undefined) _notifyHandlers.delete(oldest);
    }
    _notifyHandlers.set(normalized.id, onAction);
  }

  // ── NOT MID-MORPH: WAIT FOR THE STRIP TO LAND ────────────────────────────
  // The shade refuses a morphing strip (notifyBud `_canShow`), and a refusal
  // sent the item to the in-panel RAIL — drawn over the thread, above the
  // composer, which is the one place the shade exists to keep clear. The
  // likeliest moment for that is exactly when a notification matters: a turn
  // that ends in a failure opens the strip (`_revealStripForAnswer`) and
  // reports the failure in the same tick. So a growing tier that arrives while
  // the strip is still opening waits for it to settle, then takes the shade.
  // Bounded: past NOTIFY_SETTLE_MAX_MS it goes on regardless.
  if (state.stripMorphing && pillNotify.tierFor(normalized.tier).grows) {
    const t0 = Date.now();
    const wait = () => {
      if (state.stripMorphing && Date.now() - t0 < NOTIFY_SETTLE_MAX_MS) { setTimeout(wait, 40); return; }
      _deliverNotify(normalized);
    };
    setTimeout(wait, 40);
    console.log(`[notify] ${normalized.id} waits for the strip to settle`);
    return normalized.id;
  }
  return _deliverNotify(normalized);
}

/** How long a notification will wait for a morph to finish before it is shown
 *  anyway. A Mercury expand is ~400ms plus the settle hold. */
const NOTIFY_SETTLE_MAX_MS = 1500;

/** Place `normalized` — the shade when the strip is open, the pill otherwise —
 *  and hand it to the strip renderer. Split out of `notify` so a notification
 *  that waited for a morph goes through exactly the same door. */
function _deliverNotify(normalized) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) { console.log('[notify] dropped — no strip window'); return null; }

  // ── THE SHADE IS SHOWN FROM HERE ──────────────────────────────────────────
  // It used to go: main → IPC → the strip renderer → pillNotify's driver → IPC
  // back to main → notifyBud.show(). Five hops to reach a decision main could
  // already make, since it knows the tier and `state.pillViewMode` tells it the
  // strip is open. Every hop was a place the notification could vanish with no
  // trace — and in the field it did: main logged the error, and nothing was
  // ever seen or logged again.
  //
  // The renderer still gets the item: it owns the SOUND (which belongs to the
  // notification, not to a surface), the collapsed pill toast, and the in-panel
  // rail for when the shade cannot be placed. `shownBy` tells it not to route
  // this one anywhere.
  try {
    if (state.pillViewMode === 'expanded' && pillNotify.tierFor(normalized.tier).grows) {
      if (require('./notifyBud').show(normalized)) normalized.shownBy = 'bud';
    }
  } catch (e) { console.log('[notify] shade failed:', e && e.message); }
  try { win.webContents.send('pill-notify', normalized); }
  catch (e) { console.log('[notify] dropped — send threw:', e && e.message); return null; }
  console.log(`[notify] sent ${normalized.id} (${normalized.tier})`
    + `${normalized.shownBy ? ' → ' + normalized.shownBy : ''}${normalized.silent ? ' silent' : ''}`);
  return normalized.id;
}

/**
 * A plan-cap refusal, on the pill. Returns false when `code` is not a plan cap,
 * so the caller can fall through to its ordinary error. A FAILURE, not an info
 * line: the request did not run, and the pill kept narrating "Looking at your
 * screen…" over a refusal that had already arrived. Upgrade opens Subscription.
 */
function notifyPlanLimit(code) {
  const n = require('../lib/planLimitNotice').planLimitNotice(code);
  if (!n) return false;
  const actions = n.upgrade ? [{ id: 'upgrade', label: 'Upgrade', primary: true }] : [];
  const openSubscription = (action) => {
    if (action !== 'upgrade') return;
    try {
      const wm = require('../lib/windowManager');
      if (wm.activateMainWindow()) state.mainWindow.webContents.send('navigate-to-view', 'subscription');
    } catch (e) { console.warn('[plan-limit] open subscription failed:', e.message); }
  };
  notify({ tier: n.tier, key: n.key, title: n.title, em: n.em, actions }, openSubscription);
  return true;
}

function _captureFieldContext() {
  if (process.platform === 'win32') {
    try {
      const { readFieldContext } = require('../lib/winFocus');
      _pendingFieldContext = readFieldContext();
    } catch { _pendingFieldContext = Promise.resolve(''); }
  } else if (process.platform === 'darwin') {
    // macOS: the text just BEFORE the caret, read natively through the
    // Accessibility API (lib/macSelection.js textBeforeCaret) — the same
    // question Windows' helper answers.
    //
    // It used to be the focused element's whole AXValue, trimmed, its last 500
    // characters: the END of the field, which is the text AFTER the caret
    // whenever the caret is not at the end. In a Gmail reply that is the
    // signature and the quoted thread, so a field ending in "Sami" or "wrote:"
    // read as mid-sentence and the reply's first letter was lowercased. Not
    // trimmed: a line break before the caret is a new line or paragraph
    // (server/dictationCase.js). Unreadable is '' — a fresh start.
    let before = null;
    try { before = require('../lib/macSelection').textBeforeCaret(500); } catch { before = null; }
    _pendingFieldContext = Promise.resolve(typeof before === 'string' ? before : '');
  } else {
    _pendingFieldContext = Promise.resolve('');
  }
}

function _pushDictationHistory(text) {
  const now = Date.now();
  // Expire old entries
  _dictationHistory = _dictationHistory.filter(e => now - e.ts < DICTATION_HISTORY_TTL_MS);
  _dictationHistory.push({ text, ts: now });
  if (_dictationHistory.length > DICTATION_HISTORY_MAX) _dictationHistory.shift();
}

// Focused-app resolution moved to lib/focusTracker.js (getFocusedAppName) so
// strip.js/conversations.js/magicDot.js can share it too, for app-scoped rules.
const _getFocusedAppName = getFocusedAppName;

// ── Media pause/resume during recording ───────────────────────────────────────
let _mediaPausedByUs = false;
let _pausePromise = null;

// ── macOS: pause what is playing, and say exactly what happened ──────────────
// macOS has no public "pause whatever is playing". In order of reliability:
//   1. Spotify and Music are TOLD (AppleScript): "if you are playing, pause",
//      and later "play". Their own player state, so nothing is ever started.
//      The play/pause key did not reach Spotify on macOS 26 at all: the log
//      said "paused" while the music played on.
//   2. A browser has the playing <video>/<audio> in its tabs paused by page
//      script, and only those played again (lib/browserMediaMac.js; needs
//      the browser's "Allow JavaScript from Apple Events").
//   3. Anything else (VLC, a browser that refuses page scripts…) gets the
//      system's media PAUSE command (MediaRemote, from JXA). A pause, not a
//      toggle, so it cannot start anything either; CoreAudio then confirms
//      the sound stopped.
//   4. Only when that command is unavailable: the play/pause key, a TOGGLE,
//      undone at once if it started something else.
// Only what CoreAudio says is playing is touched (lib/mediaPause.js), and only
// what was actually paused is resumed. Scripts are files, to avoid escaping.

let _macJxaPauseScript = null;   // the play/pause key (a toggle)
let _macJxaRemoteScript = null;  // the media PAUSE / PLAY command
let _macJxaPlayerScript = null;  // tell Spotify / Music: pause if playing, or play
let _macUndo = [];               // how to resume what the pause stopped

function _ensureMacJxaScripts() {
  if (_macJxaPauseScript) return;
  try {
    const { app } = require('electron');
    const fs = require('fs');
    const p = require('path');
    const dir = p.join(app.getPath('userData'), 'scripts');
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}

    // The play/pause key, built from CGEvent fields (Tahoe removed NSEvent's
    // context: param). Last resort only: see the note above.
    _macJxaPauseScript = p.join(dir, 'media-pause.js');
    fs.writeFileSync(_macJxaPauseScript,
`ObjC.import("Cocoa")
ObjC.bindFunction("CGEventPost", ["void", ["int", "id"]])
ObjC.bindFunction("CGEventCreateKeyboardEvent", ["id", ["id", "int", "int"]])
ObjC.bindFunction("CGEventSetType", ["void", ["id", "int"]])
ObjC.bindFunction("CGEventSetIntegerValueField", ["void", ["id", "int", "long"]])
function mediaKey(down) {
  var e = $.CGEventCreateKeyboardEvent(null, 0, down)
  $.CGEventSetType(e, 14)
  $.CGEventSetIntegerValueField(e, 131, 8)
  $.CGEventSetIntegerValueField(e, 132, (16 << 16) | ((down ? 0x0a : 0x0b) << 8))
  $.CGEventSetIntegerValueField(e, 133, -1)
  $.CGEventPost(0, e)
}
mediaKey(true)
delay(0.05)
mediaKey(false)
"paused"
`);

    // The media PAUSE (or PLAY) command to the "now playing" app, through
    // MediaRemote: kMRPlay 0, kMRPause 1. Prints sent / refused / unavailable.
    _macJxaRemoteScript = p.join(dir, 'media-remote.js');
    fs.writeFileSync(_macJxaRemoteScript,
`ObjC.import("Foundation")
function run(argv) {
  try {
    var fw = $.NSBundle.bundleWithPath("/System/Library/PrivateFrameworks/MediaRemote.framework")
    if (fw.isNil() || !fw.load) return "unavailable: MediaRemote did not load"
    ObjC.bindFunction("MRMediaRemoteSendCommand", ["void", ["int", "id"]])
    $.MRMediaRemoteSendCommand(argv[0] === "play" ? 0 : 1, null)
    return "sent"
  } catch (e) {
    return "unavailable: " + e.message
  }
}
`);

    // Tell a player by bundle id: "pause" only if it is playing, or "play".
    // JXA, not AppleScript: AppleScript reads the player's dictionary when it
    // COMPILES, so on a Mac without that player it failed before checking.
    _macJxaPlayerScript = p.join(dir, 'media-player.js');
    fs.writeFileSync(_macJxaPlayerScript,
`function run(argv) {
  try {
    var app = Application(argv[0])
    if (!app.running()) return "idle"
    if (argv[1] === "play") { app.play(); return "played" }
    if (app.playerState() !== "playing") return "idle"
    app.pause()
    return "paused"
  } catch (e) {
    if (/can.t be found/i.test(String(e.message))) return "idle"
    return "error: " + e.message
  }
}
`);

    console.log('[media] macOS: media scripts ready at', dir);
  } catch (err) {
    console.warn('[media] macOS: failed to write the media scripts:', err?.message);
  }
}

/** Run osascript; resolves { out, err } and never rejects. */
function _osa(args, timeout = 5000) {
  return new Promise((resolve) => {
    require('child_process').execFile('osascript', args, { timeout }, (err, stdout, stderr) => {
      resolve({ out: String(stdout || '').trim(), err: err ? String(stderr || err.message || 'failed').trim() : '' });
    });
  });
}

const _macWait = (ms) => new Promise((r) => setTimeout(r, ms));

// What media is playing right now, by CoreAudio: [] none, null cannot tell.
function _macPlayingMedia() {
  const M = require('../lib/mediaPause');
  let ids = null;
  try { ids = require('../lib/macMic').getActiveOutputApps(); } catch { ids = null; }
  let appId = null;
  try { appId = require('../package.json').build.appId; } catch { /* the default below */ }
  return M.playingMedia(ids, M.selfPrefixes(appId));
}

// `appId` is always one of lib/mediaPause.js SCRIPTABLE: never user input.
// Resolves { out, err } with any script error moved into `err`.
function _macPlayer(appId, cmd) {
  _ensureMacJxaScripts();
  if (!_macJxaPlayerScript) return Promise.resolve({ out: '', err: 'no script' });
  return _osa(['-l', 'JavaScript', _macJxaPlayerScript, appId, cmd], cmd === 'play' ? 3000 : 5000)
    .then(({ out, err }) => (/^error: /.test(out) ? { out: '', err: out.slice(7) } : { out, err }));
}
const _macScriptPause = (appId) => _macPlayer(appId, 'pause');
const _macScriptPlay = (appId) => _macPlayer(appId, 'play');

function _macRemote(cmd) {
  _ensureMacJxaScripts();
  if (!_macJxaRemoteScript) return Promise.resolve('unavailable');
  return _osa(['-l', 'JavaScript', _macJxaRemoteScript, cmd]).then(({ out, err }) => (err ? `unavailable: ${err.slice(0, 120)}` : out || 'unavailable'));
}

function _macKeyToggle() {
  _ensureMacJxaScripts();
  if (!_macJxaPauseScript) return Promise.resolve(false);
  return _osa(['-l', 'JavaScript', _macJxaPauseScript]).then(({ out, err }) => {
    if (err || out !== 'paused') {
      console.warn('[media] macOS: the play/pause key could not be sent:', (err || out).slice(0, 200));
      return false;
    }
    return true;
  });
}

let _macCannotTellLogged = false;
// Advice that does not change between presses is said once a session.
const _macTold = new Set();
function _macTellOnce(key, line) {
  if (_macTold.has(key)) return;
  _macTold.add(key);
  console.warn(line);
}
const MAC_CHECK_MS = 400;     // a key that started the wrong app usually shows by now…
const MAC_RECHECK_MS = 600;   // …and a player that buffers first, by this
const MAC_REMOTE_CHECK_MS = 700;    // a paused player has stopped making sound by now…
const MAC_REMOTE_RECHECK_MS = 800;  // …or, fading out, by this

async function _pauseMacOS() {
  const M = require('../lib/mediaPause');
  // PLAYING? CoreAudio (macOS 14+) knows who is making sound. Without it only
  // Spotify and Music can be asked, and they answer for themselves.
  const before = _macPlayingMedia();
  if (before === null && !_macCannotTellLogged) {
    _macCannotTellLogged = true;
    console.log('[media] macOS: cannot tell what is playing here (needs macOS 14); only Spotify and Music are asked');
  }
  if (before && !before.length) {
    console.log('[media] macOS: nothing playing');
    return false;
  }
  const { scripted, others } = M.splitPlaying(before);
  const undo = [];

  // 1. Spotify and Music: told, by their own state.
  for (const appId of scripted) {
    const { out, err } = await _macScriptPause(appId);
    if (out === 'paused') {
      undo.push({ via: 'script', app: appId });
      console.log(`[media] macOS: paused ${appId}`);
    } else if (/-1743|not authori[sz]ed/i.test(err)) {
      console.warn(`[media] macOS: not allowed to control ${appId}. Allow QuickMind in System Settings → Privacy & Security → Automation.`);
    } else if (err) {
      console.warn(`[media] macOS: could not pause ${appId}: ${err.slice(0, 160)}`);
    }
  }

  // 2. Browsers: pause the playing <video>/<audio> in their tabs, by page
  // script (lib/browserMediaMac.js). The media command only reaches a browser
  // macOS calls "now playing", and YouTube played on through it.
  const B = require('../lib/browserMediaMac');
  const browsers = [...new Set(others.map(B.browserFor).filter(Boolean))];
  for (const name of browsers) {
    const r = await B.run(name, 'pause');
    if (r.kind === 'done') {
      undo.push({ via: 'browser', app: name });
      console.log(`[media] macOS: paused ${r.count} video${r.count === 1 ? '' : 's'} in ${name}`);
    } else if (r.kind === 'no-js') {
      _macTellOnce(`no-js:${name}`, `[media] macOS: ${name} will not let QuickMind pause its videos. Turn on "Allow JavaScript from Apple Events" (Chrome: View ▸ Developer; Safari: Settings ▸ Developer). Trying the media command instead.`);
    } else if (r.kind === 'not-allowed') {
      _macTellOnce(`ae:${name}`, `[media] macOS: not allowed to control ${name}. Allow QuickMind in System Settings → Privacy & Security → Automation.`);
    } else if (r.kind === 'error') {
      console.warn(`[media] macOS: could not pause ${name}: ${String(r.why).slice(0, 160)}`);
    }
  }
  // A browser whose tabs were paused is done; the rest go on.
  const paused = new Set(undo.filter((u) => u.via === 'browser').map((u) => u.app));
  const rest = others.filter((id) => !paused.has(B.browserFor(id)));

  // 3. Everything else: the media PAUSE command, then a look to confirm.
  if (rest.length) {
    const sent = await _macRemote('pause');
    if (sent === 'sent') {
      await _macWait(MAC_REMOTE_CHECK_MS);
      let still = M.stillPlaying(rest, _macPlayingMedia());
      if (still && still.length) {
        await _macWait(MAC_REMOTE_RECHECK_MS);
        still = M.stillPlaying(rest, _macPlayingMedia());
      }
      if (still && still.length) {
        // Never escalate to the toggle here: it could restart what the
        // command DID pause, a moment late in going quiet.
        console.warn(`[media] macOS: ${still.join(', ')} kept playing after the pause command`);
      } else {
        undo.push({ via: 'remote' });
        console.log(`[media] macOS: paused ${rest.join(', ')} (media command)`);
      }
    } else {
      // 4. No media command on this Mac: the play/pause key, a toggle.
      console.log(`[media] macOS: media command ${sent}; trying the play/pause key`);
      if (await _macKeyToggle()) {
        await _macWait(MAC_CHECK_MS);
        let now = _macPlayingMedia() || [];
        let started = M.newlyPlaying(before || [], now);
        if (!started.length) {
          await _macWait(MAC_RECHECK_MS);
          now = _macPlayingMedia() || [];
          started = M.newlyPlaying(before || [], now);
        }
        if (started.length) {
          console.log(`[media] macOS: the key started ${started.join(', ')} instead; putting it back`);
          await _macKeyToggle();
        } else if ((M.stillPlaying(rest, now) || []).length) {
          console.warn(`[media] macOS: ${rest.join(', ')} kept playing after the play/pause key`);
        } else {
          undo.push({ via: 'key' });
          console.log(`[media] macOS: paused ${rest.join(', ')} (play/pause key)`);
        }
      }
    }
  }

  _macUndo = undo;
  return undo.length > 0;
}

/** Resume exactly what the pause stopped, the way it was stopped. */
function _resumeMacOS() {
  const undo = _macUndo;
  _macUndo = [];
  for (const u of undo) {
    const done = (what) => ({ err }) => {
      if (err) console.warn(`[media] macOS: could not resume ${what}: ${err.slice(0, 120)}`);
      else console.log(`[media] macOS: resumed ${what}`);
    };
    if (u.via === 'script') _macScriptPlay(u.app).then(done(u.app));
    else if (u.via === 'browser') {
      require('../lib/browserMediaMac').run(u.app, 'play')
        .then((r) => done(`the videos in ${u.app}`)({ err: r.kind === 'done' || r.kind === 'none' ? '' : String(r.why || r.kind) }));
    }
    else if (u.via === 'remote') _macRemote('play').then((r) => done('the media')({ err: r === 'sent' ? '' : r }));
    else if (u.via === 'key') _macKeyToggle().then((ok) => done('the media (play/pause key)')({ err: ok ? '' : 'key not sent' }));
  }
}

// ── Windows: GSMTC TryPauseAsync / TryPlayAsync (explicit, not toggle) ───────
async function _pauseWindows() {
  // Signed native helper only — no powershell.exe, so CrowdStrike/EDR never flags
  // it. The helper reports "paused" if it actually paused something Playing, or
  // "none" if nothing was playing (so we honor "no audio → no-op"). A null result
  // means the helper is missing OR its WinRT/GSMTC projection failed to compile in
  // — that used to fall through silently and look like a dead feature, so we now
  // say so out loud (the fix is a helper rebuild, never PowerShell).
  try {
    const uia = require('../lib/uiaHelper');
    if (!uia.available()) {
      console.warn('[media] Windows: UIA helper not found — audio not paused. Rebuild it: npm run build:uia');
      return false;
    }
    const r = await uia.run('media-pause', [], { timeout: 5000 });
    if (r === 'paused') { console.log('[media] Windows: paused via GSMTC (native)'); return true; }
    if (r === 'none')   { console.log('[media] Windows: nothing playing (native)'); return false; }
    if (r === null) {
      console.warn('[media] Windows: media-pause returned nothing (missing exe / non-zero exit). Rebuild: npm run build:uia');
    } else {
      // Precise reason from the helper: nowinrt:no-gsmtc-type | nowinrt:no-astask | err:<Type>:<msg>
      console.warn('[media] Windows: media-pause could not control audio → ' + r);
    }
  } catch (e) { console.warn('[media] Windows: pause helper errored:', e?.message); }
  return false;
}

async function _resumeWindows() {
  // Signed native helper only — no powershell.exe (EDR/CrowdStrike safe).
  try {
    const uia = require('../lib/uiaHelper');
    if (!uia.available()) {
      console.warn('[media] Windows: UIA helper not found — cannot resume audio. Rebuild it: npm run build:uia');
      return;
    }
    const r = await uia.run('media-resume', [], { timeout: 5000 });
    if (r === 'resumed') { console.log('[media] Windows: resumed via GSMTC (native)'); return; }
    if (r === null) { console.warn('[media] Windows: media-resume returned nothing (missing exe / non-zero exit).'); return; }
    console.warn('[media] Windows: media-resume diagnostic → ' + r);
  } catch (e) { console.warn('[media] Windows: resume helper errored:', e?.message); }
  return;
}

// ── Public API ────────────────────────────────────────────────────────────────

// One pause at a time. Several recording paths call pauseMedia, and two in
// flight together each saw the music playing and each pressed play/pause on
// macOS: paused, then playing again, then "resumed" into a pause afterwards.
let _pauseInFlight = false;

// AirPods with their mic open are in call quality, and music resumed into
// that played in phone quality, cut out while they switched back, then came
// back clear. So the mic is let go first (the strip's onReleaseMic), and the
// music waits until they are back on their music profile
// (lib/mediaPause.js untilMusicQuality). Speakers and wired: no wait.
let _macResumeSeq = 0;           // bumped to call off a waiting resume
let _macResumeWaiting = false;

function pauseMedia(pressedAt) {
  const at = pressedAt || Date.now();
  // The last recording's music is still paused, waiting on the headphones
  // (_macResumeWhenReady): this recording keeps it paused, and resumes it.
  if (_macResumeWaiting) {
    _macResumeWaiting = false;
    _macResumeSeq++;
    _mediaPausedByUs = true;
    console.log('[media] macOS: still paused from the last recording; keeping it paused');
    return;
  }
  if (_mediaPausedByUs || _pauseInFlight) return;
  _pauseInFlight = true;
  _pausePromise = (async () => {
    try {
      let paused = false;
      if (process.platform === 'darwin') paused = await _pauseMacOS();
      else if (process.platform === 'win32') paused = await _pauseWindows();
      if (paused) {
        _mediaPausedByUs = true;
        // The measurement on a real machine: how long the music played on.
        console.log(`[media] music paused ${Date.now() - at} ms after the press`);
      }
    } catch (err) {
      console.error('[media] pauseMedia error:', err?.message);
    } finally {
      _pauseInFlight = false;
    }
  })();
}

const _khz = (hz) => `${Math.round(hz / 100) / 10} kHz`;

// Headphones in their headset profile right now: true too when the output
// cannot be read, so AirPods still get their mic back the old way.
function _headsetModeNow() {
  let out = null;
  try { out = require('../lib/macMic').getDefaultOutput(); } catch { out = null; }
  return !out || require('../lib/mediaPause').inHeadsetMode(out);
}

async function _macResumeWhenReady() {
  const seq = ++_macResumeSeq;
  _macResumeWaiting = true;
  let r;
  try {
    r = await require('../lib/mediaPause').untilMusicQuality(() => {
      try { return require('../lib/macMic').getDefaultOutput(); } catch { return null; }
    }, { wait: _macWait, cancelled: () => seq !== _macResumeSeq });
  } catch (err) {
    r = { state: 'unknown' };
    console.warn('[media] macOS: could not check the headphones:', err?.message);
  }
  if (seq !== _macResumeSeq) return;   // a new recording kept the music paused
  _macResumeWaiting = false;
  const who = r.name || 'The headphones';
  if (r.state === 'back') {
    console.log(`[media] macOS: ${who} back to full quality (${_khz(r.from)} → ${_khz(r.to)}) after ${r.ms} ms; resuming`);
  } else if (r.state === 'timeout') {
    console.warn(`[media] macOS: ${who} still in call quality (${_khz(r.from)}) after ${r.ms} ms; resuming anyway`);
  }
  _resumeMacOS();
}

function resumeMedia() {
  const pending = _pausePromise;
  _pausePromise = null;
  const doResume = () => {
    if (!_mediaPausedByUs) return;
    _mediaPausedByUs = false;
    try {
      if (process.platform === 'darwin') {
        // The mic lets go first only for headphones in their headset (call)
        // profile, or when that cannot be read. Speakers, wired, and AirPods
        // that played while the Mac's own mic listened keep it for its 3 s
        // (lib/readyMic.js), as after a take with no music: a quick second
        // take found it closed and lost its first words.
        if (_headsetModeNow()) {
          try { state.sendToWindow(state.miniStripWindow, 'pill-release-mic'); } catch { /* resume anyway */ }
        }
        _macResumeWhenReady().catch((err) => console.error('[media] resumeMedia error:', err?.message));
      } else if (process.platform === 'win32') _resumeWindows();
    } catch (err) {
      console.error('[media] resumeMedia error:', err?.message);
    }
  };
  if (pending) pending.then(doResume).catch(doResume);
  else doResume();
}

function register(deps) {
  const { store, windowManager, conversationMatcher, streamAICommand, transcribeAudioViaAPI, saveToChatHistory } = deps;
  // `notify()` is exported and called from modules that never see `deps`, so
  // the store is parked at module scope for the sound veto above.
  _store = store;

  // Initialize dictionary auto-correction module
  require('../lib/dictionaryCorrection').init({
    store,
    addDictionaryWord: deps.addDictionaryWord,
  });

  const TRANSCRIBE_TIMEOUT_MS = 30_000;

  // ── Streaming STT — Deepgram WebSocket ──────────────────────────────────────
  // Audio is streamed to Deepgram in real-time during recording. By the time
  // the user stops speaking, the transcript is already done.

  // Streaming dictation session start — stamped so local-cleanup can report the
  // recording length for usage metering (audio goes client->Deepgram directly,
  // so the server never sees these minutes otherwise).
  let _dgStartTs = 0;
  ipcMain.handle("deepgram:start", async (_event, { mimeType }) => {
    _dgStartTs = Date.now();
    // JIT mic check — this is the funnel every cloud-STT recording start passes
    // through (hotkey AND pill/strip button clicks). A denied mic means the
    // renderer's capture is about to fail silently; the guard explains why,
    // once per boot (see lib/permissionGuard).
    try { require('../lib/permissionGuard').guard('microphone'); } catch {}
    // Capture app name NOW, before focus shifts during recording
    _capturedAppName = _getFocusedAppName();
    // Snapshot the origin field too — the paste at stream-end targets THIS even
    // if the user wanders off while the AI writes (fire-and-forget pastes).
    // Read the LIVE foreground window, not the lagging state.lastFocusedApp:
    // Slack→Outlook then immediate command pasted into stale Slack otherwise.
    const _fg = (() => { try { return process.platform === 'win32' ? require('../lib/winFocus').captureFocus() : null; } catch { return null; } })();
    // Resolve the app name from the LIVE foreground hwnd (not lastFocusedApp) so
    // the markdown-format mode matches the window we'll actually paste into.
    const _fgApp = (_fg && _fg.hwnd && Array.isArray(state.recentApps))
      ? (state.recentApps.find(a => a.hwnd === _fg.hwnd)?.displayName || null) : null;
    state.cmdOriginTarget = {
      hwnd: (_fg && _fg.hwnd) || state.lastFocusedApp?.hwnd || null,
      focusedControl: (_fg && _fg.focusedControl) || state.lastFocusedApp?.focusedControl || null,
      app: _fgApp || _capturedAppName,
      ts: Date.now(),
    };
    // …and its browser TAB, for a command (lib/pasteOrigin.js): the answer is
    // pasted into that tab, never one the user moved to while it was written.
    // A dictation pastes the moment it is heard, so it reads no tab.
    if (state.currentPillMode !== 'dictation') {
      try { require('../lib/pasteOrigin').recordOriginTab(state.cmdOriginTarget, { state }); } catch {}
    }
    // Probe the origin field's editability NOW, while the user is speaking —
    // free time that saves the paste ~400ms of UIA probing after stream-end.
    if (process.platform === 'win32') {
      const _snap = state.cmdOriginTarget;
      try {
        require('../lib/winFocus').isFocusedControlEditableUIA()
          .then((r) => { if (state.cmdOriginTarget === _snap) state.cmdOriginTarget.editable = r; })
          .catch(() => {});
      } catch {}
    }
    // Abort any existing stream
    if (_activeStream) { _activeStream.abort(); _activeStream = null; }

    // Tell the server the mic is open so it can warm the cleanup prompt's cache
    // while the user talks. Fire-and-forget on purpose: the recording must not
    // wait on it, and a failure just means cleanup runs cold, as it always did.
    // (The server throttles process-wide, so calling on every start is fine.)
    try { deps.warmDictation?.(); } catch {}

    const dictWords = (store.get('dictionary', []) || []).map(d => `${d.word}:2`);
    console.log('[deepgram-stream] Dictionary keywords:', dictWords.slice(0, 10));
    const streamer = await deepgramPool.start({ mimeType, keywords: dictWords });
    if (streamer) {
      _activeStream = streamer;
      console.log('[deepgram-stream] Stream ready — accepting audio chunks');
      return true;
    }
    console.log('[deepgram-stream] Pool returned null — renderer will use batch fallback');
    return false;
  });

  ipcMain.on("deepgram:chunk", (_event, chunk) => {
    if (_activeStream) {
      _activeStream.sendAudio(Buffer.from(chunk));
    }
  });

  ipcMain.handle("deepgram:stop", async () => {
    if (!_activeStream) return null;
    const errored = _activeStream.hasErrored;

    // Pre-open the next connection NOW, while current recording finalizes.
    // By the time the user starts their next dictation, it's already warm.
    deepgramPool.onRecordingDone();

    const result = await _activeStream.finish();
    _activeStream = null;
    if (errored) {
      console.warn('[deepgram-stream] Stream errored — renderer will use batch fallback');
      return null;
    }
    if (result) {
      console.log(`[deepgram-stream] Final transcript (confidence ${result.confidence.toFixed(2)}): "${result.text.slice(0, 80)}"`);
    }
    return result;
  });

  // Escape belongs to the app the user is typing in, EXCEPT while the mic is
  // live — see the note above armEscapeGuard in lib/shortcuts.js. The renderer
  // owns the arming because it has the only single entry (onStartRecording) and
  // the only single exit (returnToIdle) for a recording; main has six senders.
  ipcMain.on("escape-guard:arm",    () => { try { require('../lib/shortcuts').armEscapeGuard(); } catch {} });
  ipcMain.on("escape-guard:disarm", () => { try { require('../lib/shortcuts').disarmEscapeGuard(); } catch {} });

  ipcMain.on("deepgram:abort", () => {
    if (_activeStream) { _activeStream.abort(); _activeStream = null; }
    deepgramPool.onRecordingDone(); // pre-open next connection
    // Abandon-rate telemetry: users bailing mid-dictation is a UX smell.
    try { require('../lib/analytics').track('dictation_cancelled'); } catch {}
  });

  /**
   * CANCELLED, BUT NOT GONE.
   *
   * Escape is the easiest key on the keyboard to hit by accident, and it was
   * the one irreversible thing in dictation: a paragraph you had just spoken,
   * deleted with no trace and no way back. It never needed to be. Deepgram has
   * already transcribed everything said up to that instant — the words are
   * sitting in `_finalSegments` — so `deepgram:abort` was not stopping work in
   * progress, it was discarding a finished transcript.
   *
   * So finish the socket properly, park the text for a few seconds behind an
   * undo toast, and drop it when the toast expires. The LLM cleanup is
   * deliberately NOT run here: the speech is already paid for, but polish is
   * only bought if the user actually asks for the text back — a cancel they
   * meant costs nothing beyond what it cost before.
   */
  ipcMain.on("deepgram:hold", async (_event, opts) => {
    const streamer = _activeStream;
    _activeStream = null;
    deepgramPool.onRecordingDone();
    try { require('../lib/analytics').track('dictation_cancelled'); } catch {}
    if (!streamer) return;

    let result = null;
    try { result = await streamer.finish(); } catch { /* socket died — nothing to offer */ }
    const text = (result && result.text || '').trim();
    if (!text) { console.log('[dictation-undo] nothing was said — no undo offered'); return; }

    _dropCancelledDictation();
    _cancelledDictation = {
      text,
      confidence: result.confidence,
      appName: (opts && opts.appName) || _capturedAppName || '',
    };
    _cancelledDictationTimer = setTimeout(() => {
      console.log('[dictation-undo] window closed — parked transcript dropped');
      _dropCancelledDictation();
    }, CANCEL_UNDO_MS);
    console.log(`[dictation-undo] parked ${text.length} chars for ${CANCEL_UNDO_MS}ms`);

    // The user's own speech is NEVER written to the on-disk log (packaged
    // builds tee stdout to quickmind.log) — the preview goes to the toast only.
    const preview = text.length > 56 ? text.slice(0, 56).trimEnd() + '…' : text;
    notify({
      tier: 'actionable',
      key: 'dictation-undo',
      icon: 'micOff',
      title: 'Dictation cancelled',
      sub: `“${preview}”`,
      expiresIn: CANCEL_UNDO_MS,
      actions: [
        { id: 'restore', label: 'Restore', primary: true },
        { id: 'discard', label: 'Discard' },
      ],
    }, (action) => {
      const parked = _cancelledDictation;
      _dropCancelledDictation();
      if (action !== 'restore' || !parked) return;
      // The renderer owns the cleanup pipeline (local fast path, then the
      // server), so the raw text goes back there rather than growing a second
      // copy of it here.
      state.currentPillMode = 'dictation';
      const win = state.miniStripWindow;
      if (!win || win.isDestroyed()) return;
      console.log('[dictation-undo] restoring');
      win.webContents.send('dictation-restore', {
        rawText: parked.text,
        confidence: parked.confidence,
        appName: parked.appName,
      });
    });
  });

  // ── Local fast-path cleanup — no server round trip ─────────────────────────
  // For short, high-confidence transcripts (≤25 words), cleanup is just filler
  // removal + minor formatting. Runs entirely in the main process (~1ms).
  // Returns { text, fast: true } if handled locally, or { fast: false } if the
  // server is needed (structural cues, long text, low confidence).

  const _FILLER_RE = /\b(?:uh+|um+|erm+|err|hmm+|hm|ah+)\b[,\s]*/gi;

  // Remove repeated words/phrases (stutters): "I I want" → "I want", "the the" → "the"
  function _dedupeRepeats(text) {
    const tokens = text.split(/(\s+)/);
    const words = tokens.filter((_, i) => i % 2 === 0);
    const spaces = tokens.filter((_, i) => i % 2 === 1);
    const out = [...words];
    for (let len = 4; len >= 1; len--) {
      let i = 0;
      while (i <= out.length - len * 2) {
        const phrase     = out.slice(i, i + len).join(' ').toLowerCase().replace(/[.,!?;:]+$/, '');
        const nextPhrase = out.slice(i + len, i + len * 2).join(' ').toLowerCase().replace(/[.,!?;:]+$/, '');
        if (phrase && phrase === nextPhrase) {
          out.splice(i + len, len);
        } else {
          i++;
        }
      }
    }
    return out.map((w, i) => w + (spaces[i] ?? (i < out.length - 1 ? ' ' : ''))).join('').trim();
  }

  // Deepgram smart_format turns the spoken pronoun "one" into "1" ("the 1 I'm
  // using" → "the one I'm using"). Convert it back ONLY in clear word contexts so
  // real counts ("page 1", "1 ticket") stay numeric. Mirrors server fixSpokenOne.
  const _ONE_WORD_RE = /\b(the|this|that|which|another|each|every|any|no|only|other|same|right|wrong|next|last|new|old) 1\b/gi;
  function _fixSpokenOne(text) {
    if (!text) return text;
    return text
      .replace(_ONE_WORD_RE, '$1 one')
      .replace(/\b1 by 1\b/gi, 'one by one')
      .replace(/\b1 on 1\b/gi, 'one on one');
  }

  // Deepgram renders the spoken "hundred and" idiom as two separate numbers:
  // "a hundred and ninety-nine" → "100 and 99", "two hundred and five" → "200 and 5".
  // Collapse it back to the single number the speaker meant. Constrained to a
  // multiple-of-100 followed by "and" + a 1–99 remainder, so genuine two-number
  // phrases aren't merged (and Deepgram's comma in "100, and 99 more" blocks the
  // match too). Handles thousands the same way ("1000 and 50" → "1050").
  function _fixHundredAnd(text) {
    if (!text) return text;
    return text.replace(/\b([1-9]\d*)00 and (\d{1,2})\b/g, (m, hundreds, rem) => {
      const r = parseInt(rem, 10);
      if (r < 1) return m;                       // "100 and 0" — leave alone
      return String(parseInt(hundreds, 10) * 100 + r);
    });
  }

  // Dictionary-driven casing for the local fast path: enforce the exact casing of
  // the user's dictionary terms (explicit + auto-learned) without a server round
  // trip. No built-in acronym list — common acronyms are handled by Deepgram's
  // keyterm biasing (dictionary terms are passed as keyterms) and by the LLM
  // cleanup path. Only touches words the user has in their dictionary, so it
  // can't miscase ordinary prose.
  const _TERM_CASING_ENABLED = process.env.DICTATION_TERM_CASING_ENABLED !== 'false';
  function _applyTermCasing(text, dictWords = []) {
    if (!_TERM_CASING_ENABLED || !text || !dictWords.length) return text;
    const map = new Map();
    for (const w of dictWords) {
      if (w && /^[A-Za-z][A-Za-z0-9'+.-]*$/.test(w)) map.set(w.toLowerCase(), w);
    }
    if (!map.size) return text;
    return text.replace(/\b[A-Za-z][A-Za-z0-9'+.-]*\b/g, (tok) => {
      const c = map.get(tok.toLowerCase());
      return c && c !== tok ? c : tok;
    });
  }

  // Apply learned spelling substitutions (dictionary entries that carry a `from`).
  // Casing alone can't fix a respelling — "Trey" can never become "Trye" by case —
  // so when the user corrects a rare misheard word we remember the source and swap
  // it deterministically here, on every dictation path (fast + LLM cleanup).
  function _applyDictionarySubstitutions(text) {
    if (!text) return text;
    const entries = (store.get('dictionary', []) || []).filter(e => e && e.from && e.word);
    if (!entries.length) return text;
    // Longest source first so overlapping rules resolve predictably.
    entries.sort((a, b) => String(b.from).length - String(a.from).length);
    let out = text;
    for (const e of entries) {
      const from = String(e.from).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\b${from}\\b`, 'gi'), e.word);
    }
    return out;
  }

  // Style preset helpers for the local fast path (mirror the server versions in
  // aiServices.js — different processes, can't share a module).
  // ── Style classification — ONE definition, shared with the server ─────────
  // This used to be a byte-identical copy of the server's classifier plus its
  // two transforms, with a comment saying "Mirrors server applyExcited". A
  // comment is not a test: the two could drift with nothing to catch it, and a
  // local fast path that classifies differently from the server produces a
  // different voice for the same app depending only on how long the dictation
  // was. The real module is staged in at build time (scripts/stage-server.js).
  const _sharedServerModule = (name) => {
    const _p = require('path');
    const { app: _app } = require('electron');
    // Packaged: resources/app/ipc/ → resources/app/server/ (staged).
    // Dev:      desktop/ipc/       → ../../server/ (the real file).
    const dir = _app.isPackaged
      ? _p.join(__dirname, '..', 'server')
      : _p.join(__dirname, '..', '..', 'server');
    return require(_p.join(dir, name));
  };
  const _style = _sharedServerModule('styleContext');
  // The first letter: a capital to start a sentence, lowercase to carry one on
  // — the SAME rule the server's cleanup runs (server/dictationCase.js).
  const _case = _sharedServerModule('dictationCase');
  // The self-correction gate — the SAME detector the server's fast path uses.
  // This path had its own regex, and it was the one that ran first: it knew
  // "actually no" and "scratch that" but not "I mean", a bare "actually",
  // "sorry", "wait", a standalone "no" or a repeated day/time. So "a meeting
  // on Sunday, I mean Monday" never reached any model and was pasted with
  // both days in it, while the server's gate, which would have caught it,
  // never saw it.
  // …and the list gate: a spoken enumeration ("1 is not showing me the card…
  // and 2, when I go…") is laid out only by the model. Deepgram writes a spoken
  // "one" and "two" as digits, which the cue words below never matched.
  const { hasSelfCorrectionCue: _hasSelfCorrectionCue, hasListCue: _hasListCue } = _sharedServerModule('dictationCues');
  const _applyVeryCasual = _style.applyVeryCasual;
  const _applyExcited    = _style.applyExcited;

  // Rich context for smart, per-app style classification: the focused app plus,
  // for a browser, the current tab's title (which carries the site — "… - Gmail",
  // "Slack | team"). The SERVER model uses this to decide WHICH style context
  // applies for any app/website — no hardcoded list. Falls back to the app name.
  function _focusedStyleContext() {
    const app = getFocusedAppName() || '';
    try {
      const focused = state.recentApps && state.recentApps[0];
      const title = (focused && focused.displayName) || '';
      const tabTitle = (focused && focused.tabTitle) || extractTabTitle(title) || '';
      if (tabTitle && tabTitle.toLowerCase() !== app.toLowerCase()) return `${app} — ${tabTitle}`;
      return app;
    } catch { return app; }
  }
  function _resolveStylePreset(context, fieldContext) {
    return _style.resolveStylePreset(store.get('styleSettings') || {}, context, fieldContext);
  }

  /**
   * The field text captured when recording started, WITHOUT consuming it.
   *
   * A promise can be awaited any number of times, so peeking here leaves the
   * transcribe path's own await at line ~700 untouched. Bounded hard: this runs
   * on the local fast path, whose entire reason to exist is not waiting.
   */
  async function _peekFieldContext(ms = 25) {
    if (!_pendingFieldContext) return '';
    try {
      return await Promise.race([
        _pendingFieldContext,
        new Promise(r => setTimeout(() => r(''), ms)),
      ]) || '';
    } catch { return ''; }
  }

  // `force`: the server's cleanup failed or could not answer in time
  // (floating-btn.js _cleanRawDictation). Every word still goes out, tidied
  // here the way this path tidies a short dictation, instead of the
  // "Transcription failed" that dropped them all (2026-11-09).
  ipcMain.handle("local-cleanup", async (_event, { rawText, confidence, appContext, isDict, force }) => {
    if (!isDict || !rawText || !rawText.trim()) return { fast: false };

    // The RICH context (app + browser tab), same string the server classifies
    // and the same one the model is shown — not the bare app name. Plus the
    // field, on the same terms: without it this path would classify a compose
    // box in an unlisted app differently from the server, and the SAME app
    // would get a different voice depending only on whether the dictation was
    // short enough to skip the LLM.
    const style = _resolveStylePreset(_focusedStyleContext() || appContext, await _peekFieldContext());
    // Cleanup NONE: word-for-word, keeps every "um" — paste exactly what was said.
    if (style.cleanup === 'none') {
      _pushDictationHistory(rawText);
      return { fast: true, text: rawText };
    }
    // Cleanup HIGH: always send to the server LLM, which rewrites for polish.
    if (style.cleanup === 'high' && !force) return { fast: false };

    const cleaned = _fixHundredAnd(_fixSpokenOne(_dedupeRepeats(rawText.replace(_FILLER_RE, '').replace(/[ \t]{2,}/g, ' ').trim())));
    const wordCount = cleaned.split(/\s+/).length;
    // Only send to server for text that genuinely needs LLM-level restructuring:
    // explicit lists, enumerated items, or email-style formatting with greetings/closings.
    // Everything else stays on the fast local path — Deepgram Nova-3 with smart_format
    // already handles punctuation, capitalization, and numerals well.
    const needsStructuralFormatting = /\b(first|second|third|fourth|number|bullet|couple of things|few things|things to|steps to|here'?s what|there are|here are)\b/i.test(cleaned)
      || _hasListCue(cleaned);
    const needsEmailFormatting = /\b(dear|hi team|hey team|best regards|sincerely|thanks,?\s*$|kind regards)\b/i.test(cleaned) && wordCount > 30;
    // Spoken self-corrections need the LLM to drop the abandoned version — the
    // deterministic local path can't do that safely, so defer to the server.
    // Decided on the RAW transcript: filler removal can eat the cue.
    const needsSelfCorrection = _hasSelfCorrectionCue(rawText);
    // Substantial multi-sentence dictations (a spoken status update, meeting recap,
    // etc.) benefit from AI paragraphing + fragment cleanup even without explicit
    // cues. At MEDIUM, route these to the server LLM; short quick dictations stay on
    // the fast local path. (Without this, keyword-less prose fell through and got a
    // run-on wall of text.)
    // Only genuinely LONG prose benefits from server-side AI paragraphing; normal
    // multi-sentence dictation is handled instantly by the local path + Deepgram
    // smart_format. The old trigger (wordCount>=40 OR sentenceCount>=3) sent nearly
    // every real dictation to the server, adding 1.5–5s of latency after you stop
    // talking — 3+ sentences is almost any dictation. Gate on a high word-count
    // floor only (tunable), so short/medium dictations stay on the fast path.
    const SERVER_CLEANUP_WORDS = parseInt(process.env.QM_DICTATION_SERVER_WORDS || '', 10) || 80;
    const isSubstantial = style.cleanup === 'medium' && wordCount >= SERVER_CLEANUP_WORDS;

    if (!force && (needsStructuralFormatting || needsEmailFormatting || needsSelfCorrection || isSubstantial)) {
      return { fast: false };
    }
    if (force) console.log(`[local-cleanup] the server's cleanup did not come back: ${wordCount} words tidied here instead`);

    let text = cleaned;

    // The first letter, from the text before the caret: a capital to start a
    // sentence (Deepgram's streaming Nova often leaves the first word
    // lowercase, and this path, which most dictations take, never added one),
    // lowercase to carry one on.
    let fieldContext = '';
    if (_pendingFieldContext) {
      try { fieldContext = await Promise.race([_pendingFieldContext, new Promise(r => setTimeout(() => r(''), 20))]); }
      catch {}
    }
    text = _case.applyCaretCase(text, fieldContext);

    // Casual tone: soften periods after greetings/connectors into commas.
    // "Hey. How's it going?" → "Hey, how's it going?"
    // FORMAL style preset keeps Deepgram's full punctuation untouched.
    if (style.tone === 'excited') {
      // EXCITED style preset: add exclamation marks, keep proper capitalization.
      text = _applyExcited(text);
    } else if (style.tone === 'casual' || style.tone === 'very_casual') {
      // Casual softening applies ONLY when casual is explicitly chosen. An
      // UNRESOLVED tone (null — app didn't classify, or category unset) is neutral:
      // keep Deepgram's caps + punctuation, same as formal. (It used to fall in
      // here and get silently casual-ified, which looked like "formal was ignored".)
      const _CASUAL_CONNECTORS = /^(hey|hi|yo|okay|ok|yeah|yep|nah|nope|sure|well|so|man|bro|dude|alright|right|cool|nice|great|thanks|bye|anyway|also|plus|but)$/i;
      text = text.replace(/(\b\w+)\.\s+([A-Z]\S*)/g, (match, before, after) => {
        if (!_CASUAL_CONNECTORS.test(before)) return match;
        const lc = /^I('ll|'ve|'m|'d)?$/.test(after) ? after : after.toLowerCase();
        return `${before}, ${lc}`;
      });

      // Strip trailing period
      text = text.replace(/\.\s*$/, '').trim();

      // VERY CASUAL style preset: no-caps texting style
      if (style.tone === 'very_casual') text = _applyVeryCasual(text);
    }

    // Enforce the casing of the user's dictionary terms (no built-in list).
    text = _applyTermCasing(text, (store.get('dictionary', []) || []).map(d => d.word));

    // Track dictation history
    _pushDictationHistory(text);

    console.log(`[local-cleanup] Fast path — ${wordCount} words, confidence ${confidence.toFixed(2)}: "${text.slice(0, 60)}"`);

    // Log to dictation_pairs for training data — fire-and-forget, doesn't block paste.
    try {
      const _durS = _dgStartTs ? Math.round((Date.now() - _dgStartTs) / 1000) : undefined;
      _dgStartTs = 0;
      deps.logDictationPair({
        rawText, cleanedText: text, appContext, fieldContext,
        confidence, wordCount, path: force ? 'local_fallback' : 'fast_local',
        durationSeconds: _durS,
      });
    } catch (err) {
      console.error('[local-cleanup] Failed to log dictation pair:', err?.message || err);
    }

    return { fast: true, text };
  });

  // ── Batch transcription (fallback when streaming unavailable) ───────────────

  ipcMain.handle("transcribe-audio", async (_event, payload) => {
    const { audio, mimeType, clean, appContext, recStartTime, language, whisperPrompt, rawText } = payload || {};
    const dictWords = (store.get('dictionary', []) || []).map(d => d.word);

    // Resolve field context captured at recording start — should already be done
    // by now (started when recording started, ~300ms). Don't wait more than 50ms.
    let fieldContext = '';
    if (clean && _pendingFieldContext) {
      try { fieldContext = await Promise.race([_pendingFieldContext, new Promise(r => setTimeout(() => r(''), 50))]); }
      catch { fieldContext = ''; }
      _pendingFieldContext = null;
    }

    // Build recent dictation history for continuity
    const recentDictation = _dictationHistory
      .filter(e => Date.now() - e.ts < DICTATION_HISTORY_TTL_MS)
      .map(e => e.text);

    const _transcribeOpts = {
      clean, appContext, language: language || 'en', whisperPrompt: whisperPrompt || '',
      dictionaryWords: dictWords, fieldContext, recentDictation,
      styleSettings: store.get('styleSettings') || undefined,
      // Rich, per-app context so the server model can figure out which style
      // category applies (work/email/personal/other) for ANY app or website —
      // no hardcoded list. See _focusedStyleContext.
      styleContext: _focusedStyleContext(),
    };
    // Streaming path: rawText is already transcribed by Deepgram WebSocket — skip audio
    if (rawText) _transcribeOpts.rawText = rawText;
    // A long dictation's cleanup takes longer than a short one's: wait for it
    // in proportion (lib/dictationWait.js), and say so to the server, which
    // answers with the uncleaned text before this runs out (2026-11-09). The
    // batch path has no text yet to measure, and keeps the fixed wait.
    const _cleanupWait = (rawText && clean) ? require('../lib/dictationWait').cleanupWaitMs(rawText) : 0;
    if (_cleanupWait) _transcribeOpts.cleanupWaitMs = _cleanupWait;

    console.log("[transcribe-audio] received, mimeType:", mimeType, rawText ? `rawText: ${rawText.length} chars (streaming)` : `audioBytes: ${audio?.length ?? 0}`);
    if (!audio && !rawText) {
      throw new Error("No audio buffer or rawText provided.");
    }
    const buffer = rawText ? null : (Buffer.isBuffer(audio) ? audio : Buffer.from(audio));
    if (buffer) console.log("[transcribe-audio] buffer size:", buffer.length, "bytes");
    let _timeoutTimer = null;
    const timeoutPromise = new Promise((_, reject) => {
      _timeoutTimer = setTimeout(
        () => reject(new Error("Transcription timed out. Check your connection and API key.")),
        Math.max(TRANSCRIBE_TIMEOUT_MS, _cleanupWait + 10_000)
      );
    });
    timeoutPromise.catch(() => {});   // a race won by the answer leaves this one unheard
    const _tTranscribeStart = Date.now();
    console.log(`[timing] transcribe+clean started (mic was open ${recStartTime ? Date.now() - recStartTime : '?'}ms ago)`);

    const normalize = s => s.toLowerCase().replace(/[.,!?;:'"]+$/g, '').replace(/\s+/g, ' ').trim();
    const snippets = store.get('snippets', []);

    let transcript;

    try {
      // Single call — Deepgram handles formatting in one round trip.
      // For Whisper fallback, the server runs LLM cleanup if clean=true.
      const result = await Promise.race([
        transcribeAudioViaAPI(buffer, mimeType || "audio/webm", _transcribeOpts),
        timeoutPromise,
      ]).finally(() => clearTimeout(_timeoutTimer));
      transcript = (result.text || result.rawText || '').split('\n').map(l => l.trimStart()).join('\n').trim();
      _lastRawTranscript = (result.rawText || result.text || '').trim();

      // Check for snippet match (dictation mode only)
      if (clean && snippets.length > 0 && transcript) {
        const snippetMatch = snippets.find(s => normalize(s.trigger) === normalize(transcript));
        if (snippetMatch) {
          console.log(`[Snippets] Matched trigger "${snippetMatch.trigger}" on: "${transcript}"`);
          return { transcript, snippetExpansion: snippetMatch.expansion };
        }
      }

      _lastProcessingMs = Date.now() - _tTranscribeStart;
      console.log(`[timing] transcribe+clean done in ${_lastProcessingMs}ms`);
    } catch (err) {
      console.error("[transcribe-audio] FAILED:", err.message, err.statusCode ?? "");
      throw err;
    }

    // Track dictation output for continuity across segments
    if (clean && transcript) _pushDictationHistory(transcript);

    return { transcript };
  });

  ipcMain.handle("process-command", async (_event, payload) => {
    const { screenContext = "", command, conversation, preferredTone = "professional", skipSave } =
      payload || {};
    if (!command || typeof command !== "string" || !command.trim()) {
      throw new Error("A command is required.");
    }
    // THE CALLER'S CONTEXT WINS. This used to prefer state.lastScreenCapture —
    // a global the overlay never clears — over the text it was handed, and for
    // a capture OBJECT it then sent state.lastScreenContext, which is only the
    // display label "[Screen captured]". The callers are the Notes transforms
    // and auto-title (src/overlay/notes.js), which pass the NOTE as
    // screenContext: after any overlay chat had captured the screen, "Polish"
    // ran on the literal "[Screen captured]" and its answer replaced the note
    // body. The context is ONLY what the caller passed: a remembered screen
    // capture is never substituted (a whitespace-only note fell through to one
    // and "Polish" rewrote the note from whatever was on screen earlier).
    const effectiveContext = (typeof screenContext === "string" && screenContext.trim()) ? screenContext : "";
    const isFollowUp = Array.isArray(conversation) && conversation.length > 0;

    // Collect all streamed chunks into a complete result (non-streaming path).
    let fullResult = "";
    let intent = "general";
    const stream = streamAICommand({
      command:             command.trim(),
      screenContext:       effectiveContext,
      conversationHistory: isFollowUp ? conversation : [],
      skipSave:            skipSave || undefined,
    });
    for await (const event of stream) {
      if (event.type === "intent") {
        intent = event.intent;
      } else if (event.type === "chunk") {
        fullResult += event.content;
      } else if (event.type === "error") {
        // The server's field is `error`; `message` is kept for older frames.
        throw new Error(event.error || event.message || "AI command failed");
      }
    }
    // Strip [REMINDER] and [TASK…] blocks from the displayed result (already
    // acted on server-side)
    const cleanResult = fullResult
      .replace(/\[REMINDER\][\s\S]*?\[\/REMINDER\]/g, '')
      .replace(/\[TASK(_STOP|_UPDATE)?\][\s\S]*?\[\/TASK\1\]/g, '')
      .trim();
    return { result: cleanResult, intent };
  });

  // Dictation relay (strip expanded): tell the strip what became of the
  // dictation it was showing — { pasted:true } after a real paste (the strip
  // shows "Pasted into <app>" for a beat), { pasted:false } for the command
  // outcomes that paste nothing (scratch-that, indent) so it just closes.
  // Without this, finishing a dictation from the strip's point of view looks
  // like nothing happened: the text landed in another window.
  const _dictStripDone = (pasted) => {
    if (state.pillViewMode !== 'expanded') return;
    const win = state.miniStripWindow;
    if (!win || win.isDestroyed()) return;
    // The LIVE focused app, not the record-start capture: the paste lands in
    // whichever app is frontmost NOW (the user can switch targets
    // mid-dictation, and the strip's label follows them) — so "Pasted into X"
    // must name where the text actually went. Record-start capture is the
    // fallback when the live read is empty.
    let app = '';
    try { app = getFocusedAppName() || ''; } catch {}
    try { state.sendToWindow(win, 'strip-dict-done', { app: app || _capturedAppName || '', pasted: !!pasted }); } catch {}
  };

  ipcMain.on("dictation-pill-transcript", async (_, { text, recStartTime, restored, restoreApp }) => {
    resumeMedia();
    if (typeof text !== "string" || !text.trim()) return;
    // Enforce learned spelling substitutions (e.g. "trey" → "Trye") on the final
    // text before snippet matching, paste, and the home-feed log all use it.
    const cleaned = _applyDictionarySubstitutions(text.trim());

    if (state.currentPillMode === "dictation") {
      // Check if transcript exactly matches a snippet trigger
      const normalize = s => s.toLowerCase().replace(/[.,!?;:'"]+$/g, '').replace(/\s+/g, ' ').trim();
      const snippets = store.get('snippets', []);
      const snippetMatch = snippets.find(s => normalize(s.trigger) === normalize(cleaned));

      const savedClipboard = clipboard.readText() || "";
      const pasteOpts = state.lastFocusedApp?.hwnd ? { hwnd: state.lastFocusedApp.hwnd, focusedControl: state.lastFocusedApp.focusedControl } : undefined;
      const totalMs = recStartTime ? Date.now() - recStartTime : null;
      if (totalMs !== null) console.log(`[timing] 🎤 mic open → paste complete: ${totalMs}ms`);
      // Field telemetry: end-to-end dictation latency (the metric behind the
      // "processing got slow" regression). total_ms includes talking time;
      // processing_ms is the clean stop-talking → text-ready pipeline number.
      if (totalMs !== null) {
        try {
          require('../lib/analytics').track('dictation_completed', {
            total_ms: totalMs,
            ...(Number.isFinite(_lastProcessingMs) ? { processing_ms: _lastProcessingMs } : {}),
            chars: (cleaned || '').length,
          });
        } catch {}
        _lastProcessingMs = null;
      }

      if (snippetMatch) {
        console.log(`[Snippets] Matched trigger "${snippetMatch.trigger}" — pasting expansion`);
        // A QuickMind field holding the caret takes it, like any dictation
        // (lib/ownFieldDictation.js); otherwise it pastes out as before.
        if ((await ownField.insertIntoOwnField(snippetMatch.expansion)).ok) {
          console.log('[Snippets] expansion typed into QuickMind\'s own field');
          _dictStripDone(true);
          return;
        }
        pasteTextAndRestoreClipboard(snippetMatch.expansion, savedClipboard, pasteOpts);
        _dictStripDone(true);
        return;
      }

      // ── "Scratch that" / "delete that" — undo last dictation ───────────────
      const scratchCmd = cleaned.toLowerCase().replace(/[.,!?;:'"]+$/g, '').trim();
      const isScratch = ['scratch that', 'delete that', 'undo that', 'cancel that'].includes(scratchCmd);
      if (isScratch) {
        const lastPaste = state._lastDictationPaste;
        if (lastPaste && (Date.now() - lastPaste.time < 120_000)) {
          const charCount = lastPaste.text.replace(/\r\n/g, '\n').length;
          console.log(`[Dictation] Scratch that — deleting ${charCount} chars`);
          if (process.platform === 'win32') {
            // Native Win32 SendInput — no powershell.exe (not flagged by EDR).
            // Backspaces for short texts; Ctrl+Z for longer ones (avoids many keystrokes).
            try {
              const wf = require('../lib/winFocus');
              if (charCount <= 80) wf.sendBackspaces(charCount);
              else wf.sendCtrlZ();
            } catch (e) { console.error('[Dictation] scratch-that native error:', e.message); }
          } else if (process.platform === 'darwin') {
            const { exec } = require('child_process');
            // Ctrl+Z is the most reliable undo on macOS across all apps
            exec(`osascript -e 'tell application "System Events" to keystroke "z" using command down'`,
              { timeout: 2000 });
          }
          state._lastDictationPaste = null; // prevent double-scratch
        } else {
          console.log('[Dictation] Scratch that — no recent paste to undo');
        }
        _dictStripDone(false);
        return;
      }

      // ── Indent voice commands ────────────────────────────────────────────────
      // "indent" / "indent 2" / "dedent" / "no indent" are pure state commands.
      // They update the indent level and show pill feedback without pasting anything.
      const indentCmd = cleaned.toLowerCase().replace(/[.,!?;:'"]+$/g, '').trim();
      let indentHandled = false;
      if (indentCmd === 'indent') {
        state._dictIndentLevel = Math.min((state._dictIndentLevel || 0) + 1, 8);
        indentHandled = true;
      } else if (indentCmd === 'dedent' || indentCmd === 'unindent') {
        state._dictIndentLevel = Math.max((state._dictIndentLevel || 0) - 1, 0);
        indentHandled = true;
      } else if (['no indent', 'indent off', 'indent zero', 'reset indent'].includes(indentCmd)) {
        state._dictIndentLevel = 0;
        state._dictAutoIndent = '';
        indentHandled = true;
      } else {
        const m = indentCmd.match(/^indent\s+([1-8])$/);
        if (m) { state._dictIndentLevel = parseInt(m[1], 10); indentHandled = true; }
      }
      if (indentHandled) {
        console.log(`[Dictation] Indent level → ${state._dictIndentLevel} (explicit)`);
        try {
          const pillWin = state.miniStripWindow;
          if (pillWin && !pillWin.isDestroyed())
            pillWin.webContents.send('dictation-indent-changed', { level: state._dictIndentLevel });
        } catch {}
        _dictStripDone(false);
        return;
      }

      // ── Build final paste text ───────────────────────────────────────────────
      let textToPaste = cleaned;

      // 1. Apply indentation: explicit level takes priority; auto-detected indent
      //    (from the focused field, read below) is used when explicit level is 0.
      const indentLevel = state._dictIndentLevel || 0;
      const autoIndent  = state._dictAutoIndent  || '';
      const effectivePad = indentLevel > 0 ? '  '.repeat(indentLevel) : autoIndent;
      if (effectivePad) {
        textToPaste = textToPaste.split('\n')
          .map(line => line.trim() ? effectivePad + line : line)
          .join('\n');
      }

      // Defensive trim — Deepgram occasionally returns leading spaces.
      textToPaste = textToPaste.trimStart();
      state._lastDictationPaste = { text: textToPaste, time: Date.now() };

      // ── THIS DICTATION'S ORIGIN DIES WITH THIS DICTATION ──────────────────
      //
      // `deepgram:start` snapshots cmdOriginTarget because the same handler
      // serves a VOICE COMMAND, whose answer arrives later and must land back
      // in the field it was asked from. A plain dictation writes that snapshot
      // too and then never reads it — it pastes through lastFocusedApp below —
      // so the snapshot was left lying around, live for five minutes.
      //
      // The next command to run picked it up. A command TYPED into the strip
      // takes no snapshot of its own (both snapshot sites are voice starts), so
      // it inherited the dictation's: dictate into iMessage, move to another
      // Space, ask Chrome's Gmail tab for a draft, and the paste activates
      // "Messages" — macOS follows the app to the other Space, and the text
      // written for the email is typed into the message thread.
      //
      // Reaching the paste is proof this was a dictation, not a command, so the
      // snapshot has no reader left. Clearing it here rather than on any single
      // exit below means the copy-instead-of-paste path drops it too.
      state.cmdOriginTarget = null;
      // The user's own SPEECH — never written to the on-disk log by default.
      // This was a leading-whitespace investigation aid; packaged builds tee
      // stdout to quickmind.log, so leaving it on persists dictated text to a
      // file the user never asked for. Length + first charCode is enough to
      // diagnose the trim bug it existed for.
      if (process.env.QM_DEVTOOLS === '1') {
        console.log(`[dictation-debug] textToPaste: "${textToPaste.slice(0, 60)}" | leading="${textToPaste.charAt(0)}" | charCode=${textToPaste.charCodeAt(0)}`);
      } else {
        console.log(`[dictation] pasting ${textToPaste.length} chars (leading charCode=${textToPaste.charCodeAt(0)})`);
      }

      // ── A RESTORE CHECKS WHERE IT IS LANDING ────────────────────────────
      // A normal dictation pastes microseconds after you stop speaking, into
      // the window you were speaking at. A RESTORE is seconds later, after a
      // cancel, a toast and a click — plenty of time to have moved on. Typing
      // a paragraph into whatever happens to be focused now is worse than not
      // restoring at all, so when the app has changed the text goes to the
      // clipboard and the toast says so. This is the last possible moment to
      // ask, which is why it is asked here and not when the button was pressed.
      if (restored) {
        const nowApp = _getFocusedAppName() || '';
        const wasApp = restoreApp || '';
        if (wasApp && nowApp && nowApp !== wasApp) {
          clipboard.writeText(textToPaste);
          console.log(`[dictation-undo] focus moved ${wasApp} → ${nowApp} — copied instead of pasting`);
          notify({
            tier: 'informational',
            icon: 'check',
            key: 'dictation-undo-copied',
            title: `Copied — you'd left ${wasApp}`,
            em: wasApp,
            sub: 'Paste it wherever you want it.',
          });
          _dictStripDone(false);
          return;
        }
      }

      // ── A RESTORED PASTE KEEPS THE TEXT ON THE CLIPBOARD ────────────────
      //
      // ESCAPE IS NOT OURS TO SWALLOW. uiohook is a passive listener and
      // cannot suppress a key on macOS, and the strip is a non-focusable
      // NSPanel, so nothing on this side takes focus from anybody. The app
      // UNDERNEATH receives the very same Escape and does what Escape means to
      // it — in most apps that is "blur the text field", and the caret the
      // user was watching goes out. The paste helper already re-activates the
      // target app on macOS, but activating cannot reinstate a first responder
      // the app itself resigned.
      //
      // So a restored paste can land in nothing, through no fault of the
      // paste. Putting the PREVIOUS clipboard back afterwards would then
      // destroy the last remaining copy of what the user said — the exact loss
      // this whole feature exists to prevent. Leave ours there instead: if the
      // keystroke landed, the clipboard is merely redundant; if it did not,
      // ⌘V still works. (Passing our own text as the "saved" clipboard is the
      // whole change — every platform branch restores that value, so this is
      // one decision rather than three.)
      // The strip's own note gets first refusal: if the caret is sitting in the
      // open note, the text goes straight in there instead of being pasted at
      // the app behind the panel. A "no" (note not focused, etc.) falls through
      // to the paste below, unchanged.
      if (await _routeDictationToStripNote(textToPaste)) {
        state._lastDictationPaste = { text: textToPaste, time: Date.now() };
        _dictStripDone(true);
        // Still log it to the home feed, exactly as the paste path does.
        if (state.mainWindow && !state.mainWindow.isDestroyed()) {
          state.mainWindow.webContents.send("dictation-transcript", {
            text: cleaned,
            rawText: _lastRawTranscript || cleaned,
            mode: "dictation",
            app: 'QuickMind Notes',
            micDurationMs: totalMs || null,
          });
        }
        require('../lib/dictionaryCorrection').trackPaste(textToPaste, pasteOpts?.hwnd);
        return;
      }

      // Then any other QuickMind text field that held the caret at the hotkey:
      // the main window's Notes or chat, the strip's own input, any field in
      // any of our windows (lib/ownFieldDictation.js). The paste target below
      // is never QuickMind, so without this the words went to the app the
      // user had been in before. A "no" pastes out exactly as before.
      const _own = await ownField.insertIntoOwnField(textToPaste);
      if (_own.ok) {
        console.log(`[dictation] typed ${textToPaste.length} chars into QuickMind's own field`);
        state._lastDictationPaste = { text: textToPaste, time: Date.now() };
        _dictStripDone(true);
        // The home feed logs it, as for a paste. (No dictionary-correction
        // tracking: that reads the OTHER app's field on Enter, and this text
        // is not there.)
        if (state.mainWindow && !state.mainWindow.isDestroyed()) {
          state.mainWindow.webContents.send("dictation-transcript", {
            text: cleaned,
            rawText: _lastRawTranscript || cleaned,
            mode: "dictation",
            app: 'QuickMind',
            micDurationMs: totalMs || null,
          });
        }
        return;
      }
      if (_own.why !== 'no QuickMind window had focus at the hotkey') {
        console.log(`[dictation] a QuickMind window had focus but no text field took it (${_own.why}) — pasting out`);
      }

      pasteTextAndRestoreClipboard(textToPaste, restored ? textToPaste : savedClipboard, pasteOpts);
      _dictStripDone(true);
      if (restored) {
        notify({
          tier: 'informational',
          icon: 'check',
          key: 'dictation-undo-restored',
          title: 'Restored — also on your clipboard',
          em: 'clipboard',
          sub: `Escape blurs the field in most apps. Press ${process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'} if it did not land.`,
        });
      }
      // Notify overlay so the home feed logs it
      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send("dictation-transcript", {
          text: cleaned,
          rawText: _lastRawTranscript || cleaned,
          mode: "dictation",
          app: _capturedAppName,
          micDurationMs: totalMs || null,
        });
      }

      // ── Auto-indentation: read leading whitespace from the focused field ─────
      // Runs concurrently (non-blocking). Detects the current line's indentation
      // (e.g. inside a code block) and caches it so the NEXT dictation matches it.
      if (process.platform === 'win32') {
        const _applyIndent = (raw) => {
          const leading = (raw || '').replace(/[\r\n]/g, '');
          // Only cache if it looks like real indentation (spaces or tabs)
          if (/^[ \t]+$/.test(leading)) {
            state._dictAutoIndent = leading;
            console.log(`[Dictation] Auto-indent cached: ${JSON.stringify(leading)}`);
          } else {
            state._dictAutoIndent = '';
          }
        };
        // Signed native helper only (no powershell.exe → not flagged by EDR).
        // No PowerShell fallback — helper-only (EDR safety).
        require('../lib/uiaHelper').run('line-indent', [], { timeout: 3000, trim: false }).then(helper => {
          if (helper !== null) { _applyIndent(helper); return; }
          return;
        });
      }

      // Track paste for dictionary auto-correction (Enter triggers field read + diff)
      require('../lib/dictionaryCorrection').trackPaste(textToPaste, pasteOpts?.hwnd);
    } else {
      // Workspace modes: resolve screen context (may still be in-flight) then open overlay.
      (async () => {
        const sc = await resolveScreenContextForWorkspace("");

        if (!state.mainWindow || state.mainWindow.isDestroyed()) {
          windowManager.createOverlayWindow(store);
        }
        if (state.mainWindow) {
          // activateMainWindow arms the Space-switch guard so focusing the main
          // window (on its own Desktop) doesn't bounce the user back to the
          // all-Spaces pill/strip's home Space.
          windowManager.activateMainWindow();
          state.mainWindow.webContents.send("dictation-transcript", {
            text: cleaned,
            mode: state.currentPillMode,
            screenContext: sc || undefined,
            app: _capturedAppName,
          });
        }

      })();
      return; // early return so the sync close below doesn't race
    }
  });

  /* ── Pill: always-dictation trigger (left black half click) ── */
  // Pill renderer error states are invisible in the main/Terminal log — mirror
  // them here so field debugging sees WHY the pill showed an ×, and surface the
  // mic explainer on denials (once per boot, permissionGuard).
  // ONE LINE PER NOTIFICATION. Four destinations and several correct-but-silent
  // fallbacks mean "nothing appeared", "it appeared somewhere I was not
  // looking" and "it is still queued behind the error rung" are otherwise
  // indistinguishable from outside the renderer.
  // ── THE RENDERER'S DOOR TO THE SHADE ──────────────────────────────────────
  // Notifications come from TWO origins. Main's own `notify()` above places its
  // items in the shade directly — that is the five-hop round trip we deleted.
  // But some notifications ORIGINATE in the renderer (the dictionary auto-add's
  // Undo, the indent confirmation, the meeting-blocked notice), and those never
  // touched main at all: `QMNotify.push` routed them locally, so with the strip
  // open they fell to the in-panel rail — which draws ON the strip's content and
  // is exactly what the shade was built to replace.
  //
  // So the renderer gets ONE narrow door, not the old round trip: it asks, main
  // answers whether the shade took it, and a `false` sends it to the rail. The
  // sound veto is stamped here for the same reason `notify()` stamps it — the
  // setting lives in the store, on this side.
  ipcMain.handle('shade:show', (_e, raw) => {
    try {
      const item = pillNotify.normalize(raw);
      if (!item.title) return false;
      if (_notifySoundOff()) item.silent = true;
      const ok = require('./notifyBud').show(item);
      console.log(`[notify] ${item.id} (${item.tier}) → ${ok ? 'shade (renderer)' : 'declined, falling back to rail'}`);
      return ok;
    } catch (e) {
      console.log('[notify] shade:show threw:', e && e.message);
      return false;
    }
  });

  ipcMain.on("pill-notify-trace", (_e, d) => {
    const o = d || {};
    console.log(`[notify] ${o.id || '?'} (${o.tier || '?'}) → ${o.route || '?'}`);
  });

  ipcMain.on("pill-error-state", (_e, message) => {
    console.warn(`[pill] renderer error state: ${message}`);
    // Renderer-reported PERMISSION denial is ground truth — explain() bypasses
    // the main-side status query, which can disagree in terminal-launched dev
    // runs. A missing device (NotFoundError) is NOT a permission problem: the
    // pill says "No microphone found" and the permission explainer stays quiet.
    const denied = /NotAllowedError|SecurityError/.test(String(message)) || String(message) === 'mic-denied';
    if (denied) {
      try { require('../lib/permissionGuard').explain('microphone'); } catch {}
    }
    // …and say so ON THE PILL. The pill's × region is a 2.4s glyph with no
    // words: the user pressed dictation, saw a cross, and was told nothing.
    // FAILURE tier — something they asked for did not happen — so it also
    // leaves the residual tint until they next open the strip.
    // WHAT ACTUALLY HAPPENED, in words. The subtitle used to be the raw reason
    // code — the user was shown "transcription-failed" and "nothing-heard".
    // These are the only three the renderer reports, and each is a different
    // thing to say.
    //
    // SHORT ENOUGH TO STAY ON ONE LINE. `.qn-card` is a 46px capsule and it is
    // measured with title and sub laid INLINE — the pair end to end, not each
    // on its own — against a 430px cap. "Dictation could not start" plus "The
    // transcription service could not read that" is 69 characters, so it blew
    // the cap, dropped into the wrap path, and rendered as two ragged lines
    // with "that" orphaned on the second. Wrapping is the card's degraded
    // state; copy that triggers it is the bug, not the wrap.
    const REASON = {
      'nothing-heard': {
        title: 'Nothing heard',
        sub: 'No speech detected',
      },
      'transcription-failed': {
        title: 'Dictation failed',
        sub: 'Could not transcribe',
      },
    };
    const said = denied
      ? { title: 'Mic access denied', sub: 'Enable it in Settings' }
      : (REASON[String(message || '')] || {
        title: 'Dictation failed',
        // A server-supplied sentence is the one case the card cannot control.
        // 48, not 90: past that it wraps whatever the title is.
        sub: String(message || '').slice(0, 48),
      });
    notify({
      tier: 'failure',
      icon: 'micOff',
      key: 'mic-error',
      title: said.title,
      sub: said.sub,
    });
  });

  ipcMain.on("pill-trigger-dictation", () => {
    if (deps.isAnyPillRecording()) return;
    // Dismiss QuickDot so it doesn't interfere with paste
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.close();
      state.magicDotWindow = null;
    }
    captureLastFocusedApp();
    state.currentPillMode = "dictation";
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      // The start first, the music at once, the field read once the mic is
      // open (lib/micFirst.js): the pill's getUserMedia waits on this thread.
      micFirst.press();
      state.miniStripWindow.webContents.send('pill-start-recording', {
        mode: 'dictation',
        // CLICK-started session: push-to-talk semantics can't apply (there's no
        // held key to release, so the recording would never end and the pill
        // hides its stop button in PTT mode). Force hands-free: visible ✓ stop,
        // click again to finish. The user's PTT preference still governs hotkeys.
        voiceMode: 'hands-free',
        appName: _getFocusedAppName(),
        contextLabel: 'Listening\u2026',
      });
      pauseMedia();
      micFirst.after(() => { _captureFieldContext(); });
    }
  });

  /* ── Pill: always-command trigger (right blue half click) ── */
  ipcMain.on("pill-trigger-command", async () => {
    if (deps.isAnyPillRecording()) return;
    captureLastFocusedApp();
    state.currentPillMode = "command";
    state.lastImportedConversationMeta = null;
    state.lastConversation = [];

    // No more pre-warm here: the singleton window already exists (created at
    // startup — see windowManager.js createPillWindow) instead of being
    // built fresh on demand, so there's nothing left to warm up in the
    // background before pill-start-stream expands it.

    // Start recording immediately — don't wait for selected text, and the
    // field read and the screen once the mic is open (lib/micFirst.js): the
    // pill's getUserMedia waits on this thread. The music stops below, at once.
    micFirst.press();
    micFirst.after(() => { _captureFieldContext(); });
    state.pendingScreenContext = '';
    state.pendingScreenContextPromise = (state.screenContextEnabled === false ? Promise.resolve('') : micFirst.later(() => captureScreenContextFromActiveWindow()).then((v) => v || '')).catch(() => '');
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send('pill-start-recording', {
        mode: 'command',
        // CLICK-started session — same as dictation above: force hands-free so
        // the stop button shows and the recording can actually be finished.
        voiceMode: 'hands-free',
        appName: _getFocusedAppName(),
        screenContext: '',
        contextLabel: 'Listening\u2026',
        conversation: [],
      });
    }
    pauseMedia();

    // If the strip is already open, mirror the listening state there too.
    // isVisible() can't tell collapsed from expanded any more (the window is
    // on-screen in both) — pillViewMode is the source of truth.
    if (state.pillViewMode === 'expanded') {
      state.stripRelayMode = true;
      state.miniStripWindow.webContents.send('strip-cmd-listening');
    }

  });

  /* ── Floating mic button IPC ── */
  ipcMain.on("floating-btn-trigger", async () => {
    if (deps.isAnyPillRecording()) return;
    // Dismiss QuickDot so it doesn't interfere with paste
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.close();
      state.magicDotWindow = null;
    }
    captureLastFocusedApp();
    // The music at once; the field read once the mic is open (lib/micFirst.js):
    // the pill's getUserMedia waits on this thread. Not after the selection
    // read below either: a command waits on that before it even starts.
    micFirst.press();
    pauseMedia();
    micFirst.after(() => { _captureFieldContext(); });

    // Respect the mode the user last configured via their hotkey (command vs dictation).
    // If the user mapped hotkey 2 to dictation, clicking the pill should use dictation.
    const preferredMode = state.currentPillMode === 'dictation' ? 'dictation' : 'command';

    // Pure dictation path — skip text selection check, just record and paste back.
    if (preferredMode === 'dictation') {
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send('pill-start-recording', {
          mode: 'dictation',
          voiceMode: 'hands-free',   // a click is never held: ✓ or × ends it
          appName: _getFocusedAppName(),
          contextLabel: 'Listening\u2026',
        });
      }
      return;
    }

    // Command path — check for selected/highlighted text first.
    const selectedText = await getSelectedText();
    const _voiceMode = 'hands-free';   // a click is never held: ✓ or × ends it

    if (selectedText) {
      state.pendingScreenContext = selectedText;
      state.lastHighlightText = selectedText;   // replay provenance (commandContext: Screen Context off)
      state.pendingScreenContextPromise = null;
      state.lastConversation = [];
      state.lastImportedConversationMeta = null;
      state.currentPillMode = "command";
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send('pill-start-recording', {
          mode: 'command',
          voiceMode: _voiceMode,
          appName: _getFocusedAppName(),
          screenContext: selectedText,
          contextLabel: 'About selection\u2026',
          conversation: [],
        });
      }
      // Send to strip so it shows the "Highlighted Text" chip
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send('strip-screen-context', selectedText);
      }
    } else {
      state.pendingScreenContextPromise = (state.screenContextEnabled === false ? Promise.resolve('') : micFirst.later(() => captureScreenContextFromActiveWindow()).then((v) => v || '')).catch(err => {
        console.error("[QuickMind] Screen context capture failed:", err?.message || err);
        return "";
      });
      state.currentPillMode = "command";
      state.lastImportedConversationMeta = null;
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send('pill-start-recording', {
          mode: 'command',
          voiceMode: _voiceMode,
          appName: _getFocusedAppName(),
          screenContext: '',
          contextLabel: 'Listening\u2026',
          conversation: [],
        });
      }
    }
  });

  // The pill mirrors its LISTENING state here (dictation via startRec, command
  // via the strip-mic relay) — the one signal that covers every recording path,
  // including the strip's dictation button, which never sets floatingPillRecording.
  // collapseStrip reads it to rest a mid-recording close on the listening pill.
  ipcMain.on("floating-pill-listening", (_e, v) => { state.pillListening = !!v; });
  // …and its BUSY: the voice hotkeys stand still while a command answers.
  ipcMain.on("floating-pill-busy", (_e, v) => { state.pillBusy = !!v; });

  ipcMain.on("floating-pill-idle", (_e, takeId) => {
    // The hotkey gesture that started this take lets go of it (lib/voiceGesture.js).
    // By id: an idle landing after the next take began names this one, not that.
    let _shortcuts = null;
    try { _shortcuts = require('../lib/shortcuts'); _shortcuts.voiceTakeEnded(takeId); } catch { /* no gesture to tell */ }
    // …and when a newer take has already started (a solo key that was part of
    // a shortcut, dropped for the take that shortcut began), the music, the
    // recording flag and the strip are that take's: nothing here touches them.
    try { if (_shortcuts && _shortcuts.voiceTakeSuperseded(takeId)) return; } catch { /* treat as current */ }
    // A take that ended before its mic opened (Escape, the ×) drops the work
    // held for it: a music pause that ran after this resume would never end.
    // Not a press younger than 50 ms: that is a NEW take, and this idle is the
    // last one's, landing late.
    micFirst.cancel('the take ended before its mic opened', { minAgeMs: 50 });
    resumeMedia();
    setDictationRecording(false);
    if (state.stripRelayMode) {
      state.stripRelayMode = false;
      // No more showInactive() re-show here: the window is the same one the
      // whole time now (never hidden mid-relay), so there's nothing to
      // re-reveal — only the mirrored listening UI needs clearing.
    }
    // OUTSIDE the stripRelayMode guard, on purpose. pill-start-stream sets
    // stripRelayMode = false one line BEFORE it shows the processing capsule,
    // so by the time the pill goes idle this flag is always false and the one
    // IPC actually named "hide listening" could never fire on the path that
    // shows the capsule. Clearing a capsule that is already hidden is free;
    // failing to clear one that is showing strands the user.
    _clearStripBusyCapsule();
  });

  ipcMain.on("paste-snippet", (_, { expansion }) => {
    if (!expansion) return;
    const savedClipboard = clipboard.readText() || "";
    pasteTextAndRestoreClipboard(expansion, savedClipboard);
  });

  // The pill refused a start (it was transcribing, or a command was answering).
  // triggerFloatingPill marked it recording on the way out; left so, the next
  // hotkey press went out as a stop for a recording that never began.
  // THE MIC IS OPEN (or will not be): what main held back since the press
  // may run now (lib/micFirst.js). Sent by the pill the moment getUserMedia
  // resolves, before its recorder even starts.
  ipcMain.on("pill-mic-live", (_e, ok) => { micFirst.opened(ok !== false); });

  ipcMain.on("floating-pill-start-refused", (_e, takeId) => {
    console.log('[pill] start refused — the pill was busy');
    try { require('../lib/shortcuts').voiceTakeEnded(takeId); } catch { /* no gesture to tell */ }
    micFirst.cancel('the pill refused the start');   // no field read, no music paused for it
    setDictationRecording(false);
    // A start relayed through the open strip put its listening UI up first.
    if (state.stripRelayMode) {
      state.stripRelayMode = false;
      _clearStripBusyCapsule();
    }
  });

  // Pill recording stopped, transcription starting — show processing on strip
  ipcMain.on("floating-pill-processing", () => {
    if (state.stripRelayMode && state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send('strip-show-processing');
    }
  });

  ipcMain.on("floating-pill-cancel", () => {
    resumeMedia();
    setDictationRecording(false);
    // A CANCELLED RUN OWNS NOTHING. deepgram:start snapshotted the origin field
    // on the way in; abandoning the run leaves it live for the full five
    // minutes, and the next command typed into the strip — which snapshots
    // nothing of its own — pastes into the field of a command the user threw
    // away. Same leak as the dictation path above, reached by giving up
    // instead of by finishing.
    state.cmdOriginTarget = null;
    if (state.stripRelayMode) {
      state.stripRelayMode = false;
      // No more showInactive() re-show here — see floating-pill-idle above.
    }
    _clearStripBusyCapsule();   // unguarded — see floating-pill-idle
  });

  // Open the strip from the pill's app-icon click. Before the merge this had
  // to choose between morphing an existing SEPARATE strip window and
  // creating one fresh; now it's the same window in both cases, so it's a
  // direct call to the in-place expand — no more window-identity branching.
  // Busy-pill width: the renderer measures its laid-out content and main grows
  // the collapsed window to fit (clamped in windowManager). 0/falsy resets.
  ipcMain.on("pill-busy-width", (_, w) => {
    // Mirror the measured width into the rung BEFORE main resizes. The busy
    // pill is the one rung whose width is JS-driven per phase label, and
    // surface-state.paintBusyWidth sets that inline width WITHOUT re-reporting
    // the rung — so state.pillRung.w would stay frozen at whatever the first
    // phase measured, and the collapsed pill's glass capsule (shaped from the
    // rung) with it. setPillBusyWidth/resetPillWidth re-shape on their way out.
    // The `notify` rung is the second JS-sized rung (the toast is sized to its
    // own text, exactly as the busy pill is sized to its phase label), so it
    // needs the same mirror or the glass capsule freezes at the first toast's
    // width — see lib/pillNotify.js.
    // NO WIDTH MIRROR HERE ANY MORE — this channel asks for a WINDOW.
    //
    // It used to also write `w` into `state.pillRung.w`, because
    // `paintBusyWidth` changed the box without re-reporting the rung and the
    // glass capsule would otherwise freeze at the first label's width. That
    // made this a SECOND reporter of "how wide is the pill", and the two
    // disagreed by construction: the renderer sends `windowWidthFor(want)`
    // here — the width of the WINDOW, deliberately larger than the pill — so
    // every mirror wrote a capsule wider than the box it was meant to trace.
    //
    // `paintBusyWidth` calls `reportSize()` now, so the rung has exactly one
    // reporter (surface-state) and this handler has exactly one job.
    try {
      if (w) windowManager.setPillBusyWidth(w);
      else windowManager.resetPillWidth();
    } catch {}
  });

  // Which rung the surface is on, mirrored from the renderer. Read by
  // windowManager._surfaceRect() so expand starts from the shape on screen —
  // and by _collapsedGlassShape, because the collapsed pill's acrylic is
  // clipped to the PILL, not the window, so the glass has to follow the ladder
  // (bar 46x7 → hovered 132x46 → dictation/command/processing 150x46 → busy).
  // ── QM_NOTIFY_DEMO=1 — fire one of each tier, so the pill notifier is
  //    TESTABLE without waiting for a real trigger ─────────────────────────
  //
  // Both real producers need conditions you cannot arrange on demand: the
  // dictionary toast fires only when dictionaryCorrection actually detects a
  // correction, and the meeting prompt only when a call app is running WITH the
  // mic in use. So "I tested it and nothing happened" could not distinguish a
  // broken notifier from a trigger that simply never fired — which is exactly
  // the ambiguity that made this hard to check.
  //
  // Spaced out so each one gets the surface to itself and the QUEUE is visible
  // too (a second push while one is up is what the queue exists for — two
  // notifications 200ms apart used to lose the first entirely).
  if (process.env.QM_NOTIFY_DEMO === '1') {
    // The four lines are the artifact's own COPY, so "does this look like the
    // reference" is answerable by putting them side by side rather than by
    // describing them to each other.
    const demo = [
      [1500, { tier: 'ambient', title: 'Memory written', key: 'demo-ambient' }],
      [4000, {
        tier: 'informational',
        title: 'Note \u201CQ3 roadmap\u201D saved', em: '\u201CQ3 roadmap\u201D', key: 'demo-info',
      }],
      [7000, {
        tier: 'actionable',
        title: 'Added \u201Cstormweaver\u201D to your dictionary', em: '\u201Cstormweaver\u201D',
        key: 'demo-action', expiresIn: 15000,
        actions: [{ id: 'undo', label: 'Undo', primary: true }, { id: 'keep', label: 'Keep' }],
      }],
      [11000, {
        tier: 'failure',
        title: 'Sync failed \u2014 retrying in 30s', em: 'retrying in 30s', key: 'demo-fail',
      }],
      // …and two 200ms apart, which is the case the queue exists for.
      [15000, { tier: 'informational', title: 'Queued #1 — you should see BOTH', key: 'demo-q1' }],
      [15200, { tier: 'informational', title: 'Queued #2 — this one used to be lost', key: 'demo-q2' }],
    ];
    for (const [at, item] of demo) {
      setTimeout(() => {
        const id = notify(item, (action) => console.log(`[pill-notify demo] action: ${action}`));
        console.log(`[pill-notify demo] ${item.tier.padEnd(14)} -> ${id ? 'pushed ' + id : 'NOT SHOWN (no pill window)'}`);
      }, at);
    }
    console.log('[pill-notify demo] QM_NOTIFY_DEMO=1 — 6 notifications queued over the next 15s');
  }

  // Live dictation level from the strip's mic analyser → the overlay's notes
  // waveform, which has no analyser of its own. Fire-and-forget, ~30/s.
  ipcMain.on('strip:dictation-level', (_e, lvl) => {
    const w = state.mainWindow;
    if (w && !w.isDestroyed()) {
      try { w.webContents.send('dictation:level', Number(lvl) || 0); } catch {}
    }
  });

  ipcMain.on("pill-rung", (_, r) => {
    // `r.ms` rides along — windowManager eases the mask over it instead of the
    // ladder's own duration, so a rung with a different CSS transition (the
    // toast's 384ms) does not get the ladder's 500ms mask under it.
    if (r && r.rung) state.pillRung = r;
    // Live tracker samples snap the mask to the box's rendered edge (no ease)
    // — see preload's reportRung and surface-state's _trackBoxToGlass.
    try { windowManager.refreshPillGlass(!!(r && r.live)); } catch {}
  });

  // A button on a pill notification was pressed. Main resolves the callback it
  // registered when it pushed the item — the renderer never learns what an
  // action MEANS, only that a labelled button exists.
  ipcMain.on("pill-notify-action", (_, d) => {
    const id = d && d.id;
    const action = d && d.action;
    if (!id) return;
    const entry = _notifyHandlers.get(id);
    _notifyHandlers.delete(id);
    if (!entry) return;
    try { entry(action); } catch (e) { console.warn('[pill-notify] handler failed:', e.message); }
  });

  ipcMain.on("pill-open-strip", () => {
    setImmediate(() => {
      try { windowManager.expandStrip(store, { screenContext: "", mode: "command" }); } catch {}
    });
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("strip-state-changed", { open: true });
    }
  });

  // Close the strip from the pill's app-icon click — collapses back into the
  // pill in place (see pill-open-strip's comment; same window either way).
  // No close ends the chat (lib/stripChat.js); this one does not even tidy
  // (the hotkey and the minimize button drop the attached file, as main does).
  ipcMain.on("pill-close-strip", () => {
    windowManager.collapseStrip(store);
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("strip-state-changed", { open: false });
    }
  });

  // Pill drag → snap to the nearest screen anchor. The renderer detects the
  // gesture (mousedown + a movement threshold on the pill) and hands off here;
  // main runs the cursor-follow loop and the snap (windowManager.startPillDrag).
  ipcMain.on("pill-drag-start", () => {
    // Receipt BEFORE any guard: a drag attempt that goes nowhere must name the
    // stage it died at (renderer never sent it vs main refused it).
    console.log('[pill] drag-start received');
    try { windowManager.startPillDrag(store); } catch (e) { console.warn('[pill] drag failed:', e.message); }
  });
  // The renderer's own mouseup — a second, uiohook-independent release signal.
  ipcMain.on("pill-drag-end", () => {
    try { windowManager.endPillDrag(); } catch {}
  });
  // Legacy free-position drag IPC — superseded by the anchor snap above.
  ipcMain.on("floating-btn-move-by", () => {});
  ipcMain.on("floating-btn-save-pos", () => {});
  ipcMain.on("floating-pill-set-interactive", (_, val) => {
    // Collapsed-pill-hover-driven click-through toggle — see floating-btn.js
    // expandPill/collapsePill. Guard on viewMode: this can fire while
    // EXPANDED too (the pill's own region state machine keeps running during
    // a stripRelayMode recording even though its DOM is hidden — see
    // returnToIdle's setInteractive(false)), and applying it there would
    // make the in-use, fully-interactive strip click-through by mistake. The
    // strip's own click-through (strip:set-ignore-mouse, driven by
    // strip-init.js) owns interactivity while expanded.
    if (state.pillViewMode !== 'collapsed') return;
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.setIgnoreMouseEvents(!val, { forward: !val });
    }
  });

  // Pill finished processing — close pill, open strip with result already loaded
  // (Legacy non-streaming path; streaming uses `pill-start-stream` instead.)
  ipcMain.on("pill-command-result", async (_, { result, transcript, mode, screenContext }) => {
    if (!result || result.status !== "success") return;

    const sc = await resolveScreenContextForWorkspace(
      typeof screenContext === "string" ? screenContext : ""
    );
    const scDisplay = screenContextDisplay(sc);

    // Append this exchange to the conversation thread
    if (transcript) {
      state.lastConversation.push({ role: "user",      content: transcript, ts: Date.now() });
      state.lastConversation.push({ role: "assistant", content: result.result || "", ts: Date.now() });
    }
    console.log("[QuickMind] Conversation thread:", state.lastConversation.length, "messages, screenContext:", state.lastScreenContext.slice(0,50));

    // Open strip and tell it to go straight to DONE with the result
    windowManager.expandStrip(store, { screenContext: scDisplay, mode: mode || "command" });

    const sendResult = () => {
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send("strip-prefilled-result", {
          result: result.result || "",
          intent: result.intent || "general",
          transcript,
          screenContext: scDisplay,
          conversationLength: state.lastConversation.length,
          conversationHistory: state.lastConversation,
        });
      }
    };

    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      // The window loads its HTML exactly once now (at startup — see
      // windowManager.js createPillWindow), not fresh on every command, so
      // 'did-finish-load' only ever fires once for the app's whole life —
      // waiting on it here would wait forever on any call after the first.
      // isLoading() is the same check pill-start-stream uses below.
      if (state.miniStripWindow.webContents.isLoading()) {
        state.miniStripWindow.webContents.once("did-finish-load", () => setTimeout(sendResult, 200));
      } else {
        setTimeout(sendResult, 200);
      }
    }
  });

  // Streaming pipeline: pill hands off immediately after transcription,
  // main streams AI chunks directly to the strip as they arrive.
  ipcMain.on("pill-start-stream", async (_, { screenContext, highlightedText, transcript, mode, conversation }) => {
    resumeMedia();
    // ── THIS TURN'S IDENTITY ──────────────────────────────────────────────
    // Commands fired back to back run two of these handlers at once, and every
    // piece of per-turn state below used to be a single global they shared.
    // The one that stranded the pill: turn B overwrote _deferStripExpand, turn
    // A's terminal path then found it already false, returned early, and never
    // sent `pill-busy-end` — while the RENDERER had gone into S.BUSY on turn
    // B's hand-off like it does on every hand-off. Nothing was left to release
    // it, so the next collapse hit the bar→busy reroute and replayed a dead
    // turn's phase label. That is the "it just always does thinking" pill.
    const myTurn = ++state.pillTurnSeq;
    const _isCurrentTurn = () => state.pillTurnSeq === myTurn;
    console.log(`[pill-start-stream] transcript: ${JSON.stringify(transcript)} mode: ${mode} turn=${myTurn}`);
    // Notify overlay so the home feed logs this dictation in real time
    if (transcript && state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send("dictation-transcript", { text: transcript, mode: mode || "command", app: _capturedAppName });
    }
    // Close pill immediately — strip takes over
    setDictationRecording(false);

    // Strip-relay mode: mirrored listening UI was showing on the strip while
    // this same window recorded. Transition to "processing" so it shows the
    // spinner before AI starts. (No more showInactive() re-show — see
    // floating-pill-idle's comment; the window was never hidden mid-relay.)
    if (state.stripRelayMode) {
      state.stripRelayMode = false;
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send('strip-show-processing');
      }
    }

    // Pill-supplied prior conversation.
    // If the pill sends nothing (empty / undefined), continue the last known thread
    // so that successive shortcut presses build one conversation, not many.
    const _rawPillConversation = Array.isArray(conversation) && conversation.length > 0
      ? conversation.map(m => ({ role: m.role, content: m.content }))
      : state.lastConversation.slice();
    // Drop the carried-forward thread if the user has moved to a clearly
    // different app since the last command — see focusTracker.shouldContinueConversation.
    const pillConversation = shouldContinueConversation(getFocusedAppName())
      ? _rawPillConversation
      : [];
    // A FRESH START IS A NEW CHAT, AND THE STRIP SHOWS ONE (lib/stripChat.js).
    // This command carries no prior turns: another app, highlighted text (the
    // hotkey dropped the thread for it), or the pill's command button. With a
    // chat open, that chat is saved and the session starts over, or the server
    // reloads it by id as "CURRENT SESSION" and the strip, which keeps its chat
    // through a close now, draws this answer under it. HERE, before the
    // message is queued or the strip opens: the strip clears, then draws the
    // question. Only for words: a silent take asks nothing, so it ends no chat.
    if (transcript && pillConversation.length === 0) {
      try { state.startNewStripChat?.('spoken command starts fresh'); } catch (e) { console.warn('[strip] new chat failed:', e.message); }
    }

    // Queue user message BEFORE showing strip — expandStrip delivers it
    if (transcript) {
      console.log(`[pill-start-stream] queuing strip-user-message: "${transcript.slice(0, 50)}"`);
      state._pendingStripUserMessage = transcript;
    } else {
      // No transcript means no bubble to queue, and the bubble was the only
      // thing that ever took the capsule back down — so the spinner we just
      // put up would have run forever. Clear it now: there is nothing to wait
      // for on a silent recording.
      _clearStripBusyCapsule();
    }

    // DON'T expand yet. The pill narrates the work (context → memory → thinking
    // → model handoff) and the strip only opens once there is an actual answer
    // to stream — see the `chunk`/`done` handling in startStreaming, which
    // performs the deferred expand. Previously the strip flew open the instant
    // transcription finished and then sat there showing a spinner.
    //   Deferral is OFF when the pill can't narrate: the user hides the pill
    // (floatingBtnEnabled) or the strip is already open (follow-up in a live
    // thread) — in both cases the old expand-now behaviour is still right.
    const _pillCanNarrate = !state.pillHiddenWhenIdle
      && state.miniStripWindow && !state.miniStripWindow.isDestroyed()
      && state.miniStripWindow.isVisible()
      && state.pillViewMode !== 'expanded';
    state._deferStripExpand = !!_pillCanNarrate;
    // THE PILL IS BUSY EITHER WAY. floating-btn.js flips the renderer into
    // S.BUSY the moment it posts the transcript — it does not know, and cannot
    // know, whether main decided to narrate there. So this turn takes the debt
    // regardless, and one of its terminal paths pays it back with
    // `pill-busy-end`. Tying the release to _deferStripExpand (as it was) meant
    // a turn that opened the strip immediately never sent one, and the pill sat
    // in S.BUSY until some unrelated later command happened to release it.
    state._pillBusyTurn = myTurn;
    if (!_pillCanNarrate) {
      windowManager.expandStrip(store, { screenContext: "", mode: mode || "command" });
    } else {
      console.log('[pill-busy] narrating in the pill — strip expand deferred to first answer chunk');
      // Seed with what the user just SAID (not a phase) so the first thing they
      // see is their own words echoed back — confirmation the command landed —
      // before the server's phases start replacing the label a beat later.
      // Truncated to keep the pill inside the window; CSS ellipsis handles the
      // rest. Falls back to a phase label for typed/empty-transcript paths.
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        const _echo = (transcript || '').trim().replace(/\s+/g, ' ');
        state.miniStripWindow.webContents.send('pill-status', {
          phase: 'thinking',
          label: _echo ? (_echo.length > 44 ? _echo.slice(0, 44) + '…' : _echo) : 'Gathering your context…',
        });
      }
    }

    // If there's highlighted text, send it to the strip for the chip display.
    const hlText = highlightedText || state.pendingScreenContext || '';
    // Remember what the user explicitly HIGHLIGHTED: the strip resends it as the
    // next turn's context, and with Screen Context off the resolver keeps that
    // replay (it is the user's own selection) while dropping replayed captures.
    if (hlText && typeof hlText === 'string') state.lastHighlightText = hlText;
    if (hlText && state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send('strip-screen-context', hlText);
    }

    // Resolve screen context, and race the conversation matcher against a short timeout.
    // The matcher makes an AI call that can block stream start — we cap it at 400 ms so
    // that the streaming response always begins promptly. If the matcher loses the race it
    // simply returns null and the command is treated as a fresh context.
    const MATCHER_TIMEOUT_MS = 400;
    const matcherRace = transcript
      ? Promise.race([
          conversationMatcher.findMatch(transcript),
          new Promise(resolve => setTimeout(() => resolve(null), MATCHER_TIMEOUT_MS)),
        ])
      : Promise.resolve(null);

    // Capture file context before any await so it's consistent for this command
    const fileCtxForStream = state.pendingFileContext;
    state.pendingFileContext = null; // consume — cleared after this command
    // NOTE: the renderer's file chip is cleared via sendToStrip below, once that
    // helper is defined (it's a const declared later in this handler).

    // Start text extraction NOW (in parallel with matcher + screen context)
    // instead of waiting until startStreaming. Saves 500-1500ms.
    // Uses probe results to skip text extraction for apps known to need screenshots.
    let _preExtractedText = null;
    let _preExtractMode = 'unknown'; // 'text', 'screenshot', or 'unknown'
    // Pinned non-browser windows whose text could NOT be read (Figma, a canvas
    // app): they need a screenshot whatever the total text length — the
    // "only title + URL were read" note for an unreadable tab is long enough on
    // its own to fail the <200-char test below and suppress it.
    let _preExtractUnreadApps = false;
    // Windows: a pinned tab on screen that no rung could read comes back from
    // the ladder as a picture of its window; captureWindows below leaves
    // browser tabs out, so this is the only picture of it.
    let _preExtractPicture = null;
    const _textExtractPromise = (async () => {
      if (fileCtxForStream || !state.selectedAppSpecs?.length) return null;

      // Check probe results — if ALL selected apps are screenshot-only, skip extraction
      const getMode = state.getAppExtractMode || (() => null);
      const modes = state.selectedAppSpecs.map(a => getMode(a.hwnd || a.appName));
      const allScreenshot = modes.every(m => m === 'screenshot');
      if (allScreenshot) {
        console.log('[QM pill] probe says all apps need screenshot — skipping text extraction');
        _preExtractMode = 'screenshot';
        return null;
      }

      // Only extract from apps probed as 'text' (or unprobed — try them). The
      // probe key is platform-agnostic (hwnd on Windows, appName on macOS); the
      // façade handles the per-platform spec shaping + backend dispatch.
      try {
        const candidates = state.selectedAppSpecs
          .filter(a => getMode(a.hwnd || a.appName) !== 'screenshot');
        // WINDOWS: the typed path's tab ladder (commandContext.readExplicitAppsWin),
        // text only — this path takes its own window screenshots below.
        // extractText hands each pinned tab's title to the UIAutomation helper,
        // which reaches a background tab by SWITCHING to it: every spoken command
        // with a pinned tab flipped the user's browser, while the typed path never
        // moves anything. macOS reads tabs by title without switching, so it keeps
        // extractText.
        const _r = process.platform === 'win32'
          ? await require('../lib/commandContext').readExplicitAppsWin(candidates, { screenshots: false })
          : await extractText(candidates);
        const pageText = _r && _r.text;
        if (_r && _r.mixedVisualCapture) _preExtractPicture = _r.mixedVisualCapture;
        const _unread = process.platform === 'win32'
          ? (_r && _r.failedNonBrowser) || []
          : ((_r && _r.failedSpecs) || []).filter(s => !s.isBrowserTab && !(s.tabTitle && s.tabTitle !== s.appName));
        if (_unread.length > 0) _preExtractUnreadApps = true;
        if (pageText) { _preExtractMode = 'text'; return pageText; }
      } catch (err) {
        console.error('[QM pill] Pre-extract failed:', err?.message);
      }
      return null;
    })();

    const [sc, autoMatch] = await Promise.all([
      resolveScreenContextForWorkspace(screenContext || highlightedText || ""),
      matcherRace,
    ]);
    console.log("[QM Match] transcript:", JSON.stringify(transcript));
    console.log("[QM Match] autoMatch:", autoMatch ? `"${autoMatch.title}"` : null);

    const scDisplay = screenContextDisplay(sc);
    const currentMatchId = state.lastImportedConversationMeta?.id;

    // Context resolution:
    //  A) Matcher found a DIFFERENT conversation → switch context (new topic)
    //  B) Matcher found the SAME conversation → keep accumulated thread (follow-up)
    //  C) No match, pill has prior conversation → standard follow-up
    //  D) No match, no prior → fresh command using screen/selection context
    let effectivePrior = pillConversation;
    let matchedConv = null;
    let effectiveTranscript = transcript;

    // If the user highlighted/selected text before speaking, prepend it so the AI
    // focuses on that specific text rather than treating it as generic screen context.
    const userHighlight = highlightedText || state.pendingHighlightedText || '';
    if (userHighlight && userHighlight.length < 2000) {
      effectiveTranscript = `[User's highlighted/selected text: "${userHighlight}"]\n\n${transcript}`;
    }
    // Clear the flag after use
    state.pendingHighlightedText = null;

    if (autoMatch && autoMatch.id !== currentMatchId) {
      // Case A: different imported conversation — switch context entirely
      matchedConv = autoMatch;
      effectivePrior = (autoMatch.messages || []).map(m => ({ role: m.role, content: m.content }));
      state.lastImportedConversationMeta = { id: autoMatch.id, title: autoMatch.title, source: autoMatch.source };

      const explicitCtx = highlightedText || (typeof sc === "string" ? sc : "");
      if (explicitCtx) {
        effectiveTranscript = `[Current context: "${explicitCtx.slice(0, 800)}"]\n\n${transcript}`;
      }
    } else if (autoMatch && autoMatch.id === currentMatchId) {
      // Case B: same conversation — keep accumulated Q&As from pillConversation
      matchedConv = autoMatch;
      // effectivePrior stays as pillConversation
    }

    const sendToStrip = (channel, data) => {
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send(channel, data);
      }
    };

    /**
     * The deferred expand: open the strip because there is now something worth
     * showing (first content chunk, a file/action card, a finished answer, or
     * an error). Idempotent — every terminal path calls it, and only the first
     * call does anything. Tells the pill to stop narrating in the same beat so
     * the busy capsule doesn't linger behind the opening strip.
     */
    const _endPillBusy = () => {
      // TWO SEPARATE QUESTIONS, and conflating them is what stranded the pill.
      //   1. Does the pill need releasing? Only this turn's own busy claim
      //      counts — a newer turn has since put the pill back into S.BUSY for
      //      itself, and releasing THAT would drop a live narration.
      //   2. Was an expand deferred? That is _deferStripExpand, and it governs
      //      the return value (callers read it as "there is still an expand to
      //      perform"), nothing else.
      // The release now happens on every terminal path of every turn, deferred
      // or not, which is the guarantee the renderer has always assumed.
      if (state._pillBusyTurn === myTurn) {
        state._pillBusyTurn = 0;
        sendToStrip('pill-busy-end');   // pill drops back to its resting capsule
        // Restore the resting window width BEFORE any expand — the morph tween
        // starts from _pillCapsuleRect, which is computed from PILL_W.
        try { windowManager.resetPillWidth(); } catch {}
      }
      if (!_isCurrentTurn() || !state._deferStripExpand) return false;
      state._deferStripExpand = false;
      return true;
    };
    const _revealStripForAnswer = (why) => {
      // BEFORE the _endPillBusy bail. That guard is about whether the EXPAND
      // was deferred; the capsule has to come down either way, and every
      // terminal path (first chunk, done, error, stream ended, file, action,
      // images) routes through here.
      _clearStripBusyCapsule();
      if (!_endPillBusy()) return;
      if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;
      console.log(`[pill-busy] answer ready (${why}) — expanding strip`);
      if (state.miniStripWindow.isMinimized()) state.miniStripWindow.restore();
      if (state.pillViewMode !== 'expanded') {
        try { windowManager.expandStrip(store, { mode: mode || 'command' }); } catch {}
      }
    };

    // Command-mode (voice/hotkey) sends the attached image without going through
    // the strip renderer's own runCommand, so the renderer never clears its file
    // chip — tell it to now that the attachment has been consumed above.
    if (fileCtxForStream) sendToStrip("strip-clear-file");

    // ── CANCELLATION, PER TURN ────────────────────────────────────────────
    // Declared out here because `finally` needs them too.
    //   _cancelled  monotonic. The stop button records WHICH turn it was aimed
    //               at (aiStreamAbortedTurn), so a newer command is
    //               un-cancelled by being newer. The old code reset a shared
    //               boolean at the top of every stream, which meant firing a
    //               second command silently un-cancelled the first — the
    //               answer the user had just stopped resumed rendering and
    //               kept typing into their app.
    //   _myReq      this turn's HTTP request. It used to be one global that
    //               the next command overwrote, so a stop reached only the
    //               newest stream while the older socket stayed open.
    const _cancelled = () => state.activeAiStreamAborted && state.aiStreamAbortedTurn >= myTurn;
    let _myReq = null;
    const _dropMyReq = () => {
      if (!_myReq) return;
      if (state.activeAiStreamReq === _myReq) state.activeAiStreamReq = null;
      try { _myReq.destroy(); } catch {}
      _myReq = null;
    };

    const startStreaming = async () => {
      console.log("[startStreaming] called, miniStripWindow exists:", !!(state.miniStripWindow && !state.miniStripWindow.isDestroyed()));
      try {
        let fullResult = "";
        // This reply's web sources. They arrive BEFORE done, while the reply is
        // not in the conversation yet, so they wait here and are saved with it.
        let _turnSources = null;
        let _turnSaved = false;
        let intent = "general";
        let shouldPaste = false;
        // An Assistant action came on this stream: the reply never pastes, even
        // when the action came on its own (the server's retry).
        let _assistantActed = false;

        state.lastConversation = effectivePrior.slice();
        // Add user turn to the live thread now (for UI/history), but keep
        // effectivePrior clean so the AI doesn't see the new turn twice.
        // Include filename in saved history so the record shows what file was used.
        const userHistoryContent = fileCtxForStream
          ? `[File: ${fileCtxForStream.name}] ${transcript || ""}`.trim()
          : transcript;
        if (userHistoryContent) state.lastConversation.push({ role: "user", content: userHistoryContent, ts: Date.now() });

        // User message was already sent to the strip at pill-start-stream time
        // (before async context resolution). No need to send again here.

        const isFollowUp = effectivePrior.length > 0;
        // When using an imported conversation as context, don't also attach the
        // screen capture as the first-message context — it would be injected into
        // the first imported message, which is misleading. The selected text (if any)
        // is already injected into effectiveTranscript above.
        const contextForAI = matchedConv ? "" : sc;

        // Build the final context and payload — file attachment overrides screenshot
        let aiScreenContext = isFollowUp ? contextForAI : sc;
        // Whole text first: every command sends the screen text whole, up to one
        // budget, and says so past it (lib/contextBudget.js, ADR 0032).
        {
          const _read = aiScreenContext;
          aiScreenContext = require('../lib/contextBudget').trimScreenContext(aiScreenContext);
          if (aiScreenContext !== _read) console.log(`[QM pill] Screen context cut to the budget (${_read.length} chars read)`);
        }
        // Skip the auto bare-hotkey capture (text + screenshot) for voice queries that
        // don't reference the screen — same policy as the typed path: sending a
        // screenshot the answer doesn't need just adds upload + vision latency.
        //
        // Only a genuine "look at my screen" signal keeps the implicit capture:
        // selected app windows, highlighted text, or a URL in the command. An
        // attached file is a SUBJECT, not a screen reference — it carries its own
        // text, so it must NOT drag a wallpaper screenshot into a question that's
        // about the file (the keyword check below still keeps the screen for a real
        // cross-reference). Chip extraction is unaffected.
        // SCREEN CONTEXT OFF MEANS OFF (the shared switch, ipc/contextPicker.js).
        // The hotkey pre-warm captured the screen before anyone checked; a
        // capture OBJECT is that screen and is dropped here. A string is the
        // user's highlighted/selected text — an explicit selection, kept.
        if (state.screenContextEnabled === false && aiScreenContext && typeof aiScreenContext !== 'string') {
          console.log('[QM pill] Screen Context is off — screen capture discarded');
          aiScreenContext = '';
        }
        // (A URL in the command is NOT a screen signal here: the page is fetched
        // and folded in below, like the typed path — the screen stays only if
        // the command also points at it.)
        const _voiceHasExplicit = (state.selectedAppSpecs?.length > 0)
          || (typeof highlightedText === 'string' && highlightedText.trim().length > 0);
        // Follow-up-aware: bare pronouns ("expand on that") count as screen
        // references only on the FIRST turn — in a follow-up they refer to the
        // previous answer, and the first turn's screen text is already in the
        // history the model sees. See lib/screenRef.js.
        //
        // EXCEPT when the screen changed since the last turn, or the Screen
        // Context chip is on — the SAME rule the typed path uses
        // (screenRef.followUpForGate). This path kept the bare `isFollowUp`
        // after the typed path was fixed, so a spoken "what is this one?" after
        // switching tabs dropped the new screen and answered about the old page.
        const _screenRef = require('../lib/screenRef');
        const _vFgSig = _screenRef.fgSignature(_screenRef.currentFgApp(state.recentApps, state.currentFocusedExe));
        // Voice streams into the STRIP's thread, so it shares the strip's
        // last-turn memory — never the overlay's (commandContext `surface`).
        const _vPrevSig = (state.lastContextFgSigBy && state.lastContextFgSigBy.strip) || null;
        const _vScreenChanged = !!(_vFgSig && _vPrevSig && _vFgSig !== _vPrevSig);
        const _vFollowUpForGate = _screenRef.followUpForGate({
          isFollowUp, screenChanged: _vScreenChanged, screenCtxOn: state.screenContextChipOn === true,
        });
        if (_vFgSig) state.lastContextFgSigBy = { ...(state.lastContextFgSigBy || {}), strip: _vFgSig };
        // …unless it names something the screen shows (the typed path's rule).
        const _vScreenText = typeof aiScreenContext === 'string' ? aiScreenContext
          : (aiScreenContext && typeof aiScreenContext.text === 'string' ? aiScreenContext.text : '');
        if (!_voiceHasExplicit && !_screenRef.commandReferencesScreen(effectiveTranscript, { isFollowUp: _vFollowUpForGate })
            && !_screenRef.namesScreenContent(effectiveTranscript, _vScreenText)) {
          if (aiScreenContext) console.log(`[QM pill] Screen context skipped — ${isFollowUp ? 'follow-up' : 'voice query'} does not reference the screen`);
          aiScreenContext = ''; // drops both the text context and the screenshot fallback
        }
        // Screen Context OFF and the question is about the screen: say so, as the
        // typed path does. Sending nothing is the hallucination case — "what is
        // this?" with no screen and no notice gets an invented answer.
        if (state.screenContextEnabled === false && !_voiceHasExplicit && !aiScreenContext && !fileCtxForStream
            && _screenRef.commandReferencesScreen(effectiveTranscript, { isFollowUp: _vFollowUpForGate })) {
          aiScreenContext = require('../lib/contextRules').SCREEN_CONTEXT_OFF_MARKER;
        }
        // The macOS hotkey capture can carry both a screenshot and clean frontmost-app
        // text. Text-preferred (matches every other path): good text → text only;
        // no text → image only. Avoids oversized text+image payloads / vision latency.
        const _hotkeyText = (aiScreenContext && typeof aiScreenContext !== 'string'
          && typeof aiScreenContext.text === 'string' && aiScreenContext.text.trim())
          ? aiScreenContext.text.trim() : undefined;
        const aiPayload = {
          command:             effectiveTranscript,
          screenContext:       typeof aiScreenContext === 'string' ? aiScreenContext : _hotkeyText,
          // Lets the server deterministically match app-scoped rules (e.g. a
          // "when I'm on Slack..." rule) instead of leaving it to the model.
          appName:             getFocusedAppName(),
          // Per-situation tone for text written AS THE USER; fenced
          // server-side to composed output — see formatStyleContext.
          styleSettings:       store.get('styleSettings') || undefined,
          styleContext:        _focusedStyleContext(),
          conversationHistory: isFollowUp ? effectivePrior : [],
          conversationId:      state.lastActiveConversationId || null,
          preferredModel:      store.get('preferredModel', store.get('stripSettings', {}).preferredModel || 'auto'),
          // QuickMind Assistant on this computer (ADR 0025): nothing while off.
          ...require('./assistant').requestFields(),
        };
        // The hotkey screenshot. A capture only carries one next to text when it
        // judged that text thin or shallow (a canvas page whose body could not be
        // read; < 200 chars) — so it goes WITH the text, as in the typed path.
        // Good text arrives without an image. (The chip-selection block below
        // manages its own captures regardless.)
        if (aiScreenContext && typeof aiScreenContext !== 'string' && aiScreenContext.imageBuffer) {
          aiPayload.screenCapture = {
            data: aiScreenContext.imageBuffer.toString('base64'),
            mimeType: aiScreenContext.mimeType,
          };
        }
        if (fileCtxForStream && fileCtxForStream.type === "image") {
          // An attached image is ADDITIVE: it rides the attachImages channel (so the
          // server shows it to the model AND embeds it into a generated file) and it
          // must NOT suppress the selected app/tab context. "Recreate THIS document
          // and add my image" needs the image AND the document text together — the
          // selected-apps block below still runs (see the _docAttach guard there).
          const allImages = fileCtxForStream._allImages || [fileCtxForStream];
          aiPayload.attachImages = allImages.map(img => ({ data: img.base64, mimeType: img.mimeType }));
          // Image-only (nothing selected) → drop any stale current-screen context so a
          // wallpaper/screenshot isn't mistaken for the subject.
          // The bare hotkey screenshot goes too — same rule as the typed path
          // (contextRules.screenImagesToSend): next to an attached image it
          // reads as a second subject.
          if (!state.selectedAppSpecs?.length) { aiPayload.screenContext = undefined; delete aiPayload.screenCapture; }
        } else if (fileCtxForStream) {
          // Send as separate field so the server can RAG large documents.
          aiPayload.fileText = fileCtxForStream.content;
          aiPayload.fileName = fileCtxForStream.name;
        } else if (state.lastAttachedImages && (Date.now() - state.lastAttachedImages.ts) < 30000) {
          // The renderer's clear-race can wipe a just-pasted image before this handler
          // runs; the main process latched the bytes at paste time — recover them so a
          // voice command like "put this image in the doc" still gets the image.
          aiPayload.attachImages = state.lastAttachedImages.images;
          console.log(`[QM pill] recovered ${state.lastAttachedImages.images.length} pasted image(s) from main-side latch`);
        }
        // This command consumes the paste — drop the latch so a later unrelated
        // command doesn't re-attach the same image.
        state.lastAttachedImages = null;

        // Multi-modal context: always capture BOTH text AND screenshot for commands.
        // Text gives exact content (numbers, names, code). Screenshot gives visual layout
        // (charts, UI state, what's highlighted). The AI gets the richest possible context.
        console.log('[QM pill] selectedAppSpecs:', state.selectedAppSpecs?.length ?? 0, 'specs:', state.selectedAppSpecs?.map(a => a.displayName).join(', ') || 'none');
        // A DOCUMENT attachment (RAG'd via fileText) replaces the screen context; an
        // IMAGE attachment does NOT — it's additive, so the selected app/tab context
        // must still be gathered (that's what made "recreate this doc + my image" fail).
        const _docAttach = fileCtxForStream && fileCtxForStream.type !== 'image';
        if (!_docAttach && state.selectedAppSpecs?.length > 0) {
          // The user wants their CURRENT screen included alongside the selected
          // apps. Stash the current-screen capture before we rebuild context for
          // the selected apps, then fold it back in at the end of this block.
          const _curScreenImg = (aiScreenContext && typeof aiScreenContext !== 'string' && aiScreenContext.imageBuffer)
            ? { data: aiScreenContext.imageBuffer.toString('base64'), mimeType: aiScreenContext.mimeType }
            : (aiPayload.screenCapture || null);
          const _curScreenText = (aiScreenContext && typeof aiScreenContext !== 'string'
            && typeof aiScreenContext.text === 'string' && aiScreenContext.text.trim()) ? aiScreenContext.text.trim()
            : (typeof aiScreenContext === 'string' && aiScreenContext.trim() ? aiScreenContext.trim() : null);

          aiPayload.screenContext = undefined;
          delete aiPayload.screenCapture;

          const preText = await _textExtractPromise;
          if (preText) {
            console.log(`[QM pill] text extracted (pre-fetch): ${preText.length} chars`);
            aiPayload.screenContext = preText;
          }

          // Capture screenshot for non-browser apps only — capturing a browser tab
          // means switching to it, which physically hijacks the browser (the façade
          // excludes browser tabs for this reason).
          // Skip screenshot when text context exists — text is sufficient and adding
          // a large base64 screenshot causes OpenRouter 400 payload-too-large errors.
          // Only use screenshots when text extraction returned nothing.
          // EXCEPTION — code editors (VS Code/Cursor/…): their accessibility text
          // is mostly CHROME (file tree, tab names, a slice of visible lines), so a
          // couple of thousand chars was suppressing the screenshot while the model
          // still couldn't see the code. For editors, always attach the screenshot
          // too — text + image together answer "what's this code" far better.
          const _isCodeEditor = (state.selectedAppSpecs || []).some(a =>
            /visual studio code|vs ?code|cursor|windsurf|zed\b|sublime text|jetbrains|intellij|pycharm|webstorm/i
              .test(`${a.displayName || ''} ${a.name || ''} ${a.appName || ''}`));
          const textLen = typeof aiPayload.screenContext === 'string' ? aiPayload.screenContext.length : 0;
          if (textLen < 200 || _isCodeEditor || _preExtractUnreadApps) {
            // Façade shapes specs per-platform (excludes browser tabs to avoid a
            // tab-switch hijack) and dispatches to the right backend.
            try {
              const multiCapture = await captureWindows(state.selectedAppSpecs);
              if (multiCapture) {
                aiPayload.screenCapture = {
                  data: multiCapture.imageBuffer.toString('base64'),
                  mimeType: multiCapture.mimeType,
                };
                console.log(`[QM pill] screenshot captured (${preText ? 'multi-modal: text+image' : 'image only'})`);
              }
            } catch (err) {
              console.error('[QM pill] Screenshot capture failed:', err?.message);
            }
          } else {
            console.log(`[QM pill] Skipping screenshot — text context already large (${textLen} chars)`);
          }

          // A pinned tab on screen that could not be read, as a picture of its
          // window (commandContext.readExplicitAppsWin) — whatever the text gate
          // said, since its note tells the model the picture is attached.
          if (_preExtractPicture && _preExtractPicture.imageBuffer) {
            const imgs = aiPayload.screenCaptures
              ? [...aiPayload.screenCaptures]
              : (aiPayload.screenCapture ? [aiPayload.screenCapture] : []);
            imgs.push({ data: _preExtractPicture.imageBuffer.toString('base64'), mimeType: _preExtractPicture.mimeType });
            if (imgs.length === 1) { aiPayload.screenCapture = imgs[0]; delete aiPayload.screenCaptures; }
            else { aiPayload.screenCaptures = imgs; delete aiPayload.screenCapture; }
          }

          // Whole-display selections are always captured (one image each),
          // regardless of the text gate — fold them into the image payload.
          try {
            if (state.selectedAppSpecs.some(a => a.isDisplay)) {
              const dcaps = await captureDisplays(state.selectedAppSpecs);
              if (dcaps.length) {
                const imgs = aiPayload.screenCaptures
                  ? [...aiPayload.screenCaptures]
                  : (aiPayload.screenCapture ? [aiPayload.screenCapture] : []);
                for (const dc of dcaps) imgs.push({ data: dc.imageBuffer.toString('base64'), mimeType: dc.mimeType });
                if (imgs.length === 1) { aiPayload.screenCapture = imgs[0]; delete aiPayload.screenCaptures; }
                else { aiPayload.screenCaptures = imgs; delete aiPayload.screenCapture; }
              }
            }
          } catch (e) { console.error('[QM pill] display capture failed:', e?.message); }

          // Always include chip names as text grounding so the AI knows what was selected,
          // even when text extraction failed. Prepend to any existing screen context.
          const chipLines = state.selectedAppSpecs.map(a => {
            const label = a.displayName || a.tabTitle || a.appName;
            return a.tabTitle && a.tabTitle !== a.appName
              ? `• Browser tab: "${label}" (${a.appName})`
              : `• App: ${a.appName}${label !== a.appName ? ` (${label})` : ''}`;
          }).join('\n');
          const chipHeader = `Selected apps/tabs:\n${chipLines}`;
          if (aiPayload.screenContext && typeof aiPayload.screenContext === 'string') {
            aiPayload.screenContext = chipHeader + '\n\n' + aiPayload.screenContext;
          } else {
            aiPayload.screenContext = chipHeader;
          }
          // If we couldn't read content AND couldn't screenshot, and a macOS
          // permission is missing, surface actionable guidance.
          if (process.platform === 'darwin' && !aiPayload.screenCapture && (typeof aiPayload.screenContext !== 'string' || aiPayload.screenContext.length < 200)) {
            try {
              const hint = require('../lib/macCapture').macPermissionHint();
              if (hint) aiPayload.screenContext = `${aiPayload.screenContext}\n\n${hint}`;
            } catch {}
          }

          // Fold the current screen back in: prepend its text, and attach its
          // screenshot ALONGSIDE the selected-apps screenshot (two images).
          // BUT skip it when the current screen IS the selected app — the fresh
          // extraction above already contains this exact text. Duplicating it
          // doubled the payload (13k → 27k chars), which doubled input tokens
          // AND tripped the >20k big-context routing rule, sending a 25-char
          // "send a reply" command to Gemini Pro (6s to first token).
          if (_curScreenText) {
            // Duplicate detection must survive formatting differences between
            // the two capture paths (headers, timestamps, whitespace): compare
            // a normalized probe taken from the MIDDLE of the current-screen
            // text — the first lines differ even when the content is the same
            // window, which is why a prefix check failed in the field (5.8k
            // extraction still shipped as an 11.7k doubled payload).
            const _alreadyIncluded = require('../lib/contextRules').alreadyIncludes(aiPayload.screenContext, _curScreenText);
            if (_alreadyIncluded) {
              console.log('[QM pill] current-screen text duplicates selected-app extraction — folding skipped');
            } else {
              aiPayload.screenContext = `[The user's current screen]\n${_curScreenText}`
                + (aiPayload.screenContext ? `\n\n${aiPayload.screenContext}` : '');
            }
          }
          if (_curScreenImg) {
            if (aiPayload.screenCapture) {
              aiPayload.screenCaptures = [_curScreenImg, aiPayload.screenCapture];
              delete aiPayload.screenCapture;
            } else {
              aiPayload.screenCapture = _curScreenImg;
            }
          }
        }

        // URLs spoken in the command: fetch the pages and fold them in, the same
        // helpers as the typed path (commandContext.fetchCommandUrls /
        // mergeCommandUrlContext). Voice never fetched them — "summarize
        // https://…" sent whatever was on screen instead.
        try {
          const _cc = require('../lib/commandContext');
          const _urlText = await _cc.fetchCommandUrls(transcript);
          if (_urlText) {
            const _pinned = state.selectedAppSpecs?.length > 0;
            const _m = _cc.mergeCommandUrlContext({
              command: transcript,
              sc: typeof aiPayload.screenContext === 'string' ? aiPayload.screenContext : null,
              urlText: _urlText, pinned: _pinned,
            });
            aiPayload.screenContext = _m.sc;
            if (_m.dropBareImage && !_pinned) { delete aiPayload.screenCapture; delete aiPayload.screenCaptures; }
          }
        } catch (e) { console.log('[QM pill] URL fetch failed:', e?.message); }

        const _ctxLen = typeof aiPayload.screenContext === 'string' ? aiPayload.screenContext.length : (aiPayload.screenContext ? 'object' : 0);
        const _hasCapture = !!aiPayload.screenCapture;
        console.log(`[startStreaming] payload: cmd=${(effectiveTranscript||'').length} ctx=${_ctxLen} capture=${_hasCapture} history=${(aiPayload.conversationHistory||[]).length}`);
        console.log("[startStreaming] calling streamAICommand, command:", JSON.stringify(effectiveTranscript?.slice(0, 60)));
        require('./assistant').logRequest(aiPayload);
        const _streamT0 = Date.now();
        // The server's keep-alive, to the strip's stall timer while this turn is
        // the live one (a voice answer shows in the strip like a typed one).
        const stream = streamAICommand(aiPayload, undefined, {
          onAlive: () => { if (!_cancelled() && _isCurrentTurn()) sendToStrip('strip-stream-alive', {}); },
        });
        let _firstEventLogged = false;
        // Register this stream so the strip's stop button can cancel it (voice answers
        // stream through here, not through ipc/strip.js). Shared via appState.
        //
        // NO `activeAiStreamAborted = false` HERE ANY MORE — see _cancelled
        // above the try, which made cancellation monotonic instead.

        for await (const event of stream) {
          // First event carries the HTTP request — store it for cancellation.
          if (event.type === 'stream_req') {
            _myReq = event.req;
            if (_isCurrentTurn()) state.activeAiStreamReq = event.req;
            if (_cancelled()) _dropMyReq();
            continue;
          }
          // A newer command has taken over. Its answer owns the strip thread —
          // keep streaming into the same bubble and the two replies interleave
          // character by character, which is the garbled output behind "it
          // freaks out". Stop this one exactly like a user cancel.
          if (!_isCurrentTurn()) {
            console.log(`[startStreaming] turn ${myTurn} superseded by ${state.pillTurnSeq} — dropping the rest of this answer`);
            _dropMyReq();
            break;
          }
          // User hit stop → tear down the live connection and stop rendering.
          if (_cancelled()) {
            _dropMyReq();
            break;
          }
          if (!_firstEventLogged) {
            console.log(`[TIMING] first SSE event (${event.type}): ${Date.now() - _streamT0}ms after streamAICommand call`);
            _firstEventLogged = true;
          }
          // NOT for `chunk` — that is the streaming-token event, hundreds per
          // answer. Packaged builds tee stdout into quickmind.log, which is
          // truncated at 500KB, so logging every token flushes real crash
          // diagnostics out of the file on a single long reply.
          if (event.type !== 'chunk') {
            console.log("[startStreaming] event:", event.type, event.type === 'error' ? (event.error || event.message) : '');
          }
          if (event.type === "error") {
            // A LOGICAL error from the server (plan cap in routes/ai.js, command
            // failure): sent as `{ type:'error', error, code }` and the stream
            // ends with NO `done`. This loop had no branch for it, so a refused
            // voice command ended "normally" — the pill kept narrating and the
            // strip opened on a thinking row that never resolved. Throw it into
            // the catch below, carrying the code for the plan-limit card.
            const e = new Error(event.error || event.message || "Something went wrong");
            e.code = event.code || null;
            throw e;
          }
          if (event.type === "intent") {
            intent = event.intent;
            // AUTO REPLACE (strip Settings): a command run on SELECTED text
            // pastes its answer over that selection, whatever the intent.
            // The setting was saved and never read anywhere. Voice commands
            // only: a follow-up typed in the strip has no live selection.
            shouldPaste = !!event.paste || (!!hlText && store.get('stripSettings', {}).autoReplace === true);
            // Ensure the strip is showing — auto-expand if it's still
            // collapsed or got minimized while the answer was generating.
            // pillViewMode is the source of truth here, not isVisible() (the
            // window is on-screen in both collapsed and expanded now).
            // NOTE: intent arrives BEFORE any content, so while the expand is
            // deferred we deliberately do NOT open here — that would put the
            // spinner back on screen, which is the whole thing we're removing.
            // _revealStripForAnswer() below opens on the first real chunk.
            if (_isCurrentTurn() && !state._deferStripExpand && state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
              if (state.miniStripWindow.isMinimized()) state.miniStripWindow.restore();
              if (state.pillViewMode !== 'expanded') {
                windowManager.expandStrip(store, { mode: mode || 'command' });
              }
            }
            sendToStrip("strip-stream-intent", {
              intent,
              paste: shouldPaste,
              transcript,
              screenContext: scDisplay,
              conversationHistory: state.lastConversation,
            });
          } else if (event.type === "sources") {
            // WEB CITATIONS — AND THIS BRANCH DID NOT EXIST.
            //
            // There are two dispatchers: ipc/strip.js for text typed into the
            // strip, and THIS one for a voice command from the pill. Only the
            // first forwarded sources, so every spoken question — which is most
            // of them — reached the renderer with no citations at all, and its
            // [N] markers had nothing to resolve against. The generic logger
            // above printed `event: sources` the whole time, which is exactly
            // why the log looked like the sources had arrived.
            const _s = Array.isArray(event.sources) ? event.sources : [];
            console.log(`[sources] n=${_s.length}`
              + (_s.length ? ` shape=${Number.isFinite(_s[0].n) ? 'normalized' : 'legacy(no n)'}` : '')
              + (_s.length ? ` → ${_s.slice(0, 4).map(x => (x && (x.domain || x.url)) || '?').join(', ')}` : ''));
            sendToStrip("strip-sources", { sources: event.sources });
            // …and onto the saved answer at done, so reopening the chat keeps
            // them. Put on "the last assistant message" as they arrived, they
            // landed on the PREVIOUS reply (this one is pushed at done).
            _turnSources = event.sources;
            // Only a copy sent after done still needs attaching here.
            if (_turnSaved) {
              try {
                for (let i = state.lastConversation.length - 1; i >= 0; i--) {
                  if (state.lastConversation[i].role === 'assistant') {
                    state.lastConversation[i].sources = event.sources;
                    break;
                  }
                }
              } catch { /* the live render still has them */ }
            }
          } else if (event.type === "chunk") {
            // THE handoff: real content exists, so the strip earns its opening.
            _revealStripForAnswer('first chunk');
            fullResult += event.content;
            sendToStrip("strip-stream-chunk", { chunk: event.content });
          } else if (event.type === "done") {
            // Safety net: a turn can finish without ever emitting a chunk
            // (cached answer, action-only reply). Reveal before delivering.
            _revealStripForAnswer('done');
            // Strip ACTION_JSON line from the displayed result — kept in fullResult for memory/history
            const displayResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
            // A QuickMind Assistant action is done on screen (ipc/assistant.js):
            // its one-line reply is never pasted into the user's app.
            if (shouldPaste && (_assistantActed || require('./assistant').replyHasAssistantAction(fullResult))) shouldPaste = false;
            const _srcs = _turnSources && _turnSources.length ? { sources: _turnSources } : {};
            if (transcript) state.lastConversation.push({ role: "assistant", content: fullResult, ts: Date.now(), ..._srcs });
            _turnSaved = true;
            if (mode === "command") state.lastScreenContext = scDisplay;

            // Persist the new exchange back to the matched imported conversation
            if (matchedConv && transcript && fullResult) {
              conversationMatcher.appendExchange(matchedConv.id, transcript, fullResult);
            }

            // Append to session log — survives context resets, only cleared by New/logout
            if (!state.sessionStartTime) state.sessionStartTime = new Date().toISOString();
            if (userHistoryContent) {
              state.sessionMessages.push({ role: 'user', content: userHistoryContent, ts: Date.now() });
              state.sessionMessages.push({ role: 'assistant', content: fullResult, ts: Date.now(), ..._srcs });
            }

            // Save immediately so the overlay home feed shows the response right away
            saveToChatHistory(scDisplay);

            // Update the local feed entry with the result so it shows the answer
            // even if the dedup window missed it (commands > 90s from the session start)
            if (transcript && fullResult && state.mainWindow && !state.mainWindow.isDestroyed()) {
              state.mainWindow.webContents.send("dictation-result", { transcript, result: displayResult, intent });
            }

            sendToStrip("strip-stream-done", {
              result: displayResult,
              intent,
              paste: shouldPaste,
              conversationHistory: state.lastConversation,
              // At its length limit (server/answerContinue.js): the strip does
              // not paste it, and its card's Continue goes through ipc/strip.js.
              cut: !!event.cut,
              continuable: event.continuable !== false,
            });
          } else if (event.type === "action") {
            // An Assistant action runs as a card in the strip (its steps,
            // questions and confirmations; a question opens the strip) while
            // the hand works on screen (ipc/assistant.js).
            const _assistant = require('./assistant');
            if (_assistant.isAssistantAction(event.action)) {
              _assistantActed = true;
              _assistant.logAction(event.action, 'voice');
              _assistant.handleStreamAction(event.action, (r) => sendToStrip("strip-assistant-result", r), _assistant.stripSurface());
            } else {
              _revealStripForAnswer('action card'); // artefact to show — open even if no text streamed
              sendToStrip("strip-action-pending", { action: event.action });
            }
          } else if (event.type === "assistant_offer") {
            require('./assistant').logOffer(event);
          } else if (event.type === "conversation_saved") {
            try { state.noteServerConversationSaved?.(event.conversationId, event.title, { localId: state.currentChatSessionId }); } catch {}
            if (event.conversationId && state.currentChatSessionId !== event.conversationId) state.currentChatSessionId = event.conversationId;
            state.lastActiveConversationId = event.conversationId;
            sendToStrip("strip-conversation-saved", { conversationId: event.conversationId });
          } else if (event.type === "memories_used") {
            sendToStrip("strip-memories-used", { count: event.count });
          } else if (event.type === "model_used") {
            // Model handoff — the provider's mark replaces the phase glyph in
            // the pill (design: logo stands alone, unboxed).
            // Only the turn that HOLDS the pill may paint it — see _endPillBusy.
            if (state._pillBusyTurn === myTurn && state._deferStripExpand) {
              sendToStrip('pill-status', { phase: 'model', model: event.model, label: `Using ${event.model}…` });
            }
            sendToStrip("strip-model-used", { model: event.model });
          } else if (event.type === "premium_exhausted") {
            sendToStrip("strip-premium-exhausted", { model: event.model, resetsAt: event.resetsAt, canBuy: !!event.canBuy });
          } else if (event.type === "file_ready") {
            _revealStripForAnswer('file ready'); // artefact to show — open even if no text streamed
            sendToStrip("strip-file-ready", event.file);
          } else if (event.type === "images") {
            _revealStripForAnswer('images'); // artefact to show — open even if no text streamed
            sendToStrip("strip-search-images", { images: event.images });
            // Persist the grid on the last assistant message so reopening the
            // chat re-renders it ('done' already saved the exchange moments ago;
            // images arrive just after, so attach + re-save).
            try {
              const _attach = (arr) => {
                if (!Array.isArray(arr)) return;
                for (let i = arr.length - 1; i >= 0; i--) {
                  if (arr[i].role === "assistant") { arr[i].images = event.images; break; }
                }
              };
              _attach(state.sessionMessages);
              _attach(state.lastConversation);
              saveToChatHistory(state.lastScreenContext || "");
            } catch {}
          } else if (event.type === "reminder_created") {
            // Carries the reminder id (only known after the DB insert) — let the
            // chat card wire Dismiss. Relay to both windows.
            sendToStrip("strip-reminder-action", { action: event.type, reminder: event.reminder });
            state.sendToWindow(state.mainWindow, 'overlay-chat:reminder-action', { action: event.type, reminder: event.reminder });
          } else if (event.type === "task_created" || event.type === "task_updated" || event.type === "task_stopped" || event.type === "task_failed") {
            // A scheduled task (ADR 0023) made, changed or stopped by this reply:
            // a card in the strip, and the overlay's Tasks page refreshes.
            sendToStrip("strip-task-action", { action: event.type, task: event.task || null, code: event.code || null, message: event.message || null });
            if (event.type !== "task_failed") {
              state.sendToWindow(state.mainWindow, 'tasks:changed', {});
              try { require('./tasks').poke(); } catch {}
            }
          } else if (event.type === "note_created" || event.type === "note_updated" || event.type === "note_deleted") {
            // Carries the note id (only known after the DB write) — let the strip
            // make its note card clickable, and refresh the overlay's Notes view.
            sendToStrip("strip-note-action", { action: event.type, note: event.note });
            state.sendToWindow(state.mainWindow, 'overlay-chat:note-action', { action: event.type, note: event.note });
            require('./notes').broadcastNoteAction(event);
          } else if (event.type === "dictionary_added") {
            // A chat added a word (server [DICT_ADD]): into the local copy now, so the
            // next dictation listens for it (main.js applyDictionaryServerAdd).
            try { if (state.applyDictionaryServerAdd) state.applyDictionaryServerAdd(event.entry); } catch {}
          } else if (event.type === "rule_suggested" || event.type === "rule_created" || event.type === "rule_updated" || event.type === "rule_deleted") {
            sendToStrip("strip-rule-action", { action: event.type, rule: event.rule });
            state.sendToWindow(state.mainWindow, 'overlay-chat:rule-action', { action: event.type, rule: event.rule });
          } else if (event.type === "status") {
            // While the expand is deferred the PILL is the visible surface —
            // relay the phase there. The strip still gets it too (below): its
            // DOM updates fine while collapsed, so the status line is already
            // correct at the instant the strip opens.
            if (state._pillBusyTurn === myTurn && state._deferStripExpand) sendToStrip('pill-status', { phase: event.phase, label: event.label });
            // Phase narration ("Reading your file…", "Looking at your screen…", …)
            // A `step` status is for older builds; this one draws the step trail.
            if (!event.step) sendToStrip("strip-status", { phase: event.phase, label: event.label });
          } else if (event.type === "step") {
            sendToStrip("strip-step", event.step);
          }
        }
      } catch (err) {
        console.error("[startStreaming] ERROR:", err.message);
        // A PLAN CAP ASKED FROM THE COLLAPSED PILL STAYS ON THE PILL. There is
        // no answer to show, so opening the strip would be opening it on a
        // refusal; the pill IS the toast (lib/pillNotify.js), and it says it
        // there with the Upgrade button. The busy capsule still comes down
        // first — a toast queues behind a running turn's narration — and the
        // card still lands in the strip's thread for whenever it is opened.
        // Strip already open → the ordinary reveal, and notify() puts the same
        // line in the shade under it.
        const _limitOnPill = !!err.code && require('../lib/planLimitNotice').isPlanLimitCode(err.code)
          && state.pillViewMode !== 'expanded' && !state.stripMorphing;
        // THE QUESTION GOES WITH THE REFUSAL. A voice turn's transcript is
        // parked in `_pendingStripUserMessage` and delivered only when the
        // strip expands. Staying collapsed left it parked, so opening the strip
        // later delivered it as a FRESH turn — user bubble, "Generating…",
        // skeleton bars and a Stop button for a request that was refused
        // minutes earlier. Take it now and send it with the error: the strip
        // builds the exchange (question + limit card) while collapsed, and
        // there is nothing left to replay when it opens.
        let _refusedTranscript = null;
        if (_limitOnPill) {
          const _p = state._pendingStripUserMessage;
          if (typeof _p === 'string') { _refusedTranscript = _p; state._pendingStripUserMessage = null; }
          _clearStripBusyCapsule();
          _endPillBusy();   // consumes the deferred expand, so `finally` opens nothing
        } else {
          // Reveal first: the error belongs in the strip's thread, and leaving
          // the pill narrating a turn that already died is the worst outcome.
          _revealStripForAnswer('error');
        }
        sendToStrip("strip-stream-error", {
          message: err.message || "Something went wrong",
          code: err.code || null,
          transcript: _refusedTranscript,
        });
        notifyPlanLimit(err.code);
      } finally {
        // Belt & braces: no path may exit startStreaming with the pill still
        // in its busy state (a stuck narrating capsule has no way back).
        // A user-cancelled turn ends the narration but must NOT open the strip
        // — they stopped it precisely because they didn't want the answer.
        // The capsule comes down either way: cancelling is the one exit that
        // reaches neither _revealStripForAnswer nor a transcript bubble, so it
        // stranded the spinner in exactly the case where the user had already
        // said they were done.
        _clearStripBusyCapsule();
        _dropMyReq();
        // Cancelled, or superseded by a newer command: end the narration but do
        // NOT open the strip. Either way _endPillBusy() still pays the pill back
        // — that release is now unconditional, so no exit can strand S.BUSY.
        if (_cancelled() || !_isCurrentTurn()) _endPillBusy();
        else _revealStripForAnswer('stream ended');
      }
    };

    console.log("[pill-start-stream] miniStripWindow ready:", !!(state.miniStripWindow && !state.miniStripWindow.isDestroyed()));
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      if (state.miniStripWindow.webContents.isLoading()) {
        console.log("[pill-start-stream] strip still loading, waiting...");
        state.miniStripWindow.webContents.once("did-finish-load", () => startStreaming());
      } else {
        startStreaming();
      }
    } else {
      console.error("[pill-start-stream] miniStripWindow not available — strip never opened");
      state._deferStripExpand = false;
      state._pillBusyTurn = 0;    // startStreaming never runs, so nothing else pays the debt
      _clearStripBusyCapsule();   // nothing will ever arrive to take it down
    }
  });
}

module.exports = { register, pauseMedia, resumeMedia, captureFieldContext: _captureFieldContext, getFocusedAppName: _getFocusedAppName, notify, notifyPlanLimit };
