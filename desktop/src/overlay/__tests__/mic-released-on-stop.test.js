import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');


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
    const calls = meeting.match(/_stopRecorder\(\)/g) || [];
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });

  it('the manual stop releases it alongside the processing broadcast', () => {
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
      const at = src.indexOf('if (!this._recording) return null;');
      expect(at, `${file} has no guarded stop()`).toBeGreaterThan(-1);
      const body = src.slice(at, at + 900);
      const cleared = body.indexOf('this._recording = false');
      const firstAwait = body.indexOf('await ');
      expect(cleared).toBeGreaterThan(-1);
      expect(firstAwait === -1 || cleared < firstAwait).toBe(true);
    });
  }
});

describe('the hotkey guard still guards', () => {
  it('shortcuts.js refuses the hotkey on state.meetingRecording', () => {
    const shortcuts = read('lib/shortcuts.js');
    const at = shortcuts.indexOf('function isAnyPillRecording()');
    expect(at).toBeGreaterThan(-1);
    expect(shortcuts.slice(at, at + 400)).toContain('state.meetingRecording');
  });
});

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
