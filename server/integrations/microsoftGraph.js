'use strict';


const GRAPH = 'https://graph.microsoft.com/v1.0';
const DEFAULT_TIMEOUT_MS = 4000;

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

function graphErrorInfo(res) {
  const e = res && res.data && res.data.error;
  return { code: (e && e.code) || '', message: (e && e.message) || '' };
}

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


const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function _validZone(tz) {
  if (!tz || typeof tz !== 'string') return null;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return null; }
}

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

function _offsetMinutes(date, tz) {
  const p = _parts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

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

function zonedIso(date, tz) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const p = _parts(date, tz);
  const off = _offsetMinutes(date, tz);
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

function whenLabel(date, tz, { dateOnly = false } = {}) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const p = _parts(date, tz);
  const wd = WEEKDAY[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  const day = `${wd} ${MONTH[p.month - 1]} ${p.day}`;
  if (dateOnly) return day;
  const h12 = (p.hour % 12) || 12;
  return `${day} ${h12}:${String(p.minute).padStart(2, '0')} ${p.hour >= 12 ? 'PM' : 'AM'}`;
}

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
  let guess = asUtc - _offsetMinutes(new Date(asUtc), zone) * 60000;
  guess = asUtc - _offsetMinutes(new Date(guess), zone) * 60000;
  return new Date(guess);
}

function graphUtc(date) {
  return { dateTime: date.toISOString().replace(/\.\d{3}Z$/, '').replace(/Z$/, ''), timeZone: 'UTC' };
}

module.exports = {
  GRAPH, graphFetch, graphError, graphErrorInfo, parseRecipients, accountFromIdToken,
  dateFromGraph, zonedIso, whenLabel, wallToUtc, graphUtc,
};
