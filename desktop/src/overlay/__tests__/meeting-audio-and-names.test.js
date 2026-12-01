import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createPcmCapture } from '../../shared/pcmCapture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * A 47-minute Google Meet in Safari: the far end went to digital silence at
 * 13 minutes (`far end reached 790.1s`, every window `peak=0.000`), the friend
 * reached the transcript only as the mic's speaker bleed, and the rest became
 * "Me". And `speaker observations: 0 sample(s)`: Safari refuses the page
 * script names are read with, which only the log ever said.
 */

// A tiny stand-in for the browser's audio plumbing.
function fakeWindow() {
  const tracks = [];
  const mkStream = (kinds) => {
    const ts = kinds.map((k) => {
      const t = { kind: k, _l: {}, stopped: false, addEventListener(ev, fn) { (this._l[ev] ||= []).push(fn); }, stop() { this.stopped = true; }, fire(ev) { (this._l[ev] || []).forEach((f) => f()); } };
      tracks.push(t);
      return t;
    });
    return { getTracks: () => ts, getAudioTracks: () => ts.filter((t) => t.kind === 'audio'), getVideoTracks: () => ts.filter((t) => t.kind === 'video') };
  };
  class Ctx { constructor() { this.sampleRate = 48000; this.destination = {}; this.closed = false; }
    createMediaStreamSource() { return { connect() {} }; } createScriptProcessor() { return { connect() {} }; }
    createGain() { return { gain: {}, connect() {} }; } close() { this.closed = true; } }
  let displayCalls = 0;
  globalThis.window = { AudioContext: Ctx };
  globalThis.navigator = { mediaDevices: { getDisplayMedia: async () => { displayCalls++; return mkStream(['video', 'audio']); }, getUserMedia: async () => mkStream(['audio']) } };
  return { tracks, displayCalls: () => displayCalls, mkStream };
}

describe('the call\'s audio is re-acquired when it dies', () => {
  it('a system-audio track that ENDS mid-meeting is opened again', async () => {
    const w = fakeWindow(); const logs = [];
    const pcm = createPcmCapture({ sendMic() {}, sendSystem() {}, isRecording: () => true, log: (m) => logs.push(m) });
    await pcm.start({ acquireMic: async () => w.mkStream(['audio']), systemSourceId: null, platform: 'darwin' });
    expect(w.displayCalls()).toBe(1);
    const sysAudio = w.tracks.filter((t) => t.kind === 'audio').pop();
    sysAudio.fire('ended');
    await new Promise((r) => setTimeout(r, 0));
    expect(w.displayCalls()).toBe(2);
    expect(logs.join('\n')).toMatch(/re-acquired \(track-ended, attempt 1\)/);
  });

  it('main can ask for it, and a stopped meeting never re-opens it', async () => {
    const w = fakeWindow(); let rec = true;
    const pcm = createPcmCapture({ sendMic() {}, sendSystem() {}, isRecording: () => rec, log() {} });
    await pcm.start({ acquireMic: async () => w.mkStream(['audio']), platform: 'darwin' });
    expect(await pcm.restartSystem('digital-silence')).toBe(true);
    expect(w.displayCalls()).toBe(2);
    rec = false;
    expect(await pcm.restartSystem('late')).toBe(false);
    pcm.stop();
    expect(w.displayCalls()).toBe(2);
  });

  it('main watches for digital silence while the mic is live, and backs off', () => {
    const m = read('ipc/meeting.js');
    expect(m).toMatch(/const DEAD_SYSTEM_MS = 30000;/);
    expect(m).toMatch(/const DEAD_SYSTEM_BACKOFF_MS = \[30000, 120000, 300000\];/);
    expect(m).toMatch(/_watchDeadSystemAudio\('system', chunk\);/);
    expect(m).toMatch(/_watchDeadSystemAudio\('mic', chunk\);/);
    expect(m).toMatch(/wc\.send\('meeting:restart-system-audio'/);
    for (const [f, api] of [['src/strip/app-context.js', 'stripAPI'], ['src/overlay/meetings.js', 'electronAPI']]) {
      expect(read(f), f).toMatch(new RegExp(`window\\.${api}\\.onMeetingRestartSystemAudio\\?\\.\\(`));
      expect(read(f), f).toMatch(/_pcm\.restartSystem\(why \|\| 'main'\)/);
    }
  });
});

describe('when QuickMind cannot see the call, the meeting page says why while it records', () => {
  it('the driver says what it can see, the poller passes it on, main sends the page its line', () => {
    expect(read('lib/speakerDrivers/nativeMac.js')).toContain("setStatus({ state: 'blocked', why: 'accessibility' });");
    expect(read('lib/speakerDrivers/index.js')).toMatch(/status\(\) \{\s*if \(typeof raw\.status !== 'function'\) return null;/);
    expect(read('lib/speakerPoller.js')).toMatch(/const next = eyesFrom\(\{ app, status: st, sample, selfNames/);
    const m = read('ipc/meeting.js');
    expect(m).toMatch(/onEyes: _sendEyes/);
    expect(m).toMatch(/state\.sendToWindow\(state\.mainWindow, 'meeting:eyes', _eyes\);/);
    // The AppleScript-era notices (JavaScript switch, Automation) are gone with the page script.
    expect(m).not.toMatch(/key: 'meeting-names-blocked'/);
    expect(m).not.toMatch(/Allow JavaScript from Apple Events/);
    expect(read('src/overlay/meetings.js')).toMatch(/window\.electronAPI\.onMeetingEyes\?\.\(/);
  });
});
