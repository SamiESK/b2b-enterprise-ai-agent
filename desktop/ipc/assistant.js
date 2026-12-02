'use strict';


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
const MAX_ANSWER_AUDIO = 5 * 1024 * 1024;

let _store = null;
let _api = {};
let _controller = null;


let _win = null;
let _ready = null;
let _readyResolve = null;
let _isReady = false;
let _queue = [];
let _closeTimer = null;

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
    focusable: false, hasShadow: false, fullscreenable: false,
    minimizable: false, maximizable: false,
    ...(_isMac ? { type: 'panel' } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload-assistant.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  require('../lib/windowList').keepOutOfWindowList(win);
  _win = win;
  if (_isMac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setAlwaysOnTop(true, 'screen-saver', 2);
  if (_isMac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setIgnoreMouseEvents(true);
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
  const timeout = new Promise((resolve) => setTimeout(() => resolve(false), 6000));
  return Promise.race([_ready, timeout]);
}

function _send(ev) {
  if (!_win || _win.isDestroyed()) return;
  if (!_isReady) { _queue.push(ev); return; }
  try { _win.webContents.send('assistant:event', ev); } catch {}
}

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
  const rest = { x: from.x, y: from.y > b.height / 2 ? from.y - 150 : from.y + 150 };
  return { from, rest, home: from };
}

function _passThrough() {}

function _close(afterMs) {
  if (_closeTimer) clearTimeout(_closeTimer);
  _closeTimer = setTimeout(() => {
    _closeTimer = null;
    if (_controller && _controller.isRunning()) return;
    const win = _win;
    _win = null;
    _isReady = false;
    try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
  }, Math.max(0, afterMs | 0));
}


function _settings() {
  const get = (k) => { try { return _store && _store.get(k); } catch { return undefined; } };
  return {
    enabled: assistantAvailable() && get('assistantEnabled') === true,
    speak: get('assistantSpeakQuestions') !== false,
    listen: get('assistantMicAnswers') !== false,
  };
}


function isAssistantAction(action) {
  if (!action || typeof action !== 'object') return false;
  if (action.provider === 'assistant') return true;
  return typeof action.type === 'string' && Object.prototype.hasOwnProperty.call(policy.ACTIONS, action.type);
}


let _runSurface = null;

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

function _focusWindow(win, on) {
  if (!win || win.isDestroyed()) return;
  try {
    if (on) {
      win.focus();
    } else if (win.isFocused()) {
      const r = _isMac ? require('../lib/backdrop').deactivateApp() : null;
      if (!(r && r.ok)) win.blur();
    }
  } catch { }
}

function stripSurface() {
  const win = () => (state.miniStripWindow && !state.miniStripWindow.isDestroyed() ? state.miniStripWindow : null);
  return {
    kind: 'strip',
    webContents: () => { const w = win(); return w ? w.webContents : null; },
    send(ev) {
      const w = win();
      if (!w) return;
      if (_isPrompt(ev)) {
        try { if (w.isMinimized()) w.restore(); } catch { }
        if (state.pillViewMode !== 'expanded') {
          try { require('../lib/windowManager').expandStrip(_store, { mode: 'command' }); } catch { }
        }
      }
      try { w.webContents.send('strip-assistant-event', ev); } catch { }
    },
    focus(on) { _focusWindow(win(), on); },
  };
}

function chatSurface(win) {
  const live = () => (win && !win.isDestroyed() ? win : null);
  return {
    kind: 'chat',
    webContents: () => { const w = live(); return w ? w.webContents : null; },
    send(ev) {
      const w = live();
      if (!w) return;
      if (_isPrompt(ev)) { try { if (w.isMinimized()) w.restore(); } catch { } }
      try { w.webContents.send('overlay-chat:assistant-event', ev); } catch { }
    },
    focus(on) { _focusWindow(live(), on); },
  };
}

function handleStreamAction(action, report, surface) {
  const done = (result) => { try { if (typeof report === 'function') report(result); } catch {} return result; };
  if (!_controller) {
    return Promise.resolve(done({ status: 'refused', message: 'QuickMind Assistant isn’t available in this version.' }));
  }
  const mine = surface && !_controller.isRunning() ? surface : null;
  if (mine) _runSurface = mine;
  const release = () => { if (mine && _runSurface === mine && !_controller.isRunning()) _runSurface = null; };
  return _controller.run(action, { surface }).then(
    (res) => { release(); return done(res); },
    (e) => { release(); return done({ status: 'failed', message: 'Something went wrong, so nothing was sent.', error: e && e.message }); },
  );
}

function replyHasAssistantAction(text) {
  return policy.replyHasAssistantAction(text);
}

function requestFields() {
  return policy.requestFields(_store, process.platform, assistantAvailable());
}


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

function logOffer(ev) {
  const offered = Array.isArray(ev && ev.offered) ? ev.offered : [];
  if (!offered.length) {
    const why = ev && ev.reason === 'plan' ? 'it is not on this plan' : 'none of them fit this request';
    console.log(`[assistant] the server offered nothing: ${why}`);
    return;
  }
  console.log(`[assistant] the server offered ${offered.join(', ')}; it reads this request as ${(ev && ev.asked) || 'none of them'}`);
}

function logAction(action, surface) {
  console.log(`[assistant] ${(action && action.type) || 'an action'} came back from the ${surface} request`);
}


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
  if (assistantAvailable()) _listenForUser();
  _controller = createController({
    overlay: { open: _open, send: _send, toLocal: _toLocal, launch: _launch, close: _close, passThrough: _passThrough },
    available: assistantAvailable,
    userActivity: _activity,
    escape: {
      claim: (owner, onEscape) => require('../lib/shortcuts').claimEscape(owner, onEscape),
      release: (owner) => require('../lib/shortcuts').releaseEscape(owner),
      pressOwn: (press) => require('../lib/shortcuts').pressOwnEscape(press),
    },
    hands: _hands,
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

  ipcMain.on('assistant:answer', (e, payload) => {
    if (!_fromSurface(e) || !payload || typeof payload !== 'object') return;
    _controller.answer(payload.id, payload);
  });
  ipcMain.on('assistant:confirm-result', (e, payload) => {
    if (!_fromSurface(e) || !payload || typeof payload !== 'object') return;
    _controller.confirmResult(payload.id, payload);
  });
  ipcMain.on('assistant:activity', (e) => { if (_fromSurface(e)) _controller.activity(); });
  ipcMain.on('assistant:stop', (e) => { if (_fromSurface(e) || _fromStrip(e)) _controller.stop('user'); });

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
