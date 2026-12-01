import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as W_ from '../../shared/mic-watch.js';
import { cleanMicLabel, isVirtualMic, realInputs, newInputs, currentMicLabel, decide, DECLINES_BEFORE_QUIET } from '../../shared/mic-watch.js';
const require_ = createRequire(import.meta.url);

// ── "AirPods Pro connected — switch to it?" ────────────────────────────────
//
// When a microphone connects, QuickMind offers to use it. These pin which
// devices count, what is said and when nothing is said, and the wiring:
// never mid-recording, the answer sets the same choice as Settings and the
// menu bar, and a microphone turned down twice is not offered again.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');

const dev = (deviceId, label, groupId = deviceId) => ({ kind: 'audioinput', deviceId, label, groupId });
const BUILTIN = dev('b1', 'MacBook Pro Microphone (Built-in)', 'g-b');
const AIRPODS = dev('a1', 'AirPods Pro (Bluetooth)', 'g-a');
const ZOOM = dev('z1', 'ZoomAudioDevice (Virtual)', 'g-z');

describe('which devices count', () => {
  it('labels read like the device, not the plumbing', () => {
    expect(cleanMicLabel('Default - AirPods Pro (Bluetooth)')).toBe('AirPods Pro');
    expect(cleanMicLabel('MacBook Pro Microphone (Built-in)')).toBe('MacBook Pro Microphone');
    expect(cleanMicLabel('Shure MV7 (14ed:1012)')).toBe('Shure MV7');
  });

  it('virtual devices that come and go with other apps are not offered', () => {
    for (const l of ['ZoomAudioDevice', 'Microsoft Teams Audio', 'BlackHole 2ch', 'Loopback Audio', 'Aggregate Device', 'VB-Audio Virtual Cable']) {
      expect(isVirtualMic(l), l).toBe(true);
    }
    for (const l of ['AirPods Pro', 'Shure MV7', 'MacBook Pro Microphone', 'Blue Yeti']) expect(isVirtualMic(l), l).toBe(false);
  });

  it('real inputs only: no default/communications aliases, no virtual, no unlabelled', () => {
    const list = [dev('default', 'Default - MacBook Pro Microphone', 'g-b'), dev('communications', 'Communications - X'), BUILTIN, AIRPODS, ZOOM, dev('u1', '')];
    expect(realInputs(list).map((d) => d.id)).toEqual(['b1', 'a1']);
    expect(newInputs(realInputs([BUILTIN]), realInputs([BUILTIN, AIRPODS])).map((d) => d.label)).toEqual(['AirPods Pro']);
  });
});

describe('what is said', () => {
  const air = realInputs([AIRPODS])[0];
  const SHURE = dev('u1', 'Shure MV7 (14ed:1012)', 'g-u');
  const shure = realInputs([SHURE])[0];

  it('a new mic while QuickMind uses another: the offer, naming both', () => {
    const devices = [dev('default', 'Default - MacBook Pro Microphone (Built-in)', 'g-b'), BUILTIN, SHURE];
    expect(decide({ device: shure, devices, selected: '' })).toEqual({ kind: 'offer', name: 'Shure MV7', current: 'MacBook Pro Microphone' });
    expect(decide({ device: shure, devices, selected: 'b1' })).toEqual({ kind: 'offer', name: 'Shure MV7', current: 'MacBook Pro Microphone' });
  });

  it('on Auto-detect and the system already moved to it: just "now using"; on the built-in, the offer', () => {
    const devices = [dev('default', 'Default - Shure MV7 (14ed:1012)', 'g-u'), BUILTIN, SHURE];
    expect(decide({ device: shure, devices, selected: 'auto' })).toEqual({ kind: 'following', name: 'Shure MV7', current: 'Shure MV7' });
    expect(decide({ device: shure, devices, selected: '' })).toEqual({ kind: 'offer', name: 'Shure MV7', current: 'MacBook Pro Microphone' });
  });

  it('the built-in mic coming back (a lid opened) while it is the choice: nothing to say', () => {
    const devices = [dev('default', 'Default - MacBook Pro Microphone (Built-in)', 'g-b'), BUILTIN];
    expect(decide({ device: realInputs([BUILTIN])[0], devices, selected: '' })).toBe(null);
  });

  it('the mic in use for each choice: built-in, Auto-detect, a pick', () => {
    const devices = [dev('default', 'Default - AirPods Pro (Bluetooth)', 'g-a'), BUILTIN, AIRPODS];
    expect(currentMicLabel(devices, '')).toBe('MacBook Pro Microphone');
    expect(currentMicLabel(devices, 'auto')).toBe('AirPods Pro');
    expect(currentMicLabel(devices, 'a1')).toBe('AirPods Pro');
  });

  // QuickMind records with the computer's own mic in a headset's place
  // (lib/readyMic.js targetMic): "now using AirPods" would be untrue, and the
  // offer would bring back the call-quality switch and the silent first words.
  it('a Bluetooth headset beside the computer\'s own mic: neither offered nor followed', () => {
    const moved = [dev('default', 'Default - AirPods Pro (Bluetooth)', 'g-a'), BUILTIN, AIRPODS];
    expect(decide({ device: air, devices: moved, selected: '' })).toBe(null);
    const stayed = [dev('default', 'Default - MacBook Pro Microphone (Built-in)', 'g-b'), BUILTIN, AIRPODS];
    expect(decide({ device: air, devices: stayed, selected: 'u9' })).toBe(null);
    // no mic of its own (a desktop Mac, a closed lid): as before
    const alone = [dev('default', 'Default - AirPods Pro (Bluetooth)', 'g-a'), AIRPODS];
    expect(decide({ device: air, devices: alone, selected: '' })).toEqual({ kind: 'following', name: 'AirPods Pro', current: 'AirPods Pro' });
    // on Auto-detect the user asked to follow the computer, AirPods too
    expect(decide({ device: air, devices: moved, selected: 'auto' })).toEqual({ kind: 'following', name: 'AirPods Pro', current: 'AirPods Pro' });
  });

  it('the same headset and own-mic rules as the pill\'s (lib/readyMic.js)', () => {
    const RM = require_('../../../lib/readyMic.js');
    for (const k of ['BLUETOOTH_RE', 'WIRELESS_RE', 'BUILT_IN_RE']) {
      expect(W_[k].source, k).toBe(RM[k].source);
      expect(W_[k].flags, k).toBe(RM[k].flags);
    }
    expect(W_.AUTO_MIC).toBe(RM.AUTO_MIC);
    const list = [dev('default', 'Default - AirPods Pro (Bluetooth)', 'g-a'), AIRPODS, BUILTIN, ZOOM];
    expect(W_.ownMic(list)).toEqual(RM.ownMic(list));
  });

  it('nothing for the one already chosen, or one turned down twice', () => {
    const devices = [BUILTIN, SHURE];
    expect(decide({ device: shure, devices, selected: 'u1' })).toBe(null);
    expect(decide({ device: shure, devices, selected: '', declines: { u1: DECLINES_BEFORE_QUIET } })).toBe(null);
    expect(decide({ device: shure, devices, selected: '', declines: { u1: 1 } })).not.toBe(null);
  });

  it('the mic in use: the chosen one, else the system default', () => {
    const devices = [dev('default', 'Default - MacBook Pro Microphone', 'g-b'), BUILTIN, AIRPODS];
    expect(currentMicLabel(devices, 'a1')).toBe('AirPods Pro');
    expect(currentMicLabel(devices, '')).toBe('MacBook Pro Microphone');
    expect(currentMicLabel(devices, 'gone')).toBe('MacBook Pro Microphone');
  });
});

describe('the wiring', () => {
  const W = read('ipc', 'micWatch.js');
  const M = read('src', 'overlay', 'microphone.js');

  it('watched once, in the overlay; a launch says nothing; every seen id counts as seen', () => {
    expect(M).toContain("navigator.mediaDevices.addEventListener('devicechange'");
    expect(M).toContain('if (_micSeen === null) { _micSeen = ids; return; }');
    expect(M).toContain('const fresh = realInputs(devices).filter((d) => !_micSeen.has(d.id));');
  });

  it('never mid-recording', () => {
    expect(W).toMatch(/return !!\(state\.meetingRecording \|\| state\.stripMicRecording \|\| state\.floatingPillRecording\);/);
    expect(W).toMatch(/if \(_busy\(\)\) \{/);
  });

  it('Switch sets the same choice as Settings and the menu bar; Not now is counted', () => {
    expect(W).toContain("{ id: 'use', label: 'Switch', primary: true }");
    expect(W).toContain("title: name.length > 22 ? `Switch to ${name}?` : `${name} connected — switch to it?`,");
    expect(W).toContain("state.sendToWindow(state.mainWindow, 'mic:switch', { id: p.id });");
    expect(M).toContain("localStorage.setItem('qm_mic_device', id);");
    expect(M).toContain("window.dispatchEvent(new CustomEvent('qm-mic-changed'));");
    expect(M).toMatch(/d\[id\] = \(d\[id\] \|\| 0\) \+ 1;/);
  });

  it('a waiting notice expires instead of wedging the queue', () => {
    expect(W).toContain('expiresIn: 20000');
  });

  it('registered by main, bridged by the preload', () => {
    expect(read('main.js')).toContain("require('./ipc/micWatch').register()");
    const pre = read('preload.js');
    for (const k of ['micConnected:', 'micDevicesChanged:', 'onMicSwitch:', 'onMicDeclined:']) expect(pre, k).toContain(k);
  });
});
