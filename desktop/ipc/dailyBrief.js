'use strict';


const { ipcMain, Notification } = require('electron');
const state = require('../lib/appState');

let _getFn = null;
let _store = null;

const _pad = (n) => String(n).padStart(2, '0');
const _localDateStr = (d) => `${d.getFullYear()}-${_pad(d.getMonth() + 1)}-${_pad(d.getDate())}`;

function _briefTarget() {
  const y = new Date(Date.now() - 24 * 3600 * 1000);
  return { date: _localDateStr(y), tzOffset: y.getTimezoneOffset() };
}

async function _fetchBrief() {
  if (!_getFn) return { brief: null };
  const { date, tzOffset } = _briefTarget();
  return await _getFn(date, tzOffset);
}

function _briefOff() {
  try { return !require('../lib/companyFeatures').has('dailyBrief'); } catch { return false; }
}

async function _maybeNotify() {
  try {
    if (!_store || !_getFn) return;
    if (_briefOff()) return;
    if (_store.get('dailyBriefNotify', true) === false) return;
    if (!_store.get('authUser')) return;
    const now = new Date();
    if (now.getHours() < 8) return;
    const todayKey = _localDateStr(now);
    if (_store.get('dailyBriefNotifiedFor') === todayKey) return;

    const r = await _fetchBrief();
    _store.set('dailyBriefNotifiedFor', todayKey);
    const b = r && r.brief;
    if (!b) return;

    if (!Notification.isSupported()) return;
    const icon = require('../lib/notificationIcon').notificationIcon();
    const c = b.counts || {};
    const bits = [];
    if (c.meetings) bits.push(`${c.meetings} meeting${c.meetings === 1 ? '' : 's'}`);
    if (c.dictations) bits.push(`${c.dictations} dictation${c.dictations === 1 ? '' : 's'}`);
    if ((b.action_items || []).length) bits.push(`${b.action_items.length} open action item${b.action_items.length === 1 ? '' : 's'}`);
    if (c.chats && !bits.length) bits.push(`${c.chats} chat${c.chats === 1 ? '' : 's'}`);

    const n = new Notification({
      title: 'Your daily brief is ready',
      body: bits.join(' · ') || 'See what you got done yesterday.',
      icon,
      silent: true,
    });
    n.on('click', () => {
      const win = state.mainWindow;
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
        try { win.webContents.send('navigate-to-view', 'homeView'); } catch {}
      }
    });
    n.show();
    console.log(`[daily-brief] morning notification shown (${bits.join(' · ')})`);
    try { require('../lib/analytics').track('daily_brief_notified'); } catch {}
  } catch (e) {
    console.warn(`[daily-brief] notify check failed: ${e.message}`);
  }
}

function register(deps) {
  _getFn = deps.getDailyBrief || null;
  _store = deps.store || null;

  ipcMain.handle('daily-brief:get', async () => {
    if (_briefOff()) return { brief: null, off: true };
    try { return await _fetchBrief(); }
    catch (e) { console.warn(`[daily-brief] fetch failed: ${e.message}`); return { brief: null, error: e.message }; }
  });

  setTimeout(() => { _maybeNotify(); }, 30000);
  setInterval(() => { _maybeNotify(); }, 15 * 60 * 1000);
}

module.exports = { register };
