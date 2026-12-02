import { $, esc } from './utils.js';

let _open = false;
let _items = [];
let _archived = [];
let _view = 'new';
const ARCHIVE_SHOWN = 50;

const ICONS = {
  reminder: `<svg width="13" height="13" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M7 4.2V7L8.7 8.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  update: `<svg width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M7 1L8.1 5.1L12 6.2L8.1 7.3L7 11.4L5.9 7.3L2 6.2L5.9 5.1L7 1Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>`,
};

function _timeAgo(iso) {
  const d = new Date(iso);
  const now = Date.now();
  const diff = now - d.getTime();
  if (diff < 0) {
    const mins = Math.round(-diff / 60000);
    if (mins < 60) return `in ${mins}m`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `in ${hrs}h`;
    const days = Math.round(hrs / 24);
    return `in ${days}d`;
  }
  const mins = Math.round(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return `${days}d ago`;
}

function _unreadCount() { return _items.filter(i => !i.read).length; }

function _updateBadge() {
  const badge = $('notifBadge');
  if (badge) badge.classList.toggle('has-unread', _unreadCount() > 0);
}

const _UPD_DL_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
const _UPD_REFRESH_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>';
const _UPD_DISMISS_SVG = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><line x1="2.5" y1="2.5" x2="9.5" y2="9.5" stroke="currentColor" stroke-width="1.2"/><line x1="9.5" y1="2.5" x2="2.5" y2="9.5" stroke="currentColor" stroke-width="1.2"/></svg>';
const _MEETING_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>';
const MEETING_ID = 'meeting-detect';

const _TOOL_SVG = {
  show: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M7 12h10M10 17h4"/></svg>',
  more: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>',
  inbox: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
  archive: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4"/></svg>',
  read: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12.5l4.5 4.5L15 8.5M10.5 15.5l1.5 1.5L22 7"/></svg>',
  check: '<svg class="notif-menu__check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};

const _CAUGHT_UP_ART = `<svg viewBox="0 0 120 120" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M100 52v6M97 55h6" stroke="#93C5FD" stroke-width="2" opacity=".7"/>
  <circle cx="13" cy="78" r="1.6" fill="#fff" opacity=".35"/><circle cx="106" cy="84" r="1.4" fill="#93C5FD" opacity=".55"/>
  <ellipse cx="59" cy="106" rx="29" ry="4.2" fill="#000" opacity=".32"/>
  <g transform="rotate(-6 59 68)">
    <circle cx="59" cy="97" r="6.5" fill="#F59E0B" stroke="#0E1014" stroke-width="3"/>
    <path d="M59 32C43 32 35 44 35 60V73C35 79 31 83 27 86H91C87 83 83 79 83 73V60C83 44 75 32 59 32Z" fill="#FBBF24" stroke="#0E1014" stroke-width="3"/>
    <rect x="24" y="85" width="70" height="8" rx="4" fill="#F59E0B" stroke="#0E1014" stroke-width="3"/>
    <path d="M42 58C42 50 45.5 44.5 51 41.5" stroke="#FEF3C7" stroke-width="3.2"/>
    <path d="M46 64Q50 68 54 64M64 64Q68 68 72 64" stroke="#0E1014" stroke-width="2.6"/>
    <ellipse cx="45" cy="71" rx="4.2" ry="2.5" fill="#FB7185" opacity=".5"/><ellipse cx="73" cy="71" rx="4.2" ry="2.5" fill="#FB7185" opacity=".5"/>
    <path d="M56.5 73.5Q59 75.5 61.5 73.5" stroke="#0E1014" stroke-width="2.4"/>
    <path d="M35 47C36.5 40 40 34.5 45 31C37 33 28.5 39.5 22.5 50C25 33 40 20 57 20C72 20 81.5 31 83.5 46Z" fill="#3B82F6" stroke="#0E1014" stroke-width="3"/>
    <path d="M47 27C53 24 60 23.5 66 25" stroke="#93C5FD" stroke-width="2.6" opacity=".9"/>
    <path d="M34.5 47.5C49 40 69 40 84 46.5" stroke="#0E1014" stroke-width="9.5"/><path d="M34.5 47.5C49 40 69 40 84 46.5" stroke="#DBEAFE" stroke-width="4.5"/>
    <circle cx="21.5" cy="53" r="6.2" fill="#fff" stroke="#0E1014" stroke-width="3"/>
  </g>
  <path d="M84 30h6l-6 7h6" stroke="#BFDBFE" stroke-width="2.4"/><path d="M94.5 18.5h8l-8 9h8" stroke="#BFDBFE" stroke-width="2.6"/><path d="M106 6h9l-9 10.5h9" stroke="#BFDBFE" stroke-width="2.8"/>
</svg>`;
const _EMPTY_NEW = `<div class="notif-empty">
  <div class="notif-empty__art">${_CAUGHT_UP_ART}</div>
  <div class="notif-empty__title">You’re all caught up!</div>
  <div class="notif-empty__text">We’ll let you know when something needs you.</div>
</div>`;
const _EMPTY_ARCHIVED = `<div class="notif-empty notif-empty--small">
  <div class="notif-empty__art">${_TOOL_SVG.archive}</div>
  <div class="notif-empty__title">Nothing archived</div>
  <div class="notif-empty__text">What you archive is kept here.</div>
</div>`;

const _archivable = (i) => i.kind !== 'reminder' || !!i.fired;

function _updateRowInner(item) {
  const ver = item.version ? `Version ${item.version}` : 'A new version';
  let iconSvg, iconCls, subHtml, actionHtml = '';
  if (item.state === 'downloading') {
    const pct = Math.round(item.percent || 0);
    iconSvg = _UPD_DL_SVG; iconCls = 'notif-row__icon--update';
    subHtml = `<span class="notif-row__text">${esc(ver)} · ${pct}%</span>` +
              `<div class="notif-row__progress"><i style="width:${pct}%"></i></div>`;
  } else if (item.state === 'downloaded') {
    iconSvg = _UPD_REFRESH_SVG; iconCls = 'notif-row__icon--update-ready';
    subHtml = `<span class="notif-row__text">${esc(item.deferText || updateReadyText(item.version))}</span>`;
    actionHtml = `<button class="notif-row__action notif-row__action--restart" data-update-action="downloaded">Restart now</button>`;
  } else {
    iconSvg = _UPD_DL_SVG; iconCls = 'notif-row__icon--update';
    subHtml = `<span class="notif-row__text">${esc(ver)} is ready to install.</span>`;
    actionHtml = `<button class="notif-row__action notif-row__action--download" data-update-action="available">Download</button>`;
  }
  return `<span class="notif-row__dot"></span>
          <span class="notif-row__icon ${iconCls}">${iconSvg}</span>
          <div class="notif-row__body">
            <div class="notif-row__top">
              <span class="notif-row__title">${esc(item.title)}</span>
              <span class="notif-row__ago">${esc(item.ago)}</span>
            </div>
            ${subHtml}
            ${actionHtml}
          </div>
          <button class="notif-row__dismiss" title="Dismiss" data-dismiss-id="${esc(item.id)}">${_UPD_DISMISS_SVG}</button>`;
}

function _rowHtml(item, { archived = false } = {}) {
  const readCls = item.read ? ' is-read' : '';
  if (item.kind === 'update') {
    return `<div class="notif-row${readCls}" data-id="${esc(item.id)}">${_updateRowInner(item)}</div>`;
  }
  if (item.kind === 'meeting') {
    return `<div class="notif-row${readCls}" data-id="${esc(item.id)}">
      <span class="notif-row__dot"></span>
      <span class="notif-row__icon notif-row__icon--update">${_MEETING_SVG}</span>
      <div class="notif-row__body">
        <div class="notif-row__top">
          <span class="notif-row__title">${esc(item.title)}</span>
          <span class="notif-row__ago">${esc(item.ago)}</span>
        </div>
        <span class="notif-row__text">${esc(item.text)}</span>
        <button class="notif-row__action notif-row__action--download" data-meeting-action="record">Record Meeting</button>
      </div>
      <button class="notif-row__dismiss" title="Dismiss" data-dismiss-id="${esc(item.id)}">${_UPD_DISMISS_SVG}</button>
    </div>`;
  }
  const iconCls = 'notif-row__icon--reminder';
  return `<div class="notif-row${readCls}" data-id="${esc(item.id)}">
    <span class="notif-row__dot"></span>
    <span class="notif-row__icon ${iconCls}">${ICONS[item.kind] || ICONS.reminder}</span>
    <div class="notif-row__body">
      <div class="notif-row__top">
        <span class="notif-row__title">${esc(item.title)}</span>
        <span class="notif-row__ago">${esc(item.ago)}</span>
      </div>
      <span class="notif-row__text">${esc(item.text)}</span>
    </div>
    ${archived ? '' : `<button class="notif-row__dismiss" title="Archive" data-dismiss-id="${esc(item.id)}">${_UPD_DISMISS_SVG}</button>`}
  </div>`;
}

function _menuItem(act, icon, label, { checked = false, disabled = false } = {}) {
  return `<button class="notif-menu__item" role="menuitem" data-notif-act="${act}"${disabled ? ' disabled' : ''}>${icon}<span>${esc(label)}</span>${checked ? _TOOL_SVG.check : ''}</button>`;
}

function _buildPopHtml() {
  const archived = _view === 'archived';
  const unread = _unreadCount();
  const list = archived ? _archived : _items;
  const rowsHtml = list.length
    ? list.map((item) => _rowHtml(item, { archived })).join('')
    : (archived ? _EMPTY_ARCHIVED : _EMPTY_NEW);
  return `
    <div class="notif-pop__head">
      <div class="notif-pop__titlewrap">
        <span class="notif-pop__title">${archived ? 'Archived' : 'Notifications'}</span>
        ${!archived && unread ? `<span class="notif-pop__count">${unread}</span>` : ''}
      </div>
      <div class="notif-pop__tools">
        <div class="notif-menu">
          <button class="notif-pop__tool${archived ? ' is-on' : ''}" data-menu-toggle title="Show" aria-label="Show" aria-haspopup="menu">${_TOOL_SVG.show}</button>
          <div class="notif-menu__list" role="menu">
            ${_menuItem('view-new', _TOOL_SVG.inbox, 'New', { checked: !archived })}
            ${_menuItem('view-archived', _TOOL_SVG.archive, 'Archived', { checked: archived })}
          </div>
        </div>
        <div class="notif-menu">
          <button class="notif-pop__tool" data-menu-toggle title="More" aria-label="More" aria-haspopup="menu">${_TOOL_SVG.more}</button>
          <div class="notif-menu__list" role="menu">
            ${_menuItem('markread', _TOOL_SVG.read, 'Mark all as read', { disabled: !unread })}
            ${_menuItem('archiveall', _TOOL_SVG.archive, 'Archive all', { disabled: !_items.some(_archivable) })}
          </div>
        </div>
      </div>
    </div>
    <div class="notif-pop__list">${rowsHtml}</div>`;
}

function _renderPop() {
  if (!_open) { try { window.electronAPI.notifWindowClose(); } catch {} return; }
  const bell = $('notifBtn');
  let anchorRel = null;
  if (bell) {
    const r = bell.getBoundingClientRect();
    anchorRel = { x: r.left, y: r.top, width: r.width, height: r.height };
  }
  try { window.electronAPI.notifWindowRender({ html: _buildPopHtml(), anchorRel }); } catch {}
}

const _quiet = (fn) => { try { Promise.resolve(fn()).catch(() => {}); } catch { } };

function _leaveNew(items) {
  for (const item of items) {
    if (item.kind === 'update' && item.state === 'available') _dismissedAvailableVersion = item.version || 'unknown';
    if (item.kind === 'meeting') { _clearMeetingTimer(); try { window.electronAPI.meetingDetectDismiss(); } catch { } }
  }
  const gone = items.filter(i => i.kind === 'reminder');
  const ids = new Set(gone.map(i => i.id));
  _archived = [...gone.map(i => ({ ...i, read: true })), ..._archived.filter(a => !ids.has(a.id))].slice(0, ARCHIVE_SHOWN);
}

function _handleAction(payload) {
  const action = payload && payload.action;
  if (action === 'view') {
    _view = payload.view === 'archived' ? 'archived' : 'new';
    _renderPop();
  } else if (action === 'markread') {
    const reminders = _items.some(i => i.kind === 'reminder' && !i.read);
    _items.forEach((i) => { i.read = true; });
    _updateBadge();
    _renderPop();
    if (reminders) _quiet(() => window.electronAPI.markAllRemindersRead());
  } else if (action === 'archiveall') {
    const gone = _items.filter(_archivable);
    _leaveNew(gone);
    _items = _items.filter(i => !_archivable(i));
    _updateBadge();
    _renderPop();
    if (gone.some(i => i.kind === 'reminder')) _quiet(() => window.electronAPI.archiveAllReminders());
  } else if (action === 'record-meeting') {
    _removeMeetingNotif();
    _open = false; const b = $('notifBtn'); if (b) b.classList.remove('is-open');
    _renderPop();
    try { window.electronAPI.meetingDetectDismiss(); } catch {}
    try { window._qm_startMeetingRecording?.(); } catch (e) { console.warn('[notif] start meeting failed:', e?.message); }
  } else if (action === 'dismiss') {
    const id = payload.id;
    const item = _items.find(i => i.id === id);
    if (item) _leaveNew([item]);
    _items = _items.filter(i => i.id !== id);
    _updateBadge();
    _renderPop();
    if (item && item.kind === 'reminder') _quiet(() => window.electronAPI.dismissReminder(id));
  } else if (action === 'update') {
    if (payload.updateAction === 'downloaded') {
      try {
        Promise.resolve(window.electronAPI.installUpdate()).then((r) => {
          if (r && r.deferred) _upsertUpdate({ state: 'downloaded', title: 'Update ready', deferText: updateDeferText(r.deferred) });
        }).catch(() => {});
      } catch {}
      return;
    }
    if (payload.updateAction === 'available') {
      _upsertUpdate({ state: 'downloading', title: 'Downloading update', percent: 0 });
      try { window.electronAPI.downloadUpdate().catch(() => {}); } catch {}
    }
  } else if (action === 'read') {
    const item = _items.find(i => i.id === payload.id);
    if (item && item.kind === 'reminder' && !item.read) {
      item.read = true;
      _updateBadge();
      _quiet(() => window.electronAPI.markReminderRead(item.id));
    }
  }
}

const UPDATE_ID = 'app-update';

export function updateReadyText(version) {
  return `${version ? `Version ${version}` : 'The update'} installs automatically the next time QuickMind starts.`;
}

export function updateDeferText(why = '') {
  if (/meeting/i.test(why)) return 'Restarts by itself when your meeting is done';
  if (/call/i.test(why)) return 'Restarts by itself when your call ends';
  if (/dictation/i.test(why)) return 'Restarts by itself when you finish dictating';
  if (/downloading/i.test(why)) return 'Restarts by itself once the update has downloaded';
  if (/active/i.test(why)) return 'Restarts by itself in a moment';
  return 'Restarts by itself when the current task finishes';
}

function _upsertUpdate(patch) {
  let item = _items.find(i => i.id === UPDATE_ID);
  const existed = !!item;
  const prevState = item && item.state;
  if (!item) {
    item = { id: UPDATE_ID, kind: 'update', title: 'Update available', text: '', ago: 'just now', read: false, state: 'available' };
    _items.unshift(item);
  }
  Object.assign(item, patch);
  item.read = false;
  _updateBadge();
  if (_open) {
    if (existed && prevState === 'downloading' && item.state === 'downloading') {
      try { window.electronAPI.notifWindowProgress({ pct: Math.round(item.percent || 0), version: item.version }); } catch {}
    } else {
      _renderPop();
    }
  }
}

let _meetingDismissTimer = null;

function _clearMeetingTimer() { if (_meetingDismissTimer) { clearTimeout(_meetingDismissTimer); _meetingDismissTimer = null; } }
function _removeMeetingNotif() {
  _clearMeetingTimer();
  const had = _items.some(i => i.id === MEETING_ID);
  if (!had) return;
  _items = _items.filter(i => i.id !== MEETING_ID);
  _updateBadge();
  if (_open && !_items.length) { _open = false; const b = $('notifBtn'); if (b) b.classList.remove('is-open'); }
  _renderPop();
}

window.electronAPI?.onMeetingToastRecord?.(() => {
  try { window._qm_startMeetingRecording?.(); } catch (e) { console.warn('[notif] start meeting failed:', e?.message); }
});

window.electronAPI?.onUpdateAvailable?.(({ version } = {}) => {
  _upsertUpdate({
    state: 'available',
    title: 'Update available',
    text: version ? `Version ${version} is ready to install` : 'A new version is ready to install',
    version,
  });
});
window.electronAPI?.onUpdateProgress?.(({ percent } = {}) => {
  if (!_items.some((i) => i.kind === 'update' && i.state === 'downloading')) return;
  _upsertUpdate({ state: 'downloading', title: 'Downloading update', percent: percent || 0 });
});
window.electronAPI?.onUpdateDownloaded?.(({ version } = {}) => {
  _upsertUpdate({
    state: 'downloaded',
    title: 'Update ready',
    text: updateReadyText(version),
    deferText: '',
    version,
  });
});

let _dismissedAvailableVersion = null;

async function _syncUpdateState() {
  try {
    const s = await window.electronAPI?.getUpdateState?.();
    if (!s || !s.status) return;
    if (s.status === 'downloaded') {
      _upsertUpdate({
        state: 'downloaded',
        title: 'Update ready',
        text: updateReadyText(s.version),
        version: s.version,
      });
    } else if (s.status === 'downloading') {
      return;
    } else if (s.status === 'available') {
      if (_dismissedAvailableVersion && (s.version || 'unknown') === _dismissedAvailableVersion) return;
      _upsertUpdate({
        state: 'available',
        title: 'Update available',
        text: s.version ? `Version ${s.version} is ready to install` : 'A new version is ready to install',
        version: s.version,
      });
    }
  } catch {}
}
_syncUpdateState();

function _toggle() {
  _open = !_open;
  _view = 'new';
  const bell = $('notifBtn');
  if (bell) bell.classList.toggle('is-open', _open);
  _renderPop();
  if (_open) _syncUpdateState();
}

window.electronAPI?.onNotifAction?.(_handleAction);
window.electronAPI?.onNotifClosed?.(() => {
  _open = false;
  _view = 'new';
  const bell = $('notifBtn');
  if (bell) bell.classList.remove('is-open');
});

function _reminderItem(r) {
  return {
    id: r.id,
    kind: 'reminder',
    title: r.title,
    text: r.body || '',
    ago: _timeAgo(r.remind_at),
    remindAt: r.remind_at,
    fired: !!r.fired,
    read: !r.fired || !!r.read_at,
  };
}

async function _loadReminders() {
  try {
    const reminders = await window.electronAPI.getReminders();
    if (!Array.isArray(reminders)) return;
    _items = [
      ..._items.filter(i => i.kind !== 'reminder'),
      ...reminders.filter(r => !r.dismissed).map(_reminderItem),
    ];
    _archived = reminders
      .filter(r => r.dismissed)
      .sort((a, b) => new Date(b.remind_at) - new Date(a.remind_at))
      .slice(0, ARCHIVE_SHOWN)
      .map(r => ({ ..._reminderItem(r), read: true }));
    _updateBadge();
    if (_open) _renderPop();
  } catch {}
}

window.electronAPI?.onReminderFired?.((reminder) => {
  const exists = _items.find(i => i.id === reminder.id);
  if (exists) {
    exists.read = false;
    exists.fired = true;
    exists.ago = 'just now';
  } else {
    _items.unshift({
      id: reminder.id,
      kind: 'reminder',
      title: reminder.title,
      text: reminder.body || '',
      ago: 'just now',
      remindAt: reminder.remind_at,
      fired: true,
      read: false,
    });
  }
  _updateBadge();
  if (_open) _renderPop();
});

$('notifBtn')?.addEventListener('click', _toggle);

function _closePop() {
  if (!_open) return;
  _open = false;
  _view = 'new';
  const bell = $('notifBtn');
  if (bell) bell.classList.remove('is-open');
  _renderPop();
}
document.addEventListener('pointerdown', (e) => {
  if (!_open) return;
  const bell = $('notifBtn');
  if (bell && bell.contains(e.target)) return;
  _closePop();
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') _closePop(); });
_loadReminders();
setInterval(_loadReminders, 60000);
