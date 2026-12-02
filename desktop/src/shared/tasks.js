
export const TASK_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 4v5h-5"/><path d="M12 7.5V12l3 2"/></svg>';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function _hm(t) {
  const m = String(t || '08:00').trim().match(TIME_RE);
  return m ? [Number(m[1]), Number(m[2])] : [8, 0];
}

function _clock(hh, mm) {
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`;
}

function _weekday(v) {
  if (Number.isInteger(v) && v >= 0 && v <= 6) return v;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (/^[0-6]$/.test(s)) return Number(s);
  const i = WEEKDAYS.findIndex((d) => s.length >= 3 && d.toLowerCase().startsWith(s.slice(0, 3)));
  return i >= 0 ? i : null;
}

export function describeSchedule(t) {
  const o = t || {};
  const [hh, mm] = _hm(o.local_time || o.localTime || o.time);
  const at = _clock(hh, mm);
  const cadence = String(o.cadence || 'daily').toLowerCase();
  if (cadence === 'weekdays') return `Weekdays at ${at}`;
  if (cadence === 'weekly') {
    const wd = _weekday(o.weekday);
    return wd == null ? `Every week at ${at}` : `Every ${WEEKDAYS[wd]} at ${at}`;
  }
  return `Every day at ${at}`;
}

const TASK_BLOCK_RE = /\[TASK\]([\s\S]*?)\[\/TASK\]/g;

export function taskBlocks(text) {
  const out = [];
  for (const m of String(text || '').matchAll(TASK_BLOCK_RE)) {
    try {
      const j = JSON.parse(m[1].trim());
      if (j && typeof j === 'object' && j.title) {
        out.push({ title: String(j.title).replace(/\s+/g, ' ').trim().slice(0, 80), cadence: j.cadence, time: j.time, weekday: j.weekday });
      }
    } catch { }
  }
  return out;
}

function _sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function _dayDiff(a, b) {
  const da = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  const db = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((da - db) / 86400000);
}
function _time(d) {
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}
function _date(d, now) {
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('en-US', opts);
}

export function nextLabel(iso, now = new Date()) {
  const d = new Date(iso);
  if (!iso || !Number.isFinite(d.getTime())) return '';
  const diff = _dayDiff(d, now);
  if (diff === 0) return `today, ${_time(d)}`;
  if (diff === 1) return `tomorrow, ${_time(d)}`;
  if (diff > 1 && diff < 7) return `${d.toLocaleDateString('en-US', { weekday: 'long' })}, ${_time(d)}`;
  return `${_date(d, now)}, ${_time(d)}`;
}

export function dayLabel(iso, now = new Date()) {
  const d = new Date(iso);
  if (!iso || !Number.isFinite(d.getTime())) return '';
  if (_sameDay(d, now)) return `Today · ${_time(d)}`;
  if (_dayDiff(d, now) === -1) return `Yesterday · ${_time(d)}`;
  const wd = d.toLocaleDateString('en-US', { weekday: 'long' });
  return `${wd}, ${_date(d, now)} · ${_time(d)}`;
}

export function foldLabel(iso, now = new Date()) {
  const d = new Date(iso);
  if (!iso || !Number.isFinite(d.getTime())) return '';
  if (_sameDay(d, now)) return 'Today';
  if (_dayDiff(d, now) === -1) return 'Yesterday';
  return `${d.toLocaleDateString('en-US', { weekday: 'long' })}, ${_date(d, now)}`;
}

export function nextShort(task, now = new Date()) {
  const t = task || {};
  const d = new Date(t.next_run_at);
  if (!t.next_run_at || !Number.isFinite(d.getTime())) return '';
  const [hh, mm] = _hm(t.local_time || t.localTime || t.time);
  if (d.getHours() !== hh || d.getMinutes() !== mm) return nextLabel(t.next_run_at, now);
  const diff = _dayDiff(d, now);
  if (diff === 0) return 'later today';
  if (diff === 1) return 'tomorrow';
  if (diff > 1 && diff < 7) return d.toLocaleDateString('en-US', { weekday: 'long' });
  return _date(d, now);
}

export function statusLine(task, now = new Date()) {
  const t = task || {};
  if (t.stopped) return 'Stopped';
  const sched = t.schedule || describeSchedule(t);
  if (t.paused) return `${sched} · paused`;
  if (t.running) return `${sched} · running now`;
  const next = nextShort(t, now);
  return next ? `${sched} · next: ${next}` : sched;
}

const _ts = (m) => {
  const t = new Date(m && (m.ts || m.timestamp) || 0).getTime();
  return Number.isFinite(t) ? t : 0;
};

export function taskThread(task, runs, messages = [], { now = new Date() } = {}) {
  const t = task || {};
  const base = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && !m.taskRun);
  if (!base.length) {
    base.push({ role: 'user', hidden: true, content: `${describeSchedule(t)}: ${t.prompt || t.title || ''}`.trim(), ts: t.created_at || null });
  }
  const updates = (Array.isArray(runs) ? runs : [])
    .filter((r) => r && r.status === 'ok' && r.result)
    .sort((a, b) => new Date(a.ran_at) - new Date(b.ran_at));

  const out = [];
  let i = 0;
  for (const r of updates) {
    const at = new Date(r.ran_at).getTime();
    while (i < base.length && (!_ts(base[i]) || _ts(base[i]) <= at)) out.push(base[i++]);
    const tag = { taskId: t.id, runId: r.id, ranAt: r.ran_at };
    out.push({ role: 'user', hidden: true, content: `Scheduled update for "${t.title || 'this task'}", ${dayLabel(r.ran_at, now)}`, ts: r.ran_at, taskRun: tag });
    out.push({ role: 'assistant', content: r.result, ts: r.ran_at, taskRun: tag, ...(Array.isArray(r.sources) && r.sources.length ? { sources: r.sources } : {}) });
  }
  while (i < base.length) out.push(base[i++]);
  return out;
}

export function foldedUpdates(order) {
  const list = Array.isArray(order) ? order : [];
  const updates = list.filter((x) => x && x.kind === 'update');
  if (updates.length < 2) return [];
  const newest = updates[updates.length - 1].id;
  const folded = [];
  for (let k = 0; k < list.length; k++) {
    const x = list[k];
    if (!x || x.kind !== 'update' || x.id === newest) continue;
    const next = list[k + 1];
    if (next && next.kind === 'message') continue;
    folded.push(x.id);
  }
  return folded;
}

export function updateHeadline(text) {
  const first = String(text || '').split('\n').map((l) => l.trim()).find((l) => l && !/^\|/.test(l)) || '';
  return first.replace(/\*\*|__|`/g, '').replace(/\[(\d{1,3})\]/g, '').replace(/\[NEW\]/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim().slice(0, 160);
}

export function taskForSession(session, tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (!session || !list.length) return null;
  const byId = list.filter((t) => t && t.conversation_id && t.conversation_id === session.id);
  if (byId.length) return byId.find((t) => !t.stopped) || byId[0];
  const titles = new Set();
  for (const m of session.messages || []) {
    if (m && m.role === 'assistant' && typeof m.content === 'string' && m.content.indexOf('[TASK]') !== -1) {
      for (const b of taskBlocks(m.content)) titles.add(b.title.toLowerCase());
    }
  }
  if (!titles.size) return null;
  const byTitle = list.filter((t) => t && titles.has(String(t.title || '').toLowerCase()));
  return byTitle.find((t) => !t.stopped) || byTitle[0] || null;
}

export const TASK_IDEAS = Object.freeze([
  { id: 'garage', icon: 'tag', title: 'Garage sales near you', cadence: 'weekly', weekday: 6, time: '07:00',
    match: /\b(garage|yard|estate) sales?\b/,
    blurb: 'Sales within 5 miles, with hours and directions',
    prompt: 'Find garage sales and yard sales happening today within 5 miles of [your address]. For each: address, hours, and what is for sale.' },
  { id: 'ai-news', icon: 'news', title: 'Morning AI news', cadence: 'weekdays', time: '07:30',
    match: /\bai\b.*\bnews\b|\bnews\b.*\bai\b|artificial intelligence/,
    blurb: 'The 5 stories that matter, one line each',
    prompt: 'The 5 most important AI news stories from the last 24 hours, one line each, with sources.' },
  { id: 'flights', icon: 'plane', title: 'Flight price watch', cadence: 'weekly', weekday: 1, time: '09:00',
    match: /\bflights?\b|\bairfares?\b/,
    blurb: 'Cheapest round trips for your dates',
    prompt: 'Cheapest round-trip flights from [your city] to [destination] for [your dates]: airline, stops, times and price.' },
  { id: 'concerts', icon: 'music', title: 'Concerts this weekend', cadence: 'weekly', weekday: 4, time: '18:00',
    match: /\bconcerts?\b|\blive music\b|\bgigs?\b/,
    blurb: 'Shows near you, with tickets and times',
    prompt: 'Concerts and live music in [your city] this weekend: who, where, when, and ticket prices.' },
  { id: 'mortgage', icon: 'home', title: 'Mortgage rates', cadence: 'daily', time: '09:00',
    match: /\bmortgages?\b/,
    blurb: "Today's 30-year rate and the change",
    prompt: "Today's average 30-year fixed mortgage rate in the US, and how it changed since yesterday." },
  { id: 'jobs', icon: 'case', title: 'New job postings', cadence: 'weekdays', time: '08:00',
    match: /\bjobs?\b|\bhiring\b/,
    blurb: 'Roles that match, posted in the last day',
    prompt: 'New [job title] job postings in [your city] or remote from the last 24 hours: company, title, pay if listed, and link.' },
]);

export function ideasFor(tasks, n = TASK_IDEAS.length) {
  const have = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && !t.stopped)
    .map((t) => `${t.title || ''}\n${t.prompt || ''}`.toLowerCase());
  return TASK_IDEAS
    .filter((i) => !have.some((h) => h.includes(i.title.toLowerCase()) || (i.match && i.match.test(h))))
    .slice(0, Math.max(0, n));
}

export function firstPlaceholder(text) {
  const m = String(text || '').match(/\[[^\]\n]{1,40}\]/);
  return m ? [m.index, m.index + m[0].length] : null;
}

export function tasksLocked(c) {
  return !!(c && c.at && c.limit === 0);
}

export function selfStopNote(task, runs = []) {
  const t = task || {};
  if (t.stopped && t.last_reason === 'declined') {
    const r = (Array.isArray(runs) ? runs : []).find((x) => x && x.reason === 'declined');
    return `QuickMind won't do this task, so it was stopped.${r && r.summary ? ` ${r.summary}` : ''}`;
  }
  if (t.paused && !t.stopped && t.last_reason === 'failing') {
    return "Paused: it didn't work 3 times in a row. Resume it to try again.";
  }
  return '';
}

export function filterTasks(tasks, { tab = 'all', query = '' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  return (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && !t.stopped)
    .filter((t) => (tab === 'running' ? !t.paused : tab === 'paused' ? !!t.paused : true))
    .filter((t) => !q || `${t.title || ''} ${t.prompt || ''}`.toLowerCase().includes(q));
}
