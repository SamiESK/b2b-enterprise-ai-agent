'use strict';


const { parentPort, workerData } = require('worker_threads');

const kCGHIDEventTap = 0;
const kCGSessionEventTap = 1;
const kCGHeadInsertEventTap = 0;
const kCGEventTapOptionDefault = 0;
const kCGEventKeyDown = 10;
const kCGEventKeyUp = 11;
const kCGEventFlagsChanged = 12;
const kCGKeyboardEventKeycode = 9;
const kVK_Function = 63;
const GLOBE_KEYCODE = 179;
const kCGEventFlagMaskSecondaryFn = 0x800000;
const kCGEventTapDisabledByTimeout = 0xFFFFFFFE;
const kCGEventTapDisabledByUserInput = 0xFFFFFFFF;
const kCGEventSourceStateHIDSystemState = 1;
const kCFStringEncodingUTF8 = 0x08000100;
const SLICE_S = 0.25;

const flag = workerData && workerData.flag;
const keeps = () => !!(flag && Atomics.load(flag, 0) === 1);

const TRACE = !!(workerData && workerData.trace);
const TRACE_PRESSES = 10;
const TRACE_AFTER_MS = 700;
const SKIP_TYPES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 18, 19, 20, 22, 23, 24, 25, 26, 27, 29, 30, 31, 32, 33, 34]);
const KEY_TYPES = [kCGEventKeyDown, kCGEventKeyUp, kCGEventFlagsChanged];
function tapMask() {
  let m = 0n;
  if (TRACE) { for (let t = 0; t < 64; t++) if (!SKIP_TYPES.has(t)) m |= 1n << BigInt(t); }
  else for (const t of KEY_TYPES) m |= 1n << BigInt(t);
  return m;
}

function fail(message) {
  try { parentPort.postMessage({ type: 'error', message: String(message) }); } catch { }
}

let koffi;
try { koffi = require('koffi'); } catch (e) { fail(`koffi: ${e && e.message}`); return; }

let CG, CF;
try {
  CG = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  CF = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
} catch (e) { fail(`frameworks: ${e && e.message}`); return; }

const TapCallback = koffi.proto('void *QMFnTapCallback(void *proxy, uint32_t type, void *event, void *userInfo)');
const CGEventTapCreate = CG.func('void *CGEventTapCreate(uint32_t tap, uint32_t place, uint32_t options, uint64_t mask, QMFnTapCallback *callback, void *userInfo)');
const CGEventTapEnable = CG.func('void CGEventTapEnable(void *tap, bool enable)');
const CGEventGetIntegerValueField = CG.func('int64_t CGEventGetIntegerValueField(void *event, uint32_t field)');
const CGEventGetFlags = CG.func('uint64_t CGEventGetFlags(void *event)');
const CGEventSourceFlagsState = CG.func('uint64_t CGEventSourceFlagsState(int32_t stateID)');
const CGEventCreateData = CG.func('void *CGEventCreateData(void *alloc, void *event)');
const CFMachPortCreateRunLoopSource = CF.func('void *CFMachPortCreateRunLoopSource(void *alloc, void *port, int64_t order)');
const CFMachPortInvalidate = CF.func('void CFMachPortInvalidate(void *port)');
const CFRunLoopGetCurrent = CF.func('void *CFRunLoopGetCurrent()');
const CFRunLoopAddSource = CF.func('void CFRunLoopAddSource(void *rl, void *source, void *mode)');
const CFRunLoopRemoveSource = CF.func('void CFRunLoopRemoveSource(void *rl, void *source, void *mode)');
const CFRunLoopRunInMode = CF.func('int32_t CFRunLoopRunInMode(void *mode, double seconds, bool returnAfterSourceHandled)');
const CFStringCreateWithCString = CF.func('void *CFStringCreateWithCString(void *alloc, const char *cStr, uint32_t encoding)');
const CFDataGetLength = CF.func('int64_t CFDataGetLength(void *data)');
const CFDataGetBytePtr = CF.func('void *CFDataGetBytePtr(void *data)');
const CFRelease = CF.func('void CFRelease(void *cf)');

let tap = null;
let fnDown = false;

const isFn = (flags) => (Number(flags) & kCGEventFlagMaskSecondaryFn) !== 0;

function report(down) {
  if (down === fnDown) return;
  fnDown = down;
  parentPort.postMessage({ type: 'fn', down, t: Date.now() });
}

let traceLeft = TRACE_PRESSES;
let winStart = 0;
let winEnd = -1;
const inWindow = (t) => t >= winStart && t <= winEnd;

function eventBytes(event) {
  let d = null;
  try {
    d = CGEventCreateData(null, event);
    if (!d) return '';
    const n = Math.min(Number(CFDataGetLength(d)), 160);
    const bytes = koffi.decode(CFDataGetBytePtr(d), 'uint8_t', n);
    return Buffer.from(bytes).toString('hex');
  } catch { return ''; } finally { if (d) { try { CFRelease(d); } catch { } } }
}

function trace(t, type, event, kc, kept) {
  const flags = Number(CGEventGetFlags(event)).toString(16);
  const ordinaryKey = (type === kCGEventKeyDown || type === kCGEventKeyUp) && kc >= 0 && kc < 128;
  parentPort.postMessage({
    type: 'trace', dt: t - winStart, et: type, kc, flags, kept,
    bytes: ordinaryKey ? '' : eventBytes(event),
  });
}

const callback = koffi.register((proxy, type, event) => {
  try {
    if (type === kCGEventTapDisabledByTimeout || type === kCGEventTapDisabledByUserInput) {
      if (tap) CGEventTapEnable(tap, true);
      if (TRACE) parentPort.postMessage({ type: 'trace-note', note: `tap turned off by macOS (${type === kCGEventTapDisabledByTimeout ? 'timeout' : 'user input'}); on again` });
      report(isFn(CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState)));
      return event;
    }
    const keyish = type === kCGEventKeyDown || type === kCGEventKeyUp || type === kCGEventFlagsChanged;
    const kc = keyish ? Number(CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode)) : -1;
    const t = TRACE ? Date.now() : 0;
    if (type === kCGEventFlagsChanged && kc === kVK_Function) {
      const down = isFn(CGEventGetFlags(event));
      if (TRACE && down && !fnDown && traceLeft > 0) { traceLeft--; winStart = t; winEnd = Infinity; }
      else if (TRACE && !down && winEnd === Infinity) winEnd = t + TRACE_AFTER_MS;
      if (TRACE && inWindow(t)) trace(t, type, event, kc, false);
      report(down);
      return event;
    }
    const globe = (type === kCGEventKeyDown || type === kCGEventKeyUp) && kc === GLOBE_KEYCODE;
    const kept = globe && keeps();
    if (TRACE && inWindow(t)) trace(t, type, event, kc, kept);
    if (kept) {
      if (type === kCGEventKeyDown) parentPort.postMessage({ type: 'globe-kept' });
      return null;
    }
    return event;
  } catch {
    return event;
  }
}, koffi.pointer(TapCallback));

const order = workerData && workerData.tap === 'session' ? [kCGSessionEventTap] : [kCGHIDEventTap, kCGSessionEventTap];
let where = null;
const mask = tapMask();
for (const w of order) {
  tap = CGEventTapCreate(w, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, callback, null);
  if (tap) { where = w; break; }
}
if (!tap) {
  koffi.unregister(callback);
  fail('the event tap was refused (is Accessibility on for QuickMind?)');
  return;
}
const runLoop = CFRunLoopGetCurrent();
const source = CFMachPortCreateRunLoopSource(null, tap, 0);
const mode = CFStringCreateWithCString(null, 'kCFRunLoopDefaultMode', kCFStringEncodingUTF8);
CFRunLoopAddSource(runLoop, source, mode);
CGEventTapEnable(tap, true);
fnDown = isFn(CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState));
parentPort.postMessage({ type: 'ready', tap: where === kCGHIDEventTap ? 'hid' : 'session', trace: TRACE });

let stopping = false;
parentPort.on('message', (m) => { if (m === 'stop') stopping = true; });

function stop() {
  try {
    CGEventTapEnable(tap, false);
    CFRunLoopRemoveSource(runLoop, source, mode);
    CFMachPortInvalidate(tap);
    CFRelease(source);
    CFRelease(tap);
    CFRelease(mode);
  } catch { }
  tap = null;
  koffi.unregister(callback);
  parentPort.close();
}

function turn() {
  if (stopping) { stop(); return; }
  CFRunLoopRunInMode(mode, SLICE_S, false);
  setImmediate(turn);
}
turn();
