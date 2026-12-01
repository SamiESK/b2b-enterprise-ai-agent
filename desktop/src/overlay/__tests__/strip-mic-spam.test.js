import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ── THE STRIP'S MIC BUTTON, MASHED ───────────────────────────────────────────
//
// The same bug as the hotkeys (hotkey-spam.test.js), in the strip's own mic
// (src/strip/mic.js). Found with a Playwright loop on the real strip bundle (a
// mic that takes a moment to open, a transcription that takes a moment):
// clicks 120 ms apart went red in every run, 0 of 36 after. Four ways:
//
//   · a click while the mic was still opening started a SECOND recording —
//     two at once, and the first was never stopped: the mic stayed on;
//   · the 300 ms stop timer stopped whichever recorder `cmdRec` named when it
//     fired, which after a mashed button was the next recording;
//   · a click while the last recording was being transcribed started a new
//     one, and the old transcription then took its capsule down mid-recording;
//   · a quick cancel inside the 250 ms pre-roll left the speech detector's
//     audio context running for good.
//
// This drives the REAL module: its imports are stubbed, the recorder and the
// clock are fakes, and every click goes through the button.

const MIC_MS = 150;          // how long the fake mic takes to open

class FakeRecorder {
  constructor(stream) {
    this.stream = stream;
    this.state = 'inactive';
    this.stops = 0;
    FakeRecorder.all.push(this);
  }
  start() { this.state = 'recording'; }
  stop() {
    this.stops++;
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    setTimeout(() => { this.ondataavailable?.({ data: { size: 10 } }); this.onstop?.(); }, 0);
  }
  static isTypeSupported() { return true; }
}

class FakeAudioContext {
  constructor() { this.closed = false; this.sampleRate = 48000; FakeAudioContext.all.push(this); }
  createMediaStreamSource() { return { connect() {} }; }
  createAnalyser() {
    // Loud in the speech band (300–3000 Hz): the VAD counts it as speech.
    return { fftSize: 2048, frequencyBinCount: 1024, getByteFrequencyData: (a) => { for (let i = 0; i < a.length; i++) a[i] = i >= 13 && i <= 128 ? 200 : 0; } };
  }
  close() { this.closed = true; return Promise.resolve(); }
}

// jsdom's Blob has no arrayBuffer(); the module reads the recording through it.
class FakeBlob {
  constructor(parts) { this.parts = parts; }
  arrayBuffer() { return Promise.resolve(new ArrayBuffer(8)); }
}
const RealBlob = globalThis.Blob;

let streams, transcribe, runCommand;

function stream() {
  const track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({}) };
  const s = { track, getTracks: () => [track], getAudioTracks: () => [track] };
  streams.push(s);
  return s;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  FakeRecorder.all = [];
  FakeAudioContext.all = [];
  streams = [];
  transcribe = null;
  runCommand = vi.fn();
  globalThis.MediaRecorder = FakeRecorder;
  globalThis.Blob = FakeBlob;
  window.AudioContext = FakeAudioContext;
  window.QMSound = { play: vi.fn() };
  document.body.innerHTML = `
    <div class="command-row"><button id="micBtn"></button><div id="cmdInput"></div><button id="sendBtn"></button></div>
    <div class="listening-pill" id="listeningPill" style="display:none;">
      <span class="listen-label"></span><span id="listenTime"></span>
      <span class="listen-bars"><span></span><span></span></span>
      <button id="listenCancelBtn"></button><button id="listenStopBtn"></button>
    </div>`;
  window.stripAPI = new Proxy({}, {
    get(_t, name) {
      if (name === 'transcribeAudio') return () => new Promise((resolve) => { transcribe = resolve; });
      return () => undefined;
    },
  });
  vi.doMock('../../strip/state.js', () => ({ CFG: {}, cleanDisfluencies: (s) => s, applyVoiceEdits: (s) => s, capitalizeFirst: (s) => s }));
  vi.doMock('../../strip/elements.js', () => ({
    micBtn: document.getElementById('micBtn'),
    cmdInput: document.getElementById('cmdInput'),
    sendBtn: document.getElementById('sendBtn'),
  }));
  vi.doMock('../../strip/fade.js', () => ({ clearFadeTimer: () => {} }));
  vi.doMock('../../strip/run-command.js', () => ({ runCommand }));
  vi.doMock('../../shared/mic.js', () => ({
    acquireMic: () => new Promise((resolve) => setTimeout(() => resolve(stream()), MIC_MS)),
  }));
  await import('../../strip/mic.js');
});

afterEach(() => {
  vi.useRealTimers();
  delete globalThis.MediaRecorder;
  globalThis.Blob = RealBlob;
  delete window.AudioContext;
  delete window.QMSound;
  delete window.stripAPI;
});

const click = () => document.getElementById('micBtn').click();
const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
const capsule = () => document.getElementById('listeningPill');
const live = () => FakeRecorder.all.filter((r) => r.state === 'recording');

describe('the strip mic button, pressed faster than the mic can open', () => {
  it('a second click while the mic opens is a stop: one recording at most, and the mic is let go', async () => {
    click();
    await wait(60);              // the mic is still opening
    click();
    await wait(MIC_MS + 50);
    expect(FakeRecorder.all, 'no recording was left to run').toHaveLength(0);
    expect(streams).toHaveLength(1);
    expect(streams[0].track.stopped, 'the mic is not left on').toBe(true);
    expect(capsule().style.display).toBe('none');
  });

  it('mashed, it never has two recordings live, and an even number of clicks ends with the mic off', async () => {
    let most = 0;
    for (let i = 0; i < 10; i++) {
      click();
      for (let t = 0; t < 120; t += 20) { await wait(20); most = Math.max(most, live().length); }
    }
    await wait(2000);
    expect(most).toBeLessThanOrEqual(1);
    expect(live()).toHaveLength(0);
    expect(streams.every((s) => s.track.stopped), 'every mic opened was let go').toBe(true);
  });
});

describe('a stop stops its own recording, once', () => {
  it('a second stop click while the first flushes does nothing more', async () => {
    click();
    await wait(MIC_MS + 300);    // live, past the pre-roll
    click();                     // stop: flushing for 300 ms
    await wait(100);
    click();                     // again, mid-flush
    await wait(400);
    const stopSounds = window.QMSound.play.mock.calls.filter(([, dir]) => dir === 'done');
    expect(stopSounds, 'one stop sound, not one per click').toHaveLength(1);
    expect(FakeRecorder.all[0].stops, 'one stop').toBe(1);
  });

  it('a stale stop never cuts the next recording short', async () => {
    click();
    await wait(MIC_MS + 100);    // live, nothing said yet
    click();                     // stop: the cut lands 300 ms from here
    await wait(290);
    click();                     // a second stop, just before the cut: used to arm a second timer
    await wait(20);              // the cut has landed; nothing was said, so no transcription
    click();                     // a new recording…
    await wait(MIC_MS + 10);
    expect(live(), 'the new recording is live').toHaveLength(1);
    await wait(400);             // …past where the second timer used to fire
    expect(live(), 'and still live').toHaveLength(1);
    expect(FakeRecorder.all[1].stops, 'nothing stopped it').toBe(0);
  });
});

describe('the speech detector belongs to the recording it was set up for', () => {
  it('cancelled inside the pre-roll, no audio context is left running', async () => {
    click();
    await wait(MIC_MS + 50);     // live, still in the 250 ms pre-roll
    document.getElementById('listenStopBtn').click();   // the grey ×: cancel
    await wait(1000);
    expect(FakeAudioContext.all.filter((c) => !c.closed), 'no detector outlives its recording').toHaveLength(0);
  });
});

describe('a click while the last recording is being read waits for it', () => {
  it('starts nothing until the text has landed, and then works again', async () => {
    click();
    await wait(MIC_MS + 900);    // pre-roll, then the detector hears speech
    click();                     // stop
    await wait(350);             // cut, and the transcription is on its way
    expect(typeof transcribe).toBe('function');
    expect(capsule().classList.contains('processing')).toBe(true);

    click();                     // impatient
    await wait(MIC_MS + 50);
    expect(FakeRecorder.all, 'no second recording while the first is read').toHaveLength(1);

    transcribe({ transcript: 'hello there' });
    await wait(10);
    expect(document.getElementById('cmdInput').textContent).toBe('hello there');
    expect(capsule().style.display).toBe('none');

    click();                     // and the button works again
    await wait(MIC_MS + 10);
    expect(live()).toHaveLength(1);
    expect(capsule().style.display).toBe('flex');
  });
});
