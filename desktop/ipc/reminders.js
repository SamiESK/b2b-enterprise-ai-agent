'use strict';

const path = require('path');
const { ipcMain, Notification, nativeImage, app } = require('electron');
const state = require('../lib/appState');

const BADGE_ICON_PATH = path.join(__dirname, '..', 'assets', 'icons', 'badge-red.png');

let _pollingTimer = null;
let _badgeCount = 0;
const _badgeCache = {}; // count → nativeImage

// Render badge in the renderer's canvas at 4x, let Windows scale down crisply.
// Uses pill shape for multi-digit, background ring for separation, optically centered number.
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

/**
 * The Dock / taskbar count: reminders that went off and are neither seen nor
 * archived. Read and archived are two marks since 2026-10-23 (read_at, and
 * dismissed); before, seeing one in the bell archived it. Pure, for the test.
 */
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

  // After the bell changes something, count again from the server rather than
  // guess: a reminder archived after it was read must not take one off twice.
  // Hovering down the list reads several at once, hence the short wait.
  let _recountTimer = null;
  function _recountSoon() {
    clearTimeout(_recountTimer);
    _recountTimer = setTimeout(async () => {
      try { _updateTaskbarBadge(unreadCount(await getReminders())); } catch { /* keep the count shown */ }
    }, 400);
  }

  // ── Reminders IPC ────────────────────────────────────────────────────────────

  // A list that could not be fetched (the Mac just woke, the network blinked)
  // is null, not a rejection: one line here instead of Electron's stack trace
  // for every miss, and the bell keeps what it shows (notifications.js).
  ipcMain.handle('reminders:list', async () => {
    try { return await getReminders(); }
    catch (e) { console.warn(`[reminders] list failed: ${e && e.message}`); return null; }
  });

  ipcMain.handle('reminders:create', (_, { title, body, remindAt, conversationId }) => {
    resetPollBackoff(); // new reminder — return to fast polling so it fires on time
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

  // The bell (src/overlay/notifications.js): seen, all seen, all archived.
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

  // ── Due-reminder polling ─────────────────────────────────────────────────────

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
          // Resized 48x48 for a crisp Windows toast; undefined on macOS, where
          // `icon` is the CONTENT IMAGE and lands to the RIGHT of a left badge
          // the app cannot choose — the same duplicate logo the daily brief had,
          // on a notification that is just seen less often.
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

  // Adaptive polling: 30s normally, backing off to 5min after repeated empty
  // polls (most users have no due reminders most of the time — no point hitting
  // the API every 30s around the clock). Resets to 30s the moment a reminder is
  // created or one fires, so timeliness is unaffected when reminders exist.
  const POLL_FAST_MS = 30 * 1000;
  const POLL_SLOW_MS = 5 * 60 * 1000;
  const EMPTY_POLLS_BEFORE_SLOW = 10; // 10 × 30s = back off after 5 quiet minutes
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

  // Run once immediately so reminders due on startup aren't delayed 30 seconds
  _pollTick();

  // Load initial badge count: went off, not seen, not archived
  (async () => {
    try {
      const all = await getReminders();
      const unread = unreadCount(all);
      if (unread > 0) {
        _badgeCount = unread;
        // Wait a bit for mainWindow to be ready
        setTimeout(() => _updateTaskbarBadge(_badgeCount), 3000);
      }
    } catch {}
  })();
}

module.exports = { register, unreadCount };
