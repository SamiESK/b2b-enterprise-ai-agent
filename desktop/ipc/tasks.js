'use strict';

const { ipcMain, Notification } = require('electron');
const state = require('../lib/appState');

function _fail(err) {
  const body = (err && err.body) || {};
  return {
    ok: false,
    status: (err && err.statusCode) || null,
    code: body.code || (err && err.code) || null,
    error: body.error || "Couldn't reach QuickMind. Check your connection and try again.",
  };
}

async function _call(fn) {
  try { return { ok: true, data: await fn() }; } catch (err) { return _fail(err); }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const _id = (v) => (typeof v === 'string' && UUID_RE.test(v) ? v : null);

const POLL_FAST_MS = 60 * 1000;
const POLL_SLOW_MS = 5 * 60 * 1000;
const QUIET_POLLS_BEFORE_SLOW = 10;

function openInOverlay(taskId) {
  try {
    const wm = require('../lib/windowManager');
    if (!wm.activateMainWindow()) return;
    state.sendToWindow(state.mainWindow, 'tasks:open', taskId || null);
  } catch (e) {
    console.warn('[tasks] open failed:', e.message);
  }
}

function _kind(r) {
  return r.reason === 'declined' ? 'stopped' : r.reason === 'failing' ? 'paused' : 'update';
}
function _line(r) {
  if (r.reason === 'declined') return `Stopped: ${r.summary || "QuickMind won't do this task."}`;
  if (r.reason === 'failing') return "Paused: it didn't work 3 times in a row.";
  return r.summary || 'New update';
}

function announcement(runs) {
  const list = Array.isArray(runs) ? runs.filter((r) => r && r.task_id) : [];
  if (!list.length) return null;
  if (list.length === 1) {
    const r = list[0];
    const title = String(r.title || 'Your task').slice(0, 80);
    return { taskId: r.task_id, title, body: String(_line(r)).slice(0, 160), count: 1, kind: _kind(r) };
  }
  const tasks = new Set(list.map((r) => r.task_id));
  return {
    taskId: tasks.size === 1 ? list[0].task_id : null,
    title: tasks.size === 1 ? String(list[0].title || 'Your task').slice(0, 80) : 'Your tasks',
    body: `${list.length} new updates`,
    count: list.length,
  };
}

let _poke = () => {};
function poke() { _poke(); }
let _api = null;

async function openRef(ref) {
  const r = ref && typeof ref === 'object' ? ref : {};
  if (_id(r.id)) return openInOverlay(r.id);
  let id = null;
  try {
    const { tasks } = await _api.getTasks({ includeStopped: true });
    const title = String(r.title || '').toLowerCase();
    const byConv = tasks.filter((t) => r.conversationId && t.conversation_id === r.conversationId);
    const pick = byConv.find((t) => String(t.title || '').toLowerCase() === title) || byConv[0]
      || tasks.find((t) => title && String(t.title || '').toLowerCase() === title && !t.stopped)
      || tasks.find((t) => title && String(t.title || '').toLowerCase() === title);
    id = pick ? pick.id : null;
  } catch (e) {
    console.warn('[tasks] lookup failed:', e.message);
  }
  openInOverlay(id);
}

function register({ api }) {
  _api = api;
  ipcMain.handle('tasks:list', (_, opts) => _call(() => api.getTasks({ includeStopped: !!(opts && opts.includeStopped) })));
  ipcMain.handle('tasks:get', (_, id) => (_id(id) ? _call(() => api.getTask(id)) : { ok: false, error: 'Bad task id' }));
  ipcMain.handle('tasks:create', (_, p = {}) => {
    const body = {
      prompt: String(p.prompt || '').slice(0, 2000),
      title: p.title ? String(p.title).slice(0, 80) : undefined,
      cadence: String(p.cadence || 'daily'),
      time: String(p.time || '08:00'),
      weekday: p.weekday == null ? undefined : p.weekday,
    };
    try { body.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch {}
    resetPollBackoff();
    return _call(() => api.createTask(body));
  });
  ipcMain.handle('tasks:update', (_, { id, patch } = {}) => {
    if (!_id(id) || !patch || typeof patch !== 'object') return { ok: false, error: 'Bad task change' };
    const clean = {};
    if (typeof patch.paused === 'boolean') clean.paused = patch.paused;
    for (const k of ['time', 'cadence', 'weekday', 'title']) if (patch[k] != null) clean[k] = patch[k];
    if (clean.time != null || clean.cadence != null || clean.weekday != null) {
      try { clean.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch {}
    }
    return _call(() => api.updateTask(id, clean));
  });
  ipcMain.handle('tasks:stop', (_, id) => (_id(id) ? _call(() => api.stopTask(id)) : { ok: false, error: 'Bad task id' }));
  ipcMain.handle('tasks:run', async (_, id) => {
    if (!_id(id)) return { ok: false, error: 'Bad task id' };
    resetPollBackoff();
    return _call(() => api.runTaskNow(id));
  });
  ipcMain.handle('tasks:seen', (_, id) => (_id(id) ? _call(() => api.markTaskSeen(id)) : { ok: false }));
  ipcMain.on('tasks:poke', () => resetPollBackoff());

  let _timer = null;
  let _interval = POLL_FAST_MS;
  let _quiet = 0;
  let _busy = false;

  async function checkPending() {
    if (_busy) return false;
    try { if (!api.getAuthToken || !api.getAuthToken()) return false; } catch { return false; }
    _busy = true;
    try {
      let runs;
      try { runs = await api.getPendingTaskRuns(); } catch (e) {
        console.warn('[tasks] poll failed:', e.message);
        return false;
      }
      const a = announcement(runs);
      if (!a) return false;
      _notify(a);
      for (const r of runs) {
        try { await api.markTaskRunDelivered(r.id); } catch (e) { console.warn('[tasks] mark delivered failed:', e.message); }
      }
      state.sendToWindow(state.mainWindow, 'tasks:changed', { updates: runs.length });
      return true;
    } finally {
      _busy = false;
    }
  }

  function _notify(a) {
    try {
      if (Notification.isSupported()) {
        const icon = require('../lib/notificationIcon').notificationIcon();
        const n = new Notification({ title: a.title, body: a.body, icon, silent: false });
        n.on('click', () => openInOverlay(a.taskId));
        n.show();
      }
    } catch (e) {
      console.warn('[tasks] notification failed:', e.message);
    }
    try {
      require('./pill').notify({
        tier: 'actionable',
        key: 'task-update',
        title: a.count === 1
          ? `${{ stopped: 'Task stopped', paused: 'Task paused' }[a.kind] || 'New update'}: ${a.title}`
          : a.title === 'Your tasks' ? `${a.body} from your tasks` : `${a.body}: ${a.title}`,
        em: a.title !== 'Your tasks' ? a.title : '',
        sub: a.count === 1 ? a.body : '',
        actions: [{ id: 'open', label: 'Open', primary: true }],
        expiresIn: 15000,
      }, (action) => { if (action === 'open') openInOverlay(a.taskId); });
    } catch (e) {
      console.warn('[tasks] pill notice failed:', e.message);
    }
  }

  function _schedule(ms) {
    if (_interval === ms && _timer) return;
    _interval = ms;
    if (_timer) clearInterval(_timer);
    _timer = setInterval(_tick, ms);
    if (_timer.unref) _timer.unref();
  }

  function resetPollBackoff() {
    _quiet = 0;
    _schedule(POLL_FAST_MS);
  }

  async function _tick() {
    const found = await checkPending();
    if (found) { resetPollBackoff(); return; }
    if (++_quiet >= QUIET_POLLS_BEFORE_SLOW) _schedule(POLL_SLOW_MS);
  }

  _poke = resetPollBackoff;
  _schedule(POLL_FAST_MS);
  setTimeout(_tick, 8000);
}

module.exports = { register, poke, openRef, announcement, openInOverlay };
