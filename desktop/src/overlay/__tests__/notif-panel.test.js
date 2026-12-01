/**
 * The bell's panel (2026-10-23): "it needs to be larger, a cool little icon,
 * text to show all caught up, and two buttons" (the user's Wispr Flow
 * screenshots). Show picks New or Archived; More holds Mark all as read and
 * Archive all. Nothing new is the sleeping bell, "You're all caught up!".
 *
 * Read and archived are two things now. A reminder that went off is unread
 * until it is seen and stays in New until it is archived; before, seeing one
 * (a hover) archived it on the server, and "Dismiss all" deleted every
 * reminder, the ones still to come with them. Driven through the real
 * notifications.js and the window's own script.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROOT = path.resolve(D, '..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const readRoot = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const R = (id, over = {}) => ({ id, title: `Reminder ${id}`, body: '', remind_at: ago(10), fired: true, dismissed: false, read_at: null, ...over });

let api, act, rendered, reminders;
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const shown = () => { const d = document.createElement('div'); d.innerHTML = rendered.at(-1).html; return d; };
const open = async () => { document.getElementById('notifBtn').click(); await flush(); };

async function load(list) {
  vi.resetModules();
  document.body.innerHTML = '<button id="notifBtn"></button><span id="notifBadge"></span><div id="elsewhere"></div>';
  rendered = []; act = null; reminders = list;
  api = {
    getReminders: vi.fn(async () => reminders),
    notifWindowRender: vi.fn((p) => rendered.push(p)),
    notifWindowClose: vi.fn(),
    onNotifAction: (cb) => { act = cb; },
    markReminderRead: vi.fn(async () => {}),
    markAllRemindersRead: vi.fn(async () => 1),
    archiveAllReminders: vi.fn(async () => 1),
    dismissReminder: vi.fn(async () => {}),
    clearReminders: vi.fn(async () => {}),
    getUpdateState: vi.fn(async () => null),
    meetingDetectDismiss: vi.fn(),
  };
  window.electronAPI = new Proxy(api, { get: (t, k) => (k in t ? t[k] : (String(k).startsWith('on') ? () => {} : async () => null)) });
  await import('../notifications.js');
  await flush();
}

describe('nothing new', () => {
  beforeEach(() => load([]));

  it('the sleeping bell and “You’re all caught up!”', async () => {
    await open();
    const d = shown();
    expect(d.querySelector('.notif-pop__title').textContent).toBe('Notifications');
    expect(d.querySelector('.notif-empty__title').textContent).toBe('You’re all caught up!');
    expect(d.querySelector('.notif-empty__text').textContent).toBe('We’ll let you know when something needs you.');
    expect(d.querySelector('.notif-empty__art svg')).toBeTruthy();
    expect(d.querySelector('.notif-pop__count')).toBe(null);
  });

  it('two tools: Show (New, checked, and Archived) and More (both off: nothing to do)', async () => {
    await open();
    const d = shown();
    expect(d.querySelectorAll('[data-menu-toggle]')).toHaveLength(2);
    expect([...d.querySelectorAll('[data-menu-toggle]')].map((b) => b.title)).toEqual(['Show', 'More']);
    const items = [...d.querySelectorAll('[data-notif-act]')];
    expect(items.map((b) => [b.dataset.notifAct, b.textContent.trim(), b.disabled])).toEqual([
      ['view-new', 'New', false], ['view-archived', 'Archived', false],
      ['markread', 'Mark all as read', true], ['archiveall', 'Archive all', true],
    ]);
    expect(d.querySelector('[data-notif-act="view-new"] .notif-menu__check')).toBeTruthy();
    expect(d.querySelector('[data-notif-act="view-archived"] .notif-menu__check')).toBe(null);
  });
});

describe('with reminders', () => {
  const LIST = () => [
    R('new1'),                                              // went off, not seen
    R('seen', { read_at: ago(5) }),                         // went off, seen
    R('soon', { fired: false, remind_at: ago(-120) }),      // still to come
    R('old', { dismissed: true, read_at: ago(900), remind_at: ago(1000) }),   // archived
  ];
  beforeEach(() => load(LIST()));

  it('New holds what is not archived; the count is what is unread', async () => {
    await open();
    const d = shown();
    expect([...d.querySelectorAll('.notif-row')].map((r) => [r.dataset.id, r.classList.contains('is-read')])).toEqual([
      ['new1', false], ['seen', true], ['soon', true],
    ]);
    expect(d.querySelector('.notif-pop__count').textContent).toBe('1');
    expect(document.getElementById('notifBadge').classList.contains('has-unread')).toBe(true);
    expect(d.querySelector('[data-notif-act="markread"]').disabled).toBe(false);
    expect(d.querySelector('[data-notif-act="archiveall"]').disabled).toBe(false);
  });

  it('seeing one (hover) marks it read and it stays; it is not archived', async () => {
    await open();
    act({ action: 'read', id: 'new1' });
    await flush();
    expect(api.markReminderRead).toHaveBeenCalledWith('new1');
    expect(api.dismissReminder).not.toHaveBeenCalled();
    expect(document.getElementById('notifBadge').classList.contains('has-unread')).toBe(false);
    act({ action: 'view', view: 'new' });
    expect([...shown().querySelectorAll('.notif-row')].map((r) => r.dataset.id)).toContain('new1');
  });

  it('Mark all as read: all seen, all still there, one call', async () => {
    await open();
    act({ action: 'markread' });
    await flush();
    const d = shown();
    expect([...d.querySelectorAll('.notif-row')].every((r) => r.classList.contains('is-read'))).toBe(true);
    expect(d.querySelectorAll('.notif-row')).toHaveLength(3);
    expect(d.querySelector('.notif-pop__count')).toBe(null);
    expect(api.markAllRemindersRead).toHaveBeenCalledTimes(1);
    expect(api.dismissReminder).not.toHaveBeenCalled();
  });

  it('Archive all: what went off goes to Archived; a reminder still to come stays; nothing is deleted', async () => {
    await open();
    act({ action: 'archiveall' });
    await flush();
    expect([...shown().querySelectorAll('.notif-row')].map((r) => r.dataset.id)).toEqual(['soon']);
    expect(api.archiveAllReminders).toHaveBeenCalledTimes(1);
    expect(api.clearReminders).not.toHaveBeenCalled();
    act({ action: 'view', view: 'archived' });
    const d = shown();
    expect(d.querySelector('.notif-pop__title').textContent).toBe('Archived');
    expect([...d.querySelectorAll('.notif-row')].map((r) => r.dataset.id)).toEqual(['new1', 'seen', 'old']);
    expect(d.querySelector('.notif-row__dismiss')).toBe(null);   // nothing left to do there
    expect(d.querySelector('[data-notif-act="view-archived"] .notif-menu__check')).toBeTruthy();
  });

  it('a row’s × archives that reminder', async () => {
    await open();
    act({ action: 'dismiss', id: 'new1' });
    await flush();
    expect(api.dismissReminder).toHaveBeenCalledWith('new1');
    expect([...shown().querySelectorAll('.notif-row')].map((r) => r.dataset.id)).not.toContain('new1');
    act({ action: 'view', view: 'archived' });
    expect([...shown().querySelectorAll('.notif-row')].map((r) => r.dataset.id)[0]).toBe('new1');
  });

  it('Archived with nothing in it says so; every open starts on New', async () => {
    await load([R('a')]);
    await open();
    act({ action: 'view', view: 'archived' });
    expect(shown().querySelector('.notif-empty__title').textContent).toBe('Nothing archived');
    document.getElementById('notifBtn').click();   // close
    await open();
    expect(shown().querySelector('.notif-pop__title').textContent).toBe('Notifications');
  });

  it('a reload keeps the update and meeting rows (they are the app’s, not the server’s)', () => {
    const src = read('src/overlay/notifications.js');
    expect(src).toMatch(/_items = \[\s*\.\.\._items\.filter\(i => i\.kind !== 'reminder'\),\s*\.\.\.reminders\.filter\(r => !r\.dismissed\)\.map\(_reminderItem\),\s*\];/);
    expect(src).toMatch(/read: !r\.fired \|\| !!r\.read_at,/);
    expect(src).not.toMatch(/clearReminders/);
  });
});

describe('the window: its two menus, and what they send', () => {
  let sent;
  beforeEach(async () => {
    await load([R('x')]);
    await open();
    const page = read('notif-window.html');
    document.body.innerHTML = page.slice(page.indexOf('<body>') + 6, page.indexOf('<script src="notif-window.js">'));
    sent = [];
    let render;
    window.notifAPI = { onRender: (cb) => { render = cb; }, onProgress: () => {}, action: (p) => sent.push(p), setHeight: vi.fn(), dismiss: vi.fn() };
    window.eval(read('notif-window.js'));
    render({ html: rendered.at(-1).html });
  });
  const $ = (s) => document.querySelector(s);

  it('a tool opens its menu (and closes the other); a pick closes it and goes to the overlay', () => {
    const [show, more] = document.querySelectorAll('[data-menu-toggle]');
    show.click();
    expect(show.closest('.notif-menu').classList.contains('is-open')).toBe(true);
    more.click();
    expect(show.closest('.notif-menu').classList.contains('is-open')).toBe(false);
    expect(more.closest('.notif-menu').classList.contains('is-open')).toBe(true);
    $('[data-notif-act="archiveall"]').click();
    expect(more.closest('.notif-menu').classList.contains('is-open')).toBe(false);
    show.click();
    $('[data-notif-act="view-archived"]').click();
    expect(sent).toEqual([{ action: 'archiveall' }, { action: 'view', view: 'archived' }]);
  });

  it('Escape closes an open menu first, then the panel', () => {
    document.querySelector('[data-menu-toggle]').click();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('.notif-menu.is-open')).toBe(null);
    expect(window.notifAPI.dismiss).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(window.notifAPI.dismiss).toHaveBeenCalledTimes(1);
  });

  it('larger: one size, open or empty, the page filling it', () => {
    const ctl = read('ipc/notifWindow.js');
    expect(ctl).toMatch(/width: 420,\s*defaultHeight: 520,\s*minHeight: 520,\s*maxHeight: 520,/);
    // and with no cap: .notif-pop's max-height (400px) left the bottom of the
    // 520px window as bare acrylic on Windows, under a shaded panel
    expect(read('notif-window.html')).toMatch(/#notifRoot\.notif-pop \{\s*position: static;[\s\S]*?width: 100%; height: 100%; max-height: none;/);
    // the menu is solid: the rows under it must not show through
    expect(read('css/overlay/25-notifications.css')).toMatch(/\.notif-menu__list \{[\s\S]*?background: #22232b;/);
  });
});

describe('read and archived, all the way down', () => {
  it('the Dock count is what went off, unseen and not archived', () => {
    const { unreadCount } = require(path.join(D, 'ipc/reminders.js'));
    expect(unreadCount([
      { fired: true, dismissed: false, read_at: null },
      { fired: true, dismissed: false, read_at: '2026-10-23T10:00:00Z' },
      { fired: true, dismissed: true, read_at: null },
      { fired: false, dismissed: false, read_at: null },
    ])).toBe(1);
    expect(unreadCount(null)).toBe(0);
    const ipc = read('ipc/reminders.js');
    for (const ch of ['reminders:read', 'reminders:read-all', 'reminders:archive-all']) expect(ipc).toContain(`ipcMain.handle('${ch}'`);
    expect(ipc).not.toMatch(/_badgeCount - 1/);   // counted again from the server, never guessed
    const pre = read('preload.js');
    expect(pre).toContain('markReminderRead: (id)                                     => ipcRenderer.invoke("reminders:read", { id }),');
    expect(pre).toContain('archiveAllReminders:  ()                                   => ipcRenderer.invoke("reminders:archive-all"),');
  });

  it('the server: a read mark apart from archived, and the two bulk routes never touch one still to come', () => {
    const r = readRoot('server/routes/reminders.js');
    expect(r).toContain("const COLS = 'id, title, body, remind_at, conversation_id, fired, dismissed, read_at, created_at';");
    expect(r).toMatch(/router\.patch\('\/:id\/read'[\s\S]*?UPDATE reminders SET read_at = COALESCE\(read_at, NOW\(\)\)\s*WHERE id = \$1 AND user_id = \$2/);
    expect(r).toMatch(/router\.post\('\/read-all'[\s\S]*?WHERE user_id = \$1 AND fired = true AND read_at IS NULL/);
    expect(r).toMatch(/router\.post\('\/archive-all'[\s\S]*?UPDATE reminders SET dismissed = true, read_at = COALESCE\(read_at, NOW\(\)\)\s*WHERE user_id = \$1 AND fired = true AND dismissed = false/);
    expect(readRoot('server/migrations.js')).toContain('`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ`,');
    const client = readRoot('server/apiClient.js');
    expect(client).toMatch(/request\('POST', '\/api\/reminders\/read-all', \{\}, \{ noQueue: true \}\)/);
    expect(client).toMatch(/request\('POST', '\/api\/reminders\/archive-all', \{\}, \{ noQueue: true \}\)/);
  });

  it('the bell itself is bigger: 36px with a 20px glyph', () => {
    expect(read('css/overlay/25-notifications.css')).toMatch(/\.notif-bell \{\s*position: relative;\s*width: 36px; height: 36px;/);
    const html = read('overlay.html');
    const bell = html.slice(html.indexOf('id="notifBtn"'), html.indexOf('id="notifBadge"'));
    expect(bell).toContain('<svg width="20" height="20" viewBox="0 0 14 14" fill="none">');
  });
});
