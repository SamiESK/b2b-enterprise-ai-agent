
const MIN = 60_000;
const HOUR = 60 * MIN;

function _toDate(ts) {
  if (ts instanceof Date) return Number.isFinite(ts.getTime()) ? ts : null;
  if (ts === null || ts === undefined || ts === '') return null;
  const n = typeof ts === 'string' && /^\d+$/.test(ts.trim()) ? Number(ts) : ts;
  const d = new Date(typeof n === 'number' ? n : String(n));
  const t = d.getTime();
  return Number.isFinite(t) && t > 0 ? d : null;
}

export function parseUtcInstant(value) {
  if (value instanceof Date || typeof value === 'number') return _toDate(value);
  if (typeof value !== 'string' || !value.trim()) return null;
  const s = value.trim();
  const naiveIso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(s);
  return _toDate(naiveIso ? `${s.replace(' ', 'T')}Z` : s);
}

function _sameDay(a, b) {
  return a.getFullYear() === b.getFullYear()
      && a.getMonth() === b.getMonth()
      && a.getDate() === b.getDate();
}

function _clock(d) {
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function formatMessageTime(ts, now = Date.now()) {
  const d = _toDate(ts);
  if (!d) return '';
  const t = d.getTime();
  const nowD = new Date(now);

  if (_sameDay(d, nowD)) return _clock(d);

  const yesterday = new Date(now - 24 * HOUR);
  if (_sameDay(d, yesterday)) return `Yesterday ${_clock(d)}`;

  const sameYear = d.getFullYear() === nowD.getFullYear();
  const date = d.toLocaleDateString([], sameYear
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' });
  return `${date}, ${_clock(d)}`;
}

export function formatMessageTimeFull(ts) {
  const d = _toDate(ts);
  if (!d) return '';
  return d.toLocaleString([], {
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
}

export function needsTimeStamp(prevTs, ts, gapMs = 5 * MIN) {
  if (!Number.isFinite(Number(ts))) return false;
  if (!Number.isFinite(Number(prevTs))) return true;
  return Math.abs(Number(ts) - Number(prevTs)) >= gapMs;
}
