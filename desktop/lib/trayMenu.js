'use strict';
/**
 * trayMenu.js — what the menu bar menu says (the pure half).
 *
 * The QuickMind icon's menu, modelled on Wispr Flow's: the next meeting and
 * today's list (Google Calendar), past meeting notes, taking notes, tasks,
 * updates, the last dictation, shortcuts, the microphone, screen context, help,
 * quit. Beside the icon, on macOS, the next meeting's countdown or the running
 * meeting's timer (menuBarTitle).
 *
 * Everything here is a function of a snapshot and the clock: no Electron, no
 * fetching, no timers. lib/trayController.js gathers the snapshot, supplies the
 * actions, and builds the native menu from this template, so every rule about
 * what the menu shows is unit-tested directly
 * (src/overlay/__tests__/tray-menu.test.js).
 *
 * Native menus draw text only. A second line (`sublabel`) needs macOS 14.4 and
 * a section header (`type: 'header'`) macOS 14; where they do not exist the
 * second line folds into the label and a header becomes a greyed item.
 */

const COUNTDOWN_MS = 15 * 60 * 1000;     // a meeting this close shows beside the icon
const STARTED_GRACE_MS = 5 * 60 * 1000;  // …and keeps showing "now" this long after it starts
const PAST_NOTES = 5;
const TASKS_MAX = 8;
const TODAY_MAX = 8;

const DAY_MS = 24 * 3600 * 1000;

function _d(v) {
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}
function _dayDiff(a, b) {
  const da = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  const db = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((da - db) / DAY_MS);
}
function _time(d, locale) {
  return d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
}

/** "10:30 AM", "Tomorrow, 9:00 AM", "Monday, 9:00 AM", "Oct 20, 9:00 AM". */
function whenLabel(v, now, locale) {
  const d = _d(v);
  if (!d) return '';
  const diff = _dayDiff(d, now);
  if (diff === 0) return _time(d, locale);
  if (diff === 1) return `Tomorrow, ${_time(d, locale)}`;
  if (diff === -1) return `Yesterday, ${_time(d, locale)}`;
  if (diff > 1 && diff < 7) return `${d.toLocaleDateString(locale, { weekday: 'long' })}, ${_time(d, locale)}`;
  if (diff < -1 && diff > -7) return `${d.toLocaleDateString(locale, { weekday: 'long' })}, ${_time(d, locale)}`;
  return `${d.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}, ${_time(d, locale)}`;
}

/** A past note's date: "Today, 9:00 AM", "Yesterday, 3:30 PM", "Tuesday, 11:00 AM", "Oct 2". */
function pastLabel(v, now, locale) {
  const d = _d(v);
  if (!d) return '';
  const diff = _dayDiff(d, now);
  if (diff === 0) return `Today, ${_time(d, locale)}`;
  if (diff > -7) return whenLabel(d, now, locale);
  return d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
}

/** "12:03" or "1:02:03" for a running meeting. */
function elapsed(startedAt, now) {
  const s = Math.max(0, Math.floor((now.getTime() - Number(startedAt || now.getTime())) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** The meeting the menu calls "next": under way, or the soonest to start. */
function nextMeeting(meetings, now) {
  const at = now.getTime();
  return (Array.isArray(meetings) ? meetings : []).find((m) => {
    const start = _d(m && m.start);
    if (!start) return false;
    const end = _d(m.end) || new Date(start.getTime() + 30 * 60 * 1000);
    return end.getTime() > at;
  }) || null;
}

function _short(title, max = 24) {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * The text beside the icon (macOS): the running meeting's timer, or the next
 * meeting from 15 minutes before it starts until 5 minutes after, unless the
 * user hid that one. '' for nothing.
 */
function menuBarTitle(s, now = new Date()) {
  const snap = s || {};
  if (snap.meetings === false) return '';
  if (snap.recording) return `● ${elapsed(snap.recording.startedAt, now)}`;
  const m = countdownMeeting(snap, now);
  if (!m) return '';
  const mins = Math.ceil((_d(m.start).getTime() - now.getTime()) / 60000);
  return mins > 0 ? `${_short(m.title)} in ${mins}m` : `${_short(m.title)} now`;
}

/** The meeting the countdown is showing, or null. */
function countdownMeeting(s, now = new Date()) {
  const snap = s || {};
  if (snap.meetings === false) return null;
  const m = nextMeeting(snap.calendar && snap.calendar.meetings, now);
  if (!m || (snap.hiddenMeetingId && snap.hiddenMeetingId === m.id)) return null;
  const until = _d(m.start).getTime() - now.getTime();
  return until <= COUNTDOWN_MS && until > -STARTED_GRACE_MS ? m : null;
}

/** An accelerator a menu can show for a QuickMind shortcut, or null (Fn, mouse buttons, holds). */
function acceleratorFor(shortcut) {
  const s = String(shortcut || '').trim();
  if (!/^((Ctrl|Control|Alt|Option|Shift|Cmd|Command|CommandOrControl|Super|Meta)\+)+([A-Z0-9]|F\d{1,2}|Space|`)$/i.test(s)) return null;
  return s.replace(/\bOption\b/gi, 'Alt').replace(/\bCmd\b/gi, 'Command');
}

/** Can this macOS draw a second line (14.4+) and section headers (14+)? From os.release() (Darwin). */
function nativeMenuFeatures(platform, release) {
  if (platform !== 'darwin') return { sublabels: false, headers: false };
  const [maj, min] = String(release || '').split('.').map((n) => parseInt(n, 10) || 0);
  // Darwin 23 = macOS 14; macOS 14.4 = Darwin 23.4.
  return { sublabels: maj > 23 || (maj === 23 && min >= 4), headers: maj >= 23 };
}

const SEP = { type: 'separator' };

/** A second line where the system draws one; folded into the label elsewhere. */
function _itemMaker(feat) {
  return (label, sublabel, rest = {}) => {
    if (!sublabel) return { label, ...rest };
    if (feat.sublabels) return { label, sublabel, ...rest };
    const both = `${label} — ${sublabel}`;
    return { label: both.length > 72 ? `${both.slice(0, 71)}…` : both, ...rest };
  };
}
const _handlers = (act) => (name, ...args) => () => { if (typeof act[name] === 'function') act[name](...args); };

/**
 * The menu as an Electron template.
 * @param {object} s  snapshot (lib/trayController.js gathers it)
 * @param {object} act  click handlers; each receives what its item is about
 */
function buildTrayTemplate(s, act = {}) {
  const snap = s || {};
  const now = snap.now ? _d(snap.now) : new Date();
  const loc = snap.locale;
  const feat = { sublabels: !!snap.sublabels, headers: !!snap.headers };
  const fn = _handlers(act);
  const item = _itemMaker(feat);
  const header = (label) => (feat.headers ? { type: 'header', label } : { label, enabled: false });

  const cal = snap.calendar || { connected: null, meetings: [] };
  const signedOut = snap.signedIn === false;
  const SIGN_IN = { label: 'Sign in to QuickMind first', enabled: false };
  const out = [];
  // A company's app has no meetings (lib/companyFeatures.js): none of the
  // meeting items below, the calendar's included (it is there to take notes).
  const meetings = snap.meetings !== false;

  // ── The meeting: running, or next ──
  if (!meetings) {
    // nothing
  } else if (snap.recording) {
    const title = snap.recording.title ? ` · ${snap.recording.title}` : '';
    out.push(item('Stop meeting notes', `Recording${title} · ${elapsed(snap.recording.startedAt, now)}`, { click: fn('stopNotes') }));
    out.push(SEP);
  } else if (cal.connected && !signedOut) {
    const m = nextMeeting(cal.meetings, now);
    if (m) {
      const start = _d(m.start);
      const underway = start.getTime() <= now.getTime();
      const when = underway ? 'Now' : whenLabel(start, now, loc);
      const how = m.joinUrl ? `${m.provider || 'Video call'} · click to join` : (m.calendarUrl ? 'click to open in Calendar' : '');
      out.push(header('Next meeting'));
      out.push(item(m.title, [when, how].filter(Boolean).join(' · '), {
        click: fn('joinMeeting', m),
        enabled: !!(m.joinUrl || m.calendarUrl),
      }));
    }
  }

  // ── Today's meetings ──
  let today;
  if (!meetings) {
    today = null;
  } else if (signedOut) {
    today = [SIGN_IN];
  } else if (cal.connected === false) {
    today = [{ label: cal.reconnect ? 'Reconnect your calendar…' : 'Connect your calendar…', click: fn('connectCalendar') }];
  } else if (cal.connected == null) {
    today = [{ label: 'Loading your calendar…', enabled: false }];
  } else {
    const list = (cal.meetings || []).slice(0, TODAY_MAX);
    today = list.length
      ? list.map((m) => item(m.title, [whenLabel(m.start, now, loc), m.provider].filter(Boolean).join(' · '), {
        click: fn('joinMeeting', m), enabled: !!(m.joinUrl || m.calendarUrl),
      }))
      : [{ label: 'No more meetings today', enabled: false }];
    today.push(SEP, { label: 'Open Google Calendar', click: fn('openCalendar') });
  }
  if (today) out.push({ label: "See today's meetings", submenu: today });

  // ── Past notes ──
  if (meetings) {
    const notes = (snap.pastNotes || []).slice(0, PAST_NOTES);
    out.push({
      label: 'Past notes',
      submenu: [
        ...(signedOut ? [SIGN_IN] : notes.length
          ? notes.map((n) => item(n.title || 'Meeting', pastLabel(n.started_at, now, loc), { click: fn('openNote', n.id) }))
          : [{ label: 'No meeting notes yet', enabled: false }]),
        SEP,
        { label: 'All meeting notes…', click: fn('allNotes') },
      ],
    });
    out.push(SEP);
  }

  if (meetings && !snap.recording) out.push({ label: 'Take meeting notes', click: fn('takeNotes') });
  out.push({ label: 'Open QuickMind', click: fn('open') });
  const askAccel = acceleratorFor(snap.commandShortcut);
  out.push({ label: 'Ask QuickMind', click: fn('ask'), ...(askAccel ? { accelerator: askAccel, registerAccelerator: false } : {}) });
  out.push(SEP);

  // ── Tasks ──
  const tasks = (snap.tasks || []).filter((t) => t && !t.stopped).slice(0, TASKS_MAX);
  out.push({
    label: 'Tasks',
    submenu: [
      ...(signedOut ? [SIGN_IN] : tasks.length
        ? tasks.map((t) => {
          const when = t.last_run_at ? whenLabel(t.last_run_at, now, loc) : '';
          const line = t.paused
            ? 'Paused'
            : t.last_summary ? [String(t.last_summary).replace(/[.!]+$/, ''), when].filter(Boolean).join(' · ') : 'No updates yet';
          return item(t.title, line.length > 90 ? `${line.slice(0, 89)}…` : line, { click: fn('openTask', t.id) });
        })
        : [{ label: 'No tasks yet', enabled: false }]),
      SEP,
      { label: 'All tasks…', click: fn('allTasks') },
    ],
  });
  out.push(SEP);

  out.push({ label: 'Check for updates…', click: fn('checkUpdates') });
  out.push(SEP);
  out.push({ label: 'Paste last dictation', enabled: !!snap.lastDictation, click: fn('pasteLast') });
  out.push(SEP);

  // ── Settings ──
  out.push({ label: 'Shortcuts…', click: fn('shortcuts') });
  const mics = snap.mics || { devices: [], selected: '', defaultLabel: '', builtIn: '' };
  const known = (mics.devices || []).some((d) => d.id === mics.selected);
  const autoDetect = { label: mics.defaultLabel ? `Auto-detect (${mics.defaultLabel})` : 'Auto-detect', type: 'radio' };
  out.push({
    label: 'Microphone',
    submenu: [
      // Settings → Microphone's own words for the same choices. An unplugged
      // pick falls to the built-in mic, as capture does (lib/readyMic.js).
      ...(mics.builtIn
        ? [{ label: 'Built-in mic (recommended)', type: 'radio', checked: !known && mics.selected !== 'auto', click: fn('setMic', '') },
          { ...autoDetect, checked: !known && mics.selected === 'auto', click: fn('setMic', 'auto') }]
        : [{ ...autoDetect, checked: !known, click: fn('setMic', '') }]),
      ...(mics.devices || []).map((d) => ({ label: d.label || 'Microphone', type: 'radio', checked: known && d.id === mics.selected, click: fn('setMic', d.id) })),
    ],
  });
  // Locked by a company's admins: shown, not changeable, and says why where
  // the menu can carry a second line.
  out.push(snap.screenContextLocked
    ? { label: 'Screen context', type: 'checkbox', checked: snap.screenContext !== false, enabled: false, ...(snap.sublabels ? { sublabel: 'Set by your admin' } : {}) }
    : { label: 'Screen context', type: 'checkbox', checked: snap.screenContext !== false, click: (mi) => fn('setScreenContext', !!(mi && mi.checked))() });
  out.push({ label: 'Always on top', type: 'checkbox', checked: !!snap.alwaysOnTop, click: (mi) => fn('setAlwaysOnTop', !!(mi && mi.checked))() });
  if (snap.platform === 'win32' && typeof snap.glass === 'boolean') {
    out.push({ label: 'Window glass (acrylic)', type: 'checkbox', checked: snap.glass, click: (mi) => fn('setGlass', !!(mi && mi.checked))() });
  }
  out.push(SEP);

  out.push({ label: 'Help center', click: fn('helpCenter') });
  out.push({ label: 'Talk to support', click: fn('support') });
  out.push({ label: 'Share feedback', click: fn('feedback') });
  out.push(SEP);

  const cd = !snap.recording && snap.platform === 'darwin' ? countdownMeeting(snap, now) : null;
  if (cd) out.push({ label: 'Hide next meeting from menu bar', click: fn('hideNextMeeting', cd.id) });
  out.push({ label: 'Quit QuickMind', click: fn('quit'), ...(snap.platform === 'darwin' ? { accelerator: 'Command+Q', registerAccelerator: false } : {}) });
  return out;
}

const DOCK_NOTES = 5;
const DOCK_JOIN_MS = 60 * 60 * 1000;   // a meeting this close is offered to join

/**
 * The Dock icon's menu (macOS): what is worth a right-click on the Dock, from
 * the same snapshot and actions as the menu bar menu. Wispr Flow's has Start
 * Notetaker, Open Notetaker and Open Wispr Flow; QuickMind's has its meeting
 * notes, the ways in (Ask, a new chat, a new note), and the app itself. macOS
 * puts its own Options, Show All Windows, Hide and Quit below.
 *
 * Built ahead of time, not as it opens (macOS asks for it and does not wait),
 * so nothing in it counts: times are clock times, and a running meeting shows
 * its name rather than a timer that would stop where it was built.
 */
function buildDockTemplate(s, act = {}) {
  const snap = s || {};
  const now = snap.now ? _d(snap.now) : new Date();
  const loc = snap.locale;
  const fn = _handlers(act);
  const item = _itemMaker({ sublabels: !!snap.sublabels });
  if (snap.signedIn === false) return [{ label: 'Sign in to QuickMind…', click: fn('signIn') }];

  const out = [];
  // ── Meeting notes: stop the one running, or take some, or join the next ──
  // (none in a company's app, which has no meetings: buildTrayTemplate)
  if (snap.meetings === false) {
    // nothing
  } else if (snap.recording) {
    out.push(item('Stop meeting notes', snap.recording.title ? `Recording · ${_short(snap.recording.title, 40)}` : 'Recording', { click: fn('stopNotes') }));
  } else {
    out.push({ label: 'Take meeting notes', click: fn('takeNotes') });
    const cal = snap.calendar || {};
    const m = cal.connected ? nextMeeting(cal.meetings, now) : null;
    const start = m ? _d(m.start) : null;
    if (m && m.joinUrl && start && start.getTime() - now.getTime() <= DOCK_JOIN_MS) {
      const when = start.getTime() <= now.getTime() ? 'now' : whenLabel(start, now, loc);
      out.push(item(`Join ${_short(m.title, 40)}`, [when, m.provider].filter(Boolean).join(' · '), { click: fn('joinMeeting', m) }));
    }
  }
  if (snap.meetings !== false) {
    const notes = (snap.pastNotes || []).slice(0, DOCK_NOTES);
    out.push({
      label: 'Meeting notes',
      submenu: [
        ...(notes.length
          ? notes.map((n) => item(_short(n.title || 'Meeting', 40), pastLabel(n.started_at, now, loc), { click: fn('openNote', n.id) }))
          : [{ label: 'No meeting notes yet', enabled: false }]),
        SEP,
        { label: 'All meeting notes…', click: fn('allNotes') },
      ],
    });
    out.push(SEP);
  }

  // ── The ways in ──
  out.push({ label: 'Ask QuickMind', click: fn('ask') });
  out.push({ label: 'New chat', click: fn('newChat') });
  out.push({ label: 'New note', click: fn('newNote') });
  out.push(SEP);

  out.push({ label: 'Open QuickMind', click: fn('open') });
  out.push({ label: 'Settings…', click: fn('settings') });
  return out;
}

// A company's app (ADR 0037) shows its own name in these menus: every label
// passes through brand.text, which leaves QuickMind's own app as it was.
function _branded(items) {
  const brand = require('./brand');
  return items.map((it) => {
    if (!it || typeof it !== 'object') return it;
    const out = { ...it };
    if (typeof out.label === 'string') out.label = brand.text(out.label);
    if (Array.isArray(out.submenu)) out.submenu = _branded(out.submenu);
    return out;
  });
}
const buildTrayTemplateBranded = (s, act) => _branded(buildTrayTemplate(s, act));
const buildDockTemplateBranded = (s, act) => _branded(buildDockTemplate(s, act));

module.exports = {
  buildTrayTemplate: buildTrayTemplateBranded, buildDockTemplate: buildDockTemplateBranded, menuBarTitle, countdownMeeting, nextMeeting, whenLabel, pastLabel, elapsed,
  acceleratorFor, nativeMenuFeatures, COUNTDOWN_MS, STARTED_GRACE_MS, DOCK_JOIN_MS,
};
