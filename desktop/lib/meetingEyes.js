'use strict';

/**
 * meetingEyes.js — what QuickMind can see of the meeting while it records, in
 * one line for the live meeting page. Pure: speakerPoller.js builds the state
 * from the speaker driver's status and its last reading, ipc/meeting.js sends
 * the line, the page shows it.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * A tester's Meet call on a Mac came out with a perfect summary and no names,
 * and nothing on the screen or in the notes said why. Names come from watching
 * the call (ADR 0012): who the window lists, whose tile lights up as the
 * voices change. When QuickMind cannot see the call — Accessibility is off, the
 * call is in a browser tab behind another one, its window is on another
 * desktop — the user is the only one who can fix it, and only while the
 * meeting is still on. So it is said on the meeting page, as it happens, in
 * words, with what to do.
 *
 * State, as speakerPoller.js reports it:
 *   { state: 'searching'|'looking'|'reading'|'blocked'|'unsupported',
 *     why?, app?, where?, tab?, people: string[], speaking: string[]|null,
 *     selfNames?: string[] }
 * `speaking: null` = the speaking indicator is not readable yet (it is learned
 * from the call itself, speakerDiscovery.js); `[]` = nobody is shown talking.
 */

// Process names (macOS) and images (Windows) → what a person calls the app.
const DISPLAY = Object.freeze({
  'google chrome': 'Chrome', 'microsoft edge': 'Edge', 'brave browser': 'Brave',
  'zoom.us': 'Zoom', msteams: 'Teams', 'microsoft teams': 'Teams',
  'chrome.exe': 'Chrome', 'msedge.exe': 'Edge', 'brave.exe': 'Brave', 'vivaldi.exe': 'Vivaldi',
  'opera.exe': 'Opera', 'chromium.exe': 'Chromium', 'zoom.exe': 'Zoom', 'ms-teams.exe': 'Teams',
  'teams.exe': 'Teams', 'slack.exe': 'Slack',
});

function displayName(where) {
  const s = String(where || '').trim();
  return DISPLAY[s.toLowerCase()] || s;
}

const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/**
 * The eyes state from what the poller has: the meeting app, the driver's
 * status (or null when the driver does not say), and its last sample (or null
 * when this tick read nothing).
 */
function eyesFrom({ app = null, status = null, sample = null, selfNames = [] } = {}) {
  const people = sample && Array.isArray(sample.participants)
    ? sample.participants.map((p) => clean(p && p.name)).filter(Boolean)
    : [];
  const speaking = sample ? (Array.isArray(sample.speaking) ? sample.speaking.map(clean).filter(Boolean) : null) : null;
  const self = (Array.isArray(selfNames) ? selfNames : []).map((n) => clean(n).toLowerCase()).filter(Boolean);
  const mine = sample && Array.isArray(sample.participants)
    ? sample.participants.filter((p) => p && p.self).map((p) => clean(p.name).toLowerCase())
    : [];
  const base = { app: app || null, people, speaking, selfNames: [...new Set([...self, ...mine])] };
  if (status && typeof status === 'object' && status.state) {
    const out = { ...base, state: status.state };
    if (status.why) out.why = status.why;
    if (status.where) out.where = status.where;
    if (status.tab) out.tab = status.tab;
    if (status.kind) out.kind = status.kind;
    if (status.browser) out.browser = true;
    // The driver read the call, but this tick's sample never arrived (the poll
    // ran out of time): not a reading.
    if (status.state === 'reading' && !sample) {
      out.state = 'looking';
      out.why = out.why || 'unreadable';
    }
    return out;
  }
  // A driver that does not say: a sample is a reading, nothing is looking.
  return sample ? { ...base, state: 'reading' } : { ...base, state: 'looking' };
}

/** The page's line for an eyes state: { text, tone: 'ok'|'warn'|'quiet', action: null|'accessibility' }. */
function eyesLine(eyes) {
  const e = eyes && typeof eyes === 'object' ? eyes : { state: 'searching' };
  const app = clean(e.app) || 'the meeting';
  const where = displayName(e.where) || (clean(e.app) || '');
  const inWhere = where && where !== app ? ` in ${where}` : '';
  switch (e.state) {
    case 'reading': {
      const n = Array.isArray(e.people) ? e.people.length : 0;
      if (e.kind === 'window' && !n) return { text: `Found the call${inWhere}, waiting for its page to show who is there`, tone: 'quiet', action: null };
      const parts = [`Watching ${app}${inWhere}`];
      parts.push(n ? `${n} ${n === 1 ? 'person' : 'people'}` : 'no names yet');
      if (Array.isArray(e.speaking) && e.speaking.length) {
        const who = e.speaking[0];
        const isSelf = (e.selfNames || []).includes(who.toLowerCase());
        parts.push(isSelf ? 'you’re talking' : `${who} is talking`);
      } else if (e.speaking === null && n) {
        parts.push('learning who’s talking');
      }
      return { text: parts.join(' · '), tone: 'ok', action: null };
    }
    case 'blocked':
      return { text: 'QuickMind can’t see who’s talking: turn on Accessibility for QuickMind', tone: 'warn', action: 'accessibility' };
    case 'unsupported':
      return { text: `QuickMind can’t read ${app}’s window, so speakers are told apart by voice`, tone: 'quiet', action: null };
    case 'searching':
      return { text: 'Looking for the meeting window…', tone: 'quiet', action: null };
    default: {
      const w = where || 'the browser';
      switch (e.why) {
        case 'tab-hidden':
          return { text: `Can’t see who’s talking: the ${app} tab is behind another tab in ${w}. Click it to bring it to the front.`, tone: 'warn', action: null };
        case 'no-window':
          return { text: `Can’t see ${w}’s window: it may be on another desktop or in full screen. Show it on this desktop.`, tone: 'warn', action: null };
        case 'not-running':
          return { text: `Looking for ${app}…`, tone: 'quiet', action: null };
        case 'unreadable':
          return { text: `${where || app} isn’t answering QuickMind right now, still trying`, tone: 'quiet', action: null };
        case 'no-call-title':
          // Windows: no window of the app's process has the call in its title.
          return e.browser
            ? { text: `Looking for the ${app} call… If it’s in a tab behind another one, click that tab.`, tone: 'quiet', action: null }
            : { text: `Looking for ${app}’s call window…`, tone: 'quiet', action: null };
        case 'no-call':
        default:
          return { text: `Looking for the ${app} call${inWhere}…`, tone: 'quiet', action: null };
      }
    }
  }
}

/** Has anything the page shows changed? */
function sameEyes(a, b) {
  if (!a || !b) return a === b;
  const la = eyesLine(a), lb = eyesLine(b);
  return la.text === lb.text && la.tone === lb.tone && la.action === lb.action;
}

const LOOK_MS = 3000;

/**
 * Keep looking for the meeting app until it is found or the recording ends —
 * ipc/meeting.js's search when nothing was recognised at Record. `detect()`
 * answers an app name or null (the same detector as the "record it?" prompt);
 * `onFound(app)` is called once, and the search stops. A detector that throws
 * is a miss, not the end of the search. → { stop() }.
 */
function lookForMeeting({ detect, stillLooking, onFound, everyMs = LOOK_MS, timers = { setInterval, clearInterval } } = {}) {
  let timer = null;
  const stop = () => { if (timer) { timers.clearInterval(timer); timer = null; } };
  timer = timers.setInterval(() => {
    if (typeof stillLooking === 'function' && !stillLooking()) { stop(); return; }
    let app = null;
    try { app = detect(); } catch { app = null; }
    if (!app) return;
    stop();
    try { onFound(app); } catch { /* the caller logs its own failures */ }
  }, everyMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return { stop };
}

module.exports = { eyesFrom, eyesLine, sameEyes, displayName, lookForMeeting, LOOK_MS };
