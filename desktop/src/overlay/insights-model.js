/* ══ INSIGHTS: the model ══
 * Everything the Insights page shows, worked out from what QuickMind keeps: the
 * local stats (stats.js, synced to the account), the conversations, the
 * meetings and the memory list. Pure: no DOM and no IPC (insights.js fetches,
 * insights-view.js draws), so it is tested on its own.
 *
 * The page grows with use. A card whose data is not there yet never shows
 * zeros or "Not enough data yet": it says what unlocks it and how close you are
 * (`lock: { need, have }`). Day one shows the firsts; the year's clock starts
 * with one line and gains one for every day you use QuickMind.
 */
import { STOP_WORDS } from './stats.js';

const DAY_MS = 86400000;
export const TYPING_WPM = 40;     // a typical sustained typing speed
export const SPEECH_WPM = 130;    // everyday speech, a commonly cited rate

export const UNLOCK = {
  timeBack: 100,   // words said aloud
  rhythm: 30,      // commands
  profile: 20,     // commands
  words: 200,      // words through QuickMind
  repeats: 5,      // times a short command was given
  timeline: 2,     // months with enough use to have a profile
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];   // stats.hours is Monday-first
const NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

// Kinds of command (stats intent keys): label, short noun, colour.
export const KINDS = {
  rewrite:       { label: 'Rewrite & polish', noun: 'rewriting',     color: '#60A5FA' },
  reply:         { label: 'Reply / draft',    noun: 'replies',       color: '#F59E0B' },
  dictation:     { label: 'Dictation',        noun: 'dictation',     color: '#A78BFA' },
  explain:       { label: 'Explain / answer', noun: 'questions',     color: '#F472B6' },
  summarize:     { label: 'Summarize',        noun: 'summaries',     color: '#34D399' },
  extract_tasks: { label: 'Task extraction',  noun: 'task lists',    color: '#FB923C' },
  general:       { label: 'General',          noun: 'everything else', color: '#9CA3AF' },
  ai:            { label: 'Voice commands',   noun: 'voice commands', color: '#93C5FD' },
};
const kindOf = (intent) => KINDS[intent] || { label: intent, noun: intent, color: '#9CA3AF' };

// Profiles: one per kind that says something about how you work, and the
// Power User for when no one kind leads. Icons are 24×24 stroke paths; they
// stand in for an illustration and label the research rows.
export const PROFILES = {
  rewrite:       { key: 'refiner',     name: 'The Refiner',          soft: 'rgba(96,165,250,0.16)',  fg: '#93C5FD', icon: ['M12 20h9', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z'],
                   desc: 'Rough ideas in, polished prose out. You know exactly what needs to change, and you hand the rewriting to QuickMind.' },
  reply:         { key: 'communicator', name: 'The Communicator',    soft: 'rgba(245,158,11,0.16)',  fg: '#FCD34D', icon: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
                   desc: 'Your words keep conversations moving. You draft the replies and messages, and QuickMind helps you say it right.' },
  dictation:     { key: 'voice',       name: 'The Voice Thinker',    soft: 'rgba(167,139,250,0.16)', fg: '#C4B5FD', icon: ['M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z', 'M5 10a7 7 0 0 0 14 0', 'M12 17v5'],
                   desc: 'You think out loud. Speaking is how your ideas come out fastest, and QuickMind writes them down as you go.' },
  explain:       { key: 'seeker',      name: 'The Knowledge Seeker', soft: 'rgba(244,114,182,0.16)', fg: '#F9A8D4', icon: ['M9 18h6', 'M10 22h4', 'M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z'],
                   desc: 'You ask the right questions. Things you are learning, things you are looking into: QuickMind explains, on demand.' },
  summarize:     { key: 'synthesizer', name: 'The Synthesizer',      soft: 'rgba(52,211,153,0.16)',  fg: '#6EE7B7', icon: ['M3 4h18l-7 8v6l-4 2v-8z'],
                   desc: 'Long threads and dense documents come to you, and you turn them into what matters. QuickMind does the condensing.' },
  extract_tasks: { key: 'executor',    name: 'The Executor',         soft: 'rgba(251,146,60,0.16)',  fg: '#FDBA74', icon: ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'],
                   desc: 'Ideas do not stay ideas with you. You turn meetings, messages and notes into next steps.' },
  general:       { key: 'power',       name: 'The Power User',       soft: 'rgba(255,255,255,0.1)',  fg: '#E5E7EB', icon: ['M13 2L3 14h9l-1 8 10-12h-9z'],
                   desc: 'You reach for QuickMind for everything: writing, questions, replies and more, with no one kind of command in the lead.' },
};
const PROFILE_KINDS = ['rewrite', 'reply', 'dictation', 'explain', 'summarize', 'extract_tasks'];
const LEAD_SHARE = 0.25;   // a kind needs a quarter of all commands to name the profile

const TOPIC_RULES = [
  { label: 'Coding & technical',  color: '#F59E0B', keys: ['code','coding','function','bug','fix','debug','error','variable','import','class','script','python','javascript','react','html','css','api','sql','database','git','deploy'] },
  { label: 'Email & messages',    color: '#34D399', keys: ['email','message','reply','respond','draft','send','write back','slack','mail','inbox','text','dm','chat'] },
  { label: 'Planning & standups', color: '#A78BFA', keys: ['plan','planning','standup','meeting','agenda','schedule','task','todo','roadmap','sprint','deadline','project','goal'] },
  { label: 'Product & design',    color: '#3B82F6', keys: ['design','figma','layout','ui','ux','wireframe','feature','product','prototype','button','component','style','color','font','spacing'] },
  { label: 'Writing & content',   color: '#F472B6', keys: ['write','writing','blog','post','article','content','essay','report','document','paragraph','intro','conclusion','edit','proofread'] },
];
const WORK_KEYS = ['email','meeting','report','standup','project','deadline','client','invoice','slack','jira','notion','figma','code','deploy','review','feedback','task','sprint','agenda','proposal','presentation','colleague','manager','team'];

// ── small helpers ──────────────────────────────────────────────────────────────

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
export const fmt = (n) => Number(n || 0).toLocaleString('en-US');

/** The key a local day's activity is recorded under (stats.js uses the ISO date
 *  of the moment; local noon gives the same date in every common timezone). */
export function dayKey(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).toISOString().slice(0, 10);
}
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);
const keyDate = (k) => new Date(`${k}T12:00:00`);

export function hourLabel(h) {
  if (h === 0) return '12 a.m.';
  if (h === 12) return '12 p.m.';
  return h < 12 ? `${h} a.m.` : `${h - 12} p.m.`;
}

/** "Day one" … "Day ten", then "Day 11". `days` counts from 0 on the first day. */
export function dayLabel(days) {
  const n = Math.max(0, Math.floor(days)) + 1;
  return n <= NUMBER_WORDS.length ? `Day ${NUMBER_WORDS[n - 1]}` : `Day ${n}`;
}

export function hoursText(h) {
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  return `${h < 10 ? h.toFixed(1) : Math.round(h)} h`;
}

export const shortDate = (d) => `${MONTHS[d.getMonth()].slice(0, 3)} ${d.getDate()}`;

/** Calendar weeks, Monday first, the last one this week so far, oldest first:
 *  { start, label: 'Oct 6', n }. Real weeks, so a peak can be named. */
export function weeklyBuckets(perDay, now, weeks = 12) {
  const todayKey = dayKey(now);
  const monday = addDays(now, -((now.getDay() + 6) % 7));
  const out = [];
  for (let w = weeks - 1; w >= 0; w--) {
    const start = addDays(monday, -7 * w);
    let n = 0;
    for (let d = 0; d < 7; d++) {
      const k = dayKey(addDays(start, d));
      if (k > todayKey) break;
      n += perDay[k] || 0;
    }
    out.push({ start, label: shortDate(start), n });
  }
  return out;
}
export const weeklySeries = (perDay, now, weeks = 12) => weeklyBuckets(perDay, now, weeks).map((b) => b.n);

/** Where each month begins along the weeks: { x: % along, label: 'Sep' } at the
 *  first week that starts in it, as a calendar marks it. `at(i, count)` places
 *  week i (a point on a line, or the left edge of a bar). The first week is
 *  named only when its month gets room before the next. */
export function monthTicks(buckets, at) {
  const ticks = [];
  buckets.forEach((b, i) => {
    if (b.start.getDate() <= 7 || i === 0) ticks.push({ i, x: +at(i, buckets.length).toFixed(2), label: MONTHS[b.start.getMonth()].slice(0, 3) });
  });
  if (ticks.length > 1 && ticks[0].i === 0 && buckets[0].start.getDate() > 7 && ticks[1].i < 3) ticks.shift();
  return ticks.map(({ x, label }) => ({ x, label }));
}

/** The last 4 complete weeks against the 4 before (this week is not over, so it
 *  would always look like a drop), or null when there is nothing before. A big
 *  rise reads as a multiple: "2.9×", not "↗ 186%". */
export function change(series) {
  const done = series.slice(0, -1);
  const last = sum(done.slice(-4));
  const before = sum(done.slice(-8, -4));
  if (!before) return null;
  const pct = Math.round((last / before - 1) * 100);
  const text = pct >= 100 ? `↗ ${(last / before).toFixed(1)}×` : `${pct >= 0 ? '↗' : '↘'} ${Math.abs(pct)}%`;
  return { pct, text };
}

/** A sparkline in a 120×34 box: the line and the area under it. */
export function sparkline(series) {
  const lo = Math.min(...series), hi = Math.max(...series);
  const pts = series.map((v, i) => `${(i * 120 / Math.max(series.length - 1, 1)).toFixed(1)},${(hi === lo ? 20 : 31 - ((v - lo) / (hi - lo)) * 26).toFixed(1)}`).join(' ');
  return { line: pts, area: `0,34 ${pts} 120,34` };
}

/** Current and longest runs of consecutive active days. A day with no use yet
 *  today does not break the current run. */
export function streaks(dailyCounts, now) {
  const active = (k) => (dailyCounts[k] || 0) > 0;
  let current = 0;
  let d = active(dayKey(now)) ? now : addDays(now, -1);
  while (active(dayKey(d))) { current++; d = addDays(d, -1); }
  const keys = Object.keys(dailyCounts).filter(active).sort();
  let longest = 0, run = 0, prev = null;
  for (const k of keys) {
    const t = keyDate(k).getTime();
    run = prev !== null && Math.round((t - prev) / DAY_MS) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = t;
  }
  return { current, longest: Math.max(longest, current) };
}

/** 52 weeks to this one, Monday first. Each day: level 0–4 against your busy
 *  days (the busiest, or the 90th percentile once there are 10, so one outlier
 *  does not wash out the rest), or 'before' (you had not started) / 'future'. */
export function yearCalendar(dailyCounts, startKey, now) {
  const counts = Object.values(dailyCounts).filter((v) => v > 0).sort((a, b) => a - b);
  const ref = counts.length >= 10 ? counts[Math.floor(0.9 * (counts.length - 1))] : (counts[counts.length - 1] || 1);
  const levelOf = (n) => { const p = n / ref; return p < 0.15 ? 1 : p < 0.35 ? 2 : p < 0.65 ? 3 : 4; };
  const todayKey = dayKey(now);
  const monday = addDays(now, -((now.getDay() + 6) % 7));
  const first = addDays(monday, -51 * 7);
  const weeks = [];
  for (let w = 0; w < 52; w++) {
    const days = [];
    let month = '';
    for (let i = 0; i < 7; i++) {
      const date = addDays(first, w * 7 + i);
      const key = dayKey(date);
      if (i === 0 && date.getDate() <= 7) month = MONTHS[date.getMonth()].slice(0, 3);
      const n = dailyCounts[key] || 0;
      let level;
      if (key > todayKey) level = 'future';
      else if (startKey && key < startKey && !n) level = 'before';
      else level = n ? levelOf(n) : 0;
      days.push({ key, n, level, today: key === todayKey });
    }
    weeks.push({ month, days });
  }
  return weeks;
}

// How each kind is said in a sentence: a day "mostly rewriting", a week's
// "40 rewrites", "replies are growing", "most days, you were drafting replies".
const SAY = {
  rewrite:       { mostly: 'rewriting',       one: 'rewrite',       many: 'rewrites',       name: 'Rewriting',       plural: false, doing: 'rewriting' },
  reply:         { mostly: 'replies',         one: 'reply',         many: 'replies',        name: 'Replies',         plural: true,  doing: 'drafting replies' },
  dictation:     { mostly: 'dictation',       one: 'dictation',     many: 'dictations',     name: 'Dictation',       plural: false, doing: 'dictating' },
  explain:       { mostly: 'questions',       one: 'question',      many: 'questions',      name: 'Questions',       plural: true,  doing: 'asking questions' },
  summarize:     { mostly: 'summaries',       one: 'summary',       many: 'summaries',      name: 'Summaries',       plural: true,  doing: 'summarizing' },
  extract_tasks: { mostly: 'task lists',      one: 'task list',     many: 'task lists',     name: 'Task lists',      plural: true,  doing: 'making task lists' },
  ai:            { mostly: 'voice commands',  one: 'voice command', many: 'voice commands', name: 'Voice commands',  plural: true,  doing: 'giving voice commands' },
  general:       { mostly: 'other requests',  one: 'other request', many: 'other requests', name: 'Everything else', plural: false, doing: null },
};
const sayOf = (k) => SAY[k] || SAY.general;
const leadKind = (kinds = {}) => {
  const e = Object.entries(kinds).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])[0];
  return e ? e[0] : null;
};
const shortDay = (d) => `${WEEKDAYS[(d.getDay() + 6) % 7].slice(0, 3)}, ${MONTHS[d.getMonth()].slice(0, 3)} ${d.getDate()}`;
const countOf = (n, s) => `${fmt(n)} ${n === 1 ? s.one : s.many}`;

/** Your time with QuickMind as a clock: from the day you started (a year at
 *  most) at the top, clockwise round to today, with a small gap at the top
 *  between the two, so however long you have used it the days fill the ring
 *  and each has room. In a 460×460 box: a line out from the ring for each day
 *  you used QuickMind (as long as the day was busy, against your busiest but
 *  never against fewer than 10 commands, so a new account's first lines start
 *  short; the colour of what you did most), a dot for a day you did not, a
 *  tick at each month's first day, your busiest day's line tipped in white,
 *  and "Started" and "Today" outside the ring at either side of the gap. Pure. */
export function yearClock(dailyCounts, dailyKinds = {}, startKey, now) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  const start = keyDate(startKey);
  const yearAgo = addDays(today, -364);
  const sinceStart = start >= yearAgo;
  const from = start > today ? today : sinceStart ? start : yearAgo;
  const n = Math.round((today - from) / DAY_MS) + 1;

  const C = 230, R0 = 104, SPAN = 70, GAP = 26, OUT = R0 + SPAN + 26;
  const deg = (i) => (n === 1 ? -90 : -90 + GAP / 2 + (i / (n - 1)) * (360 - GAP));
  const at = (r, i) => { const a = deg(i) * Math.PI / 180; return [C + r * Math.cos(a), C + r * Math.sin(a)]; };
  const r1 = (v) => +v.toFixed(1);
  const pct = (v) => +(v / 460 * 100).toFixed(2);
  // the ring's length per day: wide lines when there are few days, fine ones for a year
  const perDay = n === 1 ? 24 : (360 - GAP) / (n - 1) * Math.PI / 180 * R0;
  const width = +Math.max(1.6, Math.min(6, perDay * 0.55)).toFixed(2);

  const days = [];
  for (let i = 0; i < n; i++) {
    const date = addDays(from, i), key = dayKey(date);
    days.push({ i, date, key, n: dailyCounts[key] || 0, lead: leadKind(dailyKinds[key]) });
  }
  const used = days.filter((d) => d.n > 0);
  const maxN = Math.max(10, ...used.map((d) => d.n));
  const reach = (d) => 10 + d.n / maxN * SPAN;
  const busiest = used.reduce((a, d) => (d.n > (a ? a.n : 0) ? d : a), null);
  const spokes = used.map((d) => {
    const [x1, y1] = at(R0, d.i), [x2, y2] = at(R0 + reach(d), d.i), [hx, hy] = at(R0 + reach(d) * 0.55, d.i);
    const what = d.lead ? ` · mostly ${sayOf(d.lead).mostly}` : '';
    return {
      key: d.key, n: d.n, x1: r1(x1), y1: r1(y1), x2: r1(x2), y2: r1(y2),
      color: d.lead ? kindOf(d.lead).color : '#9CA3AF', kind: d.lead, busiest: d === busiest,
      left: pct(hx), top: pct(hy),
      tip: `${d.i === n - 1 ? 'Today' : shortDay(d.date)} · ${fmt(d.n)} command${d.n === 1 ? '' : 's'}${what}${d === busiest && used.length > 1 ? ' · your busiest' : ''}`,
    };
  });
  const dots = days.filter((d) => !d.n && d.i !== n - 1).map((d) => { const [x, y] = at(R0 + 4, d.i); return { x: r1(x), y: r1(y) }; });
  // a tick at each month's first day; its name only where it clears the gap's labels
  const months = days.filter((d) => d.i > 0 && d.date.getDate() === 1).map((d) => {
    const [ax, ay] = at(R0 - 7, d.i), [bx, by] = at(R0 + 2, d.i), [lx, ly] = at(OUT, d.i);
    const clear = deg(d.i) > -90 + GAP / 2 + 22 && deg(d.i) < 270 - GAP / 2 - 22;
    return { x1: r1(ax), y1: r1(ay), x2: r1(bx), y2: r1(by), x: r1(lx), y: r1(ly), label: clear ? MONTHS[d.date.getMonth()].slice(0, 3) : '' };
  });
  const [tx, ty] = at(R0 - 12, n - 1);
  // the ring itself: from the first day round to today; a whole circle on day one
  const track = n > 1
    ? (() => { const [x0, y0] = at(R0, 0), [x1, y1] = at(R0, n - 1); return `M${r1(x0)},${r1(y0)} A${R0},${R0} 0 1 1 ${r1(x1)},${r1(y1)}`; })()
    : `M${C},${C - R0} A${R0},${R0} 0 1 1 ${C - 0.1},${C - R0}`;
  // "Started …" to the right of the gap, "Today" to its left, both outside the ring
  const top = pct(C - OUT * Math.cos(GAP / 2 * Math.PI / 180) + 6);
  const side = pct(C + OUT * Math.sin((GAP / 2 + 4) * Math.PI / 180));
  const out = {
    n, sinceStart, spokes, dots, months, track, width,
    active: used.length, since: n,
    today: { x: r1(tx), y: r1(ty) },
    todayTag: { left: pct(460) - side, top },
    startTag: n > 1 ? { left: side, top, label: sinceStart ? `Started ${shortDate(start)}` : `${shortDate(from)}, ${from.getFullYear()}` } : null,
  };
  // a busiest day only means something once there are two to choose from
  if (busiest && used.length > 1) { const [bx, by] = at(R0 + reach(busiest), busiest.i); out.busy = { x: r1(bx), y: r1(by) }; } else out.busy = null;

  // what to say about it
  const leads = {};
  for (const d of used) if (d.lead) leads[d.lead] = (leads[d.lead] || 0) + 1;
  const most = leadKind(leads);
  out.eyebrow = sinceStart ? 'Since you started' : 'The last 12 months';
  if (n === 1) out.headline = used.length ? 'Your first day: the first line on your clock.' : 'Your clock starts with your first command.';
  else out.headline = `You used QuickMind on ${fmt(out.active)} of the ${sinceStart ? `${fmt(n)} days since you started` : `last ${fmt(n)} days`}.`;
  out.busiest = busiest ? { key: busiest.key, n: busiest.n, label: `${WEEKDAYS[(busiest.date.getDay() + 6) % 7]}, ${MONTHS[busiest.date.getMonth()]} ${busiest.date.getDate()}` } : null;
  out.doing = most && sayOf(most).doing && out.active >= 3 ? sayOf(most).doing : null;
  out.kinds = Object.keys(leads).sort((a, b) => leads[b] - leads[a]).map((k) => ({ key: k, label: sayOf(k).name, color: kindOf(k).color }));
  return out;
}

/** Your commands week by week, stacked by kind from the bottom (the most used
 *  kind lowest), so the top edge is how many you gave that week: up to the
 *  last 26 weeks, from the first week QuickMind knew what kind each command
 *  was. In a 1000×240 box, with a scale, a label for each band beside the last
 *  week, and a plain sentence on what changed. Null below two weeks. Pure. */
export function mixOverTime(dailyKinds = {}, now, maxWeeks = 26) {
  const known = Object.keys(dailyKinds).filter((k) => Object.values(dailyKinds[k] || {}).some((n) => n > 0)).sort();
  if (!known.length) return null;
  const todayKey = dayKey(now);
  const monday = addDays(now, -((now.getDay() + 6) % 7));
  const firstDay = keyDate(known[0]);
  const firstMonday = addDays(firstDay, -((firstDay.getDay() + 6) % 7));
  const n = Math.min(maxWeeks, Math.round((monday - firstMonday) / (7 * DAY_MS)) + 1);
  if (n < 2) return null;

  const weeks = [];
  for (let w = 0; w < n; w++) {
    const start = addDays(monday, -7 * (n - 1 - w));
    const byKind = {};
    for (let d = 0; d < 7; d++) {
      const key = dayKey(addDays(start, d));
      if (key > todayKey) break;
      for (const [k, c] of Object.entries(dailyKinds[key] || {})) if (c > 0) byKind[k] = (byKind[k] || 0) + c;
    }
    weeks.push({ start, byKind, total: sum(Object.values(byKind)) });
  }
  const overall = {};
  for (const w of weeks) for (const [k, c] of Object.entries(w.byKind)) overall[k] = (overall[k] || 0) + c;
  const kinds = Object.keys(overall).sort((a, b) => overall[b] - overall[a]);

  // a round top for the scale, four steps or so
  const max = Math.max(1, ...weeks.map((w) => w.total));
  const mag = 10 ** Math.floor(Math.log10(max / 4));
  const step = [1, 2, 5, 10].map((s) => s * mag).find((s) => s * 4 >= max) || 10 * mag;
  const top = Math.ceil(max / step) * step;
  const BASE = 234, H = 222;
  const Y = (v) => BASE - v / top * H;
  const X = (i) => i / (n - 1) * 1000;
  const grid = [];
  for (let v = 0; v <= top; v += step) grid.push({ y: +Y(v).toFixed(1), top: +(Y(v) / 240 * 100).toFixed(2), label: fmt(v) });

  const p = (pt) => `${pt[0].toFixed(1)},${pt[1].toFixed(1)}`;
  const curve = (pts) => {
    let d = '';
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      const c1 = [p1[0] + (p2[0] - p0[0]) / 6, Math.min(BASE, p1[1] + (p2[1] - p0[1]) / 6)];
      const c2 = [p2[0] - (p3[0] - p1[0]) / 6, Math.min(BASE, p2[1] - (p3[1] - p1[1]) / 6)];
      d += ` C${p(c1)} ${p(c2)} ${p(p2)}`;
    }
    return d;
  };
  const lows = kinds.map(() => []), highs = kinds.map(() => []);
  weeks.forEach((w, i) => {
    let acc = 0;
    kinds.forEach((k, j) => { lows[j].push([X(i), Y(acc)]); acc += w.byKind[k] || 0; highs[j].push([X(i), Y(acc)]); });
  });
  const layers = kinds.map((k, j) => {
    const back = lows[j].slice().reverse();
    return { key: k, color: kindOf(k).color, d: `M${p(highs[j][0])}${curve(highs[j])} L${p(back[0])}${curve(back)} Z` };
  });

  // shares: lately (the last four weeks) and, with eight weeks or more, at the start
  const shareOf = (ws) => { const s = {}; let t = 0; for (const w of ws) for (const [k, c] of Object.entries(w.byKind)) { s[k] = (s[k] || 0) + c; t += c; } return (k) => (t ? (s[k] || 0) / t * 100 : 0); };
  const late = shareOf(weeks.slice(-4));
  const lead = kinds.slice().sort((a, b) => late(b) - late(a))[0];
  let up = null, down = null, early = null;
  if (n >= 8) {
    early = shareOf(weeks.slice(0, 4));
    const moved = kinds.map((k) => ({ k, d: late(k) - early(k) })).sort((a, b) => b.d - a.d);
    if (moved[0].d >= 5) up = moved[0].k;
    if (moved[moved.length - 1].d <= -5) down = moved[moved.length - 1].k;
  }
  const L = sayOf(lead), U = up && sayOf(up), D = down && sayOf(down);
  const month = (w) => MONTHS[w.start.getMonth()];
  let headline, subline;
  if (U && up !== lead) headline = `${L.name} leads, and ${U.mostly} ${U.plural ? 'are' : 'is'} growing`;
  else if (U) headline = `${L.name} leads, and more each week`;
  else headline = n >= 8 ? `${L.name} leads, week after week` : `${L.name} leads so far`;
  if (U) {
    subline = `${U.name} went from ${Math.round(early(up))}% of your commands in ${month(weeks[1])} to ${Math.round(late(up))}% in ${month(weeks[n - 1])}`;
    subline += D && down !== up ? `; ${D.mostly} fell from ${Math.round(early(down))}% to ${Math.round(late(down))}%.` : '.';
  } else {
    subline = `${L.name} ${L.plural ? 'are' : 'is'} ${Math.round(late(lead))}% of what you have asked for lately${n >= 8 ? ', and the mix has held steady' : ''}.`;
  }

  // a label for each band beside the last week that has any, kept apart
  const lastI = weeks.map((w) => w.total > 0).lastIndexOf(true);
  let acc = 0;
  const tags = kinds.map((k) => { const v = weeks[lastI].byKind[k] || 0; const mid = Y(acc + v / 2); acc += v; return { k, mid }; })
    .sort((a, b) => b.mid - a.mid);
  for (let i = 1; i < tags.length; i++) if (tags[i - 1].mid - tags[i].mid < 18) tags[i].mid = tags[i - 1].mid - 18;

  return {
    weeks: weeks.map((w, i) => {
      const when = i === n - 1 ? 'This week' : `Week of ${shortDate(w.start)}`;
      const top3 = Object.entries(w.byKind).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, c]) => countOf(c, sayOf(k)));
      return { left: +(i / (n - 1) * 100).toFixed(2), tip: w.total ? `${when} · ${fmt(w.total)} command${w.total === 1 ? '' : 's'}: ${top3.join(', ')}` : `${when} · none` };
    }),
    colW: +(100 / (n - 1)).toFixed(2),
    layers, grid, headline, subline,
    tags: tags.map((t) => ({ label: sayOf(t.k).name, color: kindOf(t.k).color, pct: Math.round(late(t.k)), top: +(t.mid / 240 * 100).toFixed(2) })),
    ticks: monthTicks(weeks.map((w) => ({ start: w.start })), (i, cnt) => i * 100 / (cnt - 1)),
  };
}

function topEntries(map = {}, n = 5) {
  return Object.entries(map).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, n);
}

// The profile a set of command counts points to, and each kind's share.
function profileFrom(counts, total) {
  const spectrum = PROFILE_KINDS.map((intent) => ({ intent, n: counts[intent] || 0 }))
    .map((s) => ({ ...s, share: total ? s.n / total : 0 }))
    .sort((a, b) => b.n - a.n);
  const lead = spectrum[0];
  const intent = lead && lead.n > 0 && lead.share >= LEAD_SHARE ? lead.intent : 'general';
  return { intent, spectrum, lead };
}

// ── the model ──────────────────────────────────────────────────────────────────

/**
 * @param {object}  stats          getStats() (upgraded: upgradeStats)
 * @param {Array}   conversations  getChatHistory(): { timestamp, lastInteractedAt, messageCount }
 * @param {Array|null} meetings    meetingGetList().meetings, or null when unknown
 * @param {Array|null} memories    getMemories(), or null when unknown
 * @param {Array}   dictWords      the dictionary's words
 * @param {Date}    now
 */
export function buildInsightsModel({ stats = {}, conversations = [], meetings = null, memories = null, dictWords = [], now = new Date() } = {}) {
  const dailyCounts = stats.dailyCounts || {};
  const intentCounts = stats.intentCounts || {};
  const history = stats.history || [];
  const allTime = stats.allTime || 0;
  const spoken = stats.spokenWords || 0;
  const wordsProcessed = stats.wordsProcessed || 0;
  const todayKey = dayKey(now);

  const firstDate = stats.firstUseDate ? new Date(stats.firstUseDate) : now;
  const startKey = dayKey(firstDate);
  const daysSinceStart = Math.max(0, Math.round((keyDate(todayKey) - keyDate(startKey)) / DAY_MS));
  const activeDays = Object.values(dailyCounts).filter((v) => v > 0).length;
  const { current: streak, longest } = streaks(dailyCounts, now);

  // ── firsts: day one's checklist; each one turns a part of the page on
  const dictated = spoken > 0 || (intentCounts.dictation || 0) > 0;
  const asked = conversations.length > 0 || allTime - (intentCounts.dictation || 0) > 0;
  const firsts = [
    { key: 'signin', title: 'Sign in', hint: `Done, ${firstDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}.`, unlocks: 'Your streak', done: true },
    { key: 'dictate', title: 'Dictate something', hint: 'Hold your dictation shortcut and speak into any app.', unlocks: 'Speaking speed, time back', done: dictated },
    { key: 'ask', title: 'Ask a question', hint: 'From the strip, or the chat in this window.', unlocks: 'Conversations', done: asked },
    { key: 'meeting', title: 'Record a meeting', hint: 'QuickMind offers to when a call starts.', unlocks: 'Meetings captured', done: !!(meetings && meetings.length) },
    { key: 'dictionary', title: 'Add a word to your dictionary', hint: 'A name or term QuickMind should always spell right.', unlocks: 'Fixed for you', done: dictWords.length > 0 },
  ];
  const firstsDone = firsts.filter((f) => f.done).length;
  const showFirsts = firstsDone < firsts.length && allTime < 50;

  // ── time back: typing what you said, against saying it
  const ownWpm = stats.avgWpm > 0 ? stats.avgWpm : null;
  let timeBack = null;
  if (spoken >= UNLOCK.timeBack) {
    const wpm = ownWpm || SPEECH_WPM;
    const typingH = spoken / TYPING_WPM / 60;
    const speakingH = spoken / wpm / 60;
    const backH = Math.max(0, typingH - speakingH);
    timeBack = {
      spoken, wpm, ownWpm: !!ownWpm, typingH, speakingH, backH,
      speakingPct: Math.round(speakingH / typingH * 100),
      backPct: Math.round(backH / typingH * 100),
    };
  }

  // ── totals with 12 weeks behind them
  const convPerDay = {};
  for (const c of conversations) {
    const t = c.timestamp || c.lastInteractedAt;
    if (t) { const k = dayKey(new Date(t)); convPerDay[k] = (convPerDay[k] || 0) + 1; }
  }
  const meetHoursPerDay = {};
  let meetHours = 0, actionItems = 0, decisions = 0;
  for (const m of meetings || []) {
    const h = (m.duration_seconds || 0) / 3600;
    meetHours += h;
    if (m.started_at) { const k = dayKey(new Date(m.started_at)); meetHoursPerDay[k] = (meetHoursPerDay[k] || 0) + h; }
    actionItems += Array.isArray(m.action_items) ? m.action_items.length : 0;
    decisions += Array.isArray(m.key_decisions) ? m.key_decisions.length : 0;
  }
  // Each total with its 12 weeks: the line, each week's date and amount (for
  // the hover), and the busiest week named under it.
  const kpi = (key, label, value, perDay, color, amount, extra = {}) => {
    const buckets = weeklyBuckets(perDay, now);
    const series = buckets.map((b) => b.n);
    const trend = series.filter((v) => v > 0).length >= 2;
    const spark = trend ? sparkline(series) : null;
    const hi = Math.max(...series), lo = Math.min(...series);
    const weeks = buckets.map((b, i) => ({
      label: b.label, n: b.n, text: amount(b.n), now: i === buckets.length - 1,
      x: +(i * 100 / (buckets.length - 1)).toFixed(2),
      y: hi === lo ? 41 : +((3 + (b.n - lo) / (hi - lo) * 26) / 34 * 100).toFixed(1),   // % from the bottom, as the line draws it
    }));
    const peakWeek = trend ? weeks.reduce((a, b) => (b.n > a.n ? b : a)) : null;
    if (peakWeek) peakWeek.peak = true;
    return {
      key, label, value, color, series, spark, weeks: trend ? weeks : null,
      change: trend ? change(series) : null,
      peak: peakWeek ? { label: peakWeek.now ? 'this week' : peakWeek.label, text: peakWeek.text, now: peakWeek.now } : null,
      ticks: monthTicks(buckets, (i, n) => i * 100 / (n - 1)),
      ...extra,
    };
  };
  const count = (one, many) => (n) => `${fmt(n)} ${n === 1 ? one : many}`;
  const kpis = [
    kpi('words', 'Words dictated', fmt(spoken), stats.dailySpoken || {}, '#34D399', count('word', 'words'), { lockText: 'Starts with your first dictation.' }),
    kpi('commands', 'Commands', fmt(allTime), dailyCounts, '#60A5FA', count('command', 'commands'), { lockText: 'Every request you give QuickMind.' }),
    kpi('conversations', 'Conversations', fmt(conversations.length), convPerDay, '#A78BFA', count('conversation', 'conversations'), { lockText: 'Every chat you start.' }),
    kpi('meetings', 'Meetings captured', meetings ? fmt(meetings.length) : '—', meetHoursPerDay, '#F59E0B', (h) => (h ? hoursText(h) : 'none'), { note: meetings && meetings.length ? hoursText(meetHours) : null, lockText: 'Hours recorded, and what came of them.' }),
  ];

  // ── conversations, by week (the weekly-bars card)
  const convBuckets = weeklyBuckets(convPerDay, now);
  const convWeeks = convBuckets.map((b) => b.n);
  const monthPrefix = todayKey.slice(0, 7);
  const monthDays = Object.keys(convPerDay).filter((k) => k.startsWith(monthPrefix));
  const thisMonth = sum(monthDays.map((k) => convPerDay[k]));
  const conversationsCard = {
    total: conversations.length,
    weeks: convBuckets.map((b, i) => ({
      n: b.n, h: Math.round(b.n / (Math.max(...convWeeks) || 1) * 100),
      tip: `${i === convBuckets.length - 1 ? 'This week' : `Week of ${b.label}`} · ${b.n} conversation${b.n === 1 ? '' : 's'}`,
    })),
    ticks: monthTicks(convBuckets, (i, n) => i * 100 / n),
    change: convWeeks.filter((v) => v > 0).length >= 2 ? change(convWeeks) : null,
    month: MONTHS[now.getMonth()],
    thisMonth,
    perActiveDay: monthDays.length ? +(thisMonth / monthDays.length).toFixed(1) : 0,
    longest: conversations.reduce((m, c) => Math.max(m, c.messageCount || 0), 0),
  };

  // ── when in the week
  const hours = Array.isArray(stats.hours) && stats.hours.length === 168 ? stats.hours : new Array(168).fill(0);
  const hoursTotal = sum(hours);
  let rhythm = null;
  if (hoursTotal >= UNLOCK.rhythm) {
    const max = Math.max(...hours);
    const peak = hours.indexOf(max);
    rhythm = {
      rows: WEEKDAYS.map((day, d) => ({
        day: day.slice(0, 3),
        cells: hours.slice(d * 24, d * 24 + 24).map((n) => {
          const v = n / max;
          return { n, size: v < 0.05 ? 0 : Math.round(4 + v * 12), alpha: +(0.3 + v * 0.7).toFixed(2) };
        }),
      })),
      peakDay: WEEKDAYS[Math.floor(peak / 24)],
      peakHour: hourLabel(peak % 24),
      total: hoursTotal,
    };
  }
  const busiestDay = hoursTotal >= UNLOCK.rhythm ? WEEKDAYS[[0, 1, 2, 3, 4, 5, 6].sort((a, b) => sum(hours.slice(b * 24, b * 24 + 24)) - sum(hours.slice(a * 24, a * 24 + 24)))[0]] : null;

  // ── where words go
  const appWords = topEntries(stats.appWords, 5);
  const apps = appWords.map(([name, words]) => ({ name, words, pct: Math.round(words / appWords[0][1] * 100) }));

  // ── profile and its research
  let profile = null;
  if (allTime >= UNLOCK.profile) {
    const { intent, spectrum, lead } = profileFrom(intentCounts, allTime);
    const p = PROFILES[intent];
    const examples = Object.entries(stats.phrases || {})
      .filter(([, v]) => v.intent === intent && v.n >= 2)
      .sort((a, b) => b[1].n - a[1].n).slice(0, 3)
      .map(([key, v]) => ({ text: v.text || key, n: v.n }));
    // Month by month, from the per-day kinds.
    const byMonth = {};
    for (const [k, kinds] of Object.entries(stats.dailyKinds || {})) {
      const m = k.slice(0, 7);
      if (!byMonth[m]) byMonth[m] = {};
      for (const [kind, n] of Object.entries(kinds)) byMonth[m][kind] = (byMonth[m][kind] || 0) + n;
    }
    const months = Object.keys(byMonth).sort().slice(-4)
      .map((m) => {
        const counts = byMonth[m];
        const total = sum(Object.values(counts));
        if (total < 10) return null;
        const f = profileFrom(counts, total);
        const mp = PROFILES[f.intent];
        return {
          month: MONTHS[+m.slice(5, 7) - 1].slice(0, 3), name: mp.name, icon: mp.icon, soft: mp.soft, fg: mp.fg,
          sub: f.intent === 'general' ? 'no one kind led' : `${kindOf(f.intent).noun} ${Math.round(f.lead.share * 100)}%`,
        };
      })
      .filter(Boolean);
    profile = {
      intent, ...p, basedOn: allTime,
      leadShare: lead ? Math.round(lead.share * 100) : 0,
      spectrum: spectrum.map((s) => ({
        name: PROFILES[s.intent].name, noun: kindOf(s.intent).noun, color: kindOf(s.intent).color,
        soft: PROFILES[s.intent].soft, fg: PROFILES[s.intent].fg, icon: PROFILES[s.intent].icon,
        pct: Math.round(s.share * 100), mine: s.intent === intent,
      })),
      examples,
      timeline: months.length >= UNLOCK.timeline ? months : null,
    };
  }

  // ── words
  const topWords = topEntries(Object.fromEntries(Object.entries(stats.wordCounts || {}).filter(([w]) => !STOP_WORDS.has(w))), 8)
    .map(([word, n], i, all) => ({ rank: i + 1, word, n, pct: Math.round(n / all[0][1] * 100) }));
  const longestWord = (stats.vocab || []).filter((w) => /^[a-z]+$/.test(w) && w.length <= 18)
    .reduce((best, w) => (w.length > best.length ? w : best), '');
  const phrases = Object.entries(stats.phrases || {}).sort((a, b) => b[1].n - a[1].n);
  const signature = phrases[0] && phrases[0][1].n >= 3 ? { text: phrases[0][1].text || phrases[0][0], n: phrases[0][1].n } : null;
  const lastSaid = history.find((h) => h.intent === 'dictation' && h.command);

  // ── milestones for what you have said: early ones come quickly
  const marks = [100, 500, 1000, 2500, 5000];
  let next = marks.find((m) => m > spoken);
  if (!next) next = (Math.floor(spoken / 5000) + 1) * 5000;
  const passed = marks.filter((m) => m <= spoken).concat(
    Array.from({ length: Math.max(0, Math.floor(spoken / 5000) - 1) }, (_, i) => (i + 2) * 5000));

  // ── commands
  const mixTotal = sum(Object.values(intentCounts)) || 1;
  let before = 0;
  const mix = topEntries(intentCounts, 8).map(([intent, n]) => {
    const pct = n / mixTotal * 100;
    const seg = { key: intent, label: kindOf(intent).label, color: kindOf(intent).color, n, pct: Math.round(pct),
      dash: `${Math.max(pct - 0.8, 0.1).toFixed(2)} ${(100 - pct + 0.8).toFixed(2)}`, offset: (-before).toFixed(2) };
    before += pct;
    return seg;
  });
  const topicCounts = TOPIC_RULES.map((r) => ({ ...r, n: 0 }));
  let work = 0;
  for (const h of history) {
    const text = String(h.command || '').toLowerCase();
    const t = topicCounts.find((r) => r.keys.some((k) => text.includes(k)));
    if (t) t.n++;
    if (WORK_KEYS.some((k) => (text || String(h.app || '').toLowerCase()).includes(k))) work++;
  }
  const topicTotal = sum(topicCounts.map((t) => t.n));
  const topics = topicCounts.filter((t) => t.n > 0).sort((a, b) => b.n - a.n)
    .map((t) => ({ label: t.label, color: t.color, pct: Math.round(t.n / topicTotal * 100) }));
  const appCmds = topEntries(stats.appCmds, 5);
  const repeats = phrases.filter(([, v]) => v.n >= UNLOCK.repeats).slice(0, 5).map(([key, v]) => ({ text: v.text || key, n: v.n }));

  return {
    now, todayKey,
    started: { key: startKey, label: firstDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }), daysSinceStart, dayLabel: dayLabel(daysSinceStart) },
    allTime, activeDays, streak, longest, busiestDay,
    firsts, firstsDone, showFirsts,
    timeBack, timeBackLock: timeBack ? null : { need: UNLOCK.timeBack, have: spoken },
    kpis,
    conversations: conversationsCard,
    calendar: yearCalendar(dailyCounts, startKey, now),
    yearClock: yearClock(dailyCounts, stats.dailyKinds, startKey, now),
    mixWeeks: mixOverTime(stats.dailyKinds, now),
    rhythm, rhythmLock: rhythm ? null : { need: UNLOCK.rhythm, have: hoursTotal },
    apps,
    facts: {
      fixes: { total: (stats.wordsCorrected || 0) + (stats.dictionaryFixes || 0), corrected: stats.wordsCorrected || 0, dictionary: stats.dictionaryFixes || 0 },
      memory: memories ? { count: memories.length, week: memories.filter((m) => m.created_at && now - new Date(m.created_at) < 7 * DAY_MS).length } : null,
      meetings: meetings ? { count: meetings.length, hours: meetHours, actionItems, decisions } : null,
    },
    voice: {
      spoken, next, toGo: next - spoken, passed: passed.slice(-6), progress: Math.round(spoken / next * 1000) / 10,
      speaking: ownWpm ? { wpm: ownWpm, vsTyping: +(ownWpm / TYPING_WPM).toFixed(1), vsSpeech: ownWpm - SPEECH_WPM } : null,
      words: wordsProcessed >= UNLOCK.words ? { top: topWords, unique: stats.uniqueWordCount || 0, longest: longestWord } : null,
      wordsLock: wordsProcessed >= UNLOCK.words ? null : { need: UNLOCK.words, have: wordsProcessed },
      signature,
      lastSaid: lastSaid ? { text: lastSaid.command.length > 160 ? `${lastSaid.command.slice(0, 157)}…` : lastSaid.command, at: lastSaid.timestamp, app: lastSaid.app || '' } : null,
    },
    profile, profileLock: profile ? null : { need: UNLOCK.profile, have: allTime },
    commands: {
      total: allTime, mix, kinds: mix.length, topics, topicsFrom: history.length,
      workPct: history.length ? Math.round(work / history.length * 100) : null,
      apps: appCmds.map(([name, n]) => ({ name, n, pct: Math.round(n / appCmds[0][1] * 100) })),
      repeats,
    },
  };
}
