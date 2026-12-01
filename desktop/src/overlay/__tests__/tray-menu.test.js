import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

// ── The menu bar menu ───────────────────────────────────────────────────────
//
// Modelled on Wispr Flow's: the next meeting and today's list, past meeting
// notes, taking notes, tasks, updates, the last dictation, shortcuts, the
// microphone, screen context, help, quit; and beside the icon, the next
// meeting's countdown or the running meeting's timer. lib/trayMenu.js is the
// pure half (a snapshot in, a menu template out), so it is tested directly;
// lib/trayController.js and the wiring are pinned by reading them.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);
const T = require_(path.join(D, 'lib', 'trayMenu.js'));

// Friday Oct 9 2026, 10:18 AM local.
const NOW = new Date(2026, 9, 9, 10, 18, 0);
const at = (d, h, m = 0) => new Date(2026, 9, d, h, m, 0).toISOString();
const MEET = { id: 'm1', title: 'Design review', start: at(9, 10, 30), end: at(9, 11), joinUrl: 'https://meet.google.com/abc-defg-hij', provider: 'Google Meet', calendarUrl: null };
const LUNCH = { id: 'm2', title: 'Lunch with Alex', start: at(9, 13), end: at(9, 14), joinUrl: null, provider: null, calendarUrl: 'https://www.google.com/calendar/event?eid=x' };

const snap = (o = {}) => ({
  now: NOW, platform: 'darwin', sublabels: true, headers: true, signedIn: true, locale: 'en-US',
  calendar: { connected: true, meetings: [MEET, LUNCH] },
  pastNotes: [{ id: 'n1', title: 'Weekly sync with Maya', started_at: at(9, 9) }, { id: 'n2', title: 'Launch planning', started_at: at(8, 15, 30) }],
  tasks: [{ id: 't1', title: 'Garage sales', last_summary: '6 sales, 2 new', last_run_at: at(9, 8) }, { id: 't2', title: 'Old', stopped: true }],
  lastDictation: true,
  mics: { devices: [{ id: 'a', label: 'AirPods Pro' }], selected: '', defaultLabel: 'MacBook Pro Microphone' },
  screenContext: true, alwaysOnTop: false, commandShortcut: 'Alt+Z',
  ...o,
});
const labels = (tpl) => tpl.map((x) => (x.type === 'separator' ? '---' : x.type === 'header' ? `[${x.label}]` : x.label));
const find = (tpl, label) => tpl.find((x) => x.label === label);

describe('the menu, as approved', () => {
  it('in Wispr Flow\'s order, with QuickMind\'s own items', () => {
    expect(labels(T.buildTrayTemplate(snap()))).toEqual([
      '[Next meeting]', 'Design review', "See today's meetings", 'Past notes', '---',
      'Take meeting notes', 'Open QuickMind', 'Ask QuickMind', '---',
      'Tasks', '---', 'Check for updates…', '---', 'Paste last dictation', '---',
      'Shortcuts…', 'Microphone', 'Screen context', 'Always on top', '---',
      'Help center', 'Talk to support', 'Share feedback', '---',
      'Hide next meeting from menu bar', 'Quit QuickMind',
    ]);
  });

  it('the next meeting: when, where, and that a click joins it', () => {
    const m = T.buildTrayTemplate(snap())[1];
    expect(m).toMatchObject({ label: 'Design review', sublabel: '10:30 AM · Google Meet · click to join', enabled: true });
  });

  it('while recording: Stop comes first with the meeting\'s name and time, and Take is gone', () => {
    const tpl = T.buildTrayTemplate(snap({ recording: { startedAt: NOW.getTime() - 723000, title: 'Design review' } }));
    expect(tpl[0]).toMatchObject({ label: 'Stop meeting notes', sublabel: 'Recording · Design review · 12:03' });
    expect(labels(tpl)).not.toContain('Take meeting notes');
    expect(labels(tpl)).not.toContain('[Next meeting]');
    expect(labels(tpl)).not.toContain('Hide next meeting from menu bar');
  });

  it('the command shortcut sits beside Ask QuickMind, display only (it opens the strip, not the window)', () => {
    const tpl = T.buildTrayTemplate(snap());
    expect(find(tpl, 'Ask QuickMind')).toMatchObject({ accelerator: 'Alt+Z', registerAccelerator: false });
    expect(find(tpl, 'Open QuickMind').accelerator).toBeUndefined();
    // A shortcut a menu cannot show (a held key, Fn) shows nothing.
    expect(find(T.buildTrayTemplate(snap({ commandShortcut: 'Ctrl+Win' })), 'Ask QuickMind').accelerator).toBeUndefined();
  });
});

describe('the submenus', () => {
  it('today\'s meetings, each a click to join or open, then Google Calendar', () => {
    const sub = find(T.buildTrayTemplate(snap()), "See today's meetings").submenu;
    expect(labels(sub)).toEqual(['Design review', 'Lunch with Alex', '---', 'Open Google Calendar']);
    expect(sub[0].sublabel).toBe('10:30 AM · Google Meet');
    expect(sub[1].sublabel).toBe('1:00 PM');
  });

  it('no calendar: offer to connect it (or reconnect, when access was revoked)', () => {
    const off = T.buildTrayTemplate(snap({ calendar: { connected: false, meetings: [] } }));
    expect(labels(find(off, "See today's meetings").submenu)).toEqual(['Connect your calendar…']);
    expect(labels(off)).not.toContain('[Next meeting]');
    const revoked = T.buildTrayTemplate(snap({ calendar: { connected: false, reconnect: true, meetings: [] } }));
    expect(labels(find(revoked, "See today's meetings").submenu)).toEqual(['Reconnect your calendar…']);
  });

  it('past notes: the latest, dated, then all of them', () => {
    const sub = find(T.buildTrayTemplate(snap()), 'Past notes').submenu;
    expect(labels(sub)).toEqual(['Weekly sync with Maya', 'Launch planning', '---', 'All meeting notes…']);
    expect(sub[0].sublabel).toBe('Today, 9:00 AM');
    expect(sub[1].sublabel).toBe('Yesterday, 3:30 PM');
  });

  it('tasks: running ones with their latest update; stopped ones left out', () => {
    const sub = find(T.buildTrayTemplate(snap()), 'Tasks').submenu;
    expect(labels(sub)).toEqual(['Garage sales', '---', 'All tasks…']);
    expect(sub[0].sublabel).toBe('6 sales, 2 new · 8:00 AM');
  });

  it('the microphone: Settings\' choices (built-in recommended, Auto-detect, the rest) as radio items', () => {
    // No mic of its own (the fixture): Auto-detect is the default.
    const sub = find(T.buildTrayTemplate(snap()), 'Microphone').submenu;
    expect(sub.map((x) => [x.label, x.checked])).toEqual([['Auto-detect (MacBook Pro Microphone)', true], ['AirPods Pro', false]]);
    const picked = find(T.buildTrayTemplate(snap({ mics: { devices: [{ id: 'a', label: 'AirPods Pro' }], selected: 'a' } })), 'Microphone').submenu;
    expect(picked.map((x) => x.checked)).toEqual([false, true]);
    // A mic of its own: "Built-in mic (recommended)" is the default, then
    // Auto-detect naming what the computer is set to, then the rest.
    const own = { devices: [{ id: 'a', label: 'AirPods Pro' }], builtIn: 'MacBook Pro Microphone', defaultLabel: 'AirPods Pro' };
    const rows = (selected) => find(T.buildTrayTemplate(snap({ mics: { ...own, selected } })), 'Microphone').submenu.map((x) => [x.label, x.checked]);
    expect(rows('')).toEqual([['Built-in mic (recommended)', true], ['Auto-detect (AirPods Pro)', false], ['AirPods Pro', false]]);
    expect(rows('auto').map((r) => r[1])).toEqual([false, true, false]);
    expect(rows('a').map((r) => r[1])).toEqual([false, false, true]);
    expect(rows('unplugged').map((r) => r[1])).toEqual([true, false, false]);
    expect(read('lib', 'trayController.js')).toContain("const own = require('./readyMic').ownMic(r.ins);");
    // A chosen mic that is unplugged falls back to the default, as capture does.
    const gone = find(T.buildTrayTemplate(snap({ mics: { devices: [], selected: 'zzz' } })), 'Microphone').submenu;
    expect(gone[0].checked).toBe(true);
  });

  it('signed out: the account items say so instead of loading forever', () => {
    const tpl = T.buildTrayTemplate(snap({ signedIn: false, calendar: { connected: null, meetings: [] } }));
    for (const name of ["See today's meetings", 'Past notes', 'Tasks']) {
      expect(find(tpl, name).submenu[0], name).toMatchObject({ label: 'Sign in to QuickMind first', enabled: false });
    }
  });
});

describe('what each item does', () => {
  it('passes each click what it is about', () => {
    const got = [];
    const act = new Proxy({}, { get: (_o, name) => (...a) => got.push([name, ...a]) });
    const tpl = T.buildTrayTemplate(snap(), act);
    tpl[1].click();
    find(tpl, 'Past notes').submenu[0].click();
    find(tpl, 'Tasks').submenu[0].click();
    find(tpl, 'Microphone').submenu[1].click();
    find(tpl, 'Screen context').click({ checked: false });
    find(tpl, 'Hide next meeting from menu bar').click();
    expect(got).toEqual([
      ['joinMeeting', MEET], ['openNote', 'n1'], ['openTask', 't1'], ['setMic', 'a'],
      ['setScreenContext', false], ['hideNextMeeting', 'm1'],
    ]);
  });

  it('Paste last dictation is off until there is one', () => {
    expect(find(T.buildTrayTemplate(snap({ lastDictation: false })), 'Paste last dictation').enabled).toBe(false);
  });
});

describe('beside the icon', () => {
  it('the next meeting from 15 minutes out until 5 minutes in', () => {
    expect(T.menuBarTitle(snap(), NOW)).toBe('Design review in 12m');
    expect(T.menuBarTitle(snap(), new Date(2026, 9, 9, 10, 10))).toBe('');          // 20 minutes out
    expect(T.menuBarTitle(snap(), new Date(2026, 9, 9, 10, 32))).toBe('Design review now');
    expect(T.menuBarTitle(snap(), new Date(2026, 9, 9, 10, 36))).toBe('');          // 6 minutes in
  });

  it('a hidden one stays hidden, and so does its menu item', () => {
    const s = snap({ hiddenMeetingId: 'm1' });
    expect(T.menuBarTitle(s, NOW)).toBe('');
    expect(labels(T.buildTrayTemplate(s))).not.toContain('Hide next meeting from menu bar');
  });

  it('a running meeting\'s timer instead', () => {
    expect(T.menuBarTitle(snap({ recording: { startedAt: NOW.getTime() - 723000 } }), NOW)).toBe('● 12:03');
    expect(T.elapsed(NOW.getTime() - 3723000, NOW)).toBe('1:02:03');
  });

  it('long titles are shortened', () => {
    const s = snap({ calendar: { connected: true, meetings: [{ ...MEET, title: 'Quarterly business review with the whole leadership team' }] } });
    expect(T.menuBarTitle(s, NOW)).toBe('Quarterly business revi… in 12m');
  });
});

describe('older systems and Windows', () => {
  it('second lines need macOS 14.4, headers macOS 14 (Darwin 23.4 / 23)', () => {
    expect(T.nativeMenuFeatures('darwin', '24.1.0')).toEqual({ sublabels: true, headers: true });
    expect(T.nativeMenuFeatures('darwin', '23.4.0')).toEqual({ sublabels: true, headers: true });
    expect(T.nativeMenuFeatures('darwin', '23.2.0')).toEqual({ sublabels: false, headers: true });
    expect(T.nativeMenuFeatures('darwin', '22.6.0')).toEqual({ sublabels: false, headers: false });
    expect(T.nativeMenuFeatures('win32', '10.0.22631')).toEqual({ sublabels: false, headers: false });
  });

  it('without them the second line joins the label, and a header is a greyed line', () => {
    const tpl = T.buildTrayTemplate(snap({ sublabels: false, headers: false }));
    expect(tpl[0]).toEqual({ label: 'Next meeting', enabled: false });
    expect(tpl[1].label).toBe('Design review — 10:30 AM · Google Meet · click to join');
    expect(tpl[1].sublabel).toBeUndefined();
  });

  it('Windows: no countdown, no ⌘Q, and the glass switch stays', () => {
    const tpl = T.buildTrayTemplate(snap({ platform: 'win32', glass: true }));
    expect(labels(tpl)).not.toContain('Hide next meeting from menu bar');
    expect(find(tpl, 'Quit QuickMind').accelerator).toBeUndefined();
    expect(find(tpl, 'Window glass (acrylic)')).toMatchObject({ type: 'checkbox', checked: true });
  });
});

describe('the wiring', () => {
  const C = read('lib', 'trayController.js');
  it('the tray hands its menu to the controller; a click opens it on macOS', () => {
    const wm = read('lib', 'windowManager.js');
    expect(wm).toContain("require('./trayController').attach(state.tray, store, {");
    expect(C).toMatch(/if \(process\.platform === 'darwin'\) \{\s*tray\.on\('click', popup\);/);
    expect(C).toMatch(/tray\.on\('click', \(\) => actions\.open\(\)\);\s*tray\.on\('right-click', popup\);/);
  });

  it('only https links leave the app', () => {
    expect(C).toMatch(/if \(u\.protocol !== 'https:'\) return;/);
  });

  it('stopping from the menu is the same finish as the automatic stops', () => {
    const m = read('ipc', 'meeting.js');
    expect(m).toMatch(/function stopMeeting\(reason = 'stopped from the menu bar'\) \{\s*return _autoStopAndFinish\(reason\);/);
    expect(m).toContain("require('../lib/trayController').onMeeting(channel, payload)");
  });

  it('the menu\'s destinations exist in the window', () => {
    const v = read('src', 'overlay', 'views.js');
    for (const k of ['connect:', 'shortcuts:', 'support:', 'feedback:']) expect(v, k).toContain(k);
    const html = read('overlay.html');
    for (const id of ['id="settingsShortcuts"', 'id="qmTicketForm"', 'id="qmFeedback"']) expect(html, id).toContain(id);
  });

  it('choosing a microphone from the menu updates the picker in Settings', () => {
    expect(C).toContain("window.dispatchEvent(new CustomEvent('qm-mic-changed'))");
    expect(read('src', 'overlay', 'microphone.js')).toContain("window.addEventListener('qm-mic-changed'");
  });
});

// ── The Dock icon's menu (macOS) ────────────────────────────────────────────
//
// Asked for beside a picture of Wispr Flow's (Start Notetaker, Open Notetaker,
// Open Wispr Flow): QuickMind had none, only macOS's own Show All Windows,
// Hide and Quit. Same snapshot and actions as the menu bar menu, fewer items.

describe('the Dock menu', () => {
  it('meeting notes first, then the ways in, then the app', () => {
    expect(labels(T.buildDockTemplate(snap()))).toEqual([
      'Take meeting notes', 'Join Design review', 'Meeting notes', '---',
      'Ask QuickMind', 'New chat', 'New note', '---',
      'Open QuickMind', 'Settings…',
    ]);
  });

  it('offers to join only a meeting with a link, within the hour', () => {
    expect(find(T.buildDockTemplate(snap()), 'Join Design review')).toMatchObject({ sublabel: '10:30 AM · Google Meet' });
    // 11:45: Design review is over; lunch at 1 has no link, and is more than an hour out.
    const later = labels(T.buildDockTemplate(snap({ now: new Date(2026, 9, 9, 11, 45) })));
    expect(later.filter((l) => /^Join /.test(l))).toEqual([]);
    const far = { ...MEET, start: at(9, 12, 30), end: at(9, 13) };
    expect(labels(T.buildDockTemplate(snap({ calendar: { connected: true, meetings: [far] } }))).filter((l) => /^Join /.test(l))).toEqual([]);
    // Under way: "now".
    expect(find(T.buildDockTemplate(snap({ now: new Date(2026, 9, 9, 10, 40) })), 'Join Design review').sublabel).toBe('now · Google Meet');
    // No calendar, nothing to join.
    expect(labels(T.buildDockTemplate(snap({ calendar: { connected: false, meetings: [] } })))[1]).toBe('Meeting notes');
  });

  it('while recording: Stop, with the meeting\'s name and no timer (the menu is built ahead)', () => {
    const rec = (t) => T.buildDockTemplate(snap({ now: t, recording: { startedAt: NOW.getTime() - 723000, title: 'Design review' } }));
    const tpl = rec(NOW);
    expect(tpl[0]).toMatchObject({ label: 'Stop meeting notes', sublabel: 'Recording · Design review' });
    expect(labels(tpl)).not.toContain('Take meeting notes');
    expect(labels(tpl).filter((l) => /^Join /.test(l))).toEqual([]);
    // Thirty seconds on, it says the same: nothing in it ticks.
    expect(JSON.stringify(rec(new Date(NOW.getTime() + 30000)))).toBe(JSON.stringify(tpl));
  });

  it('meeting notes: the latest, dated, then all of them', () => {
    const sub = find(T.buildDockTemplate(snap()), 'Meeting notes').submenu;
    expect(labels(sub)).toEqual(['Weekly sync with Maya', 'Launch planning', '---', 'All meeting notes…']);
    expect(sub[0].sublabel).toBe('Today, 9:00 AM');
    expect(labels(find(T.buildDockTemplate(snap({ pastNotes: [] })), 'Meeting notes').submenu)[0]).toBe('No meeting notes yet');
  });

  it('signed out: one item, to sign in', () => {
    expect(T.buildDockTemplate(snap({ signedIn: false })).map((x) => x.label)).toEqual(['Sign in to QuickMind…']);
  });

  it('older macOS folds the second line into the label', () => {
    expect(labels(T.buildDockTemplate(snap({ sublabels: false })))[1]).toBe('Join Design review — 10:30 AM · Google Meet');
  });

  it('each item does what it says', () => {
    const got = [];
    const act = new Proxy({}, { get: (_o, name) => (...a) => got.push([name, ...a]) });
    const tpl = T.buildDockTemplate(snap(), act);
    for (const l of ['Take meeting notes', 'Join Design review', 'Ask QuickMind', 'New chat', 'New note', 'Open QuickMind', 'Settings…']) find(tpl, l).click();
    find(tpl, 'Meeting notes').submenu[0].click();
    find(tpl, 'Meeting notes').submenu[3].click();
    T.buildDockTemplate(snap({ recording: { startedAt: 0 } }), act)[0].click();
    T.buildDockTemplate(snap({ signedIn: false }), act)[0].click();
    expect(got).toEqual([
      ['takeNotes'], ['joinMeeting', MEET], ['ask'], ['newChat'], ['newNote'], ['open'], ['settings'],
      ['openNote', 'n1'], ['allNotes'], ['stopNotes'], ['signIn'],
    ]);
  });

  it('the controller keeps it: macOS only, rebuilt only when it changes, never while open', () => {
    const C = read('lib', 'trayController.js');
    const fn = C.slice(C.indexOf('function updateDockMenu() {'), C.indexOf('// ── The text beside the icon'));
    expect(fn).toContain("if (process.platform !== 'darwin' || !app.dock || typeof app.dock.setMenu !== 'function') return;");
    expect(fn).toContain('const template = T.buildDockTemplate(snapshot(), actions);');
    expect(fn).toContain('if (key === _dockKey) return;');
    expect(fn).toContain('if (_dockOpenAt && Date.now() - _dockOpenAt < DOCK_OPEN_MAX_MS) return;');
    expect(fn).toMatch(/menu\.on\('menu-will-close', \(\) => \{ _dockOpenAt = 0; refresh\(\); \}\);/);
    expect(fn).toContain('app.dock.setMenu(menu);');
    // Checked on the title's tick (and so after every refresh and meeting change).
    expect(C).toMatch(/function updateTitle\(\) \{\s*updateDockMenu\(\);/);
    for (const a of ["newChat: () => _navigate('newChat')", "newNote: () => _navigate('newNote')", "settings: () => _navigate('settingsView')", "require('./windowManager').createOnboardingWindow(_store)"]) expect(C, a).toContain(a);
    // From launch, signed in or not, and after windows exist.
    const main = read('main.js');
    expect(main).toContain("require('./lib/trayController').initDock(store);");
    expect(main.indexOf("require('./lib/trayController').initDock(store);")).toBeGreaterThan(main.indexOf('windowManager.createTray(store);'));
    expect(C).toMatch(/function initDock\(store\) \{\s*if \(!_store\) _store = store;\s*updateDockMenu\(\);/);
    // Signing out turns it into "Sign in".
    const auth = read('ipc', 'auth.js');
    const out = auth.slice(auth.indexOf('async function _teardownToOnboarding'), auth.indexOf('ipcMain.handle("auth:logout"'));
    expect(out).toContain("require('../lib/trayController').updateDockMenu()");
  });

  it('New chat and New note land on a blank chat and a blank note, ready to type', () => {
    const v = read('src', 'overlay', 'views.js');
    expect(v).toContain(`newChat:      { view: 'historyView', select: ['.chats-tab[data-chats-tab="chat"]', '#chatsNewBtn'], focus: '#chatsInputField' },`);
    expect(v).toContain("newNote:      { view: 'notesView', select: '#ntNewBtn', focus: '#ntBodyEditor' },");
    const html = read('overlay.html');
    for (const id of ['data-chats-tab="chat"', 'id="chatsNewBtn"', 'id="chatsInputField"', 'id="ntNewBtn"', 'id="ntBodyEditor"']) expect(html, id).toContain(id);
  });
});
