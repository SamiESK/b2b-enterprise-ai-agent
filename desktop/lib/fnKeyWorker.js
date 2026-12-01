'use strict';

/**
 * fnKeyWorker.js — the thread that watches the Fn (🌐) key on a Mac, started
 * by lib/fnKey.js.
 *
 * uiohook cannot see Fn: libuiohook maps its keycode (63, kVK_Function) to
 * VC_UNDEFINED. So this thread puts a Core Graphics event tap on the keyboard
 * (modifier changes, key down, key up) and reports Fn going down and coming
 * up, from its modifier change.
 *
 * THE EMOJI WINDOW (2026-10-30, measured on the user's Mac, macOS 26). A 🌐
 * key tapped on its own sends, besides the modifier change, a key down and a
 * key up of its own, key code 179 (GLOBE_KEYCODE), the moment it comes up; a
 * hold sends none. That key is what opens the emoji picker (or does whatever
 * "Press 🌐 key to" says). Keeping the modifier change from the system did
 * not stop it; keeping 179 does. So while QuickMind wants Fn (it is a voice
 * hotkey, or a shortcut is being recorded) this thread keeps 179 for itself,
 * and only 179: the modifier change goes on to every app, and so does every
 * other key, Fn+Delete and the 🌐 shortcuts (🌐E, 🌐F) included. What Wispr
 * Flow does with Fn while it runs, and nothing in System Settings changes.
 *
 * Its own thread with its own run loop: the tap's callback runs here, never on
 * the main thread, so a busy main thread cannot hold up the keyboard. The run
 * loop turns in short slices (CFRunLoopRunInMode) with the worker's event loop
 * in between, so the thread hears 'stop'.
 *
 * STOPPING. An active tap that nobody answers holds every key until macOS
 * gives up on it (about a second), so the thread is never just terminated: on
 * 'stop' it turns the tap off and invalidates its port, then ends.
 * lib/fnKey.js terminates it only if it has not ended a second later.
 *
 * TRACE (workerData.trace, QM_FN_TRACE=1): every key, system-defined and
 * unknown event (never the mouse, scrolling or trackpad gestures) from Fn
 * going down to 700 ms after it comes up, for the next 10 presses, with the
 * bytes of anything that is not an ordinary key. How 179 was found; for a
 * keyboard or a macOS that does something else.
 *
 * workerData.flag: an Int32Array on a SharedArrayBuffer; [0] = 1 keeps the
 * 🌐 key, 0 lets it through. workerData.tap: 'hid' (default: tried first, then
 * the session) or 'session' (the session only).
 * In: 'stop'. Out: { type: 'ready', tap, trace } | { type: 'fn', down, t }
 * | { type: 'globe-kept' } | { type: 'trace', … } | { type: 'trace-note', note }
 * | { type: 'error', message }.
 */

const { parentPort, workerData } = require('worker_threads');

const kCGHIDEventTap = 0;
const kCGSessionEventTap = 1;
const kCGHeadInsertEventTap = 0;
const kCGEventTapOptionDefault = 0;          // may keep an event (not listen-only)
const kCGEventKeyDown = 10;
const kCGEventKeyUp = 11;
const kCGEventFlagsChanged = 12;
const kCGKeyboardEventKeycode = 9;
const kVK_Function = 63;
// The 🌐 key's own press, sent as it comes up after a tap on its own.
const GLOBE_KEYCODE = 179;
const kCGEventFlagMaskSecondaryFn = 0x800000;
const kCGEventTapDisabledByTimeout = 0xFFFFFFFE;
const kCGEventTapDisabledByUserInput = 0xFFFFFFFF;
const kCGEventSourceStateHIDSystemState = 1;
const kCFStringEncodingUTF8 = 0x08000100;
// A slice of the run loop. Events are answered as they arrive inside it; the
// length only bounds how soon 'stop' is heard.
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
  try { parentPort.postMessage({ type: 'error', message: String(message) }); } catch { /* nothing to tell */ }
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

// The trace window: from Fn down to TRACE_AFTER_MS after it comes up.
let traceLeft = TRACE_PRESSES;
let winStart = 0;
let winEnd = -1;
const inWindow = (t) => t >= winStart && t <= winEnd;

// An event's own bytes (system-defined events carry their subtype and data
// there), so two presses can be told apart. Bounded; never a key's text.
function eventBytes(event) {
  let d = null;
  try {
    d = CGEventCreateData(null, event);
    if (!d) return '';
    const n = Math.min(Number(CFDataGetLength(d)), 160);
    const bytes = koffi.decode(CFDataGetBytePtr(d), 'uint8_t', n);
    return Buffer.from(bytes).toString('hex');
  } catch { return ''; } finally { if (d) { try { CFRelease(d); } catch { /* gone */ } } }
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
    // macOS turns a tap off when it answers slowly or the user is typing
    // secure input; turn it back on, and let this event through. A change of
    // Fn while it was off was not seen: read where the key is now.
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
      return event;                       // every app still sees Fn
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
    return event;   // never lose a key to a failure here
  }
}, koffi.pointer(TapCallback));

// At the HID level first: as early as an event can be kept. A Mac that refuses
// a HID tap to this process gets the session tap.
const order = workerData && workerData.tap === 'session' ? [kCGSessionEventTap] : [kCGHIDEventTap, kCGSessionEventTap];
let where = null;
const mask = tapMask();
for (const w of order) {
  tap = CGEventTapCreate(w, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, callback, null);
  if (tap) { where = w; break; }
}
if (!tap) {
  // No Accessibility for this process: macOS refuses the tap.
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

// The tap off and its port gone, so macOS stops sending to it.
function stop() {
  try {
    CGEventTapEnable(tap, false);
    CFRunLoopRemoveSource(runLoop, source, mode);
    CFMachPortInvalidate(tap);
    CFRelease(source);
    CFRelease(tap);
    CFRelease(mode);
  } catch { /* the thread ends either way */ }
  tap = null;
  koffi.unregister(callback);
  parentPort.close();
}

// The run loop in slices, the worker's event loop in between (where 'stop'
// arrives). A slice sleeps in the kernel while no key moves, so this costs
// next to nothing when idle.
function turn() {
  if (stopping) { stop(); return; }
  CFRunLoopRunInMode(mode, SLICE_S, false);
  setImmediate(turn);
}
turn();
