'use strict';

const path = require('path');
const { ipcMain, Notification, nativeImage, app } = require('electron');
const state = require('../lib/appState');

const BADGE_ICON_PATH = path.join(__dirname, '..', 'assets', 'icons', 'badge-red.png');

let _pollingTimer = null;
let _badgeCount = 0;
const _badgeCache = {};

async function _renderBadge(count) {
  if (_badgeCache[count]) return _badgeCache[count];
  const win = state.mainWindow;
  if (!win || win.isDestroyed()) return null;
  try {
    const label = count > 99 ? '99+' : String(count);
    const dataUrl = await win.webContents.executeJavaScript(`
      (function() {
        var S = 64;
        var c = document.createElement('canvas');
        c.width = c.height = S;
        var ctx = c.getContext('2d');
        var label = '${label}';
        var isPill = label.length > 1;
        var h = S;
        var w = isPill ? S * (0.62 + label.length * 0.22) : S;

        function rr(ctx, x, y, w, h, r) {
          ctx.beginPath();
          ctx.moveTo(x + r, y);
          ctx.arcTo(x + w, y, x + w, y + h, r);
          ctx.arcTo(x + w, y + h, x, y + h, r);
          ctx.arcTo(x, y + h, x, y, r);
          ctx.arcTo(x, y, x + w, y, r);
          ctx.closePath();
        }

        // Ring in taskbar bg color for clean separation
        ctx.fillStyle = '#202020';
        rr(ctx, (S - w) / 2 - 3, -3, w + 6, h + 6, (h + 6) / 2);
        ctx.fill();

        // Red pill / circle
        ctx.fillStyle = '#E5484D';
        rr(ctx, (S - w) / 2, 0, w, h, h / 2);
        ctx.fill();

        // Number — optically centered
        ctx.fillStyle = '#fff';
        ctx.font = '600 ' + (S * 0.62) + 'px -apple-system, "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, S / 2, S * 0.54);

        return c.toDataURL('image/png');
      })()
    `);
    const img = nativeImage.createFromDataURL(dataUrl);
    if (!img.isEmpty()) _badgeCache[count] = img;
    return img.isEmpty() ? null : img;
  } catch (e) {
    console.error('[REMINDERS] Badge render error:', e.message);
    return null;
  }
}

async function _updateTaskbarBadge(count) {
  _badgeCount = count;
  const win = state.mainWindow;
  if (!win || win.isDestroyed()) return;
  try {
    if (process.platform === 'win32') {
      const overlay = count > 0 ? await _renderBadge(count) : null;
      win.setOverlayIcon(overlay, count > 0 ? `${count} unread` : '');
    } else if (process.platform === 'darwin') {
      app.dock.setBadge(count > 0 ? String(count) : '');
    }
  } catch (e) {
    console.error('[REMINDERS] Badge update error:', e.message);
  }
}

function unreadCount(list) {
  return (Array.isArray(list) ? list : []).filter((r) => r && r.fired && !r.dismissed && !r.read_at).length;
}

function register(deps) {
  const {
    store,
    getReminders,
    createReminder,
    getDueReminders,
    dismissReminder,
    markReminderRead,
    markAllRemindersRead,
    archiveAllReminders,
    fireReminder,
    deleteReminder,
    clearReminders,
  } = deps;

  let _recountTimer = null;
  function _recountSoon() {
    clearTimeout(_recountTimer);
    _recountTimer = setTimeout(async () => {
      try { _updateTaskbarBadge(unreadCount(await getReminders())); } catch { }
    }, 400);
  }


  ipcMain.handle('reminders:list', async () => {
    try { return await getReminders(); }
    catch (e) { console.warn(`[reminders] list failed: ${e && e.message}`); return null; }
  });

  ipcMain.handle('reminders:create', (_, { title, body, remindAt, conversationId }) => {
    resetPollBackoff();
    return createReminder(title, body, remindAt, conversationId);
  });

  ipcMain.handle('reminders:due', () => {
    return getDueReminders();
  });

  ipcMain.handle('reminders:dismiss', async (_, { id }) => {
    const result = await dismissReminder(id);
    _recountSoon();
    return result;
  });

  ipcMain.handle('reminders:read', async (_, { id }) => {
    const result = await markReminderRead(id);
    _recountSoon();
    return result;
  });

  ipcMain.handle('reminders:read-all', async () => {
    const n = await markAllRemindersRead();
    _recountSoon();
    return n;
  });

  ipcMain.handle('reminders:archive-all', async () => {
    const n = await archiveAllReminders();
    _recountSoon();
    return n;
  });

  ipcMain.handle('reminders:fire', (_, { id }) => {
    return fireReminder(id);
  });

  ipcMain.handle('reminders:delete', (_, { id }) => {
    return deleteReminder(id);
  });

  ipcMain.handle('reminders:clear', async () => {
    const result = await clearReminders();
    _badgeCount = 0;
    _updateTaskbarBadge(0);
    return result;
  });


  async function checkDueReminders() {
    let due;
    try {
      due = await getDueReminders();
    } catch (e) {
      console.error('[REMINDERS] Poll error:', e.message);
      return false;
    }

    if (!Array.isArray(due) || due.length === 0) return false;

    for (const reminder of due) {
      try {
        if (Notification.isSupported()) {
          const notifIcon = require('../lib/notificationIcon').notificationIcon();

          const notification = new Notification({
            title: require('../lib/brand').text('QuickMind Reminder'),
            subtitle: reminder.title,
            body: reminder.body || reminder.title,
            icon: notifIcon,
          });

          notification.on('click', () => {
            const win = state.mainWindow;
            if (win && !win.isDestroyed()) {
              if (win.isMinimized()) win.restore();
              win.show();
              win.focus();
            }
          });

          notification.show();
        }

        await fireReminder(reminder.id);

        _badgeCount++;
        _updateTaskbarBadge(_badgeCount);

        state.sendToWindow(state.mainWindow, 'reminder:fired', reminder);
      } catch (e) {
        console.error('[REMINDERS] Fire error for reminder', reminder.id, ':', e.message);
      }
    }
    return true;
  }

  const POLL_FAST_MS = 30 * 1000;
  const POLL_SLOW_MS = 5 * 60 * 1000;
  const EMPTY_POLLS_BEFORE_SLOW = 10;
  let _emptyPolls = 0;
  let _currentInterval = POLL_FAST_MS;

  function _schedulePoll(ms) {
    if (_currentInterval === ms && _pollingTimer) return;
    _currentInterval = ms;
    if (_pollingTimer) clearInterval(_pollingTimer);
    _pollingTimer = setInterval(_pollTick, ms);
  }

  function resetPollBackoff() {
    _emptyPolls = 0;
    _schedulePoll(POLL_FAST_MS);
  }

  async function _pollTick() {
    const hadDue = await checkDueReminders();
    if (hadDue) { resetPollBackoff(); return; }
    _emptyPolls++;
    if (_emptyPolls >= EMPTY_POLLS_BEFORE_SLOW) _schedulePoll(POLL_SLOW_MS);
  }

  _schedulePoll(POLL_FAST_MS);

  _pollTick();

  (async () => {
    try {
      const all = await getReminders();
      const unread = unreadCount(all);
      if (unread > 0) {
        _badgeCount = unread;
        setTimeout(() => _updateTaskbarBadge(_badgeCount), 3000);
      }
    } catch {}
  })();
}

module.exports = { register, unreadCount };
