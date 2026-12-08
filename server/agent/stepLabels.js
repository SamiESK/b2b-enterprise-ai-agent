'use strict';


const MAX_LABEL = 80;
const clip = (s, n = MAX_LABEL) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const quote = (q) => `“${clip(q, 40)}”`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;

const _host = (u) => { try { return new URL(String(u || '')).hostname.replace(/^www\./, ''); } catch { return ''; } };

const DAY = 86400000;
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function _day(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
}
const _short = (d) => `${WEEKDAY[d.getUTCDay()]} ${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}`;

function windowLabel(timeMin, timeMax, today) {
  const a = _day(timeMin);
  let b = _day(timeMax);
  if (!a) return 'your calendar';
  if (b && /T00:00(:00)?/.test(String(timeMax)) && b > a) b = new Date(b.getTime() - DAY);
  const t = _day(today);
  const one = (d) => {
    if (t && d.getTime() === t.getTime()) return 'today';
    if (t && d.getTime() === t.getTime() + DAY) return 'tomorrow';
    return _short(d);
  };
  if (!b || b.getTime() === a.getTime()) return one(a);
  return `${one(a)} – ${one(b)}`;
}

function stepLabel(name, args = {}, ctx = {}) {
  const a = args || {};
  switch (name) {
    case 'listCalendarEvents': return clip(`Checking your calendar for ${windowLabel(a.timeMin, a.timeMax, ctx.today)}`);
    case 'searchMeetings':     return clip(a.query ? `Looking through meetings about ${quote(a.query)}` : (a.since ? 'Looking through your recent meetings' : 'Looking through your meetings'));
    case 'readMeeting':        return 'Reading a meeting';
    case 'searchNotes':        return clip(a.query ? `Searching your notes for ${quote(a.query)}` : 'Looking through your notes');
    case 'readNote':           return 'Reading a note';
    case 'searchMemory':       return clip(a.query ? `Checking what you know about ${quote(a.query)}` : 'Checking what you know');
    case 'searchOutlookMail':  return clip(a.query ? `Searching your Outlook for ${quote(a.query)}` : (a.unreadOnly ? 'Checking your unread Outlook mail' : 'Checking your Outlook inbox'));
    case 'readOutlookEmail':   return 'Reading an email';
    case 'listOutlookEvents':  return clip(`Checking your Outlook calendar for ${windowLabel(a.timeMin, a.timeMax, ctx.today)}`);
    case 'findPeople':         return clip(a.query ? `Looking up ${quote(a.query)}` : 'Looking someone up');
    case 'searchMicrosoftFiles': return clip(a.query ? `Searching OneDrive and SharePoint for ${quote(a.query)}` : 'Searching your files');
    case 'readMicrosoftFile':  return 'Reading a file';
    case 'readWebPage':        return clip(_host(a.url) ? `Reading ${_host(a.url)}` : 'Reading a web page');
    case 'searchLibrary':      return clip(a.query ? `Searching the company library for ${quote(a.query)}` : 'Searching the company library');
    case 'readLibraryDocument': return 'Reading a company document';
    case 'runCalculation':     return clip(a.task ? `Calculating ${quote(a.task)}` : 'Running a calculation');
    default:                   return ctx.extra && ctx.extra[name] ? clip(`Looking in ${ctx.extra[name]}`) : 'Looking something up';
  }
}

function stepDone(name, args = {}, data = {}, ctx = {}) {
  const d = data || {};
  switch (name) {
    case 'listCalendarEvents': return { label: stepLabel(name, args, ctx), result: plural((d.events || []).length, 'event') };
    case 'searchMeetings':     return { label: stepLabel(name, args, ctx), result: plural((d.meetings || []).length, 'meeting') };
    case 'readMeeting':        return { label: clip(`Reading ${d.title || 'a meeting'}`), result: d.durationMin ? `${d.durationMin} min` : 'read' };
    case 'searchNotes':        return { label: stepLabel(name, args, ctx), result: plural((d.notes || []).length, 'note') };
    case 'readNote':           return { label: clip(`Reading ${d.title ? quote(d.title) : 'a note'}`), result: d.words ? plural(d.words, 'word') : 'read' };
    case 'searchMemory': {
      const facts = (d.results || []).filter((r) => r && r.kind === 'memory').length;
      const bits = (d.results || []).length - facts;
      return { label: stepLabel(name, args, ctx), result: facts ? plural(facts, 'fact') : (bits ? plural(bits, 'excerpt') : 'nothing saved') };
    }
    case 'searchOutlookMail':  return { label: stepLabel(name, args, ctx), result: plural((d.emails || []).length, 'email') };
    case 'readOutlookEmail':   return { label: clip(`Reading ${d.subject ? quote(d.subject) : 'an email'}`), result: d.thread && d.thread.length ? plural(d.thread.length + 1, 'message') : 'read' };
    case 'listOutlookEvents':  return { label: stepLabel(name, args, ctx), result: plural((d.events || []).length, 'event') };
    case 'findPeople':         return { label: stepLabel(name, args, ctx), result: (d.people || []).length ? plural(d.people.length, 'person', 'people') : 'nobody found' };
    case 'searchMicrosoftFiles': return { label: stepLabel(name, args, ctx), result: plural((d.files || []).length, 'file') };
    case 'readMicrosoftFile': {
      const words = String(d.text || '').split(/\s+/).filter(Boolean).length;
      return { label: clip(`Reading ${d.name ? quote(d.name) : 'a file'}`), result: words ? plural(words, 'word') : 'can’t read it' };
    }
    case 'searchLibrary':      return { label: stepLabel(name, args, ctx), result: d.timedOut ? 'took too long' : plural((d.passages || []).length, 'passage') };
    case 'readLibraryDocument': return { label: clip(`Reading ${d.title ? quote(d.title) : 'a company document'}${d.found && d.locator && d.locator.page != null ? `, page ${d.locator.page}` : ''}`), result: d.found ? 'read' : 'not found' };
    case 'runCalculation':     return { label: stepLabel(name, args, ctx), result: (d.charts || []).length ? plural(d.charts.length, 'chart') : 'done' };
    case 'readWebPage': {
      if (d.kind === 'image') return { label: stepLabel(name, args, ctx), result: 'image fetched' };
      const words = String(d.text || '').split(/\s+/).filter(Boolean).length;
      return { label: clip(d.title ? `Reading ${quote(d.title)}` : stepLabel(name, args, ctx)), result: words ? plural(words, 'word') : 'read' };
    }
    default: return { label: stepLabel(name, args, ctx), result: ctx.extra && ctx.extra[name] ? (d.isError ? 'no answer' : (d.cut ? 'found, only the first part read' : 'found')) : 'done' };
  }
}

const CALC_FAILED = {
  time: 'not enough time left', calls: 'too many in one answer', refs: 'no data named', empty: 'no data named',
  limit: 'daily limit reached', busy: 'calculation service busy', unreachable: 'calculation service unreachable',
  timeout: 'didn’t answer in time', not_configured: 'not set up here', unverified: 'couldn’t check the limit',
};

function stepFailed(name, args = {}, ctx = {}, error = null) {
  const code = error && error.code;
  if (name === 'runCalculation') return { label: stepLabel(name, args, ctx), result: CALC_FAILED[code] || 'didn’t run' };
  if (code === 'timeout') return { label: stepLabel(name, args, ctx), result: 'didn’t answer in time' };
  if (code === 'busy' || code === 'turn_full') return { label: stepLabel(name, args, ctx), result: 'not asked' };
  const verb = /^(listCalendarEvents|listOutlookEvents|searchOutlookMail|searchMicrosoftFiles|findPeople)$/.test(name) ? 'couldn’t reach' : 'couldn’t read';
  return { label: stepLabel(name, args, ctx), result: verb };
}

function whenLabel(iso, tz, today) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  let day, time;
  try {
    const o = tz ? { timeZone: tz } : {};
    day = new Intl.DateTimeFormat('en-CA', { ...o, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    time = new Intl.DateTimeFormat('en-US', { ...o, hour: 'numeric', minute: '2-digit' }).format(d);
  } catch { return ''; }
  const wall = _day(day);
  const t = _day(today);
  if (t && wall && wall.getTime() === t.getTime()) return `today ${time}`;
  if (t && wall && wall.getTime() === t.getTime() + DAY) return `tomorrow ${time}`;
  return wall ? `${_short(wall)} ${time}` : time;
}

function writeStep(kind, d = {}, ctx = {}) {
  const x = d || {};
  switch (kind) {
    case 'reminder': return { state: 'done', label: clip(`Set a reminder ${quote(x.title || 'Reminder')}`), result: whenLabel(x.remind_at, ctx.tz, ctx.today) || 'set' };
    case 'file': {
      const ext = (String(x.filename || '').match(/\.([a-z0-9]+)$/i) || [])[1];
      const kb = x.size ? (x.size >= 1048576 ? `${(x.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(x.size / 1024))} KB`) : '';
      return { state: 'done', label: clip(`Made ${x.filename || 'your file'}`), result: [ext && ext.toUpperCase(), kb].filter(Boolean).join(' · ') || 'ready' };
    }
    case 'note':  return { state: 'done', label: clip(`Saved the note ${quote(x.title || 'Untitled')}`), result: 'saved' };
    case 'email': {
      const ext = (String(x.attachment || '').match(/\.([a-z0-9]+)$/i) || [])[1];
      const att = x.attachment ? ` with the ${ext ? ext.toUpperCase() : 'file'}` : '';
      return { state: 'wait', label: clip(`Email to ${x.to || 'your recipient'}${att}`), result: 'waiting for you' };
    }
    case 'reply': return { state: 'wait', label: clip(`Reply to ${x.to || 'the sender'}`), result: 'waiting for you' };
    case 'event': return { state: 'wait', label: clip(`Calendar event ${quote(x.title || 'Event')}`), result: 'waiting for you' };
    default:      return { state: 'done', label: 'Done', result: '' };
  }
}

function pendingStep(kind, d = {}, state = 'queued') {
  const x = d || {};
  const ext = String(x.type || (String(x.filename || '').match(/\.([a-z0-9]+)$/i) || [])[1] || '').toUpperCase();
  switch (kind) {
    case 'reminder': return { state, label: 'Setting a reminder' };
    case 'note':     return { state, label: 'Saving a note' };
    case 'file':     return { state, label: clip(x.filename ? `Making ${x.filename}` : `Making the ${ext || 'file'}`) };
    case 'email':    return { state, label: clip(`Drafting the email${x.to ? ` to ${x.to}` : ''}`) };
    case 'reply':    return { state, label: 'Drafting the reply' };
    case 'event':    return { state, label: 'Preparing the calendar event' };
    default:         return { state, label: 'Working' };
  }
}

function writeFailed(kind, d = {}) {
  const verb = { reminder: 'couldn’t set', note: 'couldn’t save', file: 'couldn’t make', email: 'couldn’t draft', reply: 'couldn’t draft', event: 'couldn’t prepare' }[kind] || 'not done';
  return { ...pendingStep(kind, d, 'fail'), result: verb };
}

module.exports = { stepLabel, stepDone, stepFailed, writeStep, pendingStep, writeFailed, whenLabel, windowLabel, MAX_LABEL };
