import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── THE MIC IS OPEN BEFORE THE KEY GOES DOWN ────────────────────────────────
//
// "it won't catch the first 1-3 words i said". Measured on the real pill page
// (a fake mic whose tone says when each moment was spoken, the bytes sent
// towards Deepgram decoded and read back): with the mic closed at the press,
// the device's open time was lost: 158–166 ms on a mic that opens in 150 ms,
// talking at the press, and 891–933 ms on one that opens in 1.2 s, talking
// 0.3 s after. The noise gate cost a soft first word 238–262 ms. With the mic
// already open: nothing. lib/readyMic.js keeps it open, reaches back to the key
// through a delay line, and leaves Bluetooth headsets alone.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const RM = req(path.join(DESKTOP, 'lib', 'readyMic.js'));
const { createReadyMic, readyPolicy, preRollMs, targetMic, sameDevice, isBluetoothMic, PRE_ROLL_MAX_MS, PRE_ROLL_SAFETY_MS, SETTLE_MS, IDLE_RELEASE_MS } = RM;

describe('which mics are Bluetooth headsets (by the label alone)', () => {
  it('macOS names the transport; Windows names the call profile', () => {
    for (const l of [
      'AirPods Pro (Bluetooth)',
      'Default - AirPods Pro (Bluetooth)',
      'Headset (WH-1000XM4 Hands-Free AG Audio)',
      'Microphone (AirPods Pro Hands-Free)',
      'Headset (Galaxy Buds2 Pro LE Audio)',
      'Headset Microphone (Bose QC35 II Bluetooth)',
    ]) expect(isBluetoothMic(l), l).toBe(true);
  });

  it('Windows 11 often names only the product: the wireless-only lines count', () => {
    for (const l of [
      'Headset (WH-1000XM4)',
      'Microphone (AirPods Pro)',
      'Headset (Galaxy Buds2 Pro)',
      'Headset (Jabra Elite 85t)',
      'Headset Microphone (Bose QuietComfort Ultra)',
      'Microphone (Surface Headphones)',
    ]) expect(isBluetoothMic(l), l).toBe(true);
  });

  it('built-in, USB and wired mics are not', () => {
    for (const l of [
      'MacBook Pro Microphone (Built-in)',
      'Default - MacBook Pro Microphone (Built-in)',
      'Blue Yeti',
      'Shure MV7 (14ed:1012)',
      'Microphone (Realtek(R) Audio)',
      'Headset Microphone (Jabra Evolve 40)',
      '',
    ]) expect(isBluetoothMic(l), l).toBe(false);
  });
});

describe('keep it open between takes?', () => {
  const ok = { enabled: true, access: 'granted', onboarded: true, label: 'MacBook Pro Microphone (Built-in)' };
  it('ready when allowed, known, and not a headset', () => {
    expect(readyPolicy(ok)).toEqual({ keep: true, why: 'ready' });
  });
  it('not when switched off, before setup, without access, unknown, or Bluetooth', () => {
    expect(readyPolicy({ ...ok, enabled: false }).keep).toBe(false);
    expect(readyPolicy({ ...ok, onboarded: false }).keep).toBe(false);
    expect(readyPolicy({ ...ok, access: 'not-determined' }).keep).toBe(false);
    expect(readyPolicy({ ...ok, access: undefined }).keep).toBe(false);
    expect(readyPolicy({ ...ok, label: '' }).keep).toBe(false);
    const bt = readyPolicy({ ...ok, label: 'AirPods Pro (Bluetooth)' });
    expect(bt.keep).toBe(false);
    expect(bt.why).toMatch(/call quality/);
  });
  it('off unless turned on: the mic opens on the press, as Wispr Flow\'s does', () => {
    // "Wispr flow doesnt have this… it is not always on. only when i enable it."
    expect(readyPolicy({ ...ok, enabled: undefined }).keep).toBe(false);
    expect(readyPolicy({ ...ok, enabled: undefined }).why).toBe('off in Settings');
  });
});

describe('the take reaches back to its key', () => {
  const T = 1_000_000;
  it('as far as the press was late, and a hair more', () => {
    expect(preRollMs({ keyAt: T - 20, now: T, openedAt: T - 60_000 })).toBe(20 + PRE_ROLL_SAFETY_MS);
    // a push-to-talk key fires 150 ms after it goes down; main stamps the down
    expect(preRollMs({ keyAt: T - 180, now: T, openedAt: T - 60_000 })).toBe(180 + PRE_ROLL_SAFETY_MS);
  });
  it('never before the mic opened (that part of the line is silence)', () => {
    expect(preRollMs({ keyAt: T - 400, now: T, openedAt: T - 15 })).toBe(15);
  });
  it('never past the line', () => {
    expect(preRollMs({ keyAt: T - 5000, now: T, openedAt: T - 60_000 })).toBe(PRE_ROLL_MAX_MS);
  });
  it('a press without a key time (the pill\'s own button) reaches back only the hair', () => {
    expect(preRollMs({ keyAt: 0, now: T, openedAt: T - 60_000 })).toBe(PRE_ROLL_SAFETY_MS);
    expect(preRollMs({ keyAt: T + 50, now: T, openedAt: T - 60_000 })).toBe(0);
  });
});

describe('which mic a take uses', () => {
  const dev = (deviceId, label, groupId) => ({ kind: 'audioinput', deviceId, label, groupId });
  const list = [
    dev('default', 'Default - MacBook Pro Microphone (Built-in)', 'g-b'),
    dev('b1', 'MacBook Pro Microphone (Built-in)', 'g-b'),
    dev('u1', 'Shure MV7 (14ed:1012)', 'g-u'),
    { kind: 'audiooutput', deviceId: 'o1', label: 'Speakers', groupId: 'g-o' },
  ];
  it('the one picked in Settings while it is plugged in', () => {
    expect(targetMic(list, 'u1')).toEqual({ id: 'u1', label: 'Shure MV7 (14ed:1012)', groupId: 'g-u' });
  });
  // As Wispr Flow does it: "Built-in mic (recommended)" unless something
  // else is picked, whatever the system default is; "Auto-detect" follows it.
  it('by default the built-in mic (recommended), and where an unplugged pick falls', () => {
    expect(targetMic(list, '')).toEqual({ id: 'b1', label: 'MacBook Pro Microphone (Built-in)', groupId: 'g-b', builtIn: true });
    expect(targetMic(list, 'gone')).toMatchObject({ id: 'b1', builtIn: true });
    // a USB mic as the system default: still the built-in, naming the one passed over
    const usb = [dev('default', 'Default - Shure MV7 (14ed:1012)', 'g-u'), dev('b1', 'MacBook Pro Microphone (Built-in)', 'g-b'), dev('u1', 'Shure MV7 (14ed:1012)', 'g-u')];
    expect(targetMic(usb, '')).toMatchObject({ id: 'b1', builtIn: true, instead: 'Shure MV7 (14ed:1012)' });
  });
  it('Auto-detect: whatever the computer is set to', () => {
    expect(targetMic(list, 'auto')).toEqual({ id: null, label: 'Default - MacBook Pro Microphone (Built-in)', groupId: 'g-b' });
    expect(targetMic(AIRPODS, 'auto')).toEqual({ id: null, label: 'Default - AirPods Pro (Bluetooth)', groupId: 'g-a' });
  });
  // "Default - AirPods (Bluetooth)" opened 294–567 ms after the key on the
  // user's Mac, answered silent for a while after, and the AirPods came back
  // to music quality 2.9 s after each take: "a second and a half" before it
  // heard anything, and only with music playing did they notice.
  const AIRPODS = [
    dev('default', 'Default - AirPods Pro (Bluetooth)', 'g-a'),
    dev('a1', 'AirPods Pro (Bluetooth)', 'g-a'),
    dev('b1', 'MacBook Pro Microphone (Built-in)', 'g-b'),
  ];
  it('a Bluetooth headset as the default: the computer\'s own mic, naming the headset passed over', () => {
    expect(targetMic(AIRPODS, '')).toEqual({ id: 'b1', label: 'MacBook Pro Microphone (Built-in)', groupId: 'g-b', builtIn: true, instead: 'AirPods Pro (Bluetooth)' });
    // Windows: the call profile in the name, a laptop's array beside it
    const win = [
      dev('default', 'Default - Headset (WH-1000XM4 Hands-Free AG Audio)', 'g-h'),
      dev('communications', 'Communications - Headset (WH-1000XM4 Hands-Free AG Audio)', 'g-h'),
      dev('h1', 'Headset (WH-1000XM4 Hands-Free AG Audio)', 'g-h'),
      dev('m1', 'Microphone Array (Realtek(R) Audio)', 'g-m'),
    ];
    expect(targetMic(win, '')).toMatchObject({ id: 'm1', instead: 'Headset (WH-1000XM4 Hands-Free AG Audio)' });
  });
  it('a headset picked in Settings is used; with no mic of its own, the headset after all', () => {
    expect(targetMic(AIRPODS, 'a1')).toEqual({ id: 'a1', label: 'AirPods Pro (Bluetooth)', groupId: 'g-a' });
    // a desktop Mac, or a MacBook with its lid closed
    expect(targetMic(AIRPODS.filter((d) => d.deviceId !== 'b1'), '')).toEqual({ id: null, label: 'Default - AirPods Pro (Bluetooth)', groupId: 'g-a' });
  });
  it('never a virtual device in the headset\'s place: it would record silence', () => {
    const virt = [
      dev('default', 'Default - AirPods Pro (Bluetooth)', 'g-a'),
      dev('v1', 'Microsoft Teams Audio (Virtual)', 'g-v'),
      dev('v2', 'BlackHole 2ch (Virtual)', 'g-w'),
      dev('v3', 'ZoomAudioDevice (Virtual)', 'g-z'),
    ];
    expect(targetMic(virt, '')).toMatchObject({ id: null });
  });
  it('the same device by group, else by the bare label', () => {
    expect(sameDevice({ label: 'x', groupId: 'g-b' }, { label: 'y', groupId: 'g-b' })).toBe(true);
    expect(sameDevice({ label: 'MacBook Pro Microphone (Built-in)' }, { label: 'Default - MacBook Pro Microphone (Built-in)' })).toBe(true);
    expect(sameDevice({ label: 'a', groupId: 'g-b' }, { label: 'a', groupId: 'g-a' })).toBe(false);
  });
});

// ── the manager, on fakes ───────────────────────────────────────────────────

function world({ devices, access = 'granted', enabled = true, onboarded = true, saved = '', failIds = [], webAudio = true } = {}) {
  const W = {
    devices,
    inputs: { enabled, access, onboarded },
    saved,
    opens: [],          // constraints asked of getUserMedia
    streams: [],
    contexts: [],
    timers: [],
    slept: [],
    listed: 0,
    t: 1_000_000,
    logs: [],
  };
  W.getUserMedia = async (c) => {
    W.opens.push(c);
    const id = c.audio.deviceId && c.audio.deviceId.exact;
    if (id && failIds.includes(id)) { const e = new Error('busy'); e.name = 'NotReadableError'; throw e; }
    const d = id ? W.devices.find((x) => x.deviceId === id) : W.devices.find((x) => x.deviceId === 'default');
    const track = {
      readyState: 'live',
      label: d ? d.label.replace(/^Default - /, '') : 'Unknown',
      getSettings: () => ({ groupId: d ? d.groupId : '' }),
      _ended: [],
      addEventListener(type, fn) { if (type === 'ended') this._ended.push(fn); },
      stop() { this.readyState = 'ended'; },
    };
    const s = { getTracks: () => [track], getAudioTracks: () => [track], _track: track };
    W.streams.push(s);
    return s;
  };
  W.makeContext = () => {
    if (!webAudio) return null;
    const delayTimes = [];
    const ctx = {
      state: 'running', currentTime: 2.5, closed: false, delayTimes,
      createMediaStreamSource: () => ({ connect() {} }),
      createDelay: (max) => {
        ctx.maxDelay = max;
        return { delayTime: { value: 0, setValueAtTime(v) { this.value = v; delayTimes.push(v); } }, connect() {} };
      },
      createMediaStreamDestination: () => ({ stream: { id: 'through-the-delay-line' } }),
      close() { ctx.closed = true; },
      resume: async () => { ctx.state = 'running'; },
    };
    W.contexts.push(ctx);
    return ctx;
  };
  W.mic = createReadyMic({
    getUserMedia: W.getUserMedia,
    enumerateDevices: async () => { W.listed++; return W.devices; },
    makeContext: W.makeContext,
    constraints: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    savedId: () => W.saved,
    policyInputs: async () => W.inputs,
    now: () => W.t,
    setTimer: (fn, ms) => { const h = { fn, at: W.t + ms }; W.timers.push(h); return h; },
    clearTimer: (h) => { W.timers = W.timers.filter((x) => x !== h); },
    sleep: async (ms) => { W.slept.push(ms); W.t += ms; },
    log: (l) => W.logs.push(l),
  });
  W.advance = async (ms) => {
    W.t += ms;
    const due = W.timers.filter((h) => h.at <= W.t);
    W.timers = W.timers.filter((h) => h.at > W.t);
    for (const h of due) await h.fn();
    await Promise.resolve();
  };
  return W;
}

const dev = (deviceId, label, groupId) => ({ kind: 'audioinput', deviceId, label, groupId });
const BUILTIN = [dev('default', 'Default - MacBook Pro Microphone (Built-in)', 'g-b'), dev('b1', 'MacBook Pro Microphone (Built-in)', 'g-b')];
const AIRPODS_DEFAULT = [dev('default', 'Default - AirPods Pro (Bluetooth)', 'g-a'), dev('a1', 'AirPods Pro (Bluetooth)', 'g-a'), dev('b1', 'MacBook Pro Microphone (Built-in)', 'g-b')];
const AIRPODS_ONLY = AIRPODS_DEFAULT.filter((d) => d.deviceId !== 'b1');   // a desktop Mac, or the lid closed

describe('the pill\'s microphone', () => {
  let W;
  beforeEach(() => { W = world({ devices: BUILTIN }); });

  it('opens before any key, and a press finds it live', async () => {
    await W.mic.refresh('startup');
    expect(W.opens).toHaveLength(1);
    // the built-in mic, by id (recommended), with the take's constraints
    expect(W.opens[0].audio).toEqual({ echoCancellation: true, noiseSuppression: true, autoGainControl: true, deviceId: { exact: 'b1' } });
    expect(W.mic.isLive()).toBe(true);
    W.t += 30_000;
    const m = await W.mic.acquire();
    expect(m.cold).toBe(false);
    expect(m.recordStream).toEqual({ id: 'through-the-delay-line' });
    expect(W.opens).toHaveLength(1);
  });

  it('the recorder hears the mic through a delay line set to the key', async () => {
    await W.mic.refresh('startup');
    W.t += 30_000;
    await W.mic.acquire();
    const pre = await W.mic.beginTake({ keyAt: W.t - 180 });
    // reaching to the key as it will be when the recorder starts: after the line settles
    expect(pre).toBe(180 + SETTLE_MS + PRE_ROLL_SAFETY_MS);
    expect(W.slept).toEqual([SETTLE_MS]);
    const ctx = W.contexts[0];
    expect(ctx.delayTimes).toEqual([pre / 1000]);
    expect(ctx.maxDelay).toBeGreaterThanOrEqual(PRE_ROLL_MAX_MS / 1000);
    await W.mic.endTake();
    expect(ctx.delayTimes.at(-1)).toBe(0);   // back to live between takes
  });

  it('stays open after a take when it is to be ready', async () => {
    await W.mic.refresh('startup');
    await W.mic.acquire();
    await W.mic.beginTake({ keyAt: W.t });
    await W.mic.endTake();
    await W.advance(IDLE_RELEASE_MS + 10_000);
    expect(W.mic.isLive()).toBe(true);
    expect(W.contexts[0].closed).toBe(false);
  });

  it('never opens a Bluetooth headset to keep it ready; a press opens it, and it closes after', async () => {
    W = world({ devices: AIRPODS_ONLY });
    await W.mic.refresh('startup');
    expect(W.opens).toHaveLength(0);
    const m = await W.mic.acquire();
    expect(m.cold).toBe(true);
    expect(m.label).toMatch(/AirPods/);
    // only the settle: nothing from before it opened to reach back to
    expect(await W.mic.beginTake({ keyAt: W.t - 20 })).toBe(SETTLE_MS);
    await W.mic.endTake();
    expect(W.mic.isLive()).toBe(true);                       // a moment's grace for the next take
    await W.advance(IDLE_RELEASE_MS);
    expect(W.mic.isLive()).toBe(false);
    expect(W.logs.join('\n')).toMatch(/released after idle \(a Bluetooth headset/);
  });

  it('AirPods as the default: a press opens the Mac\'s own mic, chosen by the last look, and never the headset', async () => {
    W = world({ devices: AIRPODS_DEFAULT, enabled: false });
    await W.mic.refresh('launch');
    expect(W.opens).toHaveLength(0);                     // a look lists, it opens nothing
    const listed = W.listed;
    const m = await W.mic.acquire();
    expect(W.listed).toBe(listed);                       // the press itself lists nothing (it waits on main)
    expect(W.opens.map((c) => c.audio.deviceId)).toEqual([{ exact: 'b1' }]);
    expect(m.label).toBe('MacBook Pro Microphone (Built-in)');
    expect(W.logs.join('\n')).toContain('[mic] open: "MacBook Pro Microphone (Built-in)" (built-in, recommended; "AirPods Pro (Bluetooth)" stays in music quality)');
  });
  it('Auto-detect: a press opens what the computer is set to, AirPods too', async () => {
    W = world({ devices: AIRPODS_DEFAULT, enabled: false, saved: 'auto' });
    await W.mic.refresh('launch');
    const m = await W.mic.acquire();
    expect(W.opens.map((c) => c.audio.deviceId || 'default')).toEqual(['default']);
    expect(m.label).toMatch(/AirPods/);
  });
  it('a pick unplugged since: the built-in mic, then the default', async () => {
    W = world({ devices: BUILTIN, enabled: false, saved: 'gone', failIds: ['gone'] });
    await W.mic.refresh('launch');
    await W.mic.acquire();
    expect(W.opens.map((c) => c.audio.deviceId || 'default')).toEqual([{ exact: 'gone' }, { exact: 'b1' }]);
  });
  it('the Mac\'s own mic failing (a closed lid since the look): the default after all; before any look, the default', async () => {
    W = world({ devices: AIRPODS_DEFAULT, enabled: false, failIds: ['b1'] });
    await W.mic.refresh('launch');
    await W.mic.acquire();
    expect(W.opens.map((c) => c.audio.deviceId || 'default')).toEqual([{ exact: 'b1' }, 'default']);
    const W2 = world({ devices: AIRPODS_DEFAULT, enabled: false });
    await W2.mic.acquire();                              // a press inside the first 1.5 s
    expect(W2.opens.map((c) => c.audio.deviceId || 'default')).toEqual(['default']);
  });
  it('the AirPods picked in Settings: the AirPods', async () => {
    W = world({ devices: AIRPODS_DEFAULT, enabled: false, saved: 'a1' });
    await W.mic.refresh('launch');
    await W.mic.acquire();
    expect(W.opens.map((c) => c.audio.deviceId)).toEqual([{ exact: 'a1' }]);
  });

  it('a press asks for the mic at once: no device listing first (it waits on main too)', async () => {
    W = world({ devices: [...BUILTIN, dev('u1', 'Shure MV7 (14ed:1012)', 'g-u')], saved: 'u1', enabled: false });
    const m = await W.mic.acquire();
    expect(W.listed).toBe(0);
    expect(W.opens[0].audio.deviceId).toEqual({ exact: 'u1' });   // the pick, by id
    expect(m.label).toBe('Shure MV7 (14ed:1012)');                 // what it is comes from the open track
  });

  it('uses the mic picked in Settings, and the default when that one fails', async () => {
    W = world({ devices: [...BUILTIN, dev('u1', 'Shure MV7 (14ed:1012)', 'g-u')], saved: 'u1' });
    await W.mic.refresh('startup');
    expect(W.opens[0].audio.deviceId).toEqual({ exact: 'u1' });
    expect(W.mic.status().label).toBe('Shure MV7 (14ed:1012)');

    const W2 = world({ devices: [...BUILTIN, dev('u1', 'Shure MV7 (14ed:1012)', 'g-u')], saved: 'u1', failIds: ['u1'] });
    await W2.mic.acquire();
    expect(W2.opens.map((c) => c.audio.deviceId || 'default')).toEqual([{ exact: 'u1' }, 'default']);
    expect(W2.mic.isLive()).toBe(true);
  });

  it('a press says what went wrong when no mic opens', async () => {
    const W3 = world({ devices: BUILTIN });
    const err = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    const mic = createReadyMic({
      getUserMedia: async () => { throw err; },
      enumerateDevices: async () => BUILTIN,
      makeContext: W3.makeContext,
      constraints: {},
      savedId: () => '',
      policyInputs: async () => ({ enabled: true, access: 'granted', onboarded: true }),
      setTimer: () => 0, clearTimer: () => {},
    });
    await expect(mic.acquire()).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(mic.isLive()).toBe(false);
  });

  it('switched off, without access, or before setup: not opened in the background', async () => {
    for (const inputs of [{ enabled: false }, { access: 'not-determined' }, { onboarded: false }]) {
      const w = world({ devices: BUILTIN, ...inputs });
      await w.mic.refresh('startup');
      expect(w.opens, JSON.stringify(inputs)).toHaveLength(0);
    }
  });

  it('turned off in Settings: an open ready mic closes', async () => {
    await W.mic.refresh('startup');
    expect(W.mic.isLive()).toBe(true);
    W.inputs.enabled = false;
    await W.mic.refresh('setting');
    expect(W.mic.isLive()).toBe(false);
  });

  it('when the system moves to a Bluetooth headset, the ready mic never follows it', async () => {
    // The Mac's own mic is still there: it stays on that one, same device.
    await W.mic.refresh('startup');
    W.devices = AIRPODS_DEFAULT;
    await W.mic.refresh('a device changed');
    expect(W.mic.isLive()).toBe(true);
    expect(W.opens).toHaveLength(1);
    expect(W.mic.status().label).toBe('MacBook Pro Microphone (Built-in)');
    // No mic of its own (a desktop Mac, a closed lid): it lets go.
    W = world({ devices: BUILTIN });
    await W.mic.refresh('startup');
    W.devices = AIRPODS_ONLY;
    await W.mic.refresh('a device changed');
    expect(W.mic.isLive()).toBe(false);
    expect(W.opens).toHaveLength(1);
  });

  it('never closes under a take; it looks again when the take ends', async () => {
    await W.mic.refresh('startup');
    await W.mic.acquire();
    W.inputs.enabled = false;
    await W.mic.refresh('setting');
    expect(W.mic.isLive()).toBe(true);
    W.mic.release('teardown');
    expect(W.mic.isLive()).toBe(true);
    await W.mic.endTake();
    await W.advance(IDLE_RELEASE_MS);
    expect(W.mic.isLive()).toBe(false);
  });

  it('a cancelled take that ends late cannot free the next take\'s mic', async () => {
    W = world({ devices: AIRPODS_DEFAULT });
    const first = await W.mic.acquire();
    const second = await W.mic.acquire();          // the next press, before the first stop landed
    await W.mic.beginTake({ keyAt: W.t });
    await W.mic.endTake(first.take);               // the first take's stop, late
    await W.advance(IDLE_RELEASE_MS + 1000);
    expect(W.mic.isLive()).toBe(true);             // still recording the second
    await W.mic.endTake(second.take);
    await W.advance(IDLE_RELEASE_MS);
    expect(W.mic.isLive()).toBe(false);
  });

  it('music resuming lets go only of a mic that is not kept ready', async () => {
    await W.mic.refresh('startup');
    expect(W.mic.releaseForMusic()).toBe(false);
    expect(W.mic.isLive()).toBe(true);
    const bt = world({ devices: AIRPODS_DEFAULT });
    await bt.mic.acquire();
    await bt.mic.endTake();
    expect(bt.mic.releaseForMusic()).toBe(true);
    expect(bt.mic.isLive()).toBe(false);
  });

  it('a device that goes away (sleep, unplugged) is opened again', async () => {
    await W.mic.refresh('startup');
    const t = W.streams[0]._track;
    t.readyState = 'ended';
    for (const fn of t._ended) fn();
    expect(W.mic.isLive()).toBe(false);
    expect(W.contexts[0].closed).toBe(true);
    await W.advance(1000);
    await W.mic.refresh('settle');
    expect(W.opens).toHaveLength(2);
    expect(W.mic.isLive()).toBe(true);
  });

  it('without Web Audio it records the mic as it is, with no reach back', async () => {
    W = world({ devices: BUILTIN, webAudio: false });
    const m = await W.mic.acquire();
    expect(m.recordStream).toBe(m.stream);
    expect(await W.mic.beginTake({ keyAt: W.t - 200 })).toBe(0);
    expect(W.slept).toEqual([]);   // no line, nothing to wait for
  });
});

// ── the wiring (floating-btn.js is a classic script that needs a whole page
// and a mic, so it is held by source shape here; the behavioural proof is the
// voice loop on the real page, numbers in ADR 0035) ─────────────────────────
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const squash = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

describe('the pill records through the ready mic, from the key', () => {
  const FB = read('floating-btn.js');
  const S = squash(FB);
  const start = S.slice(S.indexOf('asyncfunctionstartRec(){'), S.indexOf('rec.start(100);'));

  it('the page loads the mic before the pill that records through it', () => {
    const H = read('mini-strip.html');
    expect(H.indexOf('<script src="lib/readyMic.js"></script>')).toBeGreaterThan(-1);
    expect(H.indexOf('<script src="lib/readyMic.js"></script>')).toBeLessThan(H.indexOf('<script src="floating-btn.js"></script>'));
  });

  it('no noise gate between the mic and the recorder (it muted soft first words)', () => {
    expect(FB).not.toMatch(/rms > 0\.008/);
    expect(FB).not.toMatch(/_buildAudioChain/);
    expect(FB).not.toMatch(/createBiquadFilter/);
  });

  it('opens the mic picked in Settings', () => {
    expect(S).toContain("savedId:()=>{try{returnlocalStorage.getItem('qm_mic_device')||'';}catch{return'';}},");
    expect(S).toContain('policyInputs:()=>window.floatAPI.micReadyInputs(),');
  });

  it('the take reaches back to the key main stamped, before the recorder starts', () => {
    expect(start.indexOf('const_keyAt=window._hotkeyAt||Date.now();')).toBeGreaterThan(-1);
    expect(start.indexOf('const_keyAt=window._hotkeyAt||Date.now();')).toBeLessThan(start.indexOf('window._hotkeyAt=0;'));
    expect(start).toContain('const_preRoll=await_mic.beginTake({keyAt:_keyAt});');
    expect(start.indexOf('await_mic.beginTake(')).toBeLessThan(start.indexOf('rec=newMediaRecorder(_m.recordStream,'));
    expect(start).toContain('rec._preRollMs=_preRoll;');
    expect(start).toContain('rec._take=_m.take;');
  });

  it('the start sound says "speak" only when something can hear', () => {
    expect(start).toContain('const_live=!!(_mic&&_mic.isLive());');
    expect(start).toContain('if(_live)playStartSound();');
    const after = start.slice(start.indexOf('const_m=awaitmicPromise;'));
    // after the check that the start is still the pill's (below)
    expect(after).toMatch(/if\(!_mine\(\)\)\{[^}]*_giveBackUnstarted\(_takeId\);return;\}try\{window\.floatAPI\.micLive\(true\);\}catch\{\}if\(!_live\)playStartSound\(\);/);
  });

  it('a take taken back while the mic opened records nothing', () => {
    const at = start.indexOf('if(!_mine()){_mic.endTake(_takeId);');
    expect(at).toBeGreaterThan(start.indexOf('await_mic.beginTake('));
    expect(at).toBeLessThan(start.indexOf('rec=newMediaRecorder('));
  });

  it('a start whose take ended while the mic opened (or that a newer start replaced) streams nothing and gives the mic back', () => {
    // scripts/pill-cancel-before-mic-probe.js: a 🌐 tap thrown away before a
    // cold mic opened started a Deepgram stream and kept the mic; a hold
    // right after it ran two recorders and two streams.
    expect(start).toMatch(/^asyncfunctionstartRec\(\)\{if\(cur!==S\.IDLE\)return;const_seq=\+\+_startSeq;const_mine=\(\)=>_seq===_startSeq&&cur===S\.LISTENING;/);
    const opened = start.indexOf('const_m=awaitmicPromise;');
    const check = start.indexOf('if(!_mine()){', opened);
    expect(check).toBeGreaterThan(opened);
    expect(check).toBeLessThan(start.indexOf('window.floatAPI.startStream(mt)'));
    expect(check).toBeLessThan(start.indexOf('window.floatAPI.micLive(true)'));
    expect(S).toMatch(/function_giveBackUnstarted\(takeId\)\{try\{_mic\.endTake\(takeId\);\}catch\{\}try\{if\(!\(_mic\.status&&_mic\.status\(\)\.keep\)\)_mic\.release\('itstakeendedbeforeitopened'\);\}catch\{\}\}/);
    // the idle moves every waiting start on
    expect(S).toMatch(/pttStopPending=false;_startSeq\+\+;/);
    // and a mic error for a start that is no longer the pill's says nothing
    expect(S).toMatch(/\}catch\(err\)\{if\(_seq!==_startSeq\)\{if\(_takeId\)_giveBackUnstarted\(_takeId\);/);
  });

  it('every take gives the mic back, its own take only', () => {
    expect(S).toContain('_mic.endTake(_thisRec._take);');
    expect(S).toContain('if(_takeId)try{_mic.endTake(_takeId);}');
  });

  it('looking at the mic (level, speech) opens no output device', () => {
    expect(S).toContain('actx=_lookCtx();');
    expect(S).toContain('vadCtx=_lookCtx();');
  });

  it('ready at launch, and again when the setting, the devices or the pick change', () => {
    expect(S).toContain('_mic.watch({mediaDevices:navigator.mediaDevices,window});');
    expect(S).toContain("window.floatAPI.onMicReadyChanged(()=>{_mic.refresh('thesettingchanged');});");
    expect(S).toContain("setTimeout(()=>{_mic.refresh('launch');},1500);");
  });
});

describe('main: the setting, the permission, and when the key went down', () => {
  it('the pill asks main for the setting, the permission and setup', () => {
    const P = read('preload-strip.js');
    expect(P).toContain('micReadyInputs:    () => ipcRenderer.invoke("mic:ready-inputs"),');
    expect(P).toContain('onMicReadyChanged: (cb) => ipcRenderer.on("mic-ready-changed", () => cb()),');
    const SET = squash(read('ipc/settings.js'));
    expect(SET).toContain('ipcMain.handle("mic:ready-inputs",()=>{');
    expect(SET).toContain("access=require('../lib/permissionGuard').status('microphone');");
    expect(SET).toContain('onboarded:!!store.get("onboardingComplete"),');
    // finishing setup reaches the pill at once (its look finds the built-in mic)
    expect(squash(read('ipc/auth.js'))).toContain("state.sendToWindow(state.miniStripWindow,'mic-ready-changed');");
  });

  // "Keep the microphone ready" left Settings on 2026-10-30 ("not needed"):
  // the mic opens on the press and closes after, always. A saved "on" must
  // not hold a mic open with no switch left to turn it off.
  it('no "Keep the microphone ready" switch, and a saved "on" keeps nothing open', () => {
    expect(read('overlay.html')).not.toContain('qmToggleMicReady');
    expect(read('src/overlay/settings.js')).not.toContain('micReady');
    const SET = squash(read('ipc/settings.js'));
    expect(SET).toContain('enabled:false,');
    expect(SET).not.toContain('store.get("micReady")');
    expect(SET).not.toContain('store.set("micReady"');
    expect(readyPolicy({ enabled: false, access: 'granted', onboarded: true, label: 'MacBook Pro Microphone (Built-in)' }).keep).toBe(false);
  });

  it('a solo key says when it went down, and the hotkeys stamp that', () => {
    const SK = req(path.join(DESKTOP, 'lib', 'soloKey.js'));
    let t = 5000; const timers = [];
    const fired = [];
    const sm = SK.createSoloKey({
      keycode: 3640, mode: () => 'hold', onFire: (p) => fired.push(p),
      setTimer: (fn, ms) => { timers.push({ fn, at: t + ms }); return timers.length; }, clearTimer: () => {}, now: () => t,
    });
    sm.keydown(3640);
    t += SK.HOLD_MS; timers.shift().fn();
    expect(fired).toEqual([{ downAt: 5000 }]);       // the key-down, not the fire
    const tap = []; t = 9000;
    const tk = SK.createSoloKey({ keycode: 3640, mode: () => 'tap', onFire: (p) => tap.push(p), now: () => t, setTimer: () => 0, clearTimer: () => {} });
    tk.keydown(3640); t += 120; tk.keyup(3640);
    expect(tap).toEqual([{ downAt: 9000 }]);
    // A voice key on its own reports its key-down to the hotkey's gesture
    // (lib/voiceGesture.js), whose start passes it on as the take's t0.
    const pr = []; t = 12000;
    const pk = SK.createSoloKey({ keycode: 3640, mode: () => 'press', onPress: (p) => pr.push(p), onRelease: () => {},
      setTimer: (fn, ms) => { timers.push({ fn, at: t + ms }); return timers.length; }, clearTimer: () => {}, now: () => t });
    pk.keydown(3640);
    t += SK.HOLD_MS; timers.shift().fn();
    expect(pr).toEqual([{ downAt: 12000 }]);
    const SC = squash(read('lib/shortcuts.js'));
    expect(SC).toContain('onPress:({downAt})=>{if(state.shortcutCaptureActive)return;');
    expect(SC).toContain('press(downAt);');
    expect(SC.match(/constt0=downAt\|\|Date\.now\(\);/g)).toHaveLength(2);   // command and dictation
  });
});
