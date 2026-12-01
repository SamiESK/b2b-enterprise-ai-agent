/* ══ MESSAGE TIME ══
 *
 * When each message was sent, rendered for a human.
 *
 * ── STORE AN INSTANT, RENDER A LOCAL TIME ───────────────────────────────────
 * Messages persist `ts` as epoch milliseconds — an absolute instant, with no
 * timezone baked in. Every conversion to a wall clock happens HERE, at render
 * time, through toLocale*, which uses the machine's current zone. That is the
 * only arrangement that stays correct when the user travels, when their laptop
 * changes zone mid-conversation, or when a thread is opened from a second
 * machine in a different country: the stored value never has to be corrected,
 * because it never claimed to be a wall clock in the first place.
 *
 * (Same two-clock rule the server follows for reminders: UTC to store, local
 * to reason about "today".)
 *
 * Pure — no DOM, no imports — so the formatting rules can be unit-tested at
 * fixed instants instead of "looks right on my machine".
 */

const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * Anything a store round trip can hand back → a Date, or null.
 *
 * The nulls matter more than the successes. `Number(null)` and `Number('')`
 * are both 0, so a missing timestamp coerced naively becomes 1 Jan 1970 —
 * every message from before this feature would have been confidently
 * backdated to the epoch. Absent has to stay absent.
 */
function _toDate(ts) {
  if (ts instanceof Date) return Number.isFinite(ts.getTime()) ? ts : null;
  if (ts === null || ts === undefined || ts === '') return null;
  // A numeric string is an epoch that survived JSON, not a date expression.
  const n = typeof ts === 'string' && /^\d+$/.test(ts.trim()) ? Number(ts) : ts;
  const d = new Date(typeof n === 'number' ? n : String(n));
  const t = d.getTime();
  // Non-positive is the epoch or before it: no message in this app predates
  // the app, so that is a coercion accident, not a real time.
  return Number.isFinite(t) && t > 0 ? d : null;
}

/**
 * An ISO timestamp that is KNOWN to be UTC → a Date, even when it forgot to
 * say so.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * Reminders are stored in UTC (server/routes/ai.js, remind_at TIMESTAMPTZ) and
 * the model writes them from a prompt that says "expressed in UTC". But an ISO
 * string with no trailing Z and no offset — "2026-09-23T17:30:00" — is parsed
 * by JavaScript as LOCAL time, not UTC. So a reminder the user asked for at
 * 1:30 PM Eastern was correctly converted to 17:30 UTC, written without a Z,
 * and then rendered on the confirmation card as "5:30 PM": right instant,
 * wrong four hours, in the one place the user actually reads it.
 *
 * The DB round trip never showed this, because Postgres hands back a Date that
 * serializes WITH the Z. Only the live card, built from the model's raw string
 * before it is stored, saw the naive form. Hence the split-brain.
 *
 * A string that already carries a zone (Z or ±HH:MM) is left alone — it is
 * already unambiguous, and forcing UTC onto it would break the offsets Google
 * Calendar events legitimately use.
 */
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

/** "3:18 AM" — locale's own clock convention (24h locales get 03:18). */
function _clock(d) {
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * The short label shown under a message.
 *
 * Deliberately relative near the present and absolute further back: "3:18 AM"
 * is all you need inside today's thread, but is actively misleading on a
 * conversation from last March.
 *
 * @param {number|string|Date} ts   epoch ms (or anything Date accepts)
 * @param {number} [now]            injectable for tests
 * @returns {string} '' when there is no usable timestamp — callers render
 *                   nothing rather than guessing, since a wrong time is worse
 *                   than no time.
 */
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

/**
 * The full form for a hover title — always absolute, always names the zone, so
 * a relative label can be resolved without arithmetic.
 */
export function formatMessageTimeFull(ts) {
  const d = _toDate(ts);
  if (!d) return '';
  return d.toLocaleString([], {
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
}

/**
 * Whether a visible gap separates two messages — used to avoid stamping every
 * single message in a rapid back-and-forth, which turns the thread into a
 * spreadsheet. Anything under the threshold inherits the previous stamp.
 */
export function needsTimeStamp(prevTs, ts, gapMs = 5 * MIN) {
  if (!Number.isFinite(Number(ts))) return false;
  if (!Number.isFinite(Number(prevTs))) return true;
  return Math.abs(Number(ts) - Number(prevTs)) >= gapMs;
}
