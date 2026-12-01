/* ══ ADMIN › ACTIVITY ══ (a company's own app, its admins only — ADR 0037 addendum 2026-11-06, phase 3)
 *
 * What the organization's people did with its AI: details of requests, never
 * what anyone asked, dictated or recorded. Four tabs over one range (today,
 * 7 days, this month, 90 days, on the admin's own clock):
 *
 *   Overview       totals, requests per day (by the hour for today), requests
 *                  by feature, spend by model, the most active people, and
 *                  what needs attention (a failing data source, apps that
 *                  can't update, a key that stopped, the budget).
 *   By person      every member and open invitation: last active, requests,
 *                  spend, errors, response time, and their app (version,
 *                  platform, whether its update keeps failing).
 *   Request log    one row per request, newest first, filtered by result,
 *                  feature, model, person or a search; "Live" while it shows
 *                  today. A row opens its details: who, when, the model and
 *                  the key it ran on, tokens, spend, time, data sources, and
 *                  what went wrong.
 *   Admin changes  what admins changed, by whom and when.
 *
 * Export CSV saves the request log (or the people) through the main process.
 *
 * Members never reach this page (the server refuses them; the sidebar shows
 * the Admin group to admins only). The server never sends what anyone asked
 * or what came back: it does not keep it. Nothing here says QuickMind.
 *
 * The view functions are pure (state → HTML) and tested directly; the rest
 * wires them to the main process (preload `entActivity*`). Everything a
 * person or the server wrote goes through escHtml.
 */

import { escHtml } from '../shared/action-cards.js';

/* ── What the page offers ─────────────────────────────────────────────────── */

export const RANGES = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: '7 days' },
  { id: 'month', label: 'This month' },
  { id: '90d', label: '90 days' },
];

export const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'people', label: 'By person' },
  { id: 'log', label: 'Request log' },
  { id: 'changes', label: 'Admin changes' },
];

// server/companyActivity.js FEATURES, word for word (a test holds them equal).
// The lean QuickDot endpoint is only a note's transforms in a company's app.
export const FEATURES = {
  command: 'Commands',
  chat: 'Chat',
  quickdot: 'Note transforms',
  dictation: 'Dictation',
  dictation_cleanup: 'Dictation clean-up',
  meeting: 'Meetings',
};

export const STATUS_FILTERS = [
  { id: 'all', label: 'All results' },
  { id: 'error', label: 'Errors only' },
  { id: 'problems', label: 'Warnings and errors' },
];

export const ROLE_FILTERS = [
  { id: 'all', label: 'Everyone' },
  { id: 'admin', label: 'Admins' },
  { id: 'member', label: 'Members' },
];

export const APP_FILTERS = [
  { id: 'all', label: 'Any app status' },
  { id: 'cant_update', label: 'Can’t update' },
  { id: 'update_ready', label: 'Update ready' },
  { id: 'behind', label: 'Not the newest' },
  { id: 'up_to_date', label: 'Up to date' },
];

// What a range is compared with (server/companyActivity.js PREV_SQL).
const BEFORE = { today: 'yesterday by this time', '7d': 'the 7 days before', month: 'last month so far', '90d': 'the 90 days before' };
const PROVIDERS = { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter' };
const PLATFORMS = { mac: 'Mac', windows: 'Windows', linux: 'Linux' };

const CARET = '<svg class="qm-select__caret" width="10" height="6" viewBox="0 0 10 6" fill="none" aria-hidden="true"><path d="M1 1l4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const svg = (body, size = 16, extra = '') => `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"${extra}>${body}</svg>`;
const ICON = {
  lock: svg('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>', 14),
  download: svg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>', 15),
  bad: svg('<circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/>', 18),
  warn: svg('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01"/>', 18),
  info: svg('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>', 18),
  ok: svg('<circle cx="12" cy="12" r="10"/><path d="m8 12 3 3 5-6"/>', 18),
  close: svg('<path d="M18 6 6 18M6 6l12 12"/>', 12),
};

/* ── Numbers and words ────────────────────────────────────────────────────── */

const n0 = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** 4442 → "4,442". */
export function int(v) { return Math.round(n0(v)).toLocaleString('en-US'); }

/** 18,200,000 → "18.2M"; 14,900 → "14.9K"; 412 → "412". */
export function compact(v) {
  const x = Math.abs(n0(v));
  const sign = n0(v) < 0 ? '-' : '';
  const fmt = (d, s) => `${sign}${(x / d).toFixed(x / d >= 100 ? 0 : 1).replace(/\.0$/, '')}${s}`;
  if (x >= 1e9) return fmt(1e9, 'B');
  if (x >= 1e6) return fmt(1e6, 'M');
  if (x >= 1e4) return fmt(1e3, 'K');
  return `${sign}${Math.round(x).toLocaleString('en-US')}`;
}

/** Dollars: "$412.30"; one request's, under a dollar, to the hundredth of a cent ("$0.016", "$0.0001"); none, "$0.00". */
export function money(v, { exact = false } = {}) {
  const x = n0(v);
  if (exact && x > 0 && x < 1) {
    const s = x.toFixed(4).replace(/0+$/, '');
    return `$${s.split('.')[1].length < 2 ? x.toFixed(2) : s}`;
  }
  return `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Milliseconds as seconds: 1900 → "1.9 s", 12345 → "12 s", 40 → "0.04 s"; none, "–". */
export function secs(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '–';
  const s = Number(ms) / 1000;
  if (s >= 10) return `${Math.round(s)} s`;
  if (s >= 0.1) return `${s.toFixed(1)} s`;
  return `${s.toFixed(2)} s`;
}

/** "+12% on last month so far", "−8% on …", "None in …", "Same as …". */
export function changeLine(range, count, previous) {
  const before = BEFORE[range] || 'the period before';
  const c = n0(count);
  const p = n0(previous);
  if (!p) return c ? `None in ${before}` : 'None yet';
  const pct = Math.round(((c - p) / p) * 100);
  if (!pct) return `Same as ${before}`;
  return `${pct > 0 ? '+' : '−'}${Math.abs(pct)}% on ${before}`;
}

/** 27 errors in 4,442 → "0.6%"; none → "0%". */
export function errorRate(errors, requests) {
  const e = n0(errors);
  const r = n0(requests);
  if (!e || !r) return '0%';
  const pct = (e / r) * 100;
  return `${pct < 10 ? (Math.round(pct * 10) / 10).toString() : Math.round(pct)}%`;
}

/** "Priya Nair" → "PN"; "tom@x.com" → "T". */
export function initials(nameOrEmail) {
  const s = String(nameOrEmail || '').trim();
  if (!s) return '?';
  if (s.includes('@') && !s.includes(' ')) return s[0].toUpperCase();
  return s.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
}

const first = (name, email) => (String(name || '').trim().split(/\s+/)[0] || String(email || '').split('@')[0] || 'this person');
const time = (d) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** When someone was last active: "Just now", "2 min ago", "1 hr ago", "Today 9:12 AM", "Yesterday", "3 days ago", "Nov 3". */
export function lastActive(iso, now = Date.now()) {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const today = new Date(now);
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 3 * 3600) return `${Math.round(s / 3600)} hr ago`;
  if (sameDay(d, today)) return `Today ${time(d)}`;
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (sameDay(d, y)) return 'Yesterday';
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (days < 7) return `${days} days ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
}

/** A day: "Nov 3", or "Nov 3, 2025" in another year. */
export function day(iso, now = Date.now()) {
  const t = iso ? new Date(iso) : null;
  if (!t || !Number.isFinite(t.getTime())) return '';
  return t.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(t.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
}

/** A request's time in the log: "10:42:18 AM" today, else "Nov 24, 10:42 AM". */
export function requestTime(iso, now = Date.now()) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  if (sameDay(d, new Date(now))) return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  return `${day(iso, now)}, ${time(d)}`;
}

/** A moment said in passing: "10:41 AM" today, else "Nov 24, 10:41 AM". */
export function clock(iso, now = Date.now()) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return sameDay(d, new Date(now)) ? time(d) : `${day(iso, now)}, ${time(d)}`;
}

/** 'YYYY-MM-DD' → "Nov 3", read as a calendar day (never shifted by the time zone). */
export function calendarDay(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return '';
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** 0–23 → "12 AM" … "11 PM". */
export function hourLabel(h) {
  const x = ((Math.round(n0(h)) % 24) + 24) % 24;
  return `${x % 12 === 0 ? 12 : x % 12} ${x < 12 ? 'AM' : 'PM'}`;
}

/** How a person's app stands: the words, their tone, and what an admin can do about it. */
export function appInfo(app = {}, latest = null) {
  const a = app || {};
  const device = a.version ? `${a.version}${PLATFORMS[a.platform] ? ` · ${PLATFORMS[a.platform]}` : ''}` : 'Not reported yet';
  switch (a.status) {
    case 'cant_update':
      return { device, status: 'Can’t update', tone: 'warn',
        note: `${a.updateVersion ? `${a.updateVersion} keeps failing to install.` : 'Its update keeps failing to install.'} Send them the installer link: one install by hand fixes it.` };
    case 'update_ready':
      return { device, status: 'Update ready', tone: 'info',
        note: `${a.updateVersion || 'The update'} is downloaded. It installs at their next restart, or after 10 minutes away.` };
    case 'behind':
      return { device, status: 'Not the newest', tone: 'info',
        note: `The newest is ${latest || 'newer'}. Their app fetches it on its own within the hour.` };
    case 'up_to_date':
      return { device, status: 'Up to date', tone: 'ok', note: '' };
    default:
      return { device, status: '', tone: 'none', note: a.version ? '' : 'Their app reports its version from its next update on.' };
  }
}

// An error's code, said briefly in the log's Result column.
const SHORT = {
  byok_invalid_key: 'key rejected', byok_no_credit: 'out of credit', byok_key_required: 'no key',
  data_source: 'data source failed', summary_failed: 'notes not written', license_inactive: 'license not active',
  http_401: 'not signed in', http_403: 'refused', http_404: 'not found', http_413: 'too large', http_429: 'rate limit', rate_limit: 'rate limit',
};
// And said in full, when the server sent no sentence of its own.
const SAID = {
  byok_invalid_key: 'The provider rejected the key this request ran on. Replace it in AI models & keys.',
  byok_no_credit: 'The account this request ran on is out of credit.',
  byok_key_required: 'No key could run this request.',
  data_source: 'A data source failed while it was asked.',
  summary_failed: 'The meeting was saved without its notes.',
  license_inactive: 'The organization’s license was not active.',
  http_429: 'Too many requests at once: this one was refused.',
  rate_limit: 'Too many requests at once: this one was refused.',
};

/** How a request ended: { word, tone, what } for the table and the details. */
export function resultInfo(r = {}) {
  const code = String(r.errorCode || '');
  const short = SHORT[code] || (/^http_5\d\d$/.test(code) ? 'server error' : '');
  const failed = (r.sources || []).filter((s) => s && s.ok === false);
  const sourceWhat = failed.map((s) => `The ${s.name} data source failed${s.tool ? ` (${s.tool})` : ''}${s.error ? `: ${String(s.error).replace(/\.$/, '')}` : ''}.`).join(' ');
  // The server's own sentence first; ours only when it sent none, and never
  // "a data source failed" beside the line that names the one that did.
  const said = r.errorText || (sourceWhat ? '' : SAID[code] || '');
  switch (r.status) {
    case 'error': return { word: short ? `Error: ${short}` : 'Error', tone: 'bad', what: said || sourceWhat || 'It ended with an error.' };
    case 'warn': return { word: short ? `Warning: ${short}` : 'Warning', tone: 'warn', what: [said, sourceWhat].filter(Boolean).join(' ') || 'It finished, with a problem along the way.' };
    case 'stopped': return { word: 'Stopped', tone: 'none', what: 'It was closed before it finished.' };
    default: return { word: 'OK', tone: 'ok', what: '' };
  }
}

/** The chart's points: by the hour for today, else by day; the last one is still filling. */
export function chartPoints(o = {}) {
  const today = o.range === 'today';
  const src = today ? (o.perHour || []) : (o.perDay || []);
  const n = src.length;
  const every = today ? 3 : n <= 8 ? 1 : n <= 31 ? 7 : 15;
  return src.map((p, i) => {
    const label = today ? hourLabel(p.hour) : calendarDay(p.day);
    const partial = i === n - 1;
    return {
      label, partial, v: n0(p.requests), err: n0(p.errors),
      tick: i % every === 0 ? label : '',
      aria: `${label}${partial ? (today ? ', this hour so far' : ', so far today') : ''}: ${int(p.requests)} request${n0(p.requests) === 1 ? '' : 's'}, ${int(p.errors)} error${n0(p.errors) === 1 ? '' : 's'}`,
    };
  });
}

/** A scale for the chart's three lines: the smallest whole step (1, 2, 2.5, 3, 5 × 10ⁿ) whose third line clears the tallest bar. */
export function niceScale(max) {
  const x = Math.max(0, n0(max)) / 3;
  if (x <= 1) return { step: 1, top: 3 };
  const k = 10 ** Math.floor(Math.log10(x));
  for (const m of [1, 2, 2.5, 3, 5, 10]) {
    const step = m * k;
    if (Number.isInteger(step) && step >= x) return { step, top: step * 3 };
  }
  return { step: 10 * k, top: 30 * k };
}

/** The people the By person tab shows, members then open invitations. */
export function filterPeople(data = {}, { q = '', role = 'all', app = 'all' } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const match = (name, email) => !needle || String(name || '').toLowerCase().includes(needle) || String(email || '').toLowerCase().includes(needle);
  const members = (data.people || []).filter((p) => match(p.name, p.email)
    && (role === 'all' || p.role === role)
    && (app === 'all' || (p.app && p.app.status) === app));
  // An invitation has no app and no numbers: it shows unless an app status is asked for.
  const invites = app === 'all' ? (data.invites || []).filter((i) => match('', i.email) && (role === 'all' || i.role === role)) : [];
  return { members, invites, total: (data.people || []).length + (data.invites || []).length };
}

/* ── The view ─────────────────────────────────────────────────────────────── */

/**
 * The page's HTML. `s`:
 *   range, tab, now (tests pin it)
 *   overview { data, loading, error }         GET /api/enterprise/activity
 *   people   { data, loading, error, q, role, app, selected }
 *   log      { rows, next, loading, more, error, status, feature, model, userId, userName, q, selected, live }
 *   changes  { rows, next, loading, more, error }
 *   chartTable, exporting, exportMsg { text, bad }
 */
export function activityView(s = {}) {
  const tab = TABS.some((t) => t.id === s.tab) ? s.tab : 'overview';
  const panel = tab === 'people' ? peoplePanel(s) : tab === 'log' ? logPanel(s) : tab === 'changes' ? changesPanel(s) : overviewPanel(s);
  return _toolbar(s, tab) + _tabs(tab) + `<div class="qm-act-panel" role="tabpanel" id="qmActPanel" aria-labelledby="qmActTab-${tab}">${panel}</div>`;
}

function _toolbar(s, tab) {
  const range = RANGES.some((r) => r.id === s.range) ? s.range : 'month';
  const seg = RANGES.map((r) => `<button type="button" role="radio" aria-checked="${r.id === range}" class="qm-act-seg__opt${r.id === range ? ' is-on' : ''}" data-act="range" data-range="${r.id}">${r.label}</button>`).join('');
  const canExport = tab !== 'changes';
  const what = tab === 'people' ? 'the people' : 'the request log';
  const msg = s.exportMsg && s.exportMsg.text ? `<span class="qm-act-export__msg${s.exportMsg.bad ? ' is-bad' : ''}" role="status">${escHtml(s.exportMsg.text)}</span>` : '<span class="qm-act-export__msg" role="status"></span>';
  return '<div class="qm-act-toolbar">' +
    `<div class="qm-act-seg" role="radiogroup" aria-label="Time range">${seg}</div>` +
    (canExport
      ? `<button type="button" class="qm-act-btn" data-act="export" title="Save ${what} for this range as a CSV file"${s.exporting ? ' disabled' : ''}>${ICON.download}${s.exporting ? 'Exporting…' : 'Export CSV'}</button>`
      : '') +
    msg + '</div>';
}

function _tabs(tab) {
  return '<div class="qm-act-tabs" role="tablist" aria-label="Activity views">' + TABS.map((t) =>
    `<button type="button" role="tab" id="qmActTab-${t.id}" aria-selected="${t.id === tab}" aria-controls="qmActPanel" tabindex="${t.id === tab ? '0' : '-1'}" class="qm-act-tab${t.id === tab ? ' is-on' : ''}" data-act="tab" data-tab="${t.id}">${t.label}</button>`).join('') + '</div>';
}

function _state(part, what) {
  if (part && part.error && !part.data && !part.rows) {
    return `<div class="qm-act-state is-bad"><p>${escHtml(part.error)}</p><button type="button" class="qm-act-btn" data-act="reload">Try again</button></div>`;
  }
  return `<div class="qm-act-state"><p>Loading ${what}…</p></div>`;
}

function _bar(value, max) {
  const pct = max > 0 ? Math.max(value > 0 ? 1.5 : 0, Math.min(100, (value / max) * 100)) : 0;
  return `<span class="qm-act-meter" aria-hidden="true"><span style="width:${pct.toFixed(1)}%"></span></span>`;
}

const _toneIcon = (tone) => `<span class="qm-act-ico qm-act-ico--${tone}">${ICON[tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : tone === 'ok' ? 'ok' : 'info'] || ICON.info}</span>`;

/* Overview */

export function overviewPanel(s = {}) {
  const part = s.overview || {};
  const o = part.data;
  if (!o) return _state(part, 'the overview');
  const now = s.now || Date.now();
  const req = o.requests || {};
  const count = n0(req.count);
  const tok = o.tokens || {};
  const sp = o.spend || {};
  const lat = o.latency || {};
  const ppl = o.people || {};
  const budget = sp.budgetUsd
    ? (o.range === 'month' ? `${n0(sp.budgetPct)}% of the ${money(sp.budgetUsd).replace(/\.00$/, '')} budget` : `This month: ${n0(sp.budgetPct)}% of the budget`)
    : 'At the providers’ list prices';
  const tiles = [
    ['Active people', int(ppl.active), ppl.seats ? `of ${int(ppl.seats)} seats` : `${int(ppl.members)} in your organization`],
    ['Requests', int(count), changeLine(o.range, count, req.previous)],
    ['Tokens', compact(n0(tok.input) + n0(tok.output)), `${compact(tok.input)} in · ${compact(tok.output)} out`],
    ['Spend on your keys', money(sp.companyUsd), budget],
    ['Errors', errorRate((o.errors || {}).count, count), `${int((o.errors || {}).count)} of ${int(count)} request${count === 1 ? '' : 's'}`],
    ['Median response', secs(lat.medianMs), lat.p95Ms != null ? `1 in 20 over ${secs(lat.p95Ms)}` : 'No answers yet'],
  ].map(([k, v, sub]) => `<div class="qm-act-tile"><div class="qm-act-tile__k">${k}</div><div class="qm-act-tile__v">${escHtml(v)}</div><div class="qm-act-tile__sub">${escHtml(sub)}</div></div>`).join('');
  const dim = part.loading ? ' is-loading' : '';
  return `<div class="qm-act-overview${dim}">` +
    `<section class="qm-act-tiles" aria-label="Totals">${tiles}</section>` +
    _chart(o, !!s.chartTable) +
    '<div class="qm-act-grid">' + _byFeature(o) + _byModel(o) + _topPeople(o) + _attention(o, now) + '</div>' +
    '</div>';
}

function _chart(o, asTable) {
  const pts = chartPoints(o);
  const today = o.range === 'today';
  const title = today ? 'Requests per hour' : 'Requests per day';
  const span = pts.length ? (today ? `Today, by the hour. This hour so far is lighter.` : `${pts[0].label} to ${pts[pts.length - 1].label}. Today so far is lighter.`) : '';
  const head = '<div class="qm-act-card__head"><div>' +
    `<h3 class="qm-act-h" id="qmActChartH">${title}</h3>${span ? `<p class="qm-act-sub">${escHtml(span)}</p>` : ''}</div>` +
    `<button type="button" class="qm-act-btn qm-act-btn--sm" data-act="chart-table" aria-pressed="${asTable}">${asTable ? 'Show chart' : 'Show as table'}</button></div>`;
  let body;
  if (!pts.length || pts.every((p) => !p.v)) {
    body = '<p class="qm-act-empty">No requests in this range yet.</p>';
  } else if (asTable) {
    body = '<div class="qm-act-daytable"><table class="qm-act-table"><thead><tr>' +
      `<th scope="col">${today ? 'Hour' : 'Day'}</th><th scope="col" class="is-num">Requests</th><th scope="col" class="is-num">Errors</th></tr></thead><tbody>` +
      pts.map((p) => `<tr><td>${escHtml(p.label)}${p.partial ? ' <span class="qm-act-dim">(so far)</span>' : ''}</td><td class="is-num">${int(p.v)}</td><td class="is-num">${int(p.err)}</td></tr>`).join('') +
      '</tbody></table></div>';
  } else {
    const { step, top } = niceScale(Math.max(...pts.map((p) => p.v)));
    const bars = pts.map((p, i) =>
      `<button type="button" class="qm-act-bar${p.partial ? ' is-partial' : ''}" data-i="${i}" aria-label="${escHtml(p.aria)}"><span style="height:${((p.v / top) * 100).toFixed(1)}%"></span></button>`).join('');
    const ticks = pts.map((p) => `<span>${escHtml(p.tick)}</span>`).join('');
    body = `<div class="qm-act-chart${pts.length <= 12 ? ' qm-act-chart--few' : ''}">` +
      `<div class="qm-act-chart__y" aria-hidden="true"><span>${int(top)}</span><span>${int(step * 2)}</span><span>${int(step)}</span><span>0</span></div>` +
      '<div class="qm-act-chart__main">' +
      `<div class="qm-act-chart__plot" role="group" aria-labelledby="qmActChartH">` +
      '<i class="qm-act-chart__line" style="top:0"></i><i class="qm-act-chart__line" style="top:33.333%"></i><i class="qm-act-chart__line" style="top:66.667%"></i><i class="qm-act-chart__base"></i>' +
      `<div class="qm-act-chart__bars">${bars}</div>` +
      '<div class="qm-act-tip" id="qmActTip" role="status" hidden></div></div>' +
      `<div class="qm-act-chart__x" aria-hidden="true">${ticks}</div>` +
      '</div></div>';
  }
  return `<section class="qm-act-card" aria-labelledby="qmActChartH">${head}${body}</section>`;
}

function _byFeature(o) {
  const rows = o.byFeature || [];
  const max = Math.max(1, ...rows.map((r) => n0(r.requests)));
  const body = rows.length
    ? rows.map((r) => `<div class="qm-act-row"><span class="qm-act-row__k">${escHtml(FEATURES[r.feature] || r.label || r.feature)}</span>${_bar(n0(r.requests), max)}<span class="qm-act-row__v">${int(r.requests)}</span></div>`).join('')
    : '<p class="qm-act-empty">No requests in this range yet.</p>';
  return `<section class="qm-act-card" aria-labelledby="qmActFeatH"><h3 class="qm-act-h" id="qmActFeatH">Requests by feature</h3>${body}</section>`;
}

function _byModel(o) {
  const rows = o.byModel || [];
  const spent = rows.some((r) => n0(r.companyUsd) > 0);
  const val = (r) => (spent ? n0(r.companyUsd) : n0(r.requests));
  const max = Math.max(spent ? 0.0001 : 1, ...rows.map(val));
  const head = spent
    ? '<div class="qm-act-card__head"><h3 class="qm-act-h" id="qmActModelH">Spend by model</h3><span class="qm-act-sub">At the providers’ list prices</span></div>'
    : '<h3 class="qm-act-h" id="qmActModelH">Requests by model</h3>';
  const body = rows.length
    ? rows.map((r) => `<div class="qm-act-row qm-act-row--wide"><span class="qm-act-row__k">${escHtml(r.label || r.model)}</span>${_bar(val(r), max)}<span class="qm-act-row__v">${spent ? money(r.companyUsd) : int(r.requests)}</span></div>`).join('')
    : '<p class="qm-act-empty">No AI requests in this range yet.</p>';
  const foot = rows.length
    ? `<p class="qm-act-fine">${spent ? 'An estimate. Your provider’s invoice is the final figure.' : 'These ran on the AI included with your license.'}</p>`
    : '';
  return `<section class="qm-act-card" aria-labelledby="qmActModelH">${head}${body}${foot}</section>`;
}

function _topPeople(o) {
  const rows = o.topPeople || [];
  const body = rows.length
    ? '<table class="qm-act-table qm-act-table--plain"><thead><tr><th scope="col">Person</th><th scope="col" class="is-num">Requests</th><th scope="col" class="is-num">Spend</th></tr></thead><tbody>' +
      rows.map((r) => `<tr><td>${escHtml(r.name || r.email || 'Someone no longer here')}</td><td class="is-num">${int(r.requests)}</td><td class="is-num">${money(r.companyUsd)}</td></tr>`).join('') +
      '</tbody></table>'
    : '<p class="qm-act-empty">Nobody has used it in this range yet.</p>';
  return '<section class="qm-act-card" aria-labelledby="qmActTopH"><div class="qm-act-card__head">' +
    '<h3 class="qm-act-h" id="qmActTopH">Most active</h3><button type="button" class="qm-act-link" data-act="tab" data-tab="people">See everyone</button></div>' +
    `${body}</section>`;
}

const ATTN_LINK = {
  sources: '<button type="button" class="qm-act-link" data-act="go" data-page="sources">Open Data sources</button>',
  keys: '<button type="button" class="qm-act-link" data-act="go" data-page="keys">Open AI models &amp; keys</button>',
  people: '<button type="button" class="qm-act-link" data-act="go" data-page="cant-update">See who</button>',
};

function _attention(o, now) {
  const items = o.attention || [];
  const body = items.length
    ? items.map((a) => {
      const tone = a.tone === 'bad' ? 'bad' : a.tone === 'warn' ? 'warn' : 'info';
      const when = a.at ? ` Last at ${escHtml(clock(a.at, now))}.` : '';
      return `<div class="qm-act-attn qm-act-attn--${tone}">${_toneIcon(tone)}<div>` +
        `<div class="qm-act-attn__t">${escHtml(a.title)}</div>` +
        `<div class="qm-act-attn__d">${escHtml(a.detail || '')}${when} ${ATTN_LINK[a.page] || ''}</div></div></div>`;
    }).join('')
    : `<div class="qm-act-attn qm-act-attn--ok">${_toneIcon('ok')}<div><div class="qm-act-attn__t">Nothing needs attention</div><div class="qm-act-attn__d">Keys, data sources and everyone’s app are working.</div></div></div>`;
  return `<section class="qm-act-card" aria-labelledby="qmActAttnH"><h3 class="qm-act-h" id="qmActAttnH">Needs attention</h3>${body}</section>`;
}

/* By person */

const _select = (id, label, options, value, extra = '') =>
  `<label class="qm-sr" for="${id}">${label}</label><div class="qm-select qm-act-select"><select id="${id}"${extra}>` +
  options.map((o) => `<option value="${escHtml(o.id)}"${o.id === value ? ' selected' : ''}>${escHtml(o.label)}</option>`).join('') + `</select>${CARET}</div>`;

const _avatar = (who, big = false) => `<span class="qm-act-avatar${big ? ' qm-act-avatar--big' : ''}" aria-hidden="true">${escHtml(initials(who))}</span>`;

export function peoplePanel(s = {}) {
  const part = s.people || {};
  const d = part.data;
  if (!d) return _state(part, 'everyone');
  const now = s.now || Date.now();
  const f = { q: part.q || '', role: part.role || 'all', app: part.app || 'all' };
  const { members, invites, total } = filterPeople(d, f);
  const shown = members.length + invites.length;
  const filters = '<div class="qm-act-filters">' +
    `<label class="qm-sr" for="qmActPeopleQ">Search people</label><input id="qmActPeopleQ" class="qm-act-input" type="search" placeholder="Search people" autocomplete="off" spellcheck="false" value="${escHtml(f.q)}">` +
    _select('qmActRole', 'Role', ROLE_FILTERS, f.role) + _select('qmActApp', 'App status', APP_FILTERS, f.app) +
    `<span class="qm-act-count">${int(shown)} of ${int(total)} ${total === 1 ? 'person' : 'people'}</span></div>`;
  const key = (p) => p.userId || p.email;
  const all = [...members, ...invites.map((i) => ({ ...i, invite: true }))];
  const sel = all.find((p) => key(p) === part.selected) || all[0] || null;
  const rows = all.map((p) => {
    const on = sel && key(p) === key(sel);
    const who = p.name || p.email;
    if (p.invite) {
      return `<tr class="${on ? 'is-on' : ''}"><td><button type="button" class="qm-act-who" data-act="pick-person" data-id="${escHtml(key(p))}" aria-pressed="${on}">${_avatar(p.email)}<span><b>${escHtml(p.email)}</b><span>${p.role === 'admin' ? 'Admin' : 'Member'} · invited ${escHtml(day(p.sentAt, now))}</span></span></button></td>` +
        '<td class="qm-act-dim qm-act-c-last">Not signed in yet</td><td class="is-num qm-act-dim">–</td><td class="is-num qm-act-dim qm-act-c-spend">–</td><td><span class="qm-act-app">Not installed</span><span class="qm-act-status qm-act-status--none">Invite sent</span></td></tr>';
    }
    const app = appInfo(p.app, d.latestVersion);
    return `<tr class="${on ? 'is-on' : ''}"><td><button type="button" class="qm-act-who" data-act="pick-person" data-id="${escHtml(key(p))}" aria-pressed="${on}">${_avatar(who)}<span><b>${escHtml(who)}</b><span>${p.role === 'admin' ? 'Admin' : 'Member'}</span></span></button></td>` +
      `<td class="qm-act-c-last">${escHtml(lastActive(p.lastSeenAt, now) || '–')}</td><td class="is-num">${int(p.requests)}</td><td class="is-num qm-act-c-spend">${money(p.companyUsd)}</td>` +
      `<td><span class="qm-act-app">${escHtml(app.device)}</span>${app.status ? `<span class="qm-act-status qm-act-status--${app.tone}">${app.tone === 'warn' ? `Warning: ${escHtml(app.status.toLowerCase())}` : escHtml(app.status)}</span>` : ''}</td></tr>`;
  }).join('');
  const table = all.length
    ? '<div class="qm-act-tablewrap"><table class="qm-act-table qm-act-table--people"><thead><tr>' +
      '<th scope="col">Person</th><th scope="col" class="qm-act-c-last">Last active</th><th scope="col" class="is-num">Requests</th><th scope="col" class="is-num qm-act-c-spend">Spend</th><th scope="col">App</th></tr></thead>' +
      `<tbody>${rows}</tbody></table></div>`
    : `<div class="qm-act-tablewrap"><p class="qm-act-empty qm-act-empty--pad">${total ? 'Nobody matches. Clear the search or the filters.' : 'Nobody here yet. Invite your team in People & invites.'}</p></div>`;
  return `<div class="${part.loading ? 'is-loading' : ''}">${filters}<div class="qm-act-split qm-act-split--people">${table}${sel ? _personAside(sel, d, now) : ''}</div></div>`;
}

function _personAside(p, d, now) {
  if (p.invite) {
    return `<aside class="qm-act-aside" aria-labelledby="qmActWhoH"><div class="qm-act-aside__who">${_avatar(p.email, true)}<div>` +
      `<h3 class="qm-act-aside__name" id="qmActWhoH">${escHtml(p.email)}</h3><div class="qm-act-aside__meta">${p.role === 'admin' ? 'Admin' : 'Member'} · invited ${escHtml(day(p.sentAt, now))}</div></div></div>` +
      '<p class="qm-act-fine">Not signed in yet. Their numbers start when they do. You can send the invitation again in People &amp; invites.</p></aside>';
  }
  const who = p.name || p.email;
  const mix = Object.entries(p.byFeature || {}).filter(([, v]) => n0(v) > 0).sort((a, b) => n0(b[1]) - n0(a[1]));
  const max = Math.max(1, ...mix.map(([, v]) => n0(v)));
  const app = appInfo(p.app, d.latestVersion);
  const stats = [['Requests', int(p.requests)], ['Spend', money(p.companyUsd)], ['Median response', secs(p.medianMs)], ['Errors', int(p.errors)]]
    .map(([k, v]) => `<div class="qm-act-stat"><div>${k}</div><b>${escHtml(v)}</b></div>`).join('');
  return '<aside class="qm-act-aside" aria-labelledby="qmActWhoH">' +
    `<div class="qm-act-aside__who">${_avatar(who, true)}<div><h3 class="qm-act-aside__name" id="qmActWhoH">${escHtml(who)}</h3>` +
    `${p.name && p.email ? `<div class="qm-act-aside__mail">${escHtml(p.email)}</div>` : ''}` +
    `<div class="qm-act-aside__meta">${p.role === 'admin' ? 'Admin' : 'Member'}${p.joinedAt ? ` · joined ${escHtml(day(p.joinedAt, now))}` : ''}</div></div></div>` +
    `<div class="qm-act-stats">${stats}</div>` +
    '<div class="qm-act-aside__sec"><h4>By feature</h4>' +
    (mix.length ? mix.map(([k, v]) => `<div class="qm-act-row qm-act-row--sm"><span class="qm-act-row__k">${escHtml(FEATURES[k] || k)}</span>${_bar(n0(v), max)}<span class="qm-act-row__v">${int(v)}</span></div>`).join('') : '<p class="qm-act-fine">No requests in this range.</p>') +
    '</div>' +
    `<div class="qm-act-aside__sec"><h4>App</h4><div class="qm-act-aside__device">${escHtml(app.device)}${app.status ? ` <span class="qm-act-status qm-act-status--${app.tone}">${escHtml(app.status)}</span>` : ''}</div>` +
    `${app.note ? `<div class="qm-act-note qm-act-note--${app.tone}">${escHtml(app.note)}</div>` : ''}</div>` +
    `<button type="button" class="qm-act-btn qm-act-btn--block" data-act="person-requests" data-id="${escHtml(p.userId)}" data-name="${escHtml(who)}">See ${escHtml(first(p.name, p.email))}’s requests</button>` +
    '</aside>';
}

/* Request log */

/** The models the log's filter offers: those used in the range, and the one chosen. */
export function modelOptions(overview, rows = [], chosen = '') {
  const seen = new Map();
  for (const m of ((overview && overview.byModel) || [])) if (m.model) seen.set(m.model, m.label || m.model);
  for (const r of rows) if (r.model && !seen.has(r.model)) seen.set(r.model, r.modelLabel || r.model);
  if (chosen && !seen.has(chosen)) seen.set(chosen, chosen);
  return [{ id: '', label: 'Every model' }, ...[...seen].map(([id, label]) => ({ id, label }))];
}

export function logPanel(s = {}) {
  const part = s.log || {};
  const rows = part.rows;
  const now = s.now || Date.now();
  const featureOpts = [{ id: '', label: 'Every feature' }, ...Object.entries(FEATURES).map(([id, label]) => ({ id, label }))];
  const live = s.range === 'today'
    ? '<span class="qm-act-live" title="New requests appear as they happen"><i aria-hidden="true"></i>Live · today</span>'
    : '';
  const chip = part.userId
    ? `<span class="qm-act-chip">${escHtml(part.userName || 'One person')}<button type="button" data-act="clear-person" aria-label="Show everyone’s requests">${ICON.close}</button></span>`
    : '';
  const filters = '<div class="qm-act-filters">' +
    `<label class="qm-sr" for="qmActLogQ">Search the log</label><input id="qmActLogQ" class="qm-act-input" type="search" placeholder="Search by person or request ID" autocomplete="off" spellcheck="false" value="${escHtml(part.q || '')}">` +
    _select('qmActStatus', 'Result', STATUS_FILTERS, part.status || 'all') +
    _select('qmActFeature', 'Feature', featureOpts, part.feature || '') +
    _select('qmActModel', 'Model', modelOptions(s.overview && s.overview.data, rows || [], part.model || ''), part.model || '') +
    chip + live + '</div>';
  if (!rows) return filters + _state(part, 'the log');
  const sel = rows.find((r) => r.id === part.selected) || rows[0] || null;
  const body = rows.length
    ? '<div class="qm-act-tablewrap"><table class="qm-act-table qm-act-table--log"><thead><tr>' +
      '<th scope="col">Time</th><th scope="col">Person</th><th scope="col">Feature</th><th scope="col" class="qm-act-c-model">Model</th>' +
      '<th scope="col" class="is-num qm-act-c-tokens">Tokens in → out</th><th scope="col" class="is-num qm-act-c-took">Took</th><th scope="col">Result</th></tr></thead><tbody>' +
      rows.map((r) => {
        const on = sel && r.id === sel.id;
        const res = resultInfo(r);
        // "Warning: data source failed" → the word, and the reason under it.
        const [word, why] = res.word.split(': ');
        const who = r.name || r.email || 'Someone no longer here';
        return `<tr class="${on ? 'is-on' : ''}">` +
          `<td><button type="button" class="qm-act-time" data-act="pick-request" data-id="${escHtml(r.id)}" aria-pressed="${on}" aria-label="${escHtml(`Open the request at ${requestTime(r.at, now)} by ${who}`)}">${escHtml(requestTime(r.at, now))}</button></td>` +
          `<td>${escHtml(who)}</td><td class="qm-act-dim2">${escHtml(FEATURES[r.feature] || r.featureLabel || r.feature)}</td>` +
          `<td class="qm-act-dim2 qm-act-c-model">${escHtml(r.modelLabel || (r.model ? r.model : 'No model call'))}</td>` +
          `<td class="is-num qm-act-dim2 qm-act-c-tokens">${r.inputTokens || r.outputTokens ? `${int(r.inputTokens)} → ${int(r.outputTokens)}` : '–'}</td>` +
          `<td class="is-num qm-act-c-took">${escHtml(secs(r.durationMs))}</td>` +
          `<td><span class="qm-act-status qm-act-status--${res.tone}">${escHtml(word)}</span>${why ? `<span class="qm-act-why">${escHtml(why)}</span>` : ''}</td></tr>`;
      }).join('') + '</tbody></table>' +
      (part.next ? `<div class="qm-act-more"><button type="button" class="qm-act-btn" data-act="more-log"${part.more ? ' disabled' : ''}>${part.more ? 'Loading…' : 'Show more'}</button></div>` : '') +
      '</div>'
    : `<div class="qm-act-tablewrap"><p class="qm-act-empty qm-act-empty--pad">${part.q || part.status !== 'all' || part.feature || part.model || part.userId ? 'No requests match. Clear the search or the filters.' : 'No requests in this range yet.'}</p></div>`;
  return filters + `<div class="qm-act-split qm-act-split--log${part.loading ? ' is-loading' : ''}">${body}${sel ? _requestAside(sel, now) : ''}</div>`;
}

function _requestAside(r, now) {
  const res = resultInfo(r);
  const who = r.name || r.email || 'Someone no longer here';
  const at = new Date(r.at);
  const when = Number.isFinite(at.getTime()) ? `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}, ${at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' })}` : '';
  const company = r.paidBy === 'company';
  const sources = (r.sources || []).map((x) => `${x.name} › ${x.tool} (${secs(x.ms)}, ${x.ok === false ? 'failed' : 'OK'})`).join('; ');
  const facts = [
    ['When', when],
    ['Person', r.name && r.email ? `${r.name} (${r.email})` : who],
    ['App', r.appVersion ? `${r.appVersion}${PLATFORMS[r.platform] ? ` · ${PLATFORMS[r.platform]}` : ''}` : 'Not reported'],
    ['Model', r.modelLabel || r.model || 'No model call'],
    ['Paid by', !r.model ? '–' : company ? `Your ${PROVIDERS[r.provider] || ''} key`.replace('  ', ' ') : 'The AI included with your license'],
    ['Tokens', r.inputTokens || r.outputTokens ? `${int(r.inputTokens)} in, ${int(r.outputTokens)} out` : '–'],
    ['Spend', company ? `${money(r.companyUsd, { exact: true })} at list price` : r.model ? 'Included' : '–'],
    ['Took', `${secs(r.durationMs)}${r.firstMs != null ? ` (first words ${secs(r.firstMs)})` : ''}`],
    ['Data sources', sources || 'None'],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${escHtml(v)}</dd>`).join('');
  return '<aside class="qm-act-aside" aria-labelledby="qmActReqH">' +
    `<div class="qm-act-aside__id"><span class="qm-act-mono">${escHtml(r.id)}</span><button type="button" class="qm-act-link" data-act="copy-id" data-id="${escHtml(r.id)}">Copy ID</button></div>` +
    `<h3 class="qm-act-aside__name" id="qmActReqH">${escHtml(FEATURES[r.feature] || r.featureLabel || r.feature)}</h3>` +
    `<div><span class="qm-act-status qm-act-status--${res.tone}">${escHtml(res.word)}</span></div>` +
    `<dl class="qm-act-facts">${facts}</dl>` +
    (res.what ? `<div class="qm-act-note qm-act-note--${res.tone}"><b>What happened</b>${escHtml(res.what)}${r.errorCode ? ` <span class="qm-act-mono qm-act-dim">${escHtml(r.errorCode)}</span>` : ''}</div>` : '') +
    `<p class="qm-act-private">${ICON.lock}<span>What ${escHtml(first(r.name, r.email))} asked and what came back are not kept in the log, and no admin can open them.</span></p>` +
    '</aside>';
}

/* Admin changes */

export function changesPanel(s = {}) {
  const part = s.changes || {};
  const rows = part.rows;
  if (!rows) return _state(part, 'the changes');
  const now = s.now || Date.now();
  if (!rows.length) {
    return '<div class="qm-act-tablewrap"><p class="qm-act-empty qm-act-empty--pad">No changes in this range. Changes to keys, models, the budget, policies, data sources and people show here.</p></div>';
  }
  return '<p class="qm-act-fine qm-act-fine--top">What admins changed in this range, newest first. Keys are never shown, only their last 4 characters.</p>' +
    '<div class="qm-act-tablewrap"><table class="qm-act-table qm-act-table--changes"><thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What changed</th></tr></thead><tbody>' +
    rows.map((c) => {
      const at = new Date(c.at);
      const full = Number.isFinite(at.getTime()) ? at.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
      return `<tr><td title="${escHtml(full)}">${escHtml(lastActive(c.at, now))}</td><td>${escHtml((c.by && (c.by.name || c.by.email)) || 'A former admin')}</td><td>${escHtml(c.summary)}</td></tr>`;
    }).join('') + '</tbody></table>' +
    (part.next ? `<div class="qm-act-more"><button type="button" class="qm-act-btn" data-act="more-changes"${part.more ? ' disabled' : ''}>${part.more ? 'Loading…' : 'Show more'}</button></div>` : '') +
    '</div>';
}

/* ── Controller ───────────────────────────────────────────────────────────── */

const HOST_ID = 'qmAdminActivity';
const VIEW_ID = 'adminActivityView';
const LIVE_MS = 15000;
const api = () => (typeof window !== 'undefined' && window.electronAPI) || {};
const zone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

function _fresh() {
  return {
    range: 'month', tab: 'overview', chartTable: false, exporting: false, exportMsg: null,
    overview: { data: null, loading: false, error: null, key: null },
    people: { data: null, loading: false, error: null, key: null, q: '', role: 'all', app: 'all', selected: null },
    log: { rows: null, next: null, loading: false, more: false, error: null, key: null, status: 'all', feature: '', model: '', userId: null, userName: null, q: '', selected: null },
    changes: { rows: null, next: null, loading: false, more: false, error: null, key: null },
  };
}

let S = _fresh();
let _liveTimer = null;
let _searchTimer = null;

const _fail = (r, fallback) => (r && r.error) || fallback;
const _logKey = () => JSON.stringify([S.range, S.log.status, S.log.feature, S.log.model, S.log.userId, S.log.q]);

function _render() {
  const host = typeof document !== 'undefined' && document.getElementById(HOST_ID);
  if (!host) return;
  const active = document.activeElement && host.contains(document.activeElement) ? document.activeElement : null;
  const focus = active ? { id: active.id, act: active.dataset && active.dataset.act, key: active.dataset && (active.dataset.range || active.dataset.tab || active.dataset.id), start: active.selectionStart, end: active.selectionEnd } : null;
  host.innerHTML = activityView(S);
  if (!focus) return;
  let el = focus.id ? host.querySelector(`#${focus.id}`) : null;
  if (!el && focus.act) el = [...host.querySelectorAll(`[data-act="${focus.act}"]`)].find((b) => (b.dataset.range || b.dataset.tab || b.dataset.id) === focus.key) || null;
  if (el && !el.disabled) {
    el.focus();
    if (focus.start != null && typeof el.setSelectionRange === 'function') { try { el.setSelectionRange(focus.start, focus.end); } catch { /* a field with no caret to put back */ } }
  }
}

async function _loadOverview() {
  const key = S.range;
  S.overview = { ...S.overview, loading: true, error: null };
  _render();
  let r = null;
  try { r = await api().entActivity?.({ range: S.range, tz: zone() }); } catch { r = null; }
  // The admin picked another range meanwhile: that load's answer is the one shown.
  if (key !== S.range) return;
  if (r && r.ok) S.overview = { data: r, loading: false, error: null, key };
  else S.overview = { ...S.overview, loading: false, error: _fail(r, 'Couldn’t load the overview. Check your connection and try again.') };
  _render();
}

async function _loadPeople() {
  const key = S.range;
  S.people = { ...S.people, loading: true, error: null };
  _render();
  let r = null;
  try { r = await api().entActivityPeople?.({ range: S.range, tz: zone() }); } catch { r = null; }
  if (key !== S.range) return;
  if (r && r.ok) S.people = { ...S.people, data: r, loading: false, error: null, key };
  else S.people = { ...S.people, loading: false, error: _fail(r, 'Couldn’t load everyone’s activity. Check your connection and try again.') };
  _render();
}

function _logQuery(extra = {}) {
  const l = S.log;
  return { range: S.range, tz: zone(), status: l.status, feature: l.feature || undefined, model: l.model || undefined, userId: l.userId || undefined, q: l.q || undefined, ...extra };
}

async function _loadLog({ live = false } = {}) {
  const key = _logKey();
  if (!live) { S.log = { ...S.log, loading: true, error: null }; _render(); }
  let r = null;
  try { r = await api().entActivityRequests?.(_logQuery()); } catch { r = null; }
  if (key !== _logKey()) return;
  if (!r || !r.ok) {
    if (!live) { S.log = { ...S.log, loading: false, error: _fail(r, 'Couldn’t load the request log. Check your connection and try again.') }; _render(); }
    return;
  }
  const fresh = r.requests || [];
  if (live && S.log.rows && S.log.key === key) {
    // New requests go on top; what was loaded stays. A whole page of new ones
    // (no overlap) starts the list again from this page.
    const have = new Set(S.log.rows.map((x) => x.id));
    const added = fresh.filter((x) => !have.has(x.id));
    if (!added.length) return;
    S.log = added.length === fresh.length
      ? { ...S.log, rows: fresh, next: r.next || null }
      : { ...S.log, rows: [...added, ...S.log.rows] };
  } else {
    S.log = { ...S.log, rows: fresh, next: r.next || null, loading: false, error: null, key, selected: fresh.some((x) => x.id === S.log.selected) ? S.log.selected : null };
  }
  _render();
}

async function _moreLog() {
  if (!S.log.next || S.log.more) return;
  const key = _logKey();
  S.log = { ...S.log, more: true };
  _render();
  let r = null;
  try { r = await api().entActivityRequests?.(_logQuery({ before: S.log.next })); } catch { r = null; }
  if (key !== _logKey()) return;
  if (r && r.ok) {
    const have = new Set(S.log.rows.map((x) => x.id));
    S.log = { ...S.log, rows: [...S.log.rows, ...(r.requests || []).filter((x) => !have.has(x.id))], next: r.next || null, more: false };
  } else S.log = { ...S.log, more: false, error: _fail(r, 'Couldn’t load more. Try again.') };
  _render();
}

async function _loadChanges({ more = false } = {}) {
  if (more && (!S.changes.next || S.changes.more)) return;
  const key = S.range;
  S.changes = more ? { ...S.changes, more: true } : { ...S.changes, loading: true, error: null };
  _render();
  let r = null;
  try { r = await api().entActivityChanges?.({ range: S.range, tz: zone(), ...(more ? { before: S.changes.next } : {}) }); } catch { r = null; }
  if (key !== S.range) return;
  if (r && r.ok) {
    const rows = more ? [...(S.changes.rows || []), ...(r.changes || [])] : (r.changes || []);
    S.changes = { ...S.changes, rows, next: r.next || null, loading: false, more: false, error: null, key };
  } else {
    S.changes = { ...S.changes, loading: false, more: false, error: _fail(r, 'Couldn’t load the changes. Check your connection and try again.') };
  }
  _render();
}

/** Load what the open tab shows, when it is missing or for another range. */
function _ensure(force = false) {
  if (S.tab === 'overview' && (force || S.overview.key !== S.range)) return _loadOverview();
  if (S.tab === 'people' && (force || S.people.key !== S.range)) return _loadPeople();
  if (S.tab === 'log') {
    // The model filter lists the range's models, which the overview knows.
    if (S.overview.key !== S.range && !S.overview.loading) _loadOverview().catch(() => {});
    if (force || S.log.key !== _logKey()) return _loadLog();
  }
  if (S.tab === 'changes' && (force || S.changes.key !== S.range)) return _loadChanges();
  return Promise.resolve();
}

function _viewShowing() {
  const v = document.getElementById(VIEW_ID);
  return !!(v && v.classList.contains('active'));
}

function _stopLive() { if (_liveTimer) { clearInterval(_liveTimer); _liveTimer = null; } }
// "Live · today": the log refreshes every 15 seconds while it shows today and
// the page is open and in sight; any of those ending stops it.
function _syncLive() {
  const want = S.tab === 'log' && S.range === 'today';
  if (!want) return _stopLive();
  if (_liveTimer) return;
  _liveTimer = setInterval(() => {
    if (!(S.tab === 'log' && S.range === 'today') || !_viewShowing()) return _stopLive();
    if (document.visibilityState === 'hidden' || S.log.loading || S.log.more) return;
    _loadLog({ live: true }).catch(() => {});
  }, LIVE_MS);
}

async function _export() {
  if (S.exporting) return;
  const kind = S.tab === 'people' ? 'people' : 'requests';
  S.exporting = true;
  S.exportMsg = null;
  _render();
  let r = null;
  const filters = kind === 'requests' && S.tab === 'log' ? _logQuery() : { range: S.range, tz: zone() };
  try { r = await api().entActivityExport?.({ kind, ...filters }); } catch { r = null; }
  S.exporting = false;
  if (r && r.ok) S.exportMsg = { text: `Saved ${r.name}.` };
  else if (r && r.canceled) S.exportMsg = null;
  else S.exportMsg = { text: _fail(r, 'Couldn’t export the activity. Try again.'), bad: true };
  _render();
}

function _go(page) {
  const sw = typeof window !== 'undefined' && window._qm_switchView;
  if (page === 'sources' && sw) return sw('adminSourcesView');
  if (page === 'keys' && sw) return sw('adminKeysView');
  if (page === 'cant-update') {
    S.tab = 'people';
    S.people = { ...S.people, app: 'cant_update', q: '', role: 'all', selected: null };
    _render();
    _syncLive();
    return _ensure();
  }
  return null;
}

// In a narrow window the details sit under the table: a row picked there
// brings them into view. Beside the table they are already in sight.
function _showAside(host) {
  const aside = host.querySelector('.qm-act-aside');
  const table = host.querySelector('.qm-act-split .qm-act-tablewrap');
  if (!aside || !table || aside.offsetTop <= table.offsetTop + 8) return null;
  try { aside.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* an older engine: the panel stays where it is */ }
  return null;
}

function _showTip(btn, host) {
  const tip = host.querySelector('#qmActTip');
  const pts = S.overview.data ? chartPoints(S.overview.data) : [];
  const i = Number(btn && btn.dataset.i);
  const p = pts[i];
  if (!tip || !p) return;
  host.querySelectorAll('.qm-act-bar.is-hover').forEach((b) => b.classList.remove('is-hover'));
  btn.classList.add('is-hover');
  const top = niceScale(Math.max(...pts.map((x) => x.v))).top;
  tip.innerHTML = `<div class="qm-act-tip__t">${escHtml(p.label)}${p.partial ? ', so far' : ''}</div><div class="qm-act-tip__v">${int(p.v)} request${p.v === 1 ? '' : 's'}</div><div class="qm-act-tip__e">${int(p.err)} error${p.err === 1 ? '' : 's'}</div>`;
  tip.style.left = `clamp(0px, calc(${(((i + 0.5) / pts.length) * 100).toFixed(2)}% - 70px), calc(100% - 140px))`;
  tip.style.bottom = `calc(${((p.v / top) * 100).toFixed(1)}% + 10px)`;
  tip.hidden = false;
}

function _hideTip(host) {
  const tip = host.querySelector('#qmActTip');
  if (tip) tip.hidden = true;
  host.querySelectorAll('.qm-act-bar.is-hover').forEach((b) => b.classList.remove('is-hover'));
}

async function _act(act, el, host) {
  switch (act) {
    case 'range': {
      const r = el.dataset.range;
      if (!RANGES.some((x) => x.id === r) || r === S.range) return;
      S.range = r;
      S.exportMsg = null;
      _render();
      _syncLive();
      return _ensure();
    }
    case 'tab': {
      const t = el.dataset.tab;
      if (!TABS.some((x) => x.id === t)) return;
      S.tab = t;
      S.exportMsg = null;
      _render();
      _syncLive();
      return _ensure();
    }
    case 'reload': return _ensure(true);
    case 'export': return _export();
    case 'chart-table': S.chartTable = !S.chartTable; return _render();
    case 'go': return _go(el.dataset.page);
    case 'pick-person': S.people = { ...S.people, selected: el.dataset.id }; _render(); return _showAside(host);
    case 'person-requests': {
      S.tab = 'log';
      S.log = { ...S.log, userId: el.dataset.id || null, userName: el.dataset.name || null, selected: null };
      _render();
      _syncLive();
      return _ensure();
    }
    case 'clear-person': S.log = { ...S.log, userId: null, userName: null, selected: null }; _render(); return _ensure();
    case 'pick-request': S.log = { ...S.log, selected: el.dataset.id }; _render(); return _showAside(host);
    case 'more-log': return _moreLog();
    case 'more-changes': return _loadChanges({ more: true });
    case 'copy-id': {
      try { await navigator.clipboard.writeText(el.dataset.id || ''); el.textContent = 'Copied'; } catch { el.textContent = 'Couldn’t copy'; }
      return null;
    }
    default: return null;
  }
}

function _wire(host) {
  if (host.dataset.wired) return;
  host.dataset.wired = '1';
  host.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled || !host.contains(b)) return;
    e.preventDefault();
    _act(b.dataset.act, b, host).catch(() => {});
  });
  // The tabs move with the arrow keys, Home and End (a tablist).
  host.addEventListener('keydown', (e) => {
    const t = e.target.closest && e.target.closest('[role="tab"]');
    if (!t) return;
    const i = TABS.findIndex((x) => x.id === t.dataset.tab);
    const to = e.key === 'ArrowRight' ? (i + 1) % TABS.length : e.key === 'ArrowLeft' ? (i - 1 + TABS.length) % TABS.length : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    _act('tab', { dataset: { tab: TABS[to].id } }, host).catch(() => {});
    // The page was drawn again for the new tab: the focus goes with it.
    const next = host.querySelector(`#qmActTab-${TABS[to].id}`);
    if (next) next.focus();
  });
  host.addEventListener('change', (e) => {
    const t = e.target;
    if (!t || !t.id) return;
    if (t.id === 'qmActRole') { S.people = { ...S.people, role: t.value, selected: null }; return _render(); }
    if (t.id === 'qmActApp') { S.people = { ...S.people, app: t.value, selected: null }; return _render(); }
    const log = { qmActStatus: 'status', qmActFeature: 'feature', qmActModel: 'model' }[t.id];
    if (log) { S.log = { ...S.log, [log]: t.value, selected: null }; _render(); _ensure().catch(() => {}); }
  });
  host.addEventListener('input', (e) => {
    const t = e.target;
    if (!t) return;
    if (t.id === 'qmActPeopleQ') { S.people = { ...S.people, q: t.value, selected: null }; return _render(); }
    if (t.id === 'qmActLogQ') {
      // The log's search asks the server: once typing pauses.
      S.log = { ...S.log, q: t.value };
      clearTimeout(_searchTimer);
      _searchTimer = setTimeout(() => { S.log = { ...S.log, selected: null }; _ensure().catch(() => {}); }, 350);
    }
  });
  host.addEventListener('mouseover', (e) => { const b = e.target.closest && e.target.closest('.qm-act-bar'); if (b) _showTip(b, host); });
  host.addEventListener('focusin', (e) => { const b = e.target.closest && e.target.closest('.qm-act-bar'); if (b) _showTip(b, host); });
  host.addEventListener('mouseout', (e) => {
    const plot = e.target.closest && e.target.closest('.qm-act-chart__plot');
    if (plot && !(e.relatedTarget && plot.contains(e.relatedTarget))) _hideTip(host);
  });
  host.addEventListener('focusout', (e) => { if (e.target.closest && e.target.closest('.qm-act-bar') && !(e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('.qm-act-bar'))) _hideTip(host); });
}

/** Fill Admin › Activity (organization.js calls this each time the page opens): what the open tab shows, fresh. */
export function loadAdminActivity() {
  const host = typeof document !== 'undefined' && document.getElementById(HOST_ID);
  if (!host) return Promise.resolve();
  _wire(host);
  // Reopened: every tab reads again when shown; what was shown stays until then.
  S.overview.key = null; S.people.key = null; S.log.key = null; S.changes.key = null;
  S.exportMsg = null;
  _render();
  _syncLive();
  return _ensure(true);
}

/** For tests: forget everything this module holds. */
export function _resetAdminActivityForTests() {
  _stopLive();
  clearTimeout(_searchTimer);
  S = _fresh();
}

/** For tests: the state as it is. */
export function _stateForTests() { return S; }
