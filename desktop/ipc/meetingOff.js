'use strict';

/**
 * meetingOff.js — the meetings IPC of an app that has no meetings: a
 * company's own app (lib/companyFeatures.js, ADR 0037 addendum 2026-11-08).
 *
 * The pages are QuickMind's own and still ask about meetings as they load (the
 * Home count, the strip's record state, the + menu's meeting notes, the voice
 * profiles in Settings). Each question gets the answer for "no meetings",
 * never "No handler registered": an unanswered invoke rejects, and a page that
 * does not catch it stops drawing. brand-preload.js hides every way in.
 *
 * Nothing here records, listens for a call starting, reads audio, asks the
 * server for meetings, or loads the meeting engine (there is none in a
 * company's package). The channels the pages only SEND (audio chunks, logs, a
 * dismissed prompt) need no listener: nothing is recording to send them.
 *
 * It exports what ipc/meeting.js exports, so a caller holding either module
 * (companyFeatures.meetingsIpc) works unchanged.
 *
 * WHAT MEETINGS LEFT ON THIS COMPUTER GOES. A company's app built before this
 * one recorded meetings, and that left files in the app's own data folder (a
 * company's app never shares QuickMind's, main.js): the speech models the
 * engine downloaded (hundreds of MB), the voiceprints it learned (biometric,
 * ADR 0016), and the diagnostic bundles (the far end's audio and the
 * transcripts). Nothing in this app can show, use or delete them any more, so
 * they are removed once, off the startup path. A meeting whose notes were never
 * saved (pending-meetings) is the person's own words and is left where it is.
 */

const fs = require('fs');
const path = require('path');

const NOT_HERE = "Meetings aren't part of this app.";

// In the app's data folder: lib/localMeetingStream.js _modelDir,
// lib/voiceProfiles.js FILE, lib/meetingDiagnostics.js DIR_NAME.
const LEFTOVERS = Object.freeze(['whisper-models', 'voice-profiles.bin', 'meeting-diagnostics']);
const LEFTOVERS_AFTER_MS = 30 * 1000;

// Every channel a page invokes (preload.js, preload-strip.js,
// preload-context-picker.js) and ipc/meeting.js answers, with the answer for
// "no meetings". meeting-off.test.js holds this list to the preloads'.
const ANSWERS = Object.freeze({
  'meeting:check-support':          () => ({ supported: false, reason: NOT_HERE }),
  'meeting:disclosure-accepted':    () => false,
  'meeting:accept-disclosure':      () => false,
  'meeting:always-show-disclosure': () => false,
  'meeting:detect-app':             () => null,
  'meeting:get-system-source':      () => null,
  'meeting:start':                  () => ({ success: false, code: 'meetings_off', reason: NOT_HERE }),
  'meeting:stop':                   () => ({ success: false, reason: 'Not recording' }),
  'meeting:stats':                  () => null,
  'meeting:is-recording':           () => false,
  'meeting:live-state':             () => ({ recording: false, startedAt: null, processing: false, processingSince: null, estimateMs: null, eyes: null }),
  'meeting:live-chat':              () => ({ answer: '' }),
  'meeting:export-diagnostics':     () => ({ ok: false, reason: NOT_HERE }),
  'meeting:fix-speaker':            () => ({ ok: false, error: NOT_HERE }),
  'meeting:get-by-id':              () => null,
  'meeting:get-list':               () => ({ meetings: [] }),
  'meeting:get-count':              () => 0,
  'meeting:delete':                 () => ({ ok: false, error: NOT_HERE }),
  'meeting:keep-memories':          () => ({ ok: false, error: NOT_HERE }),
  'voice-profiles:list':            () => ({ ok: true, people: [], persistent: false }),
  'voice-profiles:remove':          () => ({ ok: false }),
  'voice-profiles:remove-all':      () => ({ ok: true }),
});

/** Remove what meetings left in `userDataDir` (LEFTOVERS). Returns what went. */
function forgetLeftovers(userDataDir, { log = console.log } = {}) {
  if (!userDataDir) return [];
  const gone = [];
  for (const name of LEFTOVERS) {
    const p = path.join(userDataDir, name);
    try {
      if (!fs.existsSync(p)) continue;
      fs.rmSync(p, { recursive: true, force: true });
      gone.push(name);
    } catch (e) { log(`[meeting] could not remove ${name}: ${e.message}`); }
  }
  if (gone.length) log(`[meeting] this app has no meetings: removed what they left on this computer (${gone.join(', ')})`);
  try {
    const pending = fs.readdirSync(path.join(userDataDir, 'pending-meetings')).length;
    if (pending) log(`[meeting] ${pending} meeting(s) whose notes were never saved stay in pending-meetings`);
  } catch { /* none */ }
  return gone;
}

function _userDataDir() {
  try { return require('electron').app.getPath('userData'); } catch { return null; }
}

function register({ ipcMain = require('electron').ipcMain, userDataDir = _userDataDir(), leftoversAfterMs = LEFTOVERS_AFTER_MS } = {}) {
  for (const [channel, answer] of Object.entries(ANSWERS)) ipcMain.handle(channel, answer);
  console.log('[meeting] this app has no meetings: no recorder, no call detection, no engine');
  if (userDataDir && leftoversAfterMs !== null) {
    const t = setTimeout(() => forgetLeftovers(userDataDir), leftoversAfterMs);
    if (t && t.unref) t.unref();
  }
}

// ipc/meeting.js's other exports, for the callers that hold this module instead.
const abortRecording = async () => {};
const suppressApp = () => {};
const voiceProfiles = () => null;
const meetingBusy = () => false;
const recordingInfo = () => ({ recording: false, startedAt: null, app: null });
const stopMeeting = async () => ({ success: false, reason: 'Not recording' });

module.exports = { register, abortRecording, suppressApp, voiceProfiles, meetingBusy, recordingInfo, stopMeeting, forgetLeftovers, ANSWERS, LEFTOVERS, NOT_HERE };
