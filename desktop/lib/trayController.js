'use strict';
/**
 * trayController.js — the menu bar menu at run time (the impure half).
 *
 * lib/trayMenu.js decides what the menu says from a snapshot; this gathers
 * that snapshot, supplies the actions behind each item, and keeps the text
 * beside the icon current (the next meeting's countdown, or the running
 * meeting's timer).
 *
 * The menu is built fresh each time it opens, from data kept warm in the
 * background: the calendar, past notes and tasks every five minutes, and
 * again right after each open, so the next open is current. Nothing is
 * fetched while the menu waits to appear.
 *
 * macOS: a click on the icon opens the menu (Wispr Flow's behaviour).
 * Windows: a click opens QuickMind and a right-click opens the menu, the
 * tray's usual convention there.
 *
 * It also keeps the Dock icon's menu (macOS): a shorter one from the same
 * data and actions (updateDockMenu, lib/trayMenu.js buildDockTemplate).
 */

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
/** A company's app has no meetings (lib/companyFeatures.js): no meeting notes, calendar or countdown in its menus. */
function _meetingsHere() {
  try { return require('./companyFeatures').has('meetings'); } catch { return true; }
}

/** Everything the menu is drawn from, right now. */
function snapshot(now = new Date()) {
  const meetings = _meetingsHere();
  const rec = meetings ? (() => { try { return _meeting()?.recordingInfo?.() || null; } catch { return null; } })() : null;
  let recording = null;
  if (rec && rec.recording) {
    // The calendar meeting under way names it; the call app otherwise.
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
    // false in a company's app: lib/trayMenu.js leaves every meeting item out.
    meetings,
    recording,
    calendar: _data.calendar,
    hiddenMeetingId: (() => { try { return _store.get('trayHiddenMeetingId') || null; } catch { return null; } })(),
    pastNotes: _data.pastNotes,
    tasks: _data.tasks,
    lastDictation: !!(state._lastDictationPaste && state._lastDictationPaste.text),
    mics: _data.mics,
    screenContext: state.screenContextEnabled !== false,
    // A company's app whose admins locked screen context (lib/companyPolicy.js):
    // the item shows it and cannot change it.
    screenContextLocked: (() => { try { return require('./companyPolicy').stateOf('screenContext').locked === true; } catch { return false; } })(),
    alwaysOnTop: (() => { try { return !!_store.get('alwaysOnTop'); } catch { return false; } })(),
    commandShortcut: (() => { try { return require('./shortcuts').usableHotkey(_store.get('shortcut'), 'main'); } catch { return null; } })(),
    glass,
  };
}

// ── Data, kept warm ──────────────────────────────────────────────────────────

async function _refreshCalendar(api) {
  try {
    const r = await api.getUpcomingMeetings();
    if (r && typeof r.connected === 'boolean') {
      _data.calendar = { connected: r.connected, reconnect: !!r.reconnect, meetings: Array.isArray(r.meetings) ? r.meetings : [] };
    }
  } catch (e) {
    // A failed read keeps what the menu had; it asks again on the next round.
    console.log('[tray] calendar refresh failed:', e.message);
  }
}

async function _refreshNotes(api) {
  try { _data.pastNotes = await api.getRecentMeetingTitles(5); } catch (e) { console.log('[tray] past notes refresh failed:', e.message); }
}

async function _refreshTasks(api) {
  try { _data.tasks = (await api.getTasks()).tasks || []; } catch (e) { console.log('[tray] tasks refresh failed:', e.message); }
}

/**
 * The microphones, as the app's own windows see them (the picker in Settings
 * reads the same list), and the one chosen there. Reading the list never
 * opens a microphone.
 */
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
      // Settings → Microphone's choices (lib/readyMic.js targetMic): the
      // built-in mic, recommended and the default; Auto-detect, naming what
      // the computer is set to; then every other mic.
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

/** Refresh everything in the background; concurrent calls share one round. */
function refresh(what = 'all') {
  if (_refreshing) return _refreshing;
  _refreshing = (async () => {
    try {
      await _refreshMics();
      if (!_signedIn()) return;
      const api = _api();
      const jobs = [];
      // The calendar and past meeting notes feed only the meeting items, which
      // a company's app does not have: nothing is asked for them there.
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

// ── The Dock icon's menu (macOS) ─────────────────────────────────────────────
//
// lib/trayMenu.js buildDockTemplate says what it holds. macOS asks for the
// menu as it opens and does not wait, so it is built ahead from the same warm
// data, and built again only when what it says changes — checked on the menu
// bar title's tick, so it is never more than 20 s behind a meeting starting.
// Not swapped while it is open; it refreshes the data once it closes.

const DOCK_OPEN_MAX_MS = 60 * 1000;   // a close that never came is not "open" for ever
let _dockKey = null;
let _dockOpenAt = 0;

function updateDockMenu() {
  if (process.platform !== 'darwin' || !app.dock || typeof app.dock.setMenu !== 'function') return;
  if (_dockOpenAt && Date.now() - _dockOpenAt < DOCK_OPEN_MAX_MS) return;
  try {
    const template = T.buildDockTemplate(snapshot(), actions);
    const key = JSON.stringify(template);   // what it says; the click handlers drop out
    if (key === _dockKey) return;
    const menu = Menu.buildFromTemplate(template);
    menu.on('menu-will-show', () => { _dockOpenAt = Date.now(); });
    menu.on('menu-will-close', () => { _dockOpenAt = 0; refresh(); });
    app.dock.setMenu(menu);   // Electron holds it from here
    _dockKey = key;
  } catch (e) {
    console.warn('[dock] menu failed:', e.message);
  }
}

// ── The text beside the icon (macOS) ─────────────────────────────────────────

function updateTitle() {
  updateDockMenu();
  if (!_tray || process.platform !== 'darwin') return;
  const snap = snapshot();
  const title = T.menuBarTitle(snap, snap.now);
  if (title !== _lastTitle) {
    _lastTitle = title;
    try { _tray.setTitle(title ? ` ${title}` : ''); } catch {}
  }
  // A running meeting ticks every second; a countdown every 20.
  const every = snap.recording ? TITLE_TICK_RECORDING_MS : TITLE_TICK_MS;
  if (every !== _titleEvery) {
    _titleEvery = every;
    clearInterval(_titleTimer);
    _titleTimer = setInterval(updateTitle, every);
    if (_titleTimer.unref) _titleTimer.unref();
  }
}

// ── What each item does ──────────────────────────────────────────────────────

function _navigate(viewId) {
  try {
    const wm = require('./windowManager');
    if (wm.activateMainWindow()) state.mainWindow.webContents.send('navigate-to-view', viewId);
  } catch (e) { console.warn('[tray] open view failed:', e.message); }
}

/** Only https links leave the app (the server already allows only known meeting hosts). */
function _openLink(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol !== 'https:') return;
    shell.openExternal(u.toString());
  } catch { /* not a link */ }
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
  // The overlay owns the microphone for a meeting, as with the detected-meeting
  // prompt's Record (ipc/meeting.js).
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
  // The Dock menu's (lib/trayMenu.js buildDockTemplate).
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
    // Into the app that was in front: the menu closing hands focus back to it.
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
  // Fresh for the next open.
  refresh();
}

/**
 * Take over a freshly made Tray. `deps`: activateOverlay(), expandStrip(),
 * setGlass(on) (Windows), quit().
 */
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
  // After sign-in and the overlay have had a moment.
  setTimeout(() => refresh(), 8000);
  updateTitle();
}

/** A meeting started or stopped (ipc/meeting.js _broadcastMeeting). */
function onMeeting(channel, payload) {
  if (channel === 'meeting:recording-changed') updateTitle();
  if (channel === 'meeting:finished') setTimeout(() => refresh('notes'), 4000);
  void payload;
}

/** At launch, before any tray exists (signed out): the Dock menu offers to sign in. */
function initDock(store) {
  if (!_store) _store = store;
  updateDockMenu();
}

module.exports = { attach, refresh, popup, updateTitle, updateDockMenu, initDock, onMeeting, snapshot, actions };
