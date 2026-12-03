'use strict';

const path = require('path');
const os = require('os');
const { app, Menu, shell, clipboard } = require('electron');
const state = require('./appState');
const T = require('./trayMenu');

const REFRESH_MS = 5 * 60 * 1000;
const TITLE_TICK_MS = 20 * 1000;
const TITLE_TICK_RECORDING_MS = 1000;

let _tray = null;
let _store = null;
let _deps = {};
let _refreshTimer = null;
let _titleTimer = null;
let _titleEvery = 0;
let _lastTitle = null;
let _refreshing = null;

const _data = {
  calendar: { connected: null, reconnect: false, meetings: [] },
  pastNotes: [],
  tasks: [],
  mics: null,
};

function _api() {
  const dir = app.isPackaged ? path.join(__dirname, '..', 'server') : path.join(__dirname, '..', '..', 'server');
  return require(path.join(dir, 'apiClient'));
}
function _signedIn() {
  try { return !!_api().getAuthToken(); } catch { return false; }
}
function _meeting() {
  try { return require('./companyFeatures').meetingsIpc(); } catch { return null; }
}
function _meetingsHere() {
  try { return require('./companyFeatures').has('meetings'); } catch { return true; }
}

function snapshot(now = new Date()) {
  const meetings = _meetingsHere();
  const rec = meetings ? (() => { try { return _meeting()?.recordingInfo?.() || null; } catch { return null; } })() : null;
  let recording = null;
  if (rec && rec.recording) {
    const cur = T.nextMeeting(_data.calendar.meetings, now);
    const underway = cur && new Date(cur.start).getTime() <= now.getTime() ? cur.title : null;
    recording = { startedAt: rec.startedAt || now.getTime(), title: underway || rec.app || null };
  }
  const feat = T.nativeMenuFeatures(process.platform, os.release());
  let glass = null;
  if (process.platform === 'win32') { try { glass = !_store.get('disableNativeGlass', false); } catch { glass = true; } }
  return {
    now,
    platform: process.platform,
    sublabels: feat.sublabels,
    headers: feat.headers,
    signedIn: _signedIn(),
    meetings,
    recording,
    calendar: _data.calendar,
    hiddenMeetingId: (() => { try { return _store.get('trayHiddenMeetingId') || null; } catch { return null; } })(),
    pastNotes: _data.pastNotes,
    tasks: _data.tasks,
    lastDictation: !!(state._lastDictationPaste && state._lastDictationPaste.text),
    voice: (() => { try { return require('./companyFeatures').has('voice'); } catch { return true; } })(),
    mics: _data.mics,
    screenContext: state.screenContextEnabled !== false,
    screenContextLocked: (() => { try { return require('./companyPolicy').stateOf('screenContext').locked === true; } catch { return false; } })(),
    alwaysOnTop: (() => { try { return !!_store.get('alwaysOnTop'); } catch { return false; } })(),
    commandShortcut: (() => { try { return require('./shortcuts').usableHotkey(_store.get('shortcut'), 'main'); } catch { return null; } })(),
    glass,
  };
}


async function _refreshCalendar(api) {
  try {
    const r = await api.getUpcomingMeetings();
    if (r && typeof r.connected === 'boolean') {
      _data.calendar = { connected: r.connected, reconnect: !!r.reconnect, meetings: Array.isArray(r.meetings) ? r.meetings : [] };
    }
  } catch (e) {
    console.log('[tray] calendar refresh failed:', e.message);
  }
}

async function _refreshNotes(api) {
  try { _data.pastNotes = await api.getRecentMeetingTitles(5); } catch (e) { console.log('[tray] past notes refresh failed:', e.message); }
}

async function _refreshTasks(api) {
  try { _data.tasks = (await api.getTasks()).tasks || []; } catch (e) { console.log('[tray] tasks refresh failed:', e.message); }
}

async function _refreshMics() {
  const w = state.mainWindow;
  if (!w || w.isDestroyed()) return;
  try {
    const r = await w.webContents.executeJavaScript(`(async () => {
      const all = await navigator.mediaDevices.enumerateDevices();
      const ins = all.filter((d) => d.kind === 'audioinput')
        .map((d) => ({ kind: d.kind, deviceId: d.deviceId, label: d.label, groupId: d.groupId }));
      let selected = '';
      try { selected = localStorage.getItem('qm_mic_device') || ''; } catch {}
      return { ins, selected };
    })()`, true);
    if (r && Array.isArray(r.ins)) {
      const own = require('./readyMic').ownMic(r.ins);
      const def = r.ins.find((d) => d.deviceId === 'default');
      const clean = (l) => String(l || '').replace(/^(Default|Communications)\s*-\s*/i, '').replace(/\s*\((Built-in|Bluetooth|USB|Virtual)\)\s*$/i, '');
      _data.mics = {
        devices: r.ins.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications'
          && !(own && d.deviceId === own.deviceId))
          .map((d) => ({ id: d.deviceId, label: d.label })),
        builtIn: own ? clean(own.label) : '',
        defaultLabel: def ? clean(def.label) : '',
        selected: r.selected || '',
      };
    }
  } catch (e) {
    console.log('[tray] microphone list failed:', e.message);
  }
}

function refresh(what = 'all') {
  if (_refreshing) return _refreshing;
  _refreshing = (async () => {
    try {
      await _refreshMics();
      if (!_signedIn()) return;
      const api = _api();
      const jobs = [];
      const meetings = _meetingsHere();
      if (meetings && (what === 'all' || what === 'calendar')) jobs.push(_refreshCalendar(api));
      if (meetings && (what === 'all' || what === 'notes')) jobs.push(_refreshNotes(api));
      if (what === 'all' || what === 'tasks') jobs.push(_refreshTasks(api));
      await Promise.all(jobs);
    } finally {
      _refreshing = null;
      updateTitle();
    }
  })();
  return _refreshing;
}


const DOCK_OPEN_MAX_MS = 60 * 1000;
let _dockKey = null;
let _dockOpenAt = 0;

function updateDockMenu() {
  if (process.platform !== 'darwin' || !app.dock || typeof app.dock.setMenu !== 'function') return;
  if (_dockOpenAt && Date.now() - _dockOpenAt < DOCK_OPEN_MAX_MS) return;
  try {
    const template = T.buildDockTemplate(snapshot(), actions);
    const key = JSON.stringify(template);
    if (key === _dockKey) return;
    const menu = Menu.buildFromTemplate(template);
    menu.on('menu-will-show', () => { _dockOpenAt = Date.now(); });
    menu.on('menu-will-close', () => { _dockOpenAt = 0; refresh(); });
    app.dock.setMenu(menu);
    _dockKey = key;
  } catch (e) {
    console.warn('[dock] menu failed:', e.message);
  }
}


function updateTitle() {
  updateDockMenu();
  if (!_tray || process.platform !== 'darwin') return;
  const snap = snapshot();
  const title = T.menuBarTitle(snap, snap.now);
  if (title !== _lastTitle) {
    _lastTitle = title;
    try { _tray.setTitle(title ? ` ${title}` : ''); } catch {}
  }
  const every = snap.recording ? TITLE_TICK_RECORDING_MS : TITLE_TICK_MS;
  if (every !== _titleEvery) {
    _titleEvery = every;
    clearInterval(_titleTimer);
    _titleTimer = setInterval(updateTitle, every);
    if (_titleTimer.unref) _titleTimer.unref();
  }
}


function _navigate(viewId) {
  try {
    const wm = require('./windowManager');
    if (wm.activateMainWindow()) state.mainWindow.webContents.send('navigate-to-view', viewId);
  } catch (e) { console.warn('[tray] open view failed:', e.message); }
}

function _openLink(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol !== 'https:') return;
    shell.openExternal(u.toString());
  } catch { }
}

function _notify(item, onAction) {
  try { return require('../ipc/pill').notify(item, onAction); } catch { return null; }
}

const actions = {
  joinMeeting: (m) => _openLink(m && (m.joinUrl || m.calendarUrl)),
  openCalendar: () => _openLink('https://calendar.google.com/'),
  connectCalendar: () => _navigate('connect'),
  openNote: (id) => {
    try {
      const wm = require('./windowManager');
      if (wm.activateMainWindow()) state.mainWindow.webContents.send('open-meeting', id);
    } catch (e) { console.warn('[tray] open note failed:', e.message); }
  },
  allNotes: () => _navigate('meetingsView'),
  takeNotes: () => {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) { actions.open(); return; }
    state.sendToWindow(w, 'meeting:toast-record');
  },
  stopNotes: () => {
    const m = _meeting();
    if (m && m.stopMeeting) m.stopMeeting('stopped from the menu bar').catch((e) => console.warn('[tray] stop failed:', e.message));
  },
  open: () => { if (_deps.activateOverlay) _deps.activateOverlay(); },
  ask: () => { if (_deps.expandStrip) _deps.expandStrip(); },
  newChat: () => _navigate('newChat'),
  newNote: () => _navigate('newNote'),
  settings: () => _navigate('settingsView'),
  signIn: () => {
    try { require('./windowManager').createOnboardingWindow(_store); } catch (e) { console.warn('[dock] sign in failed:', e.message); }
  },
  openTask: (id) => { try { require('../ipc/tasks').openInOverlay(id); } catch (e) { console.warn('[tray] open task failed:', e.message); } },
  allTasks: () => _navigate('tasksView'),
  checkUpdates: async () => {
    let r = null;
    try { r = await require('../ipc/updater').checkNow(); } catch (e) { r = { ok: false, error: e.message }; }
    if (r && r.ok && r.available) {
      _notify({ tier: 'informational', title: `Downloading QuickMind ${r.version}`, em: `QuickMind ${r.version}` });
    } else if (r && r.ok) {
      _notify({ tier: 'informational', title: "You're on the latest QuickMind", em: 'latest' });
    } else if (r && r.manual && r.url) {
      _notify({ tier: 'actionable', title: 'Get the latest QuickMind from the website', actions: [{ id: 'get', label: 'Download', primary: true }], expiresIn: 15000 },
        (a) => { if (a === 'get') _openLink(r.url); });
    } else {
      _notify({ tier: 'failure', title: "Couldn't check for updates" });
    }
  },
  pasteLast: () => {
    const text = state._lastDictationPaste && state._lastDictationPaste.text;
    if (!text) return;
    setTimeout(() => {
      try { require('./clipboard').pasteIntoLastApp(text, clipboard.readText()); } catch (e) { console.warn('[tray] paste failed:', e.message); }
    }, 150);
  },
  shortcuts: () => _navigate('shortcuts'),
  setMic: async (id) => {
    const w = state.mainWindow;
    if (!w || w.isDestroyed()) return;
    try {
      await w.webContents.executeJavaScript(`(() => {
        try { localStorage.setItem('qm_mic_device', ${JSON.stringify(String(id || ''))}); } catch {}
        window.dispatchEvent(new CustomEvent('qm-mic-changed'));
      })()`, true);
      if (_data.mics) _data.mics.selected = String(id || '');
    } catch (e) { console.warn('[tray] set microphone failed:', e.message); }
  },
  setScreenContext: (on) => { try { require('../ipc/contextPicker').setScreenContext(on); } catch (e) { console.warn('[tray] screen context failed:', e.message); } },
  setAlwaysOnTop: (on) => {
    try { _store.set('alwaysOnTop', on); } catch {}
    if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.setAlwaysOnTop(on);
  },
  setGlass: (on) => { if (_deps.setGlass) _deps.setGlass(on); },
  helpCenter: () => _navigate('helpView'),
  support: () => _navigate('support'),
  feedback: () => _navigate('feedback'),
  hideNextMeeting: (id) => {
    try { _store.set('trayHiddenMeetingId', String(id || '')); } catch {}
    updateTitle();
  },
  quit: () => { if (_deps.quit) _deps.quit(); },
};

function popup() {
  if (!_tray) return;
  try {
    const menu = Menu.buildFromTemplate(T.buildTrayTemplate(snapshot(), actions));
    _tray.popUpContextMenu(menu);
  } catch (e) {
    console.warn('[tray] menu failed:', e.message);
  }
  refresh();
}

function attach(tray, store, deps = {}) {
  _tray = tray;
  _store = store;
  _deps = deps;
  _lastTitle = null;
  _titleEvery = 0;
  tray.setToolTip(require('./brand').text('QuickMind'));
  if (process.platform === 'darwin') {
    tray.on('click', popup);
    tray.on('right-click', popup);
  } else {
    tray.on('click', () => actions.open());
    tray.on('right-click', popup);
  }
  clearInterval(_refreshTimer);
  _refreshTimer = setInterval(() => refresh(), REFRESH_MS);
  if (_refreshTimer.unref) _refreshTimer.unref();
  setTimeout(() => refresh(), 8000);
  updateTitle();
}

function onMeeting(channel, payload) {
  if (channel === 'meeting:recording-changed') updateTitle();
  if (channel === 'meeting:finished') setTimeout(() => refresh('notes'), 4000);
  void payload;
}

function initDock(store) {
  if (!_store) _store = store;
  updateDockMenu();
}

module.exports = { attach, refresh, popup, updateTitle, updateDockMenu, initDock, onMeeting, snapshot, actions };
