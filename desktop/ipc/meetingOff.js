'use strict';


const fs = require('fs');
const path = require('path');

const NOT_HERE = "Meetings aren't part of this app.";

const LEFTOVERS = Object.freeze(['whisper-models', 'voice-profiles.bin', 'meeting-diagnostics']);
const LEFTOVERS_AFTER_MS = 30 * 1000;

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
  } catch { }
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

const abortRecording = async () => {};
const suppressApp = () => {};
const voiceProfiles = () => null;
const meetingBusy = () => false;
const recordingInfo = () => ({ recording: false, startedAt: null, app: null });
const stopMeeting = async () => ({ success: false, reason: 'Not recording' });

module.exports = { register, abortRecording, suppressApp, voiceProfiles, meetingBusy, recordingInfo, stopMeeting, forgetLeftovers, ANSWERS, LEFTOVERS, NOT_HERE };
