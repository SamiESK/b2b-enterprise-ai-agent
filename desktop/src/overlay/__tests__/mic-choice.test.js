import { describe, it, expect, afterEach, vi } from 'vitest';
import { acquireMic } from '../../shared/mic.js';

// ── Settings → Microphone, for every mic but the pill's hotkey take ──────────
//
// "Built-in mic (recommended)" is the default, as Wispr Flow's is: on the
// user's Mac the AirPods mic opened 294–1,573 ms after the key and held the
// AirPods in call quality for ~3 s after each take; the built-in mic opened in
// 292–368 ms and the music was never touched. "Auto-detect" ('auto') follows
// the computer's setting. A meeting follows it too unless a mic is picked:
// the call app already holds the headset's mic. lib/readyMic.js keeps the same
// rule for the pill (ready-mic.test.js).

const dev = (deviceId, label) => ({ kind: 'audioinput', deviceId, label, groupId: deviceId });
const AIRPODS_DEFAULT = [
  dev('default', 'Default - AirPods Pro (Bluetooth)'),
  dev('a1', 'AirPods Pro (Bluetooth)'),
  dev('b1', 'MacBook Pro Microphone (Built-in)'),
  dev('u1', 'Shure MV7 (14ed:1012)'),
];

function setup({ saved = '', devices = AIRPODS_DEFAULT, failIds = [] } = {}) {
  const asked = [];
  vi.stubGlobal('localStorage', { getItem: (k) => (k === 'qm_mic_device' ? saved : null) });
  vi.stubGlobal('navigator', {
    mediaDevices: {
      enumerateDevices: async () => devices,
      getUserMedia: async (c) => {
        const id = c.audio.deviceId && c.audio.deviceId.exact;
        asked.push(id || 'default');
        if (id && failIds.includes(id)) throw Object.assign(new Error('busy'), { name: 'NotReadableError' });
        const d = devices.find((x) => x.deviceId === (id || 'default'));
        return { getAudioTracks: () => [{ label: d ? d.label : 'Unknown' }] };
      },
    },
  });
  return asked;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('which mic the strip, the chat and meetings open', () => {
  it('by default the built-in mic, AirPods or not', async () => {
    const asked = setup();
    await acquireMic({ echoCancellation: true });
    expect(asked).toEqual(['b1']);
  });

  it('a meeting follows the computer\'s setting', async () => {
    const asked = setup();
    await acquireMic({}, { meeting: true });
    expect(asked).toEqual(['default']);
  });

  it('Auto-detect follows the computer\'s setting, for dictation too', async () => {
    const asked = setup({ saved: 'auto' });
    await acquireMic({});
    expect(asked).toEqual(['default']);
  });

  it('a picked mic, for dictation and meetings; the built-in when it will not open', async () => {
    expect(await (async () => { const a = setup({ saved: 'u1' }); await acquireMic({}); return a; })()).toEqual(['u1']);
    expect(await (async () => { const a = setup({ saved: 'u1' }); await acquireMic({}, { meeting: true }); return a; })()).toEqual(['u1']);
    expect(await (async () => { const a = setup({ saved: 'u1', failIds: ['u1'] }); await acquireMic({}); return a; })()).toEqual(['u1', 'b1']);
  });

  it('a pick unplugged since: the built-in for dictation, the computer\'s for a meeting', async () => {
    expect(await (async () => { const a = setup({ saved: 'gone' }); await acquireMic({}); return a; })()).toEqual(['b1']);
    expect(await (async () => { const a = setup({ saved: 'gone' }); await acquireMic({}, { meeting: true }); return a; })()).toEqual(['default']);
  });

  it('no mic of its own (a desktop Mac, a closed lid): the computer\'s default', async () => {
    const asked = setup({ devices: AIRPODS_DEFAULT.filter((d) => d.deviceId !== 'b1') });
    await acquireMic({});
    expect(asked).toEqual(['default']);
  });
});
