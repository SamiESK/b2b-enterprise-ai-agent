'use strict';

/**
 * ipc/assistant.js — QuickMind Assistant's main-process side (ADR 0025, first
 * slice: text someone).
 *
 *   - THE OVERLAY WINDOW: transparent, click-through, above everything, over
 *     one display. It draws only the hand: where QuickMind is acting. It
 *     exists only while a run is live: made when a run begins, destroyed
 *     after. With the Assistant off it is never made.
 *   - THE CONVERSATION the run came from (stripSurface, chatSurface): the
 *     strip, or the main window's chat. The run shows there as a card under
 *     the answer, with its steps, questions and confirmations, and the pill
 *     follows it. Answers are taken only from that window: no other window
 *     can answer a question or say yes to a send.
 *   - handleStreamAction: the one entry a command stream uses when the server
 *     proposes an Assistant action (ipc/strip.js, ipc/pill.js,
 *     ipc/conversations.js). The run itself is lib/assistant/controller.js.
 */

const path = require('path');
const { BrowserWindow, ipcMain, screen } = require('electron');
const state = require('../lib/appState');
const policy = require('../lib/assistant/policy');
const { createController } = require('../lib/assistant/controller');
const { createMacHands } = require('../lib/assistant/macHands');
const { createDesktopHands } = require('../lib/assistant/desktopHands');
const { createUserActivity } = require('../lib/assistant/userActivity');
const { assistantAvailable } = require('../lib/assistant/availability');

const _isMac = process.platform === 'darwin';
const TRANSCRIBE_TIMEOUT_MS = 15000;
const MAX_ANSWER_AUDIO = 5 * 1024 * 1024;   // ~9 s of speech is ~100 KB; anything near this is not an answer

let _store = null;
let _api = {};
let _controller = null;

// ── the overlay window ──────────────────────────────────────────────────────

let _win = null;
let _ready = null;          // resolves true once the page has said ready
let _readyResolve = null;
let _isReady = false;
let _queue = [];            // events sent before the page was ready
let _closeTimer = null;

/** The display the run starts on: the pill's, else the cursor's. */
function _startDisplay() {
  try {
    if (state.floatingPillLastDisplayId != null) {
      const d = screen.getAllDisplays().find((x) => x.id === state.floatingPillLastDisplayId);
      if (d) return d;
    }
  } catch {}
  try { return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()); } catch {}
  return screen.getPrimaryDisplay();
}

function _fromOverlay(e) {
  return !!(_win && !_win.isDestroyed() && e && e.sender === _win.webContents);
}

function _open() {
  if (_closeTimer) { clearTimeout(_closeTimer); _closeTimer = null; }
  if (_win && !_win.isDestroyed()) return _ready;
  _isReady = false;
  _queue = [];
  _ready = new Promise((resolve) => { _readyResolve = resolve; });
  const wa = _startDisplay().workArea;
  const win = new BrowserWindow({
    x: wa.x, y: wa.y, width: wa.width, height: wa.height,
    show: false, frame: false, transparent: true, backgroundColor: '#00000000',
    alwaysOnTop: true, skipTaskbar: true, resizable: false, movable: false,
    // Never takes focus: it only draws the hand. The user's turn is in the
    // conversation (the strip, or the main window's chat).
    focusable: false, hasShadow: false, fullscreenable: false,
    minimizable: false, maximizable: false,
    // An NSPanel is what shows over a fullscreen app's Space without
    // activating QuickMind (see the anchor grid in lib/windowManager.js).
    ...(_isMac ? { type: 'panel' } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload-assistant.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // It paints while it is never the key window, which Chromium throttles.
      backgroundThrottling: false,
    },
  });
  require('../lib/windowList').keepOutOfWindowList(win);   // not a window of its own (lib/windowList.js)
  _win = win;
  // setAlwaysOnTop resets the collection behaviour, so all-Spaces goes on
  // both sides of it; skipTransformProcessType avoids an app-wide Dock blink.
  if (_isMac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setAlwaysOnTop(true, 'screen-saver', 2);   // above the pill (level 1): the hand leaves from it
  if (_isMac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setIgnoreMouseEvents(true);   // nothing on it takes the mouse, not even moves
  win.on('closed', () => {
    if (_win !== win) return;
    _win = null;
    _isReady = false;
    if (_readyResolve) { _readyResolve(false); _readyResolve = null; }
    _ready = null;
  });
  win.webContents.on('render-process-gone', () => { try { if (!win.isDestroyed()) win.destroy(); } catch {} });
  win.loadFile(path.join(__dirname, '..', 'assistant-overlay.html')).catch(() => {
    try { if (!win.isDestroyed()) win.destroy(); } catch {}
  });
  // A page that never says ready must not hold the run.
  const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 6000));
  return Promise.race([_ready, timeout]);
}

function _send(ev) {
  if (!_win || _win.isDestroyed()) return;
  if (!_isReady) { _queue.push(ev); return; }
  try { _win.webContents.send('assistant:event', ev); } catch {}
}

/**
 * A screen rect → the page's coordinates. When it is on another display, the
 * overlay moves there first, so the hand can reach what it points at.
 */
function _toLocal(rect) {
  const win = _win;
  if (!rect || !win || win.isDestroyed()) return null;
  let b = win.getBounds();
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  if (!(cx >= b.x && cx < b.x + b.width && cy >= b.y && cy < b.y + b.height)) {
    try {
      win.setBounds(screen.getDisplayNearestPoint({ x: Math.round(cx), y: Math.round(cy) }).workArea);
      b = win.getBounds();
    } catch {}
  }
  return { x: Math.round(rect.x - b.x), y: Math.round(rect.y - b.y), w: Math.round(rect.w), h: Math.round(rect.h) };
}

/** Where the hand leaves from and comes home to: the pill, in page coordinates. */
function _launch() {
  const win = _win;
  if (!win || win.isDestroyed()) return {};
  const b = win.getBounds();
  let from = { x: Math.round(b.width / 2), y: b.height - 40 };
  try {
    const p = require('../lib/windowManager').pillScreenRect();
    const x = p.x + p.width / 2 - b.x;
    const y = p.y + p.height / 2 - b.y;
    if (x >= 0 && x <= b.width && y >= 0 && y <= b.height) from = { x: Math.round(x), y: Math.round(y) };
  } catch {}
  // Rest a little way into the screen from the pill, whichever edge it is on.
  const rest = { x: from.x, y: from.y > b.height / 2 ? from.y - 150 : from.y + 150 };
  return { from, rest, home: from };
}

/**
 * The overlay only draws the hand, so it never takes the mouse: fully
 * click-through from the moment it is made (_open), clicking and typing
 * included. Kept as the controller's hook for that moment.
 */
function _passThrough() {}

/** Destroy the overlay once the outcome has had `afterMs` on screen. */
function _close(afterMs) {
  if (_closeTimer) clearTimeout(_closeTimer);
  _closeTimer = setTimeout(() => {
    _closeTimer = null;
    if (_controller && _controller.isRunning()) return;   // a new run took it over
    const win = _win;
    _win = null;
    _isReady = false;
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
  }, Math.max(0, afterMs | 0));
}

// ── settings ────────────────────────────────────────────────────────────────

function _settings() {
  const get = (k) => { try { return _store && _store.get(k); } catch { return undefined; } };
  return {
    // Unreleased (availability.js): off, whatever was saved.
    enabled: assistantAvailable() && get('assistantEnabled') === true,
    speak: get('assistantSpeakQuestions') !== false,
    listen: get('assistantMicAnswers') !== false,
  };
}

// ── the entry the command streams use ───────────────────────────────────────

/**
 * Is this proposed action the Assistant's? By provider, or by a type only the
 * Assistant has (an older server can leave the provider off): either way it
 * must never reach a confirm card that posts it to the server.
 */
function isAssistantAction(action) {
  if (!action || typeof action !== 'object') return false;
  if (action.provider === 'assistant') return true;
  return typeof action.type === 'string' && Object.prototype.hasOwnProperty.call(policy.ACTIONS, action.type);
}

// ── the conversation a run came from ────────────────────────────────────────
// A run shows itself where its command was asked (src/shared/assistant-
// surface.js): the strip, for typed and spoken commands alike, or the main
// window's chat. Each adapter is { kind, webContents(), send(ev), focus(on) }.

let _runSurface = null;   // the live run's conversation: the only window that may answer it

function _fromSurface(e) {
  let wc = null;
  try { wc = _runSurface ? _runSurface.webContents() : null; } catch { wc = null; }
  return !!(wc && e && e.sender === wc);
}

function _fromStrip(e) {
  const w = state.miniStripWindow;
  return !!(w && !w.isDestroyed() && e && e.sender === w.webContents);
}

const _isPrompt = (ev) => !!ev && (ev.type === 'ask' || ev.type === 'confirm');

/**
 * The user's turn has the keyboard in `win`; after it, the keyboard goes back
 * to the app they were in ([NSApp deactivate], the magic dot's way), so the
 * conversation never leaves QuickMind in front of the app being worked in.
 */
function _focusWindow(win, on) {
  if (!win || win.isDestroyed()) return;
  try {
    if (on) {
      win.focus();
    } else if (win.isFocused()) {
      const r = _isMac ? require('../lib/backdrop').deactivateApp() : null;
      if (!(r && r.ok)) win.blur();
    }
  } catch { /* the window went away */ }
}

/** The strip: a question or a confirmation opens it if it is folded into the pill. */
function stripSurface() {
  const win = () => (state.miniStripWindow && !state.miniStripWindow.isDestroyed() ? state.miniStripWindow : null);
  return {
    kind: 'strip',
    webContents: () => { const w = win(); return w ? w.webContents : null; },
    send(ev) {
      const w = win();
      if (!w) return;
      if (_isPrompt(ev)) {
        try { if (w.isMinimized()) w.restore(); } catch { /* not minimizable */ }
        if (state.pillViewMode !== 'expanded') {
          try { require('../lib/windowManager').expandStrip(_store, { mode: 'command' }); } catch { /* the strip shows it when it next opens */ }
        }
      }
      try { w.webContents.send('strip-assistant-event', ev); } catch { /* the page is reloading */ }
    },
    focus(on) { _focusWindow(win(), on); },
  };
}

/** The main window's chat, where the command was typed. */
function chatSurface(win) {
  const live = () => (win && !win.isDestroyed() ? win : null);
  return {
    kind: 'chat',
    webContents: () => { const w = live(); return w ? w.webContents : null; },
    send(ev) {
      const w = live();
      if (!w) return;
      if (_isPrompt(ev)) { try { if (w.isMinimized()) w.restore(); } catch { /* not minimizable */ } }
      try { w.webContents.send('overlay-chat:assistant-event', ev); } catch { /* the page is reloading */ }
    },
    focus(on) { _focusWindow(live(), on); },
  };
}

/**
 * Run a proposed Assistant action from the conversation `surface` (one of the
 * adapters above) and hand its outcome to `report`. Never throws; never
 * blocks the stream that called it.
 */
function handleStreamAction(action, report, surface) {
  const done = (result) => { try { if (typeof report === 'function') report(result); } catch {} return result; };
  if (!_controller) {
    return Promise.resolve(done({ status: 'refused', message: 'QuickMind Assistant isn’t available in this version.' }));
  }
  // The window that may answer is this run's, set only when this run is the
  // one that starts: a second proposal is refused and must not take it over.
  const mine = surface && !_controller.isRunning() ? surface : null;
  if (mine) _runSurface = mine;
  const release = () => { if (mine && _runSurface === mine && !_controller.isRunning()) _runSurface = null; };
  return _controller.run(action, { surface }).then(
    (res) => { release(); return done(res); },
    (e) => { release(); return done({ status: 'failed', message: 'Something went wrong, so nothing was sent.', error: e && e.message }); },
  );
}

/**
 * Does this reply propose an Assistant action? Then its stream-done must not
 * paste: the reply's one sentence ("Texting Sam now.") is not text for the
 * user's app, and the event for the reply's own action arrives only after
 * done. (One the server recovered by a retry arrives before done; the
 * surfaces mark that one themselves, `_assistantActed`.)
 */
function replyHasAssistantAction(text) {
  return policy.replyHasAssistantAction(text);
}

/** The command request's report of the Assistant (policy.requestFields). */
function requestFields() {
  return policy.requestFields(_store, process.platform, assistantAvailable());
}

// ── what the log says about each command ────────────────────────────────────
// 2026-10-11: "open textedit and type…" did nothing, and the log could not say
// why: not whether the Assistant was reported, what the server offered, or
// whether an action came back. Each command now leaves those lines.

/** Whether this command's request reported the Assistant (its payload). */
function logRequest(payload) {
  const a = payload && payload.assistant;
  if (a && Array.isArray(a.actions) && a.actions.length) {
    console.log(`[assistant] on: this request offers ${a.actions.join(', ')}`);
    return;
  }
  let on = false;
  try { on = !!_store && _store.get('assistantEnabled') === true; } catch { on = false; }
  console.log(on
    ? `[assistant] on, but not on ${process.platform}: nothing offered`
    : '[assistant] off (Settings › Assistant): nothing offered');
}

/** The server's `assistant_offer` event: what it offered the model, and why not. */
function logOffer(ev) {
  const offered = Array.isArray(ev && ev.offered) ? ev.offered : [];
  if (!offered.length) {
    const why = ev && ev.reason === 'plan' ? 'it is not on this plan' : 'none of them fit this request';
    console.log(`[assistant] the server offered nothing: ${why}`);
    return;
  }
  console.log(`[assistant] the server offered ${offered.join(', ')}; it reads this request as ${(ev && ev.asked) || 'none of them'}`);
}

/** An Assistant action arrived on a stream: say so, then run it. */
function logAction(action, surface) {
  console.log(`[assistant] ${(action && action.type) || 'an action'} came back from the ${surface} request`);
}

// ── registration ────────────────────────────────────────────────────────────

/**
 * The hands for one run: osascript's (macHands) and the main process's
 * (desktopHands), one object. The paste and copy keys are macHands' Cmd+V and
 * Cmd+C; the clipboard is marked busy while the Assistant types or copies
 * through it, so the clipboard watch in lib/shortcuts.js does not mistake it
 * for the user.
 */
// Is the user using the Mac? A run pauses while they are (userActivity.js).
// uiohook reports every input event; the hands' own input is marked as
// QuickMind's, so a click Buddy makes is never mistaken for the user.
const _activity = createUserActivity();
let _listening = false;
function _listenForUser() {
  if (_listening) return;
  _listening = true;
  try {
    const { uIOhook } = require('uiohook-napi');
    for (const ev of ['mousemove', 'wheel', 'mousedown', 'keydown']) uIOhook.on(ev, () => _activity.input());
  } catch (e) { console.warn('[assistant] cannot watch for the user:', e && e.message); }
}

// The hands that make input. Each runs as QuickMind's own (see above).
const OWN_INPUT = ['click', 'key', 'scroll', 'moveCursor', 'typeText', 'selectedText', 'newTextEditDocument', 'newNote', 'sendMessage'];

function _hands(hooks) {
  const mac = createMacHands(hooks);
  const desktop = createDesktopHands({
    pasteKey: () => mac.key('cmd+v'),
    copyKey: () => mac.key('cmd+c'),
    recentApps: () => state.recentApps || [],
    setClipboardBusy: (on) => { state.clipboardBusy = !!on; },
  });
  const hands = { ...mac, ...desktop };
  for (const name of OWN_INPUT) {
    const fn = hands[name];
    if (typeof fn === 'function') hands[name] = (...args) => _activity.own(() => fn(...args));
  }
  return hands;
}

function register({ store, transcribeAudioViaAPI, synthesizeSpeechViaAPI, agentStep } = {}) {
  _store = store;
  _api = { transcribeAudioViaAPI, synthesizeSpeechViaAPI, agentStep };
  // Nothing listens for the user's input while the Assistant is unreleased.
  if (assistantAvailable()) _listenForUser();
  _controller = createController({
    overlay: { open: _open, send: _send, toLocal: _toLocal, launch: _launch, close: _close, passThrough: _passThrough },
    available: assistantAvailable,
    userActivity: _activity,
    escape: {
      claim: (owner, onEscape) => require('../lib/shortcuts').claimEscape(owner, onEscape),
      release: (owner) => require('../lib/shortcuts').releaseEscape(owner),
      // The Assistant's own Esc (closing an app's Find): the app gets it, and
      // it is not read as the user's stop (lib/ownKeys.js).
      pressOwn: (press) => require('../lib/shortcuts').pressOwnEscape(press),
    },
    hands: _hands,
    // Looking and clicking: every look is answered by the server (POST
    // /api/agent/step), which holds the model, its key, the metering and the
    // limits (invariants 3 and 4).
    agent: { step: (body) => (_api.agentStep ? _api.agentStep(body) : Promise.reject(new Error('unavailable'))) },
    settings: _settings,
    log: (...a) => console.log(...a),
  });

  ipcMain.on('assistant:ready', (e) => {
    if (!_fromOverlay(e)) return;
    const win = _win;
    _isReady = true;
    try { win.showInactive(); } catch {}
    const queued = _queue;
    _queue = [];
    for (const ev of queued) { try { win.webContents.send('assistant:event', ev); } catch {} }
    if (_readyResolve) { _readyResolve(true); _readyResolve = null; }
  });

  // The user's answers come from the conversation the run is in, and only
  // from it: no other window can answer a question or say yes to a send.
  ipcMain.on('assistant:answer', (e, payload) => {
    if (!_fromSurface(e) || !payload || typeof payload !== 'object') return;
    _controller.answer(payload.id, payload);
  });
  ipcMain.on('assistant:confirm-result', (e, payload) => {
    if (!_fromSurface(e) || !payload || typeof payload !== 'object') return;
    _controller.confirmResult(payload.id, payload);
  });
  ipcMain.on('assistant:activity', (e) => { if (_fromSurface(e)) _controller.activity(); });
  // Stopping is always safe: the run's conversation, and the pill (the strip
  // window) whatever the run came from.
  ipcMain.on('assistant:stop', (e) => { if (_fromSurface(e) || _fromStrip(e)) _controller.stop('user'); });

  // A spoken answer. The server meters it like any transcription; the user's
  // dictionary and the question's own choices bias it toward the right names.
  ipcMain.handle('assistant:transcribe', async (e, { audio, mimeType, hints } = {}) => {
    if (!_fromSurface(e)) return { error: 'not_allowed' };
    if (!_controller.isRunning()) return { error: 'not_running' };
    if (!_api.transcribeAudioViaAPI) return { error: 'unavailable' };
    const buf = audio ? Buffer.from(audio) : null;
    if (!buf || !buf.length) return { error: 'no_audio' };
    if (buf.length > MAX_ANSWER_AUDIO) return { error: 'too_long' };
    const words = [];
    try { for (const d of (_store.get('dictionary', []) || [])) if (d && d.word) words.push(String(d.word)); } catch {}
    for (const h of (Array.isArray(hints) ? hints : [])) if (typeof h === 'string' && h.trim()) words.push(h.trim().slice(0, 60));
    try {
      const result = await Promise.race([
        _api.transcribeAudioViaAPI(buf, String(mimeType || 'audio/webm'), { clean: false, language: 'en', dictionaryWords: words.slice(0, 100) }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), TRANSCRIBE_TIMEOUT_MS)),
      ]);
      return { text: String((result && (result.text || result.rawText)) || '').trim() };
    } catch (err) {
      return { error: String((err && err.message) || 'transcribe_failed').slice(0, 200) };
    }
  });

  // A question, said out loud (Aura, through the server; metered there).
  ipcMain.handle('assistant:speak', async (e, { text } = {}) => {
    if (!_fromSurface(e)) return { error: 'not_allowed' };
    if (!_controller.isRunning()) return { error: 'not_running' };
    const t = String(text || '').trim().slice(0, 400);
    if (!t || !_api.synthesizeSpeechViaAPI) return { error: 'unavailable' };
    try {
      const { audioBase64, mime } = await _api.synthesizeSpeechViaAPI(t);
      return audioBase64 ? { audioBase64, mime } : { error: 'no_audio' };
    } catch (err) {
      return { error: String((err && err.message) || 'tts_failed').slice(0, 200) };
    }
  });
}

module.exports = {
  register, isAssistantAction, handleStreamAction, stripSurface, chatSurface,
  requestFields, replyHasAssistantAction, logRequest, logOffer, logAction,
};
