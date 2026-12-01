import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * "PROCESSING…" ON EVERY SURFACE, "MEETING IS USING THE MIC" ON EVERY HOTKEY.
 *
 * Field report: stop a meeting, watch it say Processing, press the dictation
 * hotkey, get an amber toast saying the meeting has the mic. The meeting was
 * over. Nothing was recording.
 *
 * Two clocks had drifted apart:
 *
 *   ipc/meeting.js   broadcasts {recording:false, processing:true} the instant
 *                    Stop is pressed, so the button feels responsive
 *   lib/shortcuts.js refuses every dictation and command hotkey while
 *                    `state.meetingRecording` is true
 *
 * and `state.meetingRecording` was only cleared once `_stopRecorder()` had
 * resolved — after Deepgram drained, diarization ran and the audit finished.
 * Seconds, sometimes many, of a UI that says "done" and a keyboard that says
 * "busy".
 *
 * The fix rests on a fact worth pinning down: both recorders set their own
 * `_recording = false` synchronously at the top of `stop()`, before they await
 * anything. Capture really has ended; what follows is only the flush. So the
 * claim on the microphone can be dropped there, and every stop path — manual,
 * app-closed, screen-locked, logout — goes through `_stopRecorder()`.
 *
 * Source assertions: the real path needs an Electron main process, a live
 * Deepgram socket and a microphone to execute.
 */

const meeting = read('ipc/meeting.js');

function bodyOf(src, header) {
  const at = src.indexOf(header);
  if (at < 0) throw new Error(`could not find ${header}`);
  return src.slice(at, at + 1400);
}

describe('the mic is released when capture ends, not when the flush finishes', () => {
  const stopRecorder = bodyOf(meeting, 'async function _stopRecorder()');

  it('_stopRecorder drops the claim before it awaits the engine', () => {
    const release = stopRecorder.indexOf('state.meetingRecording = false');
    const await_ = stopRecorder.indexOf('await r.stop()');
    expect(release).toBeGreaterThan(-1);
    expect(await_).toBeGreaterThan(-1);
    expect(release).toBeLessThan(await_);
  });

  it('every stop path goes through _stopRecorder, so one release covers them all', () => {
    // manual stop, meeting-app-closed, screen-locked/shutdown, logout abort
    const calls = meeting.match(/_stopRecorder\(\)/g) || [];
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });

  it('the manual stop releases it alongside the processing broadcast', () => {
    // There is an awaited speaker-poller stop between the broadcast and
    // _stopRecorder(); the hotkey must not be refused for that either.
    // `_stopping = true` is unique to the manual handler — anchoring on the
    // broadcast alone finds the auto-stop path, which says the same words.
    const at = meeting.indexOf('_stopping = true;');
    expect(at).toBeGreaterThan(-1);
    const after = meeting.slice(at, at + 900);
    const release = after.indexOf('state.meetingRecording = false');
    const poller = after.indexOf('await _stopSpeakerPoller()');
    expect(after).toContain('processing: true');
    expect(release).toBeGreaterThan(-1);
    expect(poller).toBeGreaterThan(-1);
    expect(release).toBeLessThan(poller);
  });
});

describe('the premise the release rests on', () => {
  for (const file of ['lib/meetingStream.js', 'lib/localMeetingStream.js']) {
    it(`${file} stops capturing synchronously, before any await`, () => {
      const src = read(file);
      // the recorder's own stop(), not an inner stream's: it is the one that
      // guards on `if (!this._recording) return null;`
      const at = src.indexOf('if (!this._recording) return null;');
      expect(at, `${file} has no guarded stop()`).toBeGreaterThan(-1);
      const body = src.slice(at, at + 900);
      const cleared = body.indexOf('this._recording = false');
      const firstAwait = body.indexOf('await ');
      expect(cleared).toBeGreaterThan(-1);
      // no await in the window at all is the same guarantee, only stronger
      expect(firstAwait === -1 || cleared < firstAwait).toBe(true);
    });
  }
});

describe('the hotkey guard still guards', () => {
  it('shortcuts.js refuses the hotkey on state.meetingRecording', () => {
    // if this moves, the release above stops being what unblocks dictation
    const shortcuts = read('lib/shortcuts.js');
    const at = shortcuts.indexOf('function isAnyPillRecording()');
    expect(at).toBeGreaterThan(-1);
    expect(shortcuts.slice(at, at + 400)).toContain('state.meetingRecording');
  });
});

/**
 * The automatic stops (meeting app closed, screen locked, everyone left,
 * silence, the cap) announced "processing" only AFTER the flush. The pill's
 * own dictation and command buttons keep a renderer copy of "a meeting is
 * recording" that only that broadcast clears, so they refused for the whole
 * flush even once the hotkeys were free. Now every stop path announces first.
 */
describe('automatic stops announce processing before the flush', () => {
  const flushAt = (from) => meeting.indexOf('result = await _stopRecorder()', from);
  const announceAt = (from) => meeting.indexOf("_broadcastMeeting('meeting:recording-changed', { recording: false, processing: true });", from);

  it('when the meeting app closes', () => {
    const at = meeting.indexOf('no longer detected — auto-stopping');
    expect(at).toBeGreaterThan(-1);
    expect(announceAt(at)).toBeLessThan(flushAt(at));
  });

  it('on the cap, sleep, lock, silence and everyone-left', () => {
    const at = meeting.indexOf('async function _autoStopAndFinish(reason)');
    expect(at).toBeGreaterThan(-1);
    expect(announceAt(at)).toBeLessThan(flushAt(at));
  });

  it('a stop that throws still lets go of the recorder', () => {
    expect((meeting.match(/try \{ result = await _stopRecorder\(\); \} finally \{ _recorder = null; state\.meetingRecording = false; \}/g) || []).length).toBe(2);
  });
});
