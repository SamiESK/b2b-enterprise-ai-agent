import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * FIELD REPORT (2026-09-28): a 13-minute call on the Mac's speakers saved with
 * only the other person in it, split into "Speaker 1" and "Speaker 2", and no
 * voice profile learned. The bundle said:
 *
 *   clocks at stop — wall 784.2s, mic reached 0.0s, far end reached 775.8s
 *   self-calibration failed (External buffers are not allowed)   ×4
 *
 * Two bugs. The mic sent silence for the whole call and nothing said so; and
 * the diarizer's embedding call threw under Electron on EVERY meeting, so the
 * speaker count fell back to a fixed threshold that over-splits one voice.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (p) => readFileSync(path.join(DESKTOP, p), 'utf8');
const { MicSilence, FAR_SPEECH_NEEDED_SEC } = require_(path.join(DESKTOP, 'lib/micSilence.js'));

// Envelope values are 0.5·ln(mean square + 1e-8) per 20 ms frame.
const at = (dbfs) => Math.log(10 ** (dbfs / 20));
const frames = (sec, dbfs) => Array.from({ length: Math.round(sec / 0.02) }, () => at(dbfs));

describe('micSilence: a mic that sends nothing is caught while the call is on', () => {
  it('flags a silent mic once the far end has talked for a while', () => {
    const m = new MicSilence();
    m.feed('mic', frames(60, -90));
    m.feed('far', frames(FAR_SPEECH_NEEDED_SEC - 1, -30));
    expect(m.check()).toBe(null);            // not enough far-end speech yet
    m.feed('far', frames(2, -30));
    expect(m.check()).toBe('no-mic-audio');
    expect(m.check()).toBe(null);            // once only
    expect(m.summary()).toMatchObject({ verdict: 'no-mic-audio', micPeakDb: -90 });
  });

  it('flags a mic that never delivered any audio', () => {
    const m = new MicSilence();
    m.feed('far', frames(40, -30));
    expect(m.check()).toBe('no-mic-audio');
    expect(m.summary().micSec).toBe(0);
  });

  it('leaves a working mic alone: room noise, or the speakers bleeding in', () => {
    const quiet = new MicSilence();
    quiet.feed('mic', frames(60, -62));      // a quiet room's noise floor
    quiet.feed('far', frames(60, -30));
    expect(quiet.check()).toBe(null);

    const talking = new MicSilence();
    talking.feed('mic', frames(60, -35));
    talking.feed('far', frames(60, -30));
    expect(talking.check()).toBe(null);
  });

  it('does not judge a mic when the far end has been quiet', () => {
    const m = new MicSilence();
    m.feed('mic', frames(120, -90));
    m.feed('far', frames(120, -70));         // line noise, not speech
    expect(m.check()).toBe(null);
  });
});

describe('the recorder and the windows act on it', () => {
  const REC = read('lib/localMeetingStream.js');
  const IPC = read('ipc/meeting.js');

  it('feeds the envelopes it already gets for the echo gate', () => {
    expect(REC).toMatch(/this\._micSilence\.feed\(msg\.channel === 'mic' \? 'mic' : 'far', msg\.e\)/);
    expect(REC).toMatch(/if \(this\._micSilence\.check\(\)\) this\._reportNoMicAudio\(\)/);
    expect(REC).toMatch(/this\._onDegraded\('no-mic-audio'\)/);
  });

  it('puts the mic level in the stop receipt and the diagnostics bundle', () => {
    expect(REC).toMatch(/mic audio \$\{mic\.micSec\}s peaking at \$\{mic\.micPeakDb\} dBFS/);
    expect(REC).toMatch(/mic: this\._micSilence \? this\._micSilence\.summary\(\) : null/);
  });

  it('main tells every window once per meeting, and only the recording window asks', () => {
    expect(IPC).toMatch(/if \(reason === 'no-mic-audio'\) return _tellNoMic\(\)/);
    expect(IPC).toMatch(/_noMicTold = false;/);
    for (const f of ['src/overlay/meetings.js', 'src/strip/app-context.js']) {
      const src = read(f);
      expect(src, f).toMatch(/data\.reason === 'no-mic-audio'/);
      expect(src, f).toMatch(/QuickMind can’t hear your microphone/);
    }
  });
});

describe('diarization self-calibration works under Electron', () => {
  it('asks sherpa for a normal buffer, not an external one Electron refuses', () => {
    const src = read('native/whisper-transcriber/diarize-audio.js');
    const calls = src.match(/\.compute\([^)]*\)/g) || [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatch(/,\s*false\)$/);
  });
});
