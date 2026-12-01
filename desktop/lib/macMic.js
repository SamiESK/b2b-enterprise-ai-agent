'use strict';

/**
 * macMic.js — Which apps are CURRENTLY capturing the microphone, on macOS.
 *
 * macOS 14 (Sonoma) added a per-PROCESS CoreAudio API that finally gives app
 * attribution — the macOS parallel to Windows' ConsentStore. We enumerate the
 * audio process objects, keep the ones with kAudioProcessPropertyIsRunningInput
 * set (actively recording), and read each one's bundle id. That's the reliable
 * "is a meeting happening + which app" signal, no window-title guessing.
 *
 *   getActiveMicApps() → string[] of bundle ids capturing input (e.g.
 *                        "us.zoom.xos"), or null when the process API isn't
 *                        available (macOS < 14) so callers can fall back.
 *   isInputInUse()     → device-level boolean (any process), the pre-Sonoma
 *                        fallback. CoreAudio kAudioDevicePropertyDeviceIsRunningSomewhere.
 *   getActiveOutputApps() → the same for OUTPUT: bundle ids of the processes
 *                        playing sound right now (Spotify, Safari's WebKit
 *                        process, Chrome's helper…), or null when unavailable.
 *                        The media pause asks it what is playing (ipc/pill.js).
 *   getDefaultOutput()   → the default output device: name, sample rate, and
 *                        whether it is Bluetooth. Headphones whose mic is open
 *                        run in the headset (call) profile at 8–24 kHz, music
 *                        at 44.1 or 48; the media pause waits on that.
 *
 * All FFI via koffi (no spawn). Every call is wrapped so any failure (a wrong
 * FourCC, an OS that lacks the selector) returns null/false and the caller
 * degrades gracefully. Needs a real-Mac pass to confirm the Sonoma constants.
 */

// ── FourCharCodes as UInt32 (big-endian char order) ───────────────────────────
const kAudioObjectSystemObject                      = 1;
const kAudioObjectPropertyScopeGlobal               = 0x676C6F62; // 'glob'
const kAudioObjectPropertyElementMain               = 0;

// Device-level (pre-Sonoma fallback)
const kAudioHardwarePropertyDefaultInputDevice      = 0x64496E20; // 'dIn '
const kAudioDevicePropertyDeviceIsRunningSomewhere  = 0x676F6E65; // 'gone'

// Process-level (macOS 14+)
const kAudioHardwarePropertyProcessObjectList       = 0x70727323; // 'prs#'
const kAudioProcessPropertyIsRunningInput           = 0x70697269; // 'piri'
const kAudioProcessPropertyIsRunningOutput          = 0x7069726F; // 'piro'
const kAudioProcessPropertyBundleID                 = 0x70626964; // 'pbid'

// The default output device (macOS 10.x+)
const kAudioHardwarePropertyDefaultOutputDevice     = 0x644F7574; // 'dOut'
const kAudioDevicePropertyNominalSampleRate         = 0x6E737274; // 'nsrt'
const kAudioDevicePropertyTransportType             = 0x7472616E; // 'tran'
const kAudioObjectPropertyName                      = 0x6C6E616D; // 'lnam'
const kAudioDeviceTransportTypeBluetooth            = 0x626C7565; // 'blue'
const kAudioDeviceTransportTypeBluetoothLE          = 0x626C6561; // 'blea'

const kCFStringEncodingUTF8                         = 0x08000100;

let _koffi, _loaded = false;
let _AudioObjectGetPropertyData, _AudioObjectGetPropertyDataSize;
let _CFStringGetCString, _CFRelease;
let _hasProcessApi = false;

function _init() {
  if (_loaded) return true;
  if (process.platform !== 'darwin') return false;
  try { _koffi = require('koffi'); } catch { return false; }
  try {
    const ca = _koffi.load('/System/Library/Frameworks/CoreAudio.framework/CoreAudio');
    // OSStatus AudioObjectGetPropertyData(AudioObjectID, const AudioObjectPropertyAddress*,
    //   UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* ioDataSize, void* outData)
    _AudioObjectGetPropertyData = ca.func('AudioObjectGetPropertyData', 'int',
      ['uint32', 'void *', 'uint32', 'void *', 'void *', 'void *']);
    // OSStatus AudioObjectGetPropertyDataSize(AudioObjectID, const AudioObjectPropertyAddress*,
    //   UInt32 inQualifierDataSize, const void* inQualifierData, UInt32* outDataSize)
    _AudioObjectGetPropertyDataSize = ca.func('AudioObjectGetPropertyDataSize', 'int',
      ['uint32', 'void *', 'uint32', 'void *', 'void *']);

    // CoreFoundation — to read the CFStringRef bundle id and release it.
    const cf = _koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
    // Boolean CFStringGetCString(CFStringRef, char* buffer, CFIndex bufferSize, CFStringEncoding)
    _CFStringGetCString = cf.func('CFStringGetCString', 'bool', ['intptr', 'void *', 'long', 'uint32']);
    _CFRelease          = cf.func('CFRelease', 'void', ['intptr']);

    _loaded = true;
    return true;
  } catch { return false; }
}

// AudioObjectPropertyAddress { UInt32 mSelector; UInt32 mScope; UInt32 mElement; }
function _addr(selector) {
  const b = Buffer.alloc(12);
  b.writeUInt32LE(selector >>> 0, 0);
  b.writeUInt32LE(kAudioObjectPropertyScopeGlobal, 4);
  b.writeUInt32LE(kAudioObjectPropertyElementMain, 8);
  return b;
}

// Read one UInt32 property; returns the value or null on error.
function _getU32(objID, selector) {
  const sz = Buffer.alloc(4); sz.writeUInt32LE(4, 0);
  const buf = Buffer.alloc(4);
  if (_AudioObjectGetPropertyData(objID, _addr(selector), 0, null, sz, buf) !== 0) return null;
  return buf.readUInt32LE(0);
}

// Read a CFStringRef property (e.g. bundle id) as a JS string; '' on failure.
function _getCFString(objID, selector) {
  const sz = Buffer.alloc(4); sz.writeUInt32LE(8, 0); // sizeof(CFStringRef) on 64-bit
  const out = Buffer.alloc(8);
  if (_AudioObjectGetPropertyData(objID, _addr(selector), 0, null, sz, out) !== 0) return '';
  const ref = out.readBigUInt64LE(0);
  if (ref === 0n) return '';
  try {
    const str = Buffer.alloc(512);
    const ok = _CFStringGetCString(ref, str, 512, kCFStringEncodingUTF8);
    let s = '';
    if (ok) {
      const z = str.indexOf(0);
      s = str.toString('utf8', 0, z < 0 ? 512 : z);
    }
    return s;
  } finally {
    // Property returns a +1 retained CFString (create rule) — release it.
    try { _CFRelease(ref); } catch {}
  }
}

/**
 * Bundle ids of every process CURRENTLY capturing the microphone (macOS 14+),
 * e.g. ["us.zoom.xos"]. Returns [] when nobody is recording, or null when the
 * per-process API isn't available (pre-Sonoma) so the caller can fall back to
 * isInputInUse().
 * @returns {string[]|null}
 */
function getActiveMicApps() {
  return _appsRunning(kAudioProcessPropertyIsRunningInput);
}

/**
 * Bundle ids of every process CURRENTLY playing sound (macOS 14+). [] when
 * nothing is, null when the per-process API isn't available or the reads
 * failed — "unknown", never "nothing playing".
 * @returns {string[]|null}
 */
function getActiveOutputApps() {
  return _appsRunning(kAudioProcessPropertyIsRunningOutput);
}

/** The processes with `selector` (running input / running output) set. */
function _appsRunning(selector) {
  if (!_init()) return null;
  try {
    // Size of the process-object list. A non-zero status here means the
    // selector doesn't exist on this macOS (< 14) → signal "unavailable".
    const sizeBuf = Buffer.alloc(4);
    if (_AudioObjectGetPropertyDataSize(kAudioObjectSystemObject,
          _addr(kAudioHardwarePropertyProcessObjectList), 0, null, sizeBuf) !== 0) {
      _hasProcessApi = false;
      return null;
    }
    _hasProcessApi = true;
    const byteLen = sizeBuf.readUInt32LE(0);
    const count = Math.floor(byteLen / 4); // AudioObjectID = UInt32
    if (count <= 0) return [];

    const listBuf = Buffer.alloc(byteLen);
    const io = Buffer.alloc(4); io.writeUInt32LE(byteLen, 0);
    if (_AudioObjectGetPropertyData(kAudioObjectSystemObject,
          _addr(kAudioHardwarePropertyProcessObjectList), 0, null, io, listBuf) !== 0) {
      return [];
    }
    const n = Math.floor(io.readUInt32LE(0) / 4);

    const out = [];
    let recording = 0;            // processes the OS says are running it
    for (let i = 0; i < n; i++) {
      const objID = listBuf.readUInt32LE(i * 4);
      if (!objID) continue;
      // Only processes actively running it (recording / playing) count.
      // null = property absent / error; 0 = idle → skip.
      if (!_getU32(objID, selector)) continue;
      recording++;
      const bundleId = _getCFString(objID, kAudioProcessPropertyBundleID);
      if (bundleId) out.push(bundleId);
    }
    // AN EMPTY LIST IS TWO DIFFERENT ANSWERS, and the caller treats `!== null`
    // as authoritative — so returning [] when the reads FAILED says "nobody is
    // in a meeting" with total confidence and skips the device-level fallback
    // entirely. That is a detector that can never fire again for the rest of
    // the session.
    //
    // If the OS named processes as capturing input but we could not read a
    // single bundle id off them, that is a read failure, not an answer. Say
    // "unavailable" and let the caller fall back to isInputInUse() + the open-
    // app heuristic, which is exactly the pre-Sonoma path and works fine.
    if (recording > 0 && out.length === 0) return null;
    return out;
  } catch { return null; }
}

/**
 * Pre-Sonoma fallback: is the default input device running anywhere (any app)?
 * No attribution — callers pair it with "a meeting app is open".
 * @returns {boolean}
 */
function isInputInUse() {
  if (!_init()) return false;
  try {
    const devSize = Buffer.alloc(4); devSize.writeUInt32LE(4, 0);
    const devBuf = Buffer.alloc(4);
    if (_AudioObjectGetPropertyData(kAudioObjectSystemObject,
          _addr(kAudioHardwarePropertyDefaultInputDevice), 0, null, devSize, devBuf) !== 0) return false;
    const devID = devBuf.readUInt32LE(0);
    if (!devID) return false;

    const runVal = _getU32(devID, kAudioDevicePropertyDeviceIsRunningSomewhere);
    return runVal != null && runVal !== 0;
  } catch { return false; }
}

/**
 * The default output device, or null when it cannot be read. AirPods are two
 * devices here, one for input and one for output; while the input is open the
 * OUTPUT runs in the headset profile, and its nominal rate says so.
 * @returns {{ id: number, name: string, rate: number, bluetooth: boolean }|null}
 */
function getDefaultOutput() {
  if (!_init()) return null;
  try {
    const id = _getU32(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice);
    if (!id) return null;
    const sz = Buffer.alloc(4); sz.writeUInt32LE(8, 0); // Float64
    const rateBuf = Buffer.alloc(8);
    if (_AudioObjectGetPropertyData(id, _addr(kAudioDevicePropertyNominalSampleRate), 0, null, sz, rateBuf) !== 0) return null;
    const transport = _getU32(id, kAudioDevicePropertyTransportType);
    return {
      id,
      name: _getCFString(id, kAudioObjectPropertyName),
      rate: rateBuf.readDoubleLE(0),
      bluetooth: transport === kAudioDeviceTransportTypeBluetooth || transport === kAudioDeviceTransportTypeBluetoothLE,
    };
  } catch { return null; }
}

module.exports = { getActiveMicApps, getActiveOutputApps, isInputInUse, getDefaultOutput };
