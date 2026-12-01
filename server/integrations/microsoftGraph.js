'use strict';

/**
 * integrations/microsoftGraph.js — the Microsoft Graph plumbing every
 * Microsoft 365 read and write shares (ADR 0043).
 *
 *   graphFetch(token, path, opts)   one Graph request; never throws
 *   graphError(res, what)           the Error a tool throws for a failed one
 *   parseRecipients(list)           "Dana <d@acme.com>, s@acme.com" → Graph recipients
 *   accountFromIdToken(idToken)     who connected: { email, name, tenantId }
 *   whenLabel / zonedIso / wallToUtc   the user's clock, never the server's
 *
 * Graph answers event times in UTC unless asked otherwise, and the server
 * runs in UTC: every time shown to the model is converted to the user's own
 * zone here (two clocks, CLAUDE.md), and an event the user asks for "at 2pm"
 * is created at that wall-clock time in their zone, sent to Graph as the exact
 * UTC instant, so no time-zone name has to be one Graph knows.
 */

const GRAPH = 'https://graph.microsoft.com/v1.0';
const DEFAULT_TIMEOUT_MS = 4000;

/**
 * One Graph request. `path` is relative to v1.0 ("/me/messages?…") or a full
 * https://graph.microsoft.com URL. JSON bodies are sent as JSON, a Buffer as
 * bytes. Resolves { status, data, headers, buffer? } — status 0 when the
 * request never got an answer (timeout, network). Never throws.
 */
async function graphFetch(token, path, { method = 'GET', body, headers = {}, timeout = DEFAULT_TIMEOUT_MS, binary = false, fetchImpl = globalThis.fetch } = {}) {
  const url = /^https:\/\/graph\.microsoft\.com\//.test(path) ? path : `${GRAPH}${path}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const h = { Authorization: `Bearer ${token}`, ...headers };
  let payload;
  if (Buffer.isBuffer(body)) payload = body;
  else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = h['Content-Type'] || 'application/json'; }
  try {
    const res = await fetchImpl(url, { method, headers: h, body: payload, signal: ctrl.signal, redirect: 'follow' });
    const out = { status: res.status, headers: res.headers, data: {} };
    if (binary && res.ok) {
      out.buffer = Buffer.from(await res.arrayBuffer());
    } else {
      const text = await res.text().catch(() => '');
      try { out.data = text ? JSON.parse(text) : {}; } catch { out.data = { raw: text.slice(0, 500) }; }
    }
    return out;
  } catch (e) {
    return { status: 0, data: {}, error: e && e.name === 'AbortError' ? 'timed out' : (e && e.message) || 'network' };
  } finally {
    clearTimeout(timer);
  }
}

/** Graph's own error code and message from a failed answer, when it gave one. */
function graphErrorInfo(res) {
  const e = res && res.data && res.data.error;
  return { code: (e && e.code) || '', message: (e && e.message) || '' };
}

/**
 * The Error a read tool throws for a failed request, in words the tool model
 * and the step trail can use. `.status` and `.code` say what kind it was.
 */
function graphError(res, what) {
  const { code, message } = graphErrorInfo(res);
  let msg;
  let tag = 'microsoft_failed';
  if (!res || res.status === 0) msg = `${what} timed out or failed (${(res && res.error) || 'network'})`;
  else if (res.status === 401) { msg = `${what} failed: the Microsoft 365 connection has expired; reconnect it in Settings → Connect`; tag = 'microsoft_reconnect'; }
  else if (res.status === 403) { msg = `${what} was refused by Microsoft 365${/consent|admin/i.test(message) ? ' (an admin of the organization may need to approve it for everyone)' : ''}`; tag = 'microsoft_forbidden'; }
  else if (res.status === 404) { msg = `${what}: not found`; tag = 'microsoft_not_found'; }
  else if (res.status === 429 || res.status === 503) { msg = `${what}: Microsoft 365 is busy, try again in a moment`; tag = 'microsoft_busy'; }
  else msg = `${what} failed (HTTP ${res.status}${code ? ` ${code}` : ''})`;
  const err = new Error(msg);
  err.status = res ? res.status : 0;
  err.code = tag;
  err.graphCode = code;
  return err;
}

// ── Recipients ───────────────────────────────────────────────────────────────

/**
 * "Dana Lee <dana@acme.com>, sam@acme.com; Lee <lee@x.io>" → Graph recipients.
 * Header-breaking characters are dropped from names; an address is taken as
 * written (actions.js checks addresses before anything is sent).
 */
function parseRecipients(list) {
  if (list == null) return [];
  const parts = Array.isArray(list) ? list : String(list).split(/[,;]/);
  const out = [];
  for (const raw of parts) {
    const s = String(raw || '').replace(/[\r\n]+/g, ' ').trim();
    if (!s) continue;
    const m = s.match(/^(.*?)<([^<>]+)>\s*$/);
    const address = (m ? m[2] : s).trim();
    const name = m ? m[1].replace(/["]/g, '').trim() : '';
    if (!address) continue;
    out.push({ emailAddress: name ? { address, name } : { address } });
  }
  return out;
}

// ── Who connected ────────────────────────────────────────────────────────────

/**
 * The account behind a token response, from its id_token. The token came
 * straight from Microsoft's token endpoint over TLS to this server, so its
 * claims are read, not verified. Null when there is none or it is unreadable.
 */
function accountFromIdToken(idToken) {
  if (!idToken || typeof idToken !== 'string') return null;
  const part = idToken.split('.')[1];
  if (!part) return null;
  try {
    const c = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    const email = c.preferred_username || c.email || c.upn || '';
    return {
      email: String(email).slice(0, 200),
      name: String(c.name || '').slice(0, 200),
      tenantId: String(c.tid || '').slice(0, 64),
    };
  } catch {
    return null;
  }
}

// ── The user's clock ─────────────────────────────────────────────────────────

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function _validZone(tz) {
  if (!tz || typeof tz !== 'string') return null;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return null; }
}

/** The wall-clock parts of an instant in a zone (UTC when the zone is unknown). */
function _parts(date, tz) {
  const zone = _validZone(tz) || 'UTC';
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = {};
  for (const x of f.formatToParts(date)) p[x.type] = x.value;
  return {
    year: +p.year, month: +p.month, day: +p.day,
    hour: +p.hour === 24 ? 0 : +p.hour, minute: +p.minute, second: +p.second,
  };
}

/** Minutes the zone is ahead of UTC at this instant (-300 for New York in winter). */
function _offsetMinutes(date, tz) {
  const p = _parts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

/**
 * A Graph dateTimeTimeZone ({ dateTime: "2026-11-09T15:00:00.0000000",
 * timeZone: "UTC" }) as a Date. Graph answers in UTC unless asked otherwise;
 * a string that carries its own offset is taken as written.
 */
function dateFromGraph(dt) {
  if (!dt) return null;
  const s = String(typeof dt === 'object' ? dt.dateTime || '' : dt).trim();
  if (!s) return null;
  const zone = typeof dt === 'object' ? String(dt.timeZone || 'UTC') : 'UTC';
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/.test(s);
  if (hasOffset) { const d = new Date(s); return Number.isNaN(d.getTime()) ? null : d; }
  const clean = s.replace(/(\.\d{3})\d+$/, '$1');
  if (/^utc$/i.test(zone) || !_validZone(zone)) {
    const d = new Date(`${clean}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return wallToUtc(clean, zone);
}

/** An instant as ISO 8601 in the user's zone, with its offset: "2026-11-09T10:00:00-05:00". */
function zonedIso(date, tz) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const p = _parts(date, tz);
  const off = _offsetMinutes(date, tz);
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** "Mon Nov 9 10:00 AM" (or "Mon Nov 9" with dateOnly) in the user's zone. */
function whenLabel(date, tz, { dateOnly = false } = {}) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const p = _parts(date, tz);
  const wd = WEEKDAY[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  const day = `${wd} ${MONTH[p.month - 1]} ${p.day}`;
  if (dateOnly) return day;
  const h12 = (p.hour % 12) || 12;
  return `${day} ${h12}:${String(p.minute).padStart(2, '0')} ${p.hour >= 12 ? 'PM' : 'AM'}`;
}

/**
 * A wall-clock time the user said, in their zone, as the UTC instant it is.
 * "2026-11-09T14:00:00" in America/New_York → 2026-11-09T19:00:00Z. A string
 * that already carries an offset (or Z) is taken as written. Null when it is
 * not a time.
 */
function wallToUtc(wall, tz) {
  const s = String(wall || '').trim();
  if (!s) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) { const d = new Date(s); return Number.isNaN(d.getTime()) ? null : d; }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/.exec(s);
  if (!m) return null;
  const [y, mo, d, h = '0', mi = '0', se = '0'] = m.slice(1);
  const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  const zone = _validZone(tz);
  if (!zone) return new Date(asUtc);
  // The offset depends on the instant, so settle it in two passes (a DST
  // change between the guess and the answer moves it once more at most).
  let guess = asUtc - _offsetMinutes(new Date(asUtc), zone) * 60000;
  guess = asUtc - _offsetMinutes(new Date(guess), zone) * 60000;
  return new Date(guess);
}

/** A Graph dateTimeTimeZone in UTC for an instant: what writes send. */
function graphUtc(date) {
  return { dateTime: date.toISOString().replace(/\.\d{3}Z$/, '').replace(/Z$/, ''), timeZone: 'UTC' };
}

module.exports = {
  GRAPH, graphFetch, graphError, graphErrorInfo, parseRecipients, accountFromIdToken,
  dateFromGraph, zonedIso, whenLabel, wallToUtc, graphUtc,
};
