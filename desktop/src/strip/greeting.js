/* ══ EMPTY-STATE GREETING ══════════════════════════════════════════════════
 * The line shown above an empty thread. Pure and deterministic given (name, date,
 * seed) so it can be tested; the caller supplies the randomness.
 */

// Kept SHORT on purpose. The strip is ~300-400px wide and this sits under a
// logo — anything long wraps to two lines and stops reading as a greeting.
// Split by time of day because "Good evening" at 9am is worse than no greeting,
// and ANY holds the ones that never look wrong.
const MORNING = ['Good morning', 'Morning', 'Early start', 'Fresh start'];
const AFTERNOON = ['Good afternoon', 'Afternoon', 'Back at it', 'Where were we'];
const EVENING = ['Good evening', 'Evening', 'Still going', 'Winding down'];
const ANY = ['Ready when you are', 'What are we working on', "Let's get into it", 'Back at it', 'Ask me anything'];

/** 0-23 → the bucket that is not wrong at that hour. */
function _bucket(hour) {
  if (hour < 5) return EVENING;      // 1am is "still going", not "good morning"
  if (hour < 12) return MORNING;
  if (hour < 18) return AFTERNOON;
  return EVENING;
}

/**
 * Pick a greeting.
 *
 * `seed` is passed in rather than calling Math.random here so the choice is
 * reproducible in a test — the point of this module is that it has no
 * behaviour beyond choosing, and a function that reaches for global randomness
 * cannot be checked at all.
 *
 * The name is appended only when it is a plausible first name. A blank
 * userName, an email address someone typed into the name field, or a 40-char
 * string all render worse than no name, and the greeting still reads fine
 * without one — so the fallback is silence, not "Good morning, undefined".
 */
export function pickGreeting(name, { hour = new Date().getHours(), seed = Math.random() } = {}) {
  const pool = _bucket(hour).concat(ANY);
  const line = pool[Math.floor(Math.min(0.999999, Math.max(0, seed)) * pool.length)];
  const first = _firstName(name);
  return first ? `${line}, ${first}` : line;
}

/** First word of a name, when it looks like one. Otherwise null. */
export function _firstName(name) {
  const raw = String(name || '').trim();
  if (!raw || raw.includes('@')) return null;            // email in the name field
  const first = raw.split(/\s+/)[0];
  if (!first || first.length > 20) return null;
  if (!/^[\p{L}][\p{L}'’-]*$/u.test(first)) return null; // letters, apostrophes, hyphens
  return first;
}
