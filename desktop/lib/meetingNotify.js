'use strict';

/**
 * meetingNotify — what the pill says when a meeting finishes.
 *
 * The PURE half of the meeting-notes notification: it takes the
 * `meeting:finished` payload and returns the notification item, or null when
 * there is nothing worth saying. `ipc/meeting.js` does the talking.
 *
 * Split out for the reason CLAUDE.md gives: ipc/meeting.js needs a live
 * recorder, a server and an electron BrowserWindow at call time, so the
 * decision it makes cannot be tested where it lives. The decision is the part
 * that has four branches and is easy to get wrong.
 *
 * ── WHY THIS IS ONE FUNCTION AND NOT FOUR CALL SITES ────────────────────────
 *
 * A meeting can finish in six places: the app-watcher noticing the call ended,
 * the free-plan cap timer, three separate returns inside `meeting:stop`, and
 * the pending-meeting recovery sweep. All six broadcast `meeting:finished`,
 * so that broadcast is the funnel and this is the only thing reading it. Six
 * copies of the branch below would have been six chances for one path to say
 * "saved" for a meeting whose notes had actually failed.
 */

/**
 * "47 min" — the second clause of the card, and the thing that tells two
 * meetings finishing minutes apart from each other.
 *
 * Rounded, never precise: this sits next to a title in a 46px capsule, and
 * "47 min" is what a person would say. `00:47:12` is a stopwatch reading.
 */
function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s} sec`;
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** `Sales sync · 47 min`, or just the duration when the notes never got far
 *  enough to name the meeting (the live-notes model returns '' until it can). */
function describeMeeting(noteTitle, seconds) {
  const t = String(noteTitle || '').trim().slice(0, 60);
  const d = formatDuration(seconds);
  return t ? `${t} · ${d}` : d;
}

/**
 * The notification for a finished meeting, or null.
 *
 * @param {object} payload      the `meeting:finished` payload
 * @param {string} [noteTitle]  the running live-notes title, if the model named
 *                              the meeting before it ended
 * @returns {object|null} a `pill.notify()` item, with `meetingId` attached for
 *                        the View handler (stripped before it reaches normalize)
 */
function describeFinish(payload, noteTitle) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const summary = p.summary && typeof p.summary === 'object' ? p.summary : null;
  const sub = describeMeeting(noteTitle, p.durationSeconds);
  // ONE key for every outcome. They are mutually exclusive states of the same
  // event, so a card that arrives while an earlier one is still up should
  // REPLACE it rather than queue behind it — the queue would otherwise show
  // "Meeting notes saved" after the failure card for the same meeting.
  const key = 'meeting-finish';

  // ── SAVED ────────────────────────────────────────────────────────────────
  if (summary && summary.id) {
    // The server saves the transcript and generates notes in one request, and
    // the second half can fail on its own (model outage, provider credits) —
    // it answers `summary_failed` when it does. That case is a meeting row with
    // an EMPTY summary, healed later by the resummarize sweep. Reporting it as
    // "saved" would be a lie the user discovers by opening an empty note.
    if (summary.summary_failed) {
      return {
        tier: 'failure',
        tone: 'failure',
        icon: 'alert',
        key,
        title: 'Meeting saved, notes couldn’t be written',
        // The recording is never lost, and the sentence has to say so or the
        // card causes a panic it hasn't earned.
        sub: 'We’ll write them up automatically',
      };
    }
    return {
      tier: 'actionable',
      // TONE, NOT TIER, CARRIES THE COLOUR. This is a completion, so it reads
      // green — but it needs `actionable`'s machinery, because that is the only
      // tier that renders a button. The precedent is the free-plan cap warning,
      // which is failure-WEIGHT in amber because nothing has gone wrong yet.
      tone: 'success',
      icon: 'check',
      key,
      title: 'Meeting notes saved',
      sub,
      // 12s WITH THE COUNTDOWN BAR DRAWN. `actionable` waits forever by
      // default, which is right for a question ("record it?") and wrong for a
      // receipt: an unread completion would wedge every later notification
      // behind it in the queue. Long enough to reach, short enough to forget.
      expiresIn: 12000,
      actions: [{ id: 'view', label: 'View', primary: true }],
      meetingId: summary.id,
    };
  }

  // ── THE SERVER WAS UNREACHABLE ───────────────────────────────────────────
  // The transcript is on disk and the retry sweep picks it up every 5 minutes.
  // Worth saying precisely because the meeting does NOT appear in the list yet
  // — silence here looks exactly like a lost recording.
  if (p.pendingSave) {
    return {
      tier: 'failure',
      tone: 'failure',
      icon: 'alert',
      key,
      title: 'Meeting saved on this device',
      sub: 'It will upload when the connection is back',
    };
  }

  // ── NOTHING WAS SAID ─────────────────────────────────────────────────────
  // No segments captured. Not a failure — there is nothing to write up — but
  // the user pressed Record and Stop and is owed an answer. Informational: it
  // says the thing and leaves, because there is nothing to act on.
  if (!summary) {
    return {
      tier: 'informational',
      tone: 'info',
      icon: 'micOff',
      key,
      title: 'Nothing was recorded',
      sub: 'The microphone picked up no speech',
    };
  }

  // A summary object with no id — the server answered something this build
  // does not understand. Say the true, small thing rather than inventing a
  // View button that would open nothing.
  return {
    tier: 'informational',
    tone: 'success',
    icon: 'check',
    key,
    title: 'Meeting notes saved',
    sub,
  };
}

module.exports = { describeFinish, describeMeeting, formatDuration };
