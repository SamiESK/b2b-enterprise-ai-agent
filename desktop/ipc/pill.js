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

let _activeStream = null;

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
    const timer = setTimeout(() => finish(false), NOTE_INSERT_TIMEOUT_MS);
    try { win.webContents.send('dictation:insert-into-note', { id, text }); }
    catch { finish(false); }
  });
}

function _clearStripBusyCapsule() {
  const w = state.miniStripWindow;
  if (w && !w.isDestroyed()) {
    try { w.webContents.send('strip-hide-listening'); } catch { }
  }
}

let _cancelledDictation = null;
let _cancelledDictationTimer = null;
const CANCEL_UNDO_MS = 9000;

function _dropCancelledDictation() {
  if (_cancelledDictationTimer) { clearTimeout(_cancelledDictationTimer); _cancelledDictationTimer = null; }
  _cancelledDictation = null;
}

let _pendingFieldContext = null;
let _lastRawTranscript = null;
let _lastProcessingMs = null;
let _capturedAppName = '';
let _dictationHistory = [];
const DICTATION_HISTORY_MAX = 3;
const DICTATION_HISTORY_TTL_MS = 120_000;

const pillNotify = require('../lib/pillNotify');

const _notifyHandlers = new Map();
const NOTIFY_HANDLER_MAX = 32;

let _store = null;

const VOICE_OFF_MESSAGE = 'Voice is turned off for your organization.';
function _voiceOff() {
  try { return !require('../lib/companyFeatures').has('voice'); } catch { return false; }
}
function _notifySoundOff() {
  try { return _store && _store.get('notificationSound') === false; } catch { return false; }
}

function notify(item, onAction) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) { console.log('[notify] dropped — no strip window'); return null; }
  let normalized;
  try { normalized = pillNotify.normalize(item); }
  catch (e) { console.log('[notify] dropped — normalize threw:', e && e.message); return null; }
  if (!normalized.title) { console.log('[notify] dropped — no title'); return null; }
  if (_notifySoundOff()) normalized.silent = true;

  if (typeof onAction === 'function' && normalized.actions.length) {
    if (_notifyHandlers.size >= NOTIFY_HANDLER_MAX) {
      const oldest = _notifyHandlers.keys().next().value;
      if (oldest !== undefined) _notifyHandlers.delete(oldest);
    }
    _notifyHandlers.set(normalized.id, onAction);
  }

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

const NOTIFY_SETTLE_MAX_MS = 1500;

function _deliverNotify(normalized) {
  const win = state.miniStripWindow;
  if (!win || win.isDestroyed()) { console.log('[notify] dropped — no strip window'); return null; }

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
    let before = null;
    try { before = require('../lib/macSelection').textBeforeCaret(500); } catch { before = null; }
    _pendingFieldContext = Promise.resolve(typeof before === 'string' ? before : '');
  } else {
    _pendingFieldContext = Promise.resolve('');
  }
}

function _pushDictationHistory(text) {
  const now = Date.now();
  _dictationHistory = _dictationHistory.filter(e => now - e.ts < DICTATION_HISTORY_TTL_MS);
  _dictationHistory.push({ text, ts: now });
  if (_dictationHistory.length > DICTATION_HISTORY_MAX) _dictationHistory.shift();
}

const _getFocusedAppName = getFocusedAppName;

let _mediaPausedByUs = false;
let _pausePromise = null;


let _macJxaPauseScript = null;
let _macJxaRemoteScript = null;
let _macJxaPlayerScript = null;
let _macUndo = [];

function _ensureMacJxaScripts() {
  if (_macJxaPauseScript) return;
  try {
    const { app } = require('electron');
    const fs = require('fs');
    const p = require('path');
    const dir = p.join(app.getPath('userData'), 'scripts');
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}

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

function _osa(args, timeout = 5000) {
  return new Promise((resolve) => {
    require('child_process').execFile('osascript', args, { timeout }, (err, stdout, stderr) => {
      resolve({ out: String(stdout || '').trim(), err: err ? String(stderr || err.message || 'failed').trim() : '' });
    });
  });
}

const _macWait = (ms) => new Promise((r) => setTimeout(r, ms));

function _macPlayingMedia() {
  const M = require('../lib/mediaPause');
  let ids = null;
  try { ids = require('../lib/macMic').getActiveOutputApps(); } catch { ids = null; }
  let appId = null;
  try { appId = require('../package.json').build.appId; } catch { }
  return M.playingMedia(ids, M.selfPrefixes(appId));
}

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
const _macTold = new Set();
function _macTellOnce(key, line) {
  if (_macTold.has(key)) return;
  _macTold.add(key);
  console.warn(line);
}
const MAC_CHECK_MS = 400;
const MAC_RECHECK_MS = 600;
const MAC_REMOTE_CHECK_MS = 700;
const MAC_REMOTE_RECHECK_MS = 800;

async function _pauseMacOS() {
  const M = require('../lib/mediaPause');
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
  const paused = new Set(undo.filter((u) => u.via === 'browser').map((u) => u.app));
  const rest = others.filter((id) => !paused.has(B.browserFor(id)));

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
        console.warn(`[media] macOS: ${still.join(', ')} kept playing after the pause command`);
      } else {
        undo.push({ via: 'remote' });
        console.log(`[media] macOS: paused ${rest.join(', ')} (media command)`);
      }
    } else {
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

async function _pauseWindows() {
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
      console.warn('[media] Windows: media-pause could not control audio → ' + r);
    }
  } catch (e) { console.warn('[media] Windows: pause helper errored:', e?.message); }
  return false;
}

async function _resumeWindows() {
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


let _pauseInFlight = false;

let _macResumeSeq = 0;
let _macResumeWaiting = false;

function pauseMedia(pressedAt) {
  const at = pressedAt || Date.now();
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
  if (seq !== _macResumeSeq) return;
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
        if (_headsetModeNow()) {
          try { state.sendToWindow(state.miniStripWindow, 'pill-release-mic'); } catch { }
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
  _store = store;

  require('../lib/dictionaryCorrection').init({
    store,
    addDictionaryWord: deps.addDictionaryWord,
  });

  const TRANSCRIBE_TIMEOUT_MS = 30_000;


  let _dgStartTs = 0;
  ipcMain.handle("deepgram:start", async (_event, { mimeType }) => {
    if (_voiceOff()) return false;
    _dgStartTs = Date.now();
    try { require('../lib/permissionGuard').guard('microphone'); } catch {}
    _capturedAppName = _getFocusedAppName();
    const _fg = (() => { try { return process.platform === 'win32' ? require('../lib/winFocus').captureFocus() : null; } catch { return null; } })();
    const _fgApp = (_fg && _fg.hwnd && Array.isArray(state.recentApps))
      ? (state.recentApps.find(a => a.hwnd === _fg.hwnd)?.displayName || null) : null;
    state.cmdOriginTarget = {
      hwnd: (_fg && _fg.hwnd) || state.lastFocusedApp?.hwnd || null,
      focusedControl: (_fg && _fg.focusedControl) || state.lastFocusedApp?.focusedControl || null,
      app: _fgApp || _capturedAppName,
      ts: Date.now(),
    };
    if (state.currentPillMode !== 'dictation') {
      try { require('../lib/pasteOrigin').recordOriginTab(state.cmdOriginTarget, { state }); } catch {}
    }
    if (process.platform === 'win32') {
      const _snap = state.cmdOriginTarget;
      try {
        require('../lib/winFocus').isFocusedControlEditableUIA()
          .then((r) => { if (state.cmdOriginTarget === _snap) state.cmdOriginTarget.editable = r; })
          .catch(() => {});
      } catch {}
    }
    if (_activeStream) { _activeStream.abort(); _activeStream = null; }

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

  ipcMain.on("escape-guard:arm",    () => { try { require('../lib/shortcuts').armEscapeGuard(); } catch {} });
  ipcMain.on("escape-guard:disarm", () => { try { require('../lib/shortcuts').disarmEscapeGuard(); } catch {} });

  ipcMain.on("deepgram:abort", () => {
    if (_activeStream) { _activeStream.abort(); _activeStream = null; }
    deepgramPool.onRecordingDone();
    try { require('../lib/analytics').track('dictation_cancelled'); } catch {}
  });

  ipcMain.on("deepgram:hold", async (_event, opts) => {
    const streamer = _activeStream;
    _activeStream = null;
    deepgramPool.onRecordingDone();
    try { require('../lib/analytics').track('dictation_cancelled'); } catch {}
    if (!streamer) return;

    let result = null;
    try { result = await streamer.finish(); } catch { }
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


  const _FILLER_RE = /\b(?:uh+|um+|erm+|err|hmm+|hm|ah+)\b[,\s]*/gi;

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

  const _ONE_WORD_RE = /\b(the|this|that|which|another|each|every|any|no|only|other|same|right|wrong|next|last|new|old) 1\b/gi;
  function _fixSpokenOne(text) {
    if (!text) return text;
    return text
      .replace(_ONE_WORD_RE, '$1 one')
      .replace(/\b1 by 1\b/gi, 'one by one')
      .replace(/\b1 on 1\b/gi, 'one on one');
  }

  function _fixHundredAnd(text) {
    if (!text) return text;
    return text.replace(/\b([1-9]\d*)00 and (\d{1,2})\b/g, (m, hundreds, rem) => {
      const r = parseInt(rem, 10);
      if (r < 1) return m;
      return String(parseInt(hundreds, 10) * 100 + r);
    });
  }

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

  function _applyDictionarySubstitutions(text) {
    if (!text) return text;
    const entries = (store.get('dictionary', []) || []).filter(e => e && e.from && e.word);
    if (!entries.length) return text;
    entries.sort((a, b) => String(b.from).length - String(a.from).length);
    let out = text;
    for (const e of entries) {
      const from = String(e.from).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\b${from}\\b`, 'gi'), e.word);
    }
    return out;
  }

  const _sharedServerModule = (name) => {
    const _p = require('path');
    const { app: _app } = require('electron');
    const dir = _app.isPackaged
      ? _p.join(__dirname, '..', 'server')
      : _p.join(__dirname, '..', '..', 'server');
    return require(_p.join(dir, name));
  };
  const _style = _sharedServerModule('styleContext');
  const _case = _sharedServerModule('dictationCase');
  const { hasSelfCorrectionCue: _hasSelfCorrectionCue, hasListCue: _hasListCue } = _sharedServerModule('dictationCues');
  const _applyVeryCasual = _style.applyVeryCasual;
  const _applyExcited    = _style.applyExcited;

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

  async function _peekFieldContext(ms = 25) {
    if (!_pendingFieldContext) return '';
    try {
      return await Promise.race([
        _pendingFieldContext,
        new Promise(r => setTimeout(() => r(''), ms)),
      ]) || '';
    } catch { return ''; }
  }

  ipcMain.handle("local-cleanup", async (_event, { rawText, confidence, appContext, isDict, force }) => {
    if (!isDict || !rawText || !rawText.trim()) return { fast: false };

    const style = _resolveStylePreset(_focusedStyleContext() || appContext, await _peekFieldContext());
    if (style.cleanup === 'none') {
      _pushDictationHistory(rawText);
      return { fast: true, text: rawText };
    }
    if (style.cleanup === 'high' && !force) return { fast: false };

    const cleaned = _fixHundredAnd(_fixSpokenOne(_dedupeRepeats(rawText.replace(_FILLER_RE, '').replace(/[ \t]{2,}/g, ' ').trim())));
    const wordCount = cleaned.split(/\s+/).length;
    const needsStructuralFormatting = /\b(first|second|third|fourth|number|bullet|couple of things|few things|things to|steps to|here'?s what|there are|here are)\b/i.test(cleaned)
      || _hasListCue(cleaned);
    const needsEmailFormatting = /\b(dear|hi team|hey team|best regards|sincerely|thanks,?\s*$|kind regards)\b/i.test(cleaned) && wordCount > 30;
    const needsSelfCorrection = _hasSelfCorrectionCue(rawText);
    const SERVER_CLEANUP_WORDS = parseInt(process.env.QM_DICTATION_SERVER_WORDS || '', 10) || 80;
    const isSubstantial = style.cleanup === 'medium' && wordCount >= SERVER_CLEANUP_WORDS;

    if (!force && (needsStructuralFormatting || needsEmailFormatting || needsSelfCorrection || isSubstantial)) {
      return { fast: false };
    }
    if (force) console.log(`[local-cleanup] the server's cleanup did not come back: ${wordCount} words tidied here instead`);

    let text = cleaned;

    let fieldContext = '';
    if (_pendingFieldContext) {
      try { fieldContext = await Promise.race([_pendingFieldContext, new Promise(r => setTimeout(() => r(''), 20))]); }
      catch {}
    }
    text = _case.applyCaretCase(text, fieldContext);

    if (style.tone === 'excited') {
      text = _applyExcited(text);
    } else if (style.tone === 'casual' || style.tone === 'very_casual') {
      const _CASUAL_CONNECTORS = /^(hey|hi|yo|okay|ok|yeah|yep|nah|nope|sure|well|so|man|bro|dude|alright|right|cool|nice|great|thanks|bye|anyway|also|plus|but)$/i;
      text = text.replace(/(\b\w+)\.\s+([A-Z]\S*)/g, (match, before, after) => {
        if (!_CASUAL_CONNECTORS.test(before)) return match;
        const lc = /^I('ll|'ve|'m|'d)?$/.test(after) ? after : after.toLowerCase();
        return `${before}, ${lc}`;
      });

      text = text.replace(/\.\s*$/, '').trim();

      if (style.tone === 'very_casual') text = _applyVeryCasual(text);
    }

    text = _applyTermCasing(text, (store.get('dictionary', []) || []).map(d => d.word));

    _pushDictationHistory(text);

    console.log(`[local-cleanup] Fast path — ${wordCount} words, confidence ${confidence.toFixed(2)}: "${text.slice(0, 60)}"`);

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


  ipcMain.handle("transcribe-audio", async (_event, payload) => {
    const { audio, mimeType, clean, appContext, recStartTime, language, whisperPrompt, rawText } = payload || {};
    const dictWords = (store.get('dictionary', []) || []).map(d => d.word);

    let fieldContext = '';
    if (clean && _pendingFieldContext) {
      try { fieldContext = await Promise.race([_pendingFieldContext, new Promise(r => setTimeout(() => r(''), 50))]); }
      catch { fieldContext = ''; }
      _pendingFieldContext = null;
    }

    const recentDictation = _dictationHistory
      .filter(e => Date.now() - e.ts < DICTATION_HISTORY_TTL_MS)
      .map(e => e.text);

    const _transcribeOpts = {
      clean, appContext, language: language || 'en', whisperPrompt: whisperPrompt || '',
      dictionaryWords: dictWords, fieldContext, recentDictation,
      styleSettings: store.get('styleSettings') || undefined,
      styleContext: _focusedStyleContext(),
    };
    if (rawText) _transcribeOpts.rawText = rawText;
    const _cleanupWait = (rawText && clean) ? require('../lib/dictationWait').cleanupWaitMs(rawText) : 0;
    if (_cleanupWait) _transcribeOpts.cleanupWaitMs = _cleanupWait;

    if (_voiceOff()) throw new Error(VOICE_OFF_MESSAGE);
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
    timeoutPromise.catch(() => {});
    const _tTranscribeStart = Date.now();
    console.log(`[timing] transcribe+clean started (mic was open ${recStartTime ? Date.now() - recStartTime : '?'}ms ago)`);

    const normalize = s => s.toLowerCase().replace(/[.,!?;:'"]+$/g, '').replace(/\s+/g, ' ').trim();
    const snippets = store.get('snippets', []);

    let transcript;

    try {
      const result = await Promise.race([
        transcribeAudioViaAPI(buffer, mimeType || "audio/webm", _transcribeOpts),
        timeoutPromise,
      ]).finally(() => clearTimeout(_timeoutTimer));
      transcript = (result.text || result.rawText || '').split('\n').map(l => l.trimStart()).join('\n').trim();
      _lastRawTranscript = (result.rawText || result.text || '').trim();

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

    if (clean && transcript) _pushDictationHistory(transcript);

    return { transcript };
  });

  ipcMain.handle("process-command", async (_event, payload) => {
    const { screenContext = "", command, conversation, preferredTone = "professional", skipSave } =
      payload || {};
    if (!command || typeof command !== "string" || !command.trim()) {
      throw new Error("A command is required.");
    }
    const effectiveContext = (typeof screenContext === "string" && screenContext.trim()) ? screenContext : "";
    const isFollowUp = Array.isArray(conversation) && conversation.length > 0;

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
        throw new Error(event.error || event.message || "AI command failed");
      }
    }
    const cleanResult = fullResult
      .replace(/\[REMINDER\][\s\S]*?\[\/REMINDER\]/g, '')
      .replace(/\[TASK(_STOP|_UPDATE)?\][\s\S]*?\[\/TASK\1\]/g, '')
      .trim();
    return { result: cleanResult, intent };
  });

  const _dictStripDone = (pasted) => {
    if (state.pillViewMode !== 'expanded') return;
    const win = state.miniStripWindow;
    if (!win || win.isDestroyed()) return;
    let app = '';
    try { app = getFocusedAppName() || ''; } catch {}
    try { state.sendToWindow(win, 'strip-dict-done', { app: app || _capturedAppName || '', pasted: !!pasted }); } catch {}
  };

  ipcMain.on("dictation-pill-transcript", async (_, { text, recStartTime, restored, restoreApp }) => {
    resumeMedia();
    if (typeof text !== "string" || !text.trim()) return;
    const cleaned = _applyDictionarySubstitutions(text.trim());

    if (state.currentPillMode === "dictation") {
      const normalize = s => s.toLowerCase().replace(/[.,!?;:'"]+$/g, '').replace(/\s+/g, ' ').trim();
      const snippets = store.get('snippets', []);
      const snippetMatch = snippets.find(s => normalize(s.trigger) === normalize(cleaned));

      const savedClipboard = clipboard.readText() || "";
      const pasteOpts = state.lastFocusedApp?.hwnd ? { hwnd: state.lastFocusedApp.hwnd, focusedControl: state.lastFocusedApp.focusedControl } : undefined;
      const totalMs = recStartTime ? Date.now() - recStartTime : null;
      if (totalMs !== null) console.log(`[timing] 🎤 mic open → paste complete: ${totalMs}ms`);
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
        if ((await ownField.insertIntoOwnField(snippetMatch.expansion)).ok) {
          console.log('[Snippets] expansion typed into QuickMind\'s own field');
          _dictStripDone(true);
          return;
        }
        pasteTextAndRestoreClipboard(snippetMatch.expansion, savedClipboard, pasteOpts);
        _dictStripDone(true);
        return;
      }

      const scratchCmd = cleaned.toLowerCase().replace(/[.,!?;:'"]+$/g, '').trim();
      const isScratch = ['scratch that', 'delete that', 'undo that', 'cancel that'].includes(scratchCmd);
      if (isScratch) {
        const lastPaste = state._lastDictationPaste;
        if (lastPaste && (Date.now() - lastPaste.time < 120_000)) {
          const charCount = lastPaste.text.replace(/\r\n/g, '\n').length;
          console.log(`[Dictation] Scratch that — deleting ${charCount} chars`);
          if (process.platform === 'win32') {
            try {
              const wf = require('../lib/winFocus');
              if (charCount <= 80) wf.sendBackspaces(charCount);
              else wf.sendCtrlZ();
            } catch (e) { console.error('[Dictation] scratch-that native error:', e.message); }
          } else if (process.platform === 'darwin') {
            const { exec } = require('child_process');
            exec(`osascript -e 'tell application "System Events" to keystroke "z" using command down'`,
              { timeout: 2000 });
          }
          state._lastDictationPaste = null;
        } else {
          console.log('[Dictation] Scratch that — no recent paste to undo');
        }
        _dictStripDone(false);
        return;
      }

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

      let textToPaste = cleaned;

      const indentLevel = state._dictIndentLevel || 0;
      const autoIndent  = state._dictAutoIndent  || '';
      const effectivePad = indentLevel > 0 ? '  '.repeat(indentLevel) : autoIndent;
      if (effectivePad) {
        textToPaste = textToPaste.split('\n')
          .map(line => line.trim() ? effectivePad + line : line)
          .join('\n');
      }

      textToPaste = textToPaste.trimStart();
      state._lastDictationPaste = { text: textToPaste, time: Date.now() };

      state.cmdOriginTarget = null;
      if (process.env.QM_DEVTOOLS === '1') {
        console.log(`[dictation-debug] textToPaste: "${textToPaste.slice(0, 60)}" | leading="${textToPaste.charAt(0)}" | charCode=${textToPaste.charCodeAt(0)}`);
      } else {
        console.log(`[dictation] pasting ${textToPaste.length} chars (leading charCode=${textToPaste.charCodeAt(0)})`);
      }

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

      if (await _routeDictationToStripNote(textToPaste)) {
        state._lastDictationPaste = { text: textToPaste, time: Date.now() };
        _dictStripDone(true);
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

      const _own = await ownField.insertIntoOwnField(textToPaste);
      if (_own.ok) {
        console.log(`[dictation] typed ${textToPaste.length} chars into QuickMind's own field`);
        state._lastDictationPaste = { text: textToPaste, time: Date.now() };
        _dictStripDone(true);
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
      if (state.mainWindow && !state.mainWindow.isDestroyed()) {
        state.mainWindow.webContents.send("dictation-transcript", {
          text: cleaned,
          rawText: _lastRawTranscript || cleaned,
          mode: "dictation",
          app: _capturedAppName,
          micDurationMs: totalMs || null,
        });
      }

      if (process.platform === 'win32') {
        const _applyIndent = (raw) => {
          const leading = (raw || '').replace(/[\r\n]/g, '');
          if (/^[ \t]+$/.test(leading)) {
            state._dictAutoIndent = leading;
            console.log(`[Dictation] Auto-indent cached: ${JSON.stringify(leading)}`);
          } else {
            state._dictAutoIndent = '';
          }
        };
        require('../lib/uiaHelper').run('line-indent', [], { timeout: 3000, trim: false }).then(helper => {
          if (helper !== null) { _applyIndent(helper); return; }
          return;
        });
      }

      require('../lib/dictionaryCorrection').trackPaste(textToPaste, pasteOpts?.hwnd);
    } else {
      (async () => {
        const sc = await resolveScreenContextForWorkspace("");

        if (!state.mainWindow || state.mainWindow.isDestroyed()) {
          windowManager.createOverlayWindow(store);
        }
        if (state.mainWindow) {
          windowManager.activateMainWindow();
          state.mainWindow.webContents.send("dictation-transcript", {
            text: cleaned,
            mode: state.currentPillMode,
            screenContext: sc || undefined,
            app: _capturedAppName,
          });
        }

      })();
      return;
    }
  });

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
    const denied = /NotAllowedError|SecurityError/.test(String(message)) || String(message) === 'mic-denied';
    if (denied) {
      try { require('../lib/permissionGuard').explain('microphone'); } catch {}
    }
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
    if (!denied && _voiceOff()) {
      notify(require('../lib/voiceOffNotice').item());
      return;
    }
    const said = denied
      ? { title: 'Mic access denied', sub: 'Enable it in Settings' }
      : (REASON[String(message || '')] || {
        title: 'Dictation failed',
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
    if (_voiceOff()) return;
    if (deps.isAnyPillRecording()) return;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.close();
      state.magicDotWindow = null;
    }
    captureLastFocusedApp();
    state.currentPillMode = "dictation";
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      micFirst.press();
      state.miniStripWindow.webContents.send('pill-start-recording', {
        mode: 'dictation',
        voiceMode: 'hands-free',
        appName: _getFocusedAppName(),
        contextLabel: 'Listening\u2026',
      });
      pauseMedia();
      micFirst.after(() => { _captureFieldContext(); });
    }
  });

  ipcMain.on("pill-trigger-command", async () => {
    if (_voiceOff()) {
      try { windowManager.togglePill(store); } catch (e) { console.warn('[pill] open strip for typing:', e.message); }
      return;
    }
    if (deps.isAnyPillRecording()) return;
    captureLastFocusedApp();
    state.currentPillMode = "command";
    state.lastImportedConversationMeta = null;
    state.lastConversation = [];


    micFirst.press();
    micFirst.after(() => { _captureFieldContext(); });
    state.pendingScreenContext = '';
    state.pendingScreenContextPromise = (state.screenContextEnabled === false ? Promise.resolve('') : micFirst.later(() => captureScreenContextFromActiveWindow()).then((v) => v || '')).catch(() => '');
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send('pill-start-recording', {
        mode: 'command',
        voiceMode: 'hands-free',
        appName: _getFocusedAppName(),
        screenContext: '',
        contextLabel: 'Listening\u2026',
        conversation: [],
      });
    }
    pauseMedia();

    if (state.pillViewMode === 'expanded') {
      state.stripRelayMode = true;
      state.miniStripWindow.webContents.send('strip-cmd-listening');
    }

  });

  ipcMain.on("floating-btn-trigger", async () => {
    if (_voiceOff()) return;
    if (deps.isAnyPillRecording()) return;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.close();
      state.magicDotWindow = null;
    }
    captureLastFocusedApp();
    micFirst.press();
    pauseMedia();
    micFirst.after(() => { _captureFieldContext(); });

    const preferredMode = state.currentPillMode === 'dictation' ? 'dictation' : 'command';

    if (preferredMode === 'dictation') {
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send('pill-start-recording', {
          mode: 'dictation',
          voiceMode: 'hands-free',
          appName: _getFocusedAppName(),
          contextLabel: 'Listening\u2026',
        });
      }
      return;
    }

    const selectedText = await getSelectedText();
    const _voiceMode = 'hands-free';

    if (selectedText) {
      state.pendingScreenContext = selectedText;
      state.lastHighlightText = selectedText;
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

  ipcMain.on("floating-pill-listening", (_e, v) => { state.pillListening = !!v; });
  ipcMain.on("floating-pill-busy", (_e, v) => { state.pillBusy = !!v; });

  ipcMain.on("floating-pill-idle", (_e, takeId) => {
    let _shortcuts = null;
    try { _shortcuts = require('../lib/shortcuts'); _shortcuts.voiceTakeEnded(takeId); } catch { }
    try { if (_shortcuts && _shortcuts.voiceTakeSuperseded(takeId)) return; } catch { }
    micFirst.cancel('the take ended before its mic opened', { minAgeMs: 50 });
    resumeMedia();
    setDictationRecording(false);
    if (state.stripRelayMode) {
      state.stripRelayMode = false;
    }
    _clearStripBusyCapsule();
  });

  ipcMain.on("paste-snippet", (_, { expansion }) => {
    if (!expansion) return;
    const savedClipboard = clipboard.readText() || "";
    pasteTextAndRestoreClipboard(expansion, savedClipboard);
  });

  ipcMain.on("pill-mic-live", (_e, ok) => { micFirst.opened(ok !== false); });

  ipcMain.on("floating-pill-start-refused", (_e, takeId) => {
    console.log('[pill] start refused — the pill was busy');
    try { require('../lib/shortcuts').voiceTakeEnded(takeId); } catch { }
    micFirst.cancel('the pill refused the start');
    setDictationRecording(false);
    if (state.stripRelayMode) {
      state.stripRelayMode = false;
      _clearStripBusyCapsule();
    }
  });

  ipcMain.on("floating-pill-processing", () => {
    if (state.stripRelayMode && state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send('strip-show-processing');
    }
  });

  ipcMain.on("floating-pill-cancel", () => {
    resumeMedia();
    setDictationRecording(false);
    state.cmdOriginTarget = null;
    if (state.stripRelayMode) {
      state.stripRelayMode = false;
    }
    _clearStripBusyCapsule();
  });

  ipcMain.on("pill-busy-width", (_, w) => {
    try {
      if (w) windowManager.setPillBusyWidth(w);
      else windowManager.resetPillWidth();
    } catch {}
  });

  if (process.env.QM_NOTIFY_DEMO === '1') {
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

  ipcMain.on('strip:dictation-level', (_e, lvl) => {
    const w = state.mainWindow;
    if (w && !w.isDestroyed()) {
      try { w.webContents.send('dictation:level', Number(lvl) || 0); } catch {}
    }
  });

  ipcMain.on("pill-rung", (_, r) => {
    if (r && r.rung) state.pillRung = r;
    try { windowManager.refreshPillGlass(!!(r && r.live)); } catch {}
  });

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
      try { windowManager.expandStrip(store, { screenContext: "", mode: "command", by: "person" }); } catch {}
    });
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("strip-state-changed", { open: true });
    }
  });

  ipcMain.on("pill-close-strip", () => {
    windowManager.collapseStrip(store);
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("strip-state-changed", { open: false });
    }
  });

  ipcMain.on("pill-drag-start", () => {
    console.log('[pill] drag-start received');
    try { windowManager.startPillDrag(store); } catch (e) { console.warn('[pill] drag failed:', e.message); }
  });
  ipcMain.on("pill-drag-end", () => {
    try { windowManager.endPillDrag(); } catch {}
  });
  ipcMain.on("floating-btn-move-by", () => {});
  ipcMain.on("floating-btn-save-pos", () => {});
  ipcMain.on("floating-pill-set-interactive", (_, val) => {
    if (state.pillViewMode !== 'collapsed') return;
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.setIgnoreMouseEvents(!val, { forward: !val });
    }
  });

  ipcMain.on("pill-command-result", async (_, { result, transcript, mode, screenContext }) => {
    if (!result || result.status !== "success") return;

    const sc = await resolveScreenContextForWorkspace(
      typeof screenContext === "string" ? screenContext : ""
    );
    const scDisplay = screenContextDisplay(sc);

    if (transcript) {
      state.lastConversation.push({ role: "user",      content: transcript, ts: Date.now() });
      state.lastConversation.push({ role: "assistant", content: result.result || "", ts: Date.now() });
    }
    console.log("[QuickMind] Conversation thread:", state.lastConversation.length, "messages, screenContext:", state.lastScreenContext.slice(0,50));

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
      if (state.miniStripWindow.webContents.isLoading()) {
        state.miniStripWindow.webContents.once("did-finish-load", () => setTimeout(sendResult, 200));
      } else {
        setTimeout(sendResult, 200);
      }
    }
  });

  ipcMain.on("pill-start-stream", async (_, { screenContext, highlightedText, transcript, mode, conversation }) => {
    resumeMedia();
    const myTurn = ++state.pillTurnSeq;
    const _isCurrentTurn = () => state.pillTurnSeq === myTurn;
    console.log(`[pill-start-stream] transcript: ${JSON.stringify(transcript)} mode: ${mode} turn=${myTurn}`);
    if (transcript && state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send("dictation-transcript", { text: transcript, mode: mode || "command", app: _capturedAppName });
    }
    setDictationRecording(false);

    if (state.stripRelayMode) {
      state.stripRelayMode = false;
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send('strip-show-processing');
      }
    }

    const _rawPillConversation = Array.isArray(conversation) && conversation.length > 0
      ? conversation.map(m => ({ role: m.role, content: m.content }))
      : state.lastConversation.slice();
    const pillConversation = shouldContinueConversation(getFocusedAppName())
      ? _rawPillConversation
      : [];
    if (transcript && pillConversation.length === 0) {
      try { state.startNewStripChat?.('spoken command starts fresh'); } catch (e) { console.warn('[strip] new chat failed:', e.message); }
    }

    if (transcript) {
      console.log(`[pill-start-stream] queuing strip-user-message: "${transcript.slice(0, 50)}"`);
      state._pendingStripUserMessage = transcript;
    } else {
      _clearStripBusyCapsule();
    }

    const _pillCanNarrate = !state.pillHiddenWhenIdle
      && state.miniStripWindow && !state.miniStripWindow.isDestroyed()
      && state.miniStripWindow.isVisible()
      && state.pillViewMode !== 'expanded';
    state._deferStripExpand = !!_pillCanNarrate;
    state._pillBusyTurn = myTurn;
    if (!_pillCanNarrate) {
      windowManager.expandStrip(store, { screenContext: "", mode: mode || "command" });
    } else {
      console.log('[pill-busy] narrating in the pill — strip expand deferred to first answer chunk');
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        const _echo = (transcript || '').trim().replace(/\s+/g, ' ');
        state.miniStripWindow.webContents.send('pill-status', {
          phase: 'thinking',
          label: _echo ? (_echo.length > 44 ? _echo.slice(0, 44) + '…' : _echo) : 'Gathering your context…',
        });
      }
    }

    const hlText = highlightedText || state.pendingScreenContext || '';
    if (hlText && typeof hlText === 'string') state.lastHighlightText = hlText;
    if (hlText && state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send('strip-screen-context', hlText);
    }

    const MATCHER_TIMEOUT_MS = 400;
    const matcherRace = transcript
      ? Promise.race([
          conversationMatcher.findMatch(transcript),
          new Promise(resolve => setTimeout(() => resolve(null), MATCHER_TIMEOUT_MS)),
        ])
      : Promise.resolve(null);

    const fileCtxForStream = state.pendingFileContext;
    state.pendingFileContext = null;

    let _preExtractedText = null;
    let _preExtractMode = 'unknown';
    let _preExtractUnreadApps = false;
    let _preExtractPicture = null;
    const _textExtractPromise = (async () => {
      if (fileCtxForStream || !state.selectedAppSpecs?.length) return null;

      const getMode = state.getAppExtractMode || (() => null);
      const modes = state.selectedAppSpecs.map(a => getMode(a.hwnd || a.appName));
      const allScreenshot = modes.every(m => m === 'screenshot');
      if (allScreenshot) {
        console.log('[QM pill] probe says all apps need screenshot — skipping text extraction');
        _preExtractMode = 'screenshot';
        return null;
      }

      try {
        const candidates = state.selectedAppSpecs
          .filter(a => getMode(a.hwnd || a.appName) !== 'screenshot');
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

    let effectivePrior = pillConversation;
    let matchedConv = null;
    let effectiveTranscript = transcript;

    const userHighlight = highlightedText || state.pendingHighlightedText || '';
    if (userHighlight && userHighlight.length < 2000) {
      effectiveTranscript = `[User's highlighted/selected text: "${userHighlight}"]\n\n${transcript}`;
    }
    state.pendingHighlightedText = null;

    if (autoMatch && autoMatch.id !== currentMatchId) {
      matchedConv = autoMatch;
      effectivePrior = (autoMatch.messages || []).map(m => ({ role: m.role, content: m.content }));
      state.lastImportedConversationMeta = { id: autoMatch.id, title: autoMatch.title, source: autoMatch.source };

      const explicitCtx = highlightedText || (typeof sc === "string" ? sc : "");
      if (explicitCtx) {
        effectiveTranscript = `[Current context: "${explicitCtx.slice(0, 800)}"]\n\n${transcript}`;
      }
    } else if (autoMatch && autoMatch.id === currentMatchId) {
      matchedConv = autoMatch;
    }

    const sendToStrip = (channel, data) => {
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send(channel, data);
      }
    };

    const _endPillBusy = () => {
      if (state._pillBusyTurn === myTurn) {
        state._pillBusyTurn = 0;
        sendToStrip('pill-busy-end');
        try { windowManager.resetPillWidth(); } catch {}
      }
      if (!_isCurrentTurn() || !state._deferStripExpand) return false;
      state._deferStripExpand = false;
      return true;
    };
    const _revealStripForAnswer = (why) => {
      _clearStripBusyCapsule();
      if (!_endPillBusy()) return;
      if (!state.miniStripWindow || state.miniStripWindow.isDestroyed()) return;
      console.log(`[pill-busy] answer ready (${why}) — expanding strip`);
      if (state.miniStripWindow.isMinimized()) state.miniStripWindow.restore();
      if (state.pillViewMode !== 'expanded') {
        try { windowManager.expandStrip(store, { mode: mode || 'command' }); } catch {}
      }
    };

    if (fileCtxForStream) sendToStrip("strip-clear-file");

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
        let _turnSources = null;
        let _turnSaved = false;
        let _turnFile = null;
        const _fixedFile = require('../lib/fixedFile');
        const _turnPictures = require('./pictures').tracker();
        let intent = "general";
        let shouldPaste = false;
        let _assistantActed = false;

        state.lastConversation = effectivePrior.slice();
        const userHistoryContent = fileCtxForStream
          ? `[File: ${fileCtxForStream.name}] ${transcript || ""}`.trim()
          : transcript;
        if (userHistoryContent) state.lastConversation.push({ role: "user", content: userHistoryContent, ts: Date.now() });


        const isFollowUp = effectivePrior.length > 0;
        const contextForAI = matchedConv ? "" : sc;

        let aiScreenContext = isFollowUp ? contextForAI : sc;
        {
          const _read = aiScreenContext;
          aiScreenContext = require('../lib/contextBudget').trimScreenContext(aiScreenContext);
          if (aiScreenContext !== _read) console.log(`[QM pill] Screen context cut to the budget (${_read.length} chars read)`);
        }
        if (state.screenContextEnabled === false && aiScreenContext && typeof aiScreenContext !== 'string') {
          console.log('[QM pill] Screen Context is off — screen capture discarded');
          aiScreenContext = '';
        }
        const _voiceHasExplicit = (state.selectedAppSpecs?.length > 0)
          || (typeof highlightedText === 'string' && highlightedText.trim().length > 0);
        const _screenRef = require('../lib/screenRef');
        const _vFgSig = _screenRef.fgSignature(_screenRef.currentFgApp(state.recentApps, state.currentFocusedExe));
        const _vPrevSig = (state.lastContextFgSigBy && state.lastContextFgSigBy.strip) || null;
        const _vScreenChanged = !!(_vFgSig && _vPrevSig && _vFgSig !== _vPrevSig);
        const _vFollowUpForGate = _screenRef.followUpForGate({
          isFollowUp, screenChanged: _vScreenChanged, screenCtxOn: state.screenContextChipOn === true,
        });
        if (_vFgSig) state.lastContextFgSigBy = { ...(state.lastContextFgSigBy || {}), strip: _vFgSig };
        const _vScreenText = typeof aiScreenContext === 'string' ? aiScreenContext
          : (aiScreenContext && typeof aiScreenContext.text === 'string' ? aiScreenContext.text : '');
        if (!_voiceHasExplicit && !_screenRef.commandReferencesScreen(effectiveTranscript, { isFollowUp: _vFollowUpForGate })
            && !_screenRef.namesScreenContent(effectiveTranscript, _vScreenText)) {
          if (aiScreenContext) console.log(`[QM pill] Screen context skipped — ${isFollowUp ? 'follow-up' : 'voice query'} does not reference the screen`);
          aiScreenContext = '';
        }
        if (state.screenContextEnabled === false && !_voiceHasExplicit && !aiScreenContext && !fileCtxForStream
            && _screenRef.commandReferencesScreen(effectiveTranscript, { isFollowUp: _vFollowUpForGate })) {
          aiScreenContext = require('../lib/contextRules').SCREEN_CONTEXT_OFF_MARKER;
        }
        const _hotkeyText = (aiScreenContext && typeof aiScreenContext !== 'string'
          && typeof aiScreenContext.text === 'string' && aiScreenContext.text.trim())
          ? aiScreenContext.text.trim() : undefined;
        const aiPayload = {
          command:             effectiveTranscript,
          sourceChips:         true,
          screenContext:       typeof aiScreenContext === 'string' ? aiScreenContext : _hotkeyText,
          appName:             getFocusedAppName(),
          styleSettings:       store.get('styleSettings') || undefined,
          styleContext:        _focusedStyleContext(),
          conversationHistory: isFollowUp ? effectivePrior : [],
          conversationId:      state.lastActiveConversationId || null,
          preferredModel:      store.get('preferredModel', store.get('stripSettings', {}).preferredModel || 'auto'),
          ...require('./assistant').requestFields(),
        };
        if (aiScreenContext && typeof aiScreenContext !== 'string' && aiScreenContext.imageBuffer) {
          aiPayload.screenCapture = {
            data: aiScreenContext.imageBuffer.toString('base64'),
            mimeType: aiScreenContext.mimeType,
          };
        }
        if (fileCtxForStream && fileCtxForStream.type === "image") {
          const allImages = fileCtxForStream._allImages || [fileCtxForStream];
          aiPayload.attachImages = allImages.map(img => ({ data: img.base64, mimeType: img.mimeType }));
          if (!state.selectedAppSpecs?.length) { aiPayload.screenContext = undefined; delete aiPayload.screenCapture; }
        } else if (fileCtxForStream) {
          aiPayload.fileText = fileCtxForStream.content;
          aiPayload.fileName = fileCtxForStream.name;
        } else if (state.lastAttachedImages && (Date.now() - state.lastAttachedImages.ts) < 30000) {
          aiPayload.attachImages = state.lastAttachedImages.images;
          console.log(`[QM pill] recovered ${state.lastAttachedImages.images.length} pasted image(s) from main-side latch`);
        }
        state.lastAttachedImages = null;

        console.log('[QM pill] selectedAppSpecs:', state.selectedAppSpecs?.length ?? 0, 'specs:', state.selectedAppSpecs?.map(a => a.displayName).join(', ') || 'none');
        const _docAttach = fileCtxForStream && fileCtxForStream.type !== 'image';
        if (!_docAttach && state.selectedAppSpecs?.length > 0) {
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

          const _isCodeEditor = (state.selectedAppSpecs || []).some(a =>
            /visual studio code|vs ?code|cursor|windsurf|zed\b|sublime text|jetbrains|intellij|pycharm|webstorm/i
              .test(`${a.displayName || ''} ${a.name || ''} ${a.appName || ''}`));
          const textLen = typeof aiPayload.screenContext === 'string' ? aiPayload.screenContext.length : 0;
          if (textLen < 200 || _isCodeEditor || _preExtractUnreadApps) {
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

          if (_preExtractPicture && _preExtractPicture.imageBuffer) {
            const imgs = aiPayload.screenCaptures
              ? [...aiPayload.screenCaptures]
              : (aiPayload.screenCapture ? [aiPayload.screenCapture] : []);
            imgs.push({ data: _preExtractPicture.imageBuffer.toString('base64'), mimeType: _preExtractPicture.mimeType });
            if (imgs.length === 1) { aiPayload.screenCapture = imgs[0]; delete aiPayload.screenCaptures; }
            else { aiPayload.screenCaptures = imgs; delete aiPayload.screenCapture; }
          }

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
          if (process.platform === 'darwin' && !aiPayload.screenCapture && (typeof aiPayload.screenContext !== 'string' || aiPayload.screenContext.length < 200)) {
            try {
              const hint = require('../lib/macCapture').macPermissionHint();
              if (hint) aiPayload.screenContext = `${aiPayload.screenContext}\n\n${hint}`;
            } catch {}
          }

          if (_curScreenText) {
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
        const stream = streamAICommand(aiPayload, undefined, {
          onAlive: () => { if (!_cancelled() && _isCurrentTurn()) sendToStrip('strip-stream-alive', {}); },
        });
        let _firstEventLogged = false;

        for await (const event of stream) {
          if (event.type === 'stream_req') {
            _myReq = event.req;
            if (_isCurrentTurn()) state.activeAiStreamReq = event.req;
            if (_cancelled()) _dropMyReq();
            continue;
          }
          if (!_isCurrentTurn()) {
            console.log(`[startStreaming] turn ${myTurn} superseded by ${state.pillTurnSeq} — dropping the rest of this answer`);
            _dropMyReq();
            break;
          }
          if (_cancelled()) {
            _dropMyReq();
            break;
          }
          if (!_firstEventLogged) {
            console.log(`[TIMING] first SSE event (${event.type}): ${Date.now() - _streamT0}ms after streamAICommand call`);
            _firstEventLogged = true;
          }
          if (event.type !== 'chunk') {
            console.log("[startStreaming] event:", event.type, event.type === 'error' ? (event.error || event.message) : '');
          }
          if (event.type === "error") {
            const e = new Error(event.error || event.message || "Something went wrong");
            e.code = event.code || null;
            throw e;
          }
          if (event.type === "intent") {
            intent = event.intent;
            shouldPaste = !!event.paste || (!!hlText && store.get('stripSettings', {}).autoReplace === true);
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
            const _s = Array.isArray(event.sources) ? event.sources : [];
            console.log(`[sources] n=${_s.length}`
              + (_s.length ? ` shape=${Number.isFinite(_s[0].n) ? 'normalized' : 'legacy(no n)'}` : '')
              + (_s.length ? ` → ${_s.slice(0, 4).map(x => (x && (x.domain || x.url)) || '?').join(', ')}` : ''));
            sendToStrip("strip-sources", { sources: event.sources });
            _turnSources = event.sources;
            if (_turnSaved) {
              try {
                for (let i = state.lastConversation.length - 1; i >= 0; i--) {
                  if (state.lastConversation[i].role === 'assistant') {
                    state.lastConversation[i].sources = event.sources;
                    break;
                  }
                }
              } catch { }
            }
          } else if (event.type === "chunk") {
            _revealStripForAnswer('first chunk');
            fullResult += event.content;
            sendToStrip("strip-stream-chunk", { chunk: event.content });
          } else if (event.type === "done") {
            _revealStripForAnswer('done');
            fullResult = _fixedFile.withFixedFile(fullResult, _turnFile);
            const displayResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
            if (shouldPaste && (_assistantActed || require('./assistant').replyHasAssistantAction(fullResult))) shouldPaste = false;
            const _srcs = _turnSources && _turnSources.length ? { sources: _turnSources } : {};
            if (transcript) state.lastConversation.push({ role: "assistant", content: fullResult, ts: Date.now(), ..._srcs });
            if (transcript) _turnPictures.attach(fullResult, state.lastConversation);
            _turnSaved = true;
            if (mode === "command") state.lastScreenContext = scDisplay;

            if (matchedConv && transcript && fullResult) {
              conversationMatcher.appendExchange(matchedConv.id, transcript, fullResult);
            }

            if (!state.sessionStartTime) state.sessionStartTime = new Date().toISOString();
            if (userHistoryContent) {
              state.sessionMessages.push({ role: 'user', content: userHistoryContent, ts: Date.now() });
              state.sessionMessages.push({ role: 'assistant', content: fullResult, ts: Date.now(), ..._srcs });
              _turnPictures.attach(fullResult, state.sessionMessages);
            }

            saveToChatHistory(scDisplay);

            if (transcript && fullResult && state.mainWindow && !state.mainWindow.isDestroyed()) {
              state.mainWindow.webContents.send("dictation-result", { transcript, result: displayResult, intent });
            }

            sendToStrip("strip-stream-done", {
              result: displayResult,
              intent,
              paste: shouldPaste,
              conversationHistory: state.lastConversation,
              cut: !!event.cut,
              continuable: event.continuable !== false,
            });
          } else if (event.type === "action") {
            const _assistant = require('./assistant');
            if (_assistant.isAssistantAction(event.action)) {
              _assistantActed = true;
              _assistant.logAction(event.action, 'voice');
              _assistant.handleStreamAction(event.action, (r) => sendToStrip("strip-assistant-result", r), _assistant.stripSurface());
            } else {
              _revealStripForAnswer('action card');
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
            if (state._pillBusyTurn === myTurn && state._deferStripExpand) {
              sendToStrip('pill-status', { phase: 'model', model: event.model, label: `Using ${event.model}…` });
            }
            sendToStrip("strip-model-used", { model: event.model });
          } else if (event.type === "premium_exhausted") {
            sendToStrip("strip-premium-exhausted", { model: event.model, resetsAt: event.resetsAt, canBuy: !!event.canBuy });
          } else if (event.type === "file_ready") {
            _revealStripForAnswer('file ready');
            _turnFile = event.file;
            fullResult = _fixedFile.withFixedFile(fullResult, _turnFile);
            if (_turnSaved && _fixedFile.keepInSaved(_turnFile, state.sessionMessages, state.lastConversation)) saveToChatHistory(scDisplay);
            sendToStrip("strip-file-ready", event.file);
          } else if (event.type === "picture") {
            if (_turnPictures.add(event.picture)) {
              _revealStripForAnswer('picture');
              sendToStrip("strip-picture", { picture: event.picture });
            }
          } else if (event.type === "images") {
            _revealStripForAnswer('images');
            sendToStrip("strip-search-images", { images: event.images });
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
            sendToStrip("strip-reminder-action", { action: event.type, reminder: event.reminder });
            state.sendToWindow(state.mainWindow, 'overlay-chat:reminder-action', { action: event.type, reminder: event.reminder });
          } else if (event.type === "task_created" || event.type === "task_updated" || event.type === "task_stopped" || event.type === "task_failed") {
            sendToStrip("strip-task-action", { action: event.type, task: event.task || null, code: event.code || null, message: event.message || null });
            if (event.type !== "task_failed") {
              state.sendToWindow(state.mainWindow, 'tasks:changed', {});
              try { require('./tasks').poke(); } catch {}
            }
          } else if (event.type === "note_created" || event.type === "note_updated" || event.type === "note_deleted") {
            sendToStrip("strip-note-action", { action: event.type, note: event.note });
            state.sendToWindow(state.mainWindow, 'overlay-chat:note-action', { action: event.type, note: event.note });
            require('./notes').broadcastNoteAction(event);
          } else if (event.type === "dictionary_added") {
            try { if (state.applyDictionaryServerAdd) state.applyDictionaryServerAdd(event.entry); } catch {}
          } else if (event.type === "rule_suggested" || event.type === "rule_created" || event.type === "rule_updated" || event.type === "rule_deleted") {
            sendToStrip("strip-rule-action", { action: event.type, rule: event.rule });
            state.sendToWindow(state.mainWindow, 'overlay-chat:rule-action', { action: event.type, rule: event.rule });
          } else if (event.type === "status") {
            if (state._pillBusyTurn === myTurn && state._deferStripExpand) sendToStrip('pill-status', { phase: event.phase, label: event.label });
            if (!event.step) sendToStrip("strip-status", { phase: event.phase, label: event.label });
          } else if (event.type === "step") {
            sendToStrip("strip-step", event.step);
          }
        }
      } catch (err) {
        console.error("[startStreaming] ERROR:", err.message);
        const _limitOnPill = !!err.code && require('../lib/planLimitNotice').isPlanLimitCode(err.code)
          && state.pillViewMode !== 'expanded' && !state.stripMorphing;
        let _refusedTranscript = null;
        if (_limitOnPill) {
          const _p = state._pendingStripUserMessage;
          if (typeof _p === 'string') { _refusedTranscript = _p; state._pendingStripUserMessage = null; }
          _clearStripBusyCapsule();
          _endPillBusy();
        } else {
          _revealStripForAnswer('error');
        }
        sendToStrip("strip-stream-error", {
          message: err.message || "Something went wrong",
          code: err.code || null,
          transcript: _refusedTranscript,
        });
        notifyPlanLimit(err.code);
      } finally {
        _clearStripBusyCapsule();
        _dropMyReq();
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
      state._pillBusyTurn = 0;
      _clearStripBusyCapsule();
    }
  });
}

module.exports = { register, pauseMedia, resumeMedia, captureFieldContext: _captureFieldContext, getFocusedAppName: _getFocusedAppName, notify, notifyPlanLimit };
