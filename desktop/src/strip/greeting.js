
const MORNING = ['Good morning', 'Morning', 'Early start', 'Fresh start'];
const AFTERNOON = ['Good afternoon', 'Afternoon', 'Back at it', 'Where were we'];
const EVENING = ['Good evening', 'Evening', 'Still going', 'Winding down'];
const ANY = ['Ready when you are', 'What are we working on', "Let's get into it", 'Back at it', 'Ask me anything'];

function _bucket(hour) {
  if (hour < 5) return EVENING;
  if (hour < 12) return MORNING;
  if (hour < 18) return AFTERNOON;
  return EVENING;
}

export function pickGreeting(name, { hour = new Date().getHours(), seed = Math.random() } = {}) {
  const pool = _bucket(hour).concat(ANY);
  const line = pool[Math.floor(Math.min(0.999999, Math.max(0, seed)) * pool.length)];
  const first = _firstName(name);
  return first ? `${line}, ${first}` : line;
}

export function _firstName(name) {
  const raw = String(name || '').trim();
  if (!raw || raw.includes('@')) return null;
  const first = raw.split(/\s+/)[0];
  if (!first || first.length > 20) return null;
  if (!/^[\p{L}][\p{L}'’-]*$/u.test(first)) return null;
  return first;
}
