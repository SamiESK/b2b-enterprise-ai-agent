'use strict';

/**
 * meetingCapture.js — Dual-audio capture for meeting recording (Windows + macOS).
 *
 * Captures two separate audio streams simultaneously:
 *   1. System audio (other meeting participants) via getUserMedia with desktop source
 *   2. Microphone (the user's voice) via getUserMedia
 *
 * Both streams are returned as MediaStreams for the caller to pipe to
 * MeetingStreamer (Deepgram) independently. Keeping them separate gives
 * Deepgram cleaner diarization — mic is always "the user," system audio
 * is always "other participants."
 *
 * Windows: system audio via fixed source ID 'screen:0:0' — no getSources() needed.
 * macOS:   system audio via desktopCapturer.getSources() (requires Screen Recording
 *          permission; works on macOS 13+ / Ventura and later). Falls back to
 *          mic-only on older macOS without visible error — the renderer catches it.
 */

const MEETING_CAPTURE_ENABLED = process.env.MEETING_CAPTURE_ENABLED !== 'false';

/**
 * Return the system audio source ID for the renderer's getUserMedia call.
 *
 * Windows: returns { sourceId: 'screen:0:0' } synchronously — the primary screen
 *   is always this ID and avoids calling getSources() (which triggers WGC init and
 *   causes compositor freezes on Windows).
 *
 * macOS: calls desktopCapturer.getSources() to get the real screen source ID.
 *   On macOS 13+ (Ventura) with Screen Recording permission, getUserMedia with
 *   chromeMediaSource: 'desktop' captures system audio. On older macOS the audio
 *   track will be empty and the renderer falls back to mic-only automatically.
 *
 * @returns {Promise<{ sourceId: string } | null>}
 */
async function captureSystemAudio() {
  if (process.platform === 'win32') {
    return { sourceId: 'screen:0:0' };
  }
  if (process.platform === 'darwin') {
    // macOS does not expose system audio through desktopCapturer — the audio track is always
    // silent. Worse, calling getUserMedia with chromeMediaSource:'desktop' triggers macOS's
    // AVCaptureDevice session machinery, which shuts down the audio session and causes the
    // subsequent mic getUserMedia to fail with AbortError. Skip system audio on macOS.
    return null;
  }
  return null;
}

// No-op — kept for API compatibility, no longer needed.
function warmupSystemSource() {}

/**
 * Check if meeting capture is supported on this platform.
 * @returns {{ supported: boolean, reason?: string }}
 */
function checkSupport() {
  if (!MEETING_CAPTURE_ENABLED) {
    return { supported: false, reason: 'Meeting capture is disabled (MEETING_CAPTURE_ENABLED=false)' };
  }
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return { supported: false, reason: 'Meeting capture is only available on Windows and macOS' };
  }
  return { supported: true };
}

// Meet's two shapes. Defined up here because `isInCallTitle` below needs them
// and so does the detector; see the long note in the Google Meet section for
// why a URL pattern alone was never enough.
const MEET_URL   = /meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i;
// `Meet`, a dash, the code. The character class spans U+2010–U+2015 because
// the separator is a plain hyphen in some browsers and an en dash in others,
// and a pattern that only knows one of them fails silently on the other.
const MEET_TITLE = /\bmeet\b[\s\u2010-\u2015-]+[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i;

/**
 * "Is this window title an app that is IN A CALL right now?" — by canonical app
 * name, from the title alone.
 *
 * ── ONE DEFINITION, BECAUSE TWO DISAGREED ───────────────────────────────────
 * There are two questions in this feature and they must have the same answer:
 * "has a meeting started" (this file) and "is the meeting still going"
 * (ipc/meeting.js's auto-stop watcher). They were separate hand-rolled pattern
 * lists, and they drifted:
 *
 *   · Meet — the watcher tested /meet\.google\.com/ against a WINDOW TITLE.
 *     Titles never contain the host (see the note below), so the answer was
 *     always false: every Windows Meet recording auto-stopped ~6s after it
 *     started, mid-sentence, and wrote up its notes. The detector had already
 *     been fixed for exactly this; its twin had not.
 *   · Slack — the watcher compared against 'slack', but the detector returns
 *     'Slack Huddle', so no branch ever matched and huddles auto-stopped too.
 *
 * Title-only ON PURPOSE: the watcher enumerates live windows and has no exe
 * paths, so a predicate needing one could not be shared. The detector still ORs
 * in an exe check to IDENTIFY an app whose title is generic — but whether it is
 * in a call is decided here, by this, for both callers.
 */
const IN_CALL_TITLE = Object.freeze({
  // Zoom shows a dedicated "Zoom Meeting"/"Zoom Webinar" window ONLY while in a
  // call — the idle app window is just "Zoom" / "Zoom Workplace".
  'Zoom':            (t) => /\bzoom\b/.test(t)   && /\b(meeting|webinar)\b/.test(t),
  // Teams opens a call/meeting window during a call.
  'Microsoft Teams': (t) => /\bteams?\b/.test(t) && /\b(meeting|call|huddle)\b/.test(t),
  // A Slack huddle puts "huddle" in the window title (idle Slack does not).
  'Slack Huddle':    (t) => /\bslack\b/.test(t)  && /huddle/.test(t),
  'Google Meet':     (t) => MEET_URL.test(t) || MEET_TITLE.test(t),
});

/**
 * @param {string} appName — canonical name as returned by detectMeetingApp
 * @param {string} title   — a window or tab title
 */
function isInCallTitle(appName, title) {
  const fn = IN_CALL_TITLE[appName];
  if (!fn) return false;
  return fn(String(title || '').toLowerCase());
}

/**
 * Detect which meeting app is currently active.
 * Uses the app state's recentApps to find known meeting apps.
 *
 * @param {object} state — appState object
 * @returns {string|null} — app name like "Zoom", "Teams", "Google Meet", "Slack Huddle", or null
 */
function detectMeetingApp(state) {
  const apps = state.recentApps || [];

  // Detect an ACTIVE meeting via meeting-specific signals (an in-call window
  // title / huddle / a real meeting URL) — NOT merely the app being open or
  // focused. Selecting Zoom/Slack/Teams without being in a call must NOT match.
  for (const a of apps) {
    const title = (a.displayName || a.name || '').toLowerCase();
    const exe   = (a.exePath || '').toLowerCase();
    // The exe only helps IDENTIFY an app whose title is generic. Whether it is
    // IN A CALL is `isInCallTitle` — the same predicate the auto-stop watcher
    // uses, so "started" and "still going" cannot answer differently again.
    // Same boolean as before: (titleHasApp || exeHasApp) && titleHasCallWord.
    if (isInCallTitle('Zoom', title)
        || (/zoom\.exe|zoom\.us/.test(exe) && /\b(meeting|webinar)\b/.test(title))) return 'Zoom';
    if (isInCallTitle('Microsoft Teams', title)
        || (/teams\.exe|ms-teams/.test(exe) && /\b(meeting|call|huddle)\b/.test(title))) return 'Microsoft Teams';
    if (isInCallTitle('Slack Huddle', title)
        || (/slack\.exe/.test(exe) && /huddle/.test(title))) return 'Slack Huddle';
  }

  // ── GOOGLE MEET ───────────────────────────────────────────────────────────
  //
  // The signal is the 3-4-3 MEETING CODE in the window title. The code is what
  // makes this safe: a Meet tab that is merely OPEN sits on meet.google.com
  // with the title "Google Meet" and carries no code, so it cannot
  // false-trigger. Only a live call has one.
  //
  // Window titles do not contain the URL. Meet's own document.title during a
  // call is `Meet - abc-defg-hij` — the code, with no host in front of it — so
  // MEET_TITLE is the pattern that fires here; a URL pattern tested against a
  // title never matches (that was the bug: `detect: match=none` beside
  // `titles=Meet - wfm-odhw-myr`). IN_CALL_TITLE also accepts MEET_URL, for the
  // rare title that does carry the full `meet.google.com/…` URL. Both patterns
  // live at the top of the file — IN_CALL_TITLE needs them too, and a second
  // copy here is the drift that once made "started" and "still going" disagree.
  for (const a of apps) {
    if (isInCallTitle('Google Meet', a.displayName || a.name || '')) return 'Google Meet';
  }

  return null;
}

module.exports = {
  captureSystemAudio, checkSupport, detectMeetingApp, warmupSystemSource,
  MEETING_CAPTURE_ENABLED,
  // Exported for ipc/meeting.js's auto-stop watcher — the other half of the
  // question this file answers: this file decides a meeting STARTED, that one
  // decides it is still going, and they must agree.
  isInCallTitle, IN_CALL_TITLE,
  // The call's page address, for the Mac reader that finds a Meet tab by the
  // page it shows (speakerDrivers/targets.js) — the same pattern, not a copy.
  MEET_URL,
};
