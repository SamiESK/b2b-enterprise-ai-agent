'use strict';

/**
 * macSelection.js — the selected text and WHERE IT ENDS, on macOS.
 *
 * ── WHAT THIS REPLACES ──────────────────────────────────────────────────────
 * QuickDot puts its dot just past the end of the selected text. On Windows that
 * position comes from real geometry (UIA selection rect → IA2 → FindText). macOS
 * had nothing, so the dot fell back to the mouse: fine for a drag, where the
 * release point IS the end of the selection, and wrong for a DOUBLE-CLICK,
 * where down == up and the dot lands mid-word.
 *
 * The Accessibility API answers both properly:
 *
 *   readSelection() → { text, endX, centerY, editable }   a real selection
 *                   | null                                a readable field, but EMPTY
 *                   | { unreadable: true }                cannot be read here
 *                                                         (web view, no grant, error)
 *
 * The three-way answer matters to QuickDot: `null` means "definitely nothing
 * selected" (show no dot); `{ unreadable }` means "there may well be a selection,
 * we just cannot see it from the AX tree" (fall back to the gesture and read the
 * text lazily at action time — NEVER a clipboard probe on every highlight).
 *
 * `endX/centerY` are the right edge and vertical centre of the LAST SELECTED
 * CHARACTER — not the selection's bounding box. For a selection that wraps
 * across lines the box's right edge is the far end of the widest line, which is
 * nowhere near where the text actually stops.
 *
 * It also reads the TEXT without touching the clipboard, which the previous
 * macOS path could not: that one pressed Cmd+C in the user's app on every
 * selection and put the clipboard back afterwards. Correct, but rude.
 *
 * ── EDITABLE OR NOT ─────────────────────────────────────────────────────────
 * QuickDot splits its presets: rewrite-in-place actions only make sense where
 * the text can be written back, and offering "Improve" on a web article that
 * silently cannot accept the result is worse than not offering it.
 *
 * The question is answered by CAPABILITY, not by appearance:
 * AXUIElementIsAttributeSettable(focused, kAXSelectedText) is literally "can I
 * write to this selection?", which is exactly what a replace action needs.
 * The previous macOS check pattern-matched a ROLE string ("AXTextField" and
 * friends) through System Events — which needed a second permission
 * (Automation), missed every contenteditable surface that reports as a group,
 * and claimed read-only text fields were editable.
 *
 * Three-valued on purpose: true, false, and "the app did not answer". Only the
 * last falls back to the role, because an app that answers `false` has told us
 * something and should be believed.
 *
 * ── WHY FFI AND NOT A NATIVE ADDON ──────────────────────────────────────────
 * koffi is already a dependency and already used to call macOS frameworks from
 * this app (lib/macMic.js → CoreAudio, lib/automationPermission.js →
 * CoreServices). A node-gyp addon would mean a build toolchain, per-arch
 * prebuilds, packaging and notarization for what is nine C calls. Same house
 * pattern as those two: load the framework, declare the functions, wrap
 * everything, return null on any failure so the caller degrades.
 *
 * ── POINTERS ARE NEVER NUMBERS ──────────────────────────────────────────────
 * The first version of this file crashed the app:
 *
 *   -[NSIndexPath _getCString:maxLength:encoding:]: unrecognized selector
 *   sent to instance 0x8be1d8d229f14400
 *
 * `_getCString:maxLength:encoding:` IS CFStringGetCString, and that address has
 * its high bit set — a TAGGED POINTER, which is what macOS uses for small
 * objects, including the short NSStrings AXSelectedText hands back. Refs were
 * being read out of a Buffer as BigInt and then narrowed with Number():
 *
 *   0x8be1d8d229f14400  →  Number()  →  0x8be1d8d229f14000
 *
 * The low ten bits are simply gone; anything above 2^53 cannot survive a
 * double. Every CFRelease and every read then addressed a neighbouring object,
 * and the selector landed on whatever happened to be there.
 *
 * So no pointer in this file is ever a JS number. Every CF/AX ref is koffi's
 * opaque `void *`, which round-trips losslessly, and out-parameters come back
 * through koffi.out(koffi.pointer('void *')) rather than a hand-read Buffer.
 * If you are tempted to add an 'intptr' here, this paragraph is why not.
 *
 * ── PERMISSION ──────────────────────────────────────────────────────────────
 * Accessibility, which QuickMind already asks for (lib/permissionGuard.js).
 * Without it AXIsProcessTrusted() is false and every probe returns null — the
 * caller falls back to the mouse position, so a missing grant costs precision,
 * never the feature.
 */

const path = require('path');

// ── AXValueType (AXValue.h). Stable since 10.0. ──────────────────────────────
const kAXValueCGPointType = 1;
const kAXValueCGSizeType  = 2;
const kAXValueCGRectType  = 3;
const kAXValueCFRangeType = 4;

const kCFStringEncodingUTF8 = 0x08000100;

// A selection longer than this is not something anyone is dot-annotating, and
// the buffer for it should not be unbounded.
const MAX_TEXT_BYTES = 256 * 1024;

let _koffi = null;
let _loaded = false;
let _dead = false;   // a probe did not come back — see the fuse below
let _armed = false;   // the fuse marker is currently on disk
let _returned = 0;    // probes that have come back cleanly since it was armed

// ── HOW LONG THE FUSE STAYS ARMED ───────────────────────────────────────────
// The first version cleared it after ONE successful probe — and the crash it
// existed to catch happened on a LATER one, by which point the marker was long
// gone and the next launch happily re-armed into the same segfault. A crash
// here is not necessarily on the first selection: it depends on whether the
// focused app hands back a tagged pointer, which depends on how short the
// selected string is.
//
// So it stays armed across the first several probes. File I/O happens only
// during those; after that the path has proven itself for this run.
const FUSE_SETTLE_PROBES = 8;

let _AXIsProcessTrusted, _AXUIElementCreateSystemWide, _AXUIElementCopyAttributeValue,
    _AXUIElementCopyParameterizedAttributeValue, _AXUIElementIsAttributeSettable,
    _AXUIElementCopyElementAtPosition, _AXUIElementGetPid,
    _AXValueGetValue, _AXValueCreate,
    _CFStringCreateWithCString, _CFStringGetLength, _CFStringGetCString, _CFRelease;

// Attribute-name CFStrings, created once and kept — they are constants, and
// re-creating four CFStrings per keystroke-fast probe is pure waste.
let _kFocused = null, _kSelText = null, _kSelRange = null, _kBoundsForRange = null;
let _kValue = null, _kRole = null;
// Web content (Chrome, Safari, Electron) does not implement AXSelectedText at
// all — it exposes the selection as a TEXT MARKER RANGE instead. See
// _readMarkerSelection.
let _kSelMarkerRange = null, _kStringForMarkerRange = null, _kBoundsForMarkerRange = null;
let _kFocusedApp = null, _kFocusedWindow = null, _kTitle = null, _kPosition = null, _kSize = null;
let _kDescription = null, _kSubrole = null;
// Dictation's question of the field: what is just before the caret.
let _kStringForRange = null;
let _OutRef = null;

/**
 * ── THE FUSE ────────────────────────────────────────────────────────────────
 * This is FFI in the main process: a wrong signature is a segfault, not an
 * exception, and no try/catch can save the app from one. So a marker is written
 * before the first probe of a process and removed once one has returned. Still
 * present at the next launch ⇒ the last run died inside here ⇒ the AX path
 * stays off for good and QuickDot goes back to mouse placement.
 *
 * Once per process, not per probe: the point is to catch "this build segfaults
 * on AX", and per-call file I/O on every text selection would be its own bug.
 * Same shape as the permission coach's fuse and backdrop.js's breaker.
 */
function _fusePath() {
  try {
    const { app } = require('electron');
    return path.join(app.getPath('userData'), 'mac-ax.fuse');
  } catch { return null; }
}
// A dev run ends with Ctrl+C or a supervisor restart, which looks identical
// to "died inside the AX probe" from the marker's point of view — and
// FUSE_SETTLE_PROBES requires 8 clean returns in a SINGLE run before the
// marker clears, which a quick dev test rarely reaches before the next
// restart. backdrop.js's crash breaker hit the same shape of problem for its
// own native-FFI protection and settled on the same answer: gate arming to
// packaged builds. The segfault this fuse exists to catch is a packaged-build
// concern (a koffi signature bug shipped to users); disabling protection in
// dev only removes false trips, never real coverage, since a dev crash is
// visible in the terminal right when it happens.
function _isPackaged() {
  try { return !!require('electron').app.isPackaged; } catch { return false; }
}
function _fuseTripped() {
  if (!_isPackaged()) return false;
  const p = _fusePath();
  if (!p) return false;
  try {
    const raw = require('fs').readFileSync(p, 'utf8').trim();
    if (!raw) return false;
    let ver = '0';
    try { ver = require('electron').app.getVersion(); } catch {}
    // Scoped to the build that tripped it: a new build is exactly when the bug
    // may be fixed, and a sticky marker would keep a working path disabled.
    if (raw !== ver) { _clearFuse(); return false; }
    return true;
  } catch { return false; }
}
function _armFuse() {
  if (!_isPackaged()) return;
  const p = _fusePath();
  if (!p) return;
  try {
    let ver = '0';
    try { ver = require('electron').app.getVersion(); } catch {}
    require('fs').writeFileSync(p, ver);
  } catch {}
}
function _clearFuse() {
  const p = _fusePath();
  if (!p) return;
  try { require('fs').unlinkSync(p); } catch {}
}

function _cfStr(s) {
  // NULL allocator — koffi takes JS null for a null pointer.
  return _CFStringCreateWithCString(null, s, kCFStringEncodingUTF8);
}

function _init() {
  if (_dead) return false;
  if (_loaded) return true;
  if (process.platform !== 'darwin') return false;
  if (_fuseTripped()) {
    console.warn('[mac-ax] DISABLED — a previous run did not return from the AX probe. QuickDot falls back to mouse placement.');
    _dead = true;
    return false;
  }
  try { _koffi = require('koffi'); } catch { return false; }
  try {
    const ax = _koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
    // Out-parameter shape for every CFTypeRef* — koffi fills element 0 of an
    // array with an opaque pointer. Nothing is ever narrowed to a double.
    _OutRef = _koffi.out(_koffi.pointer('void *'));

    // Boolean AXIsProcessTrusted(void)
    _AXIsProcessTrusted = ax.func('AXIsProcessTrusted', 'bool', []);
    // AXUIElementRef AXUIElementCreateSystemWide(void)
    _AXUIElementCreateSystemWide = ax.func('AXUIElementCreateSystemWide', 'void *', []);
    // AXError AXUIElementCopyAttributeValue(AXUIElementRef, CFStringRef, CFTypeRef *)
    _AXUIElementCopyAttributeValue = ax.func('AXUIElementCopyAttributeValue', 'int',
      ['void *', 'void *', _OutRef]);
    // AXError AXUIElementCopyParameterizedAttributeValue(AXUIElementRef, CFStringRef,
    //   CFTypeRef parameter, CFTypeRef *result)
    _AXUIElementCopyParameterizedAttributeValue = ax.func('AXUIElementCopyParameterizedAttributeValue', 'int',
      ['void *', 'void *', 'void *', _OutRef]);
    // AXError AXUIElementIsAttributeSettable(AXUIElementRef, CFStringRef, Boolean *)
    _AXUIElementIsAttributeSettable = ax.func('AXUIElementIsAttributeSettable', 'int',
      ['void *', 'void *', 'void *']);
    // Boolean AXValueGetValue(AXValueRef, AXValueType, void *)  — struct out via Buffer
    _AXValueGetValue = ax.func('AXValueGetValue', 'bool', ['void *', 'uint32', 'void *']);
    // AXValueRef AXValueCreate(AXValueType, const void *)
    _AXValueCreate = ax.func('AXValueCreate', 'void *', ['uint32', 'void *']);
    // AXError AXUIElementCopyElementAtPosition(AXUIElementRef app, float x,
    //   float y, AXUIElementRef *element)   — FLOATS, not doubles.
    _AXUIElementCopyElementAtPosition = ax.func('AXUIElementCopyElementAtPosition', 'int',
      ['void *', 'float', 'float', _OutRef]);
    // AXError AXUIElementGetPid(AXUIElementRef, pid_t *) — the pid the element
    // already holds; nothing is sent to its app.
    _AXUIElementGetPid = ax.func('AXUIElementGetPid', 'int', ['void *', _koffi.out(_koffi.pointer('int'))]);

    const cf = _koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
    _CFStringCreateWithCString = cf.func('CFStringCreateWithCString', 'void *', ['void *', 'str', 'uint32']);
    _CFStringGetLength         = cf.func('CFStringGetLength', 'long', ['void *']);
    _CFStringGetCString        = cf.func('CFStringGetCString', 'bool', ['void *', 'void *', 'long', 'uint32']);
    _CFRelease                 = cf.func('CFRelease', 'void', ['void *']);

    _kFocused        = _cfStr('AXFocusedUIElement');
    _kSelText        = _cfStr('AXSelectedText');
    _kSelRange       = _cfStr('AXSelectedTextRange');
    _kBoundsForRange = _cfStr('AXBoundsForRange');
    _kValue          = _cfStr('AXValue');
    _kRole           = _cfStr('AXRole');
    _kSelMarkerRange       = _cfStr('AXSelectedTextMarkerRange');
    _kStringForMarkerRange = _cfStr('AXStringForTextMarkerRange');
    _kBoundsForMarkerRange = _cfStr('AXBoundsForTextMarkerRange');
    _kFocusedApp     = _cfStr('AXFocusedApplication');
    _kFocusedWindow  = _cfStr('AXFocusedWindow');
    _kTitle          = _cfStr('AXTitle');
    _kPosition       = _cfStr('AXPosition');
    _kSize           = _cfStr('AXSize');
    _kDescription    = _cfStr('AXDescription');
    _kSubrole        = _cfStr('AXSubrole');
    _kStringForRange = _cfStr('AXStringForRange');
    if (!_kFocused || !_kSelText || !_kSelRange || !_kBoundsForRange || !_kValue || !_kRole) return false;

    _loaded = true;
    return true;
  } catch (e) {
    console.warn('[mac-ax] FFI init failed:', e && e.message);
    return false;
  }
}

/**
 * Read one CFTypeRef attribute. Returns an OPAQUE koffi pointer, or null.
 *
 * The out-parameter comes back through koffi's array form specifically so the
 * pointer is never materialised as a JS number — see the POINTERS header.
 */
function _copyAttr(el, attrCf) {
  if (!el || !attrCf) return null;
  const out = [null];
  const err = _AXUIElementCopyAttributeValue(el, attrCf, out);
  if (err !== 0) return null;
  return out[0] || null;
}

function _release(ref) { if (ref) { try { _CFRelease(ref); } catch {} } }

/**
 * Can this attribute be written?
 *
 * THREE-VALUED, and the third value is the point: `null` means the element does
 * not implement the question at all, which is different from answering "no".
 * An app that says false has told us something; an app that errors has not, and
 * only the latter deserves a guess from the role.
 */
function _settable(el, attrCf) {
  if (!el || !attrCf) return null;
  const out = Buffer.alloc(1);
  try {
    const err = _AXUIElementIsAttributeSettable(el, attrCf, out);
    if (err !== 0) return null;
    return out[0] !== 0;
  } catch { return null; }
}

// Roles that are text inputs by construction. Consulted ONLY when the settable
// probe could not answer — a read-only AXTextField would otherwise be called
// editable, and the replace action would fail silently against it.
const EDITABLE_ROLES = /^AX(TextField|TextArea|ComboBox|SearchField)$/;

/**
 * Is the focused element writable?
 *
 * AXSelectedText first, because "can I replace the selection?" is the exact
 * capability a rewrite action needs. AXValue second, for the apps that expose a
 * writable value but no settable selection. Role last, and only when neither
 * answered.
 */
function _readEditable(focused) {
  const sel = _settable(focused, _kSelText);
  if (sel === true) return true;
  const val = _settable(focused, _kValue);
  if (val === true) return true;
  if (sel === false || val === false) return false;   // it answered, and said no
  let roleRef = null;
  try {
    roleRef = _copyAttr(focused, _kRole);
    return EDITABLE_ROLES.test(_cfToString(roleRef));
  } catch { return false; } finally { _release(roleRef); }
}

/** CFStringRef → JS string. */
function _cfToString(ref) {
  if (!ref) return '';
  let len = 0;
  try { len = Number(_CFStringGetLength(ref)) || 0; } catch { return ''; }
  if (len <= 0) return '';
  // Worst case 4 UTF-8 bytes per UTF-16 unit, plus the terminator.
  const size = Math.min(MAX_TEXT_BYTES, len * 4 + 1);
  const buf = Buffer.alloc(size);
  let ok = false;
  try { ok = _CFStringGetCString(ref, buf, size, kCFStringEncodingUTF8); } catch { return ''; }
  if (!ok) return '';
  const nul = buf.indexOf(0);
  return buf.toString('utf8', 0, nul === -1 ? size : nul);
}

/**
 * ── WEB CONTENT: THE SELECTION IS A TEXT MARKER RANGE ───────────────────────
 * Chrome, Safari and every Electron app render their page content into a web
 * area that does NOT implement AXSelectedText. Asking for it returns an AX
 * error, which this module honestly reported as `{unreadable}` — and QuickDot
 * reads unreadable as "there may well be a selection", so it showed a dot for
 * ANY double-click in a browser, over text or not. That is the whole of "the
 * dot appears when I double-click on anything".
 *
 * WebKit's accessibility exposes the selection as AXSelectedTextMarkerRange
 * instead: an opaque range we can turn into a string (AXStringForTextMarkerRange)
 * and a rect (AXBoundsForTextMarkerRange) with two parameterized calls. Both
 * are answered by Chrome and Safari, so a browser becomes DEFINITIVE — real
 * text, or a real "nothing selected" — rather than a guess.
 *
 * Returns the same three-way shape as readSelection, or undefined when this
 * element does not speak markers at all (so the caller keeps its own answer).
 */
function _readMarkerSelection(focused) {
  if (!_kSelMarkerRange || !_kStringForMarkerRange) return undefined;
  let range = null, cfText = null, axRect = null;
  try {
    range = _copyAttr(focused, _kSelMarkerRange);
    if (!range) return undefined;   // not a marker-based element — not our case

    const strOut = [null];
    if (_AXUIElementCopyParameterizedAttributeValue(focused, _kStringForMarkerRange, range, strOut) !== 0) {
      return undefined;
    }
    cfText = strOut[0] || null;
    // A marker element that answers with an EMPTY string is telling us there is
    // no selection — definitive, and the reason a double-click on a browser's
    // empty margin no longer pops a dot.
    const text = cfText ? _cfToString(cfText) : '';
    if (!text) return null;

    // via 'marker': the geometry below is a bounding box, not the last
    // character's; QuickDot decides from the gesture what to make of it
    // (lib/quickDotPlace.js macSelectionEnd).
    const out = { text, editable: _readEditable(focused), endX: null, centerY: null, via: 'marker', box: null };

    // Geometry is best-effort: the text alone already beats a mouse guess.
    // NOTE this is the range's BOUNDING BOX, so for a selection that wraps we
    // deliberately do not use its right edge — see the CFRange path below for
    // why that would be confidently wrong. A single-line selection (the common
    // double-click) is exactly the case where the box IS the last character.
    if (_kBoundsForMarkerRange) {
      const rectOut = [null];
      if (_AXUIElementCopyParameterizedAttributeValue(focused, _kBoundsForMarkerRange, range, rectOut) === 0) {
        axRect = rectOut[0] || null;
        const rectBuf = Buffer.alloc(32);
        if (axRect && _AXValueGetValue(axRect, kAXValueCGRectType, rectBuf)) {
          const x = rectBuf.readDoubleLE(0), y = rectBuf.readDoubleLE(8);
          const w = rectBuf.readDoubleLE(16), h = rectBuf.readDoubleLE(24);
          if ([x, y, w, h].every(Number.isFinite) && h > 0) out.box = { x, y, w, h };
          // One line tall ⇒ the box's right edge IS where the text stops.
          if ([x, y, w, h].every(Number.isFinite) && h > 0 && h < 60) {
            out.endX = Math.round(x + w);
            out.centerY = Math.round(y + h / 2);
          }
        }
      }
    }
    return out;
  } catch { return undefined; } finally {
    _release(axRect); _release(cfText); _release(range);
  }
}

// Roles that ARE editable/selectable text, and nothing else.
//
// DELIBERATELY TIGHT. The first version also allowed Group, ScrollArea, List,
// Cell, Row, WebArea and Unknown — which is what the deepest element at a point
// resolves to over the EMPTY parts of almost every window, so a drag or
// double-click on blank space still passed as "texty" and the dot appeared on
// nothing. The element under actual selectable text resolves to one of these
// leaf roles; blank chrome resolves to a container, which is now correctly a
// "no". A link or a heading is excluded on purpose: those are read via
// AXSelectedText / the marker range directly and never reach this fallback.
const TEXTY_ROLES = /^AX(StaticText|TextField|TextArea|TextView|ComboBox|SearchField)$/;

/**
 * Is the thing under (x, y) selectable TEXT?
 *
 * The last line of defence for the case AX cannot read the selection itself:
 * QuickDot's gesture fallback would otherwise treat ANY drag-or-double-click as
 * a selection, which is the whole "the dot appears on anything" report. The
 * element under the cursor decides — real text vs. an image, a button, blank
 * space, a scroll view.
 *
 * @returns {boolean|null} true = selectable text; false = definitely not;
 *          null = could not ask (no Accessibility grant, or the app answered
 *          nothing). The caller requires a POSITIVE true — null must not show a
 *          dot, because "we cannot tell" is not "there is text".
 */
function pointIsTexty(x, y) {
  if (!_init()) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  let sysWide = null, el = null, roleRef = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    const out = [null];
    if (_AXUIElementCopyElementAtPosition(sysWide, x, y, out) !== 0) return null;
    el = out[0] || null;
    if (!el) return null;
    roleRef = _copyAttr(el, _kRole);
    if (!roleRef) return null;
    const role = _cfToString(roleRef);
    if (!role) return null;
    return TEXTY_ROLES.test(role);
  } catch (e) {
    console.warn('[mac-ax] point probe failed:', e && e.message);
    return null;
  } finally {
    _release(roleRef); _release(el); _release(sysWide);
  }
}

/**
 * The current selection, and where its last character ends.
 *
 * @returns {{text: string, endX: number, centerY: number}|null}
 *          null whenever anything is unavailable — no Accessibility grant, a
 *          focused element that exposes no text, an empty selection, or an app
 *          that answers AXSelectedTextRange but not AXBoundsForRange. Every one
 *          of those is a normal Tuesday, not an error: the caller falls back.
 */
function readSelection() {
  // UNREADABLE, not "no selection": a disabled AX path (fuse tripped, or FFI
  // could not load) means we cannot see ANY app's selection — the caller must
  // fall back to the gesture and read the text lazily at action time, exactly
  // like a web view. Returning null here made QuickDot treat it as "empty" and
  // show no dot at all whenever the fuse was tripped (issue: no dot on select).
  if (!_init()) return { unreadable: true };
  if (!_armed && _returned < FUSE_SETTLE_PROBES) { _armFuse(); _armed = true; }

  let sysWide = null, focused = null, cfText = null, axRange = null, lastCharVal = null, axRect = null;
  try {
    // UNREADABLE, not "no selection": without the grant we cannot see ANY
    // app's selection, so the caller should fall back to the gesture (and read
    // the text lazily at action time) rather than assume nothing is selected.
    if (!_AXIsProcessTrusted()) return { unreadable: true };   // no Accessibility grant

    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return { unreadable: true };
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return { unreadable: true };   // not AX-aware (e.g. a web view)

    // The text first: if there is no selection there is nothing to place a dot
    // beside, and the two geometry calls below are wasted.
    // Editability is read from the SAME focused element as the text, in the
    // same probe. The old path fired a separate async osascript that could
    // resolve after the picker had already read the answer.
    const editable = _readEditable(focused);

    cfText = _copyAttr(focused, _kSelText);
    // A NULL here is an AX ERROR — the focused element does not implement
    // AXSelectedText at all (Chrome/web content, some Electron views). Before
    // giving up, ask the way WEB CONTENT answers: a text marker range. That
    // turns most browsers from "unreadable" (⇒ a dot on every double-click)
    // into a definitive yes or no.
    if (cfText === null) {
      const marked = _readMarkerSelection(focused);
      // A real string, or a real "nothing selected" — either way, definitive.
      if (marked !== undefined) return marked;
      return { unreadable: true };
    }
    const text = _cfToString(cfText);
    // A readable element that is genuinely empty is a DEFINITIVE "no selection":
    // null (not unreadable) tells the caller to show nothing, so an ordinary
    // empty-space or caret-placing drag in a text app never pops a stray dot.
    if (!text) return null;

    axRange = _copyAttr(focused, _kSelRange);
    if (!axRange) return { text, editable, endX: null, centerY: null, via: 'range' };
    const rangeBuf = Buffer.alloc(16);          // CFRange { CFIndex location, length } on LP64
    if (!_AXValueGetValue(axRange, kAXValueCFRangeType, rangeBuf)) {
      return { text, editable, endX: null, centerY: null, via: 'range' };
    }
    const loc = Number(rangeBuf.readBigInt64LE(0));
    const len = Number(rangeBuf.readBigInt64LE(8));
    if (!(len > 0)) return { text, editable, endX: null, centerY: null, via: 'range' };

    // ── THE LAST CHARACTER, NOT THE WHOLE SELECTION ────────────────────────
    // Asking for the bounds of the entire range returns its BOUNDING BOX. For
    // anything that wraps, the box's right edge is the end of the widest line —
    // which is not where the text stops, and is exactly the sort of confidently
    // wrong placement this module exists to remove.
    const lastBuf = Buffer.alloc(16);
    lastBuf.writeBigInt64LE(BigInt(loc + len - 1), 0);
    lastBuf.writeBigInt64LE(1n, 8);
    lastCharVal = _AXValueCreate(kAXValueCFRangeType, lastBuf);
    if (!lastCharVal) return { text, editable, endX: null, centerY: null, via: 'range' };

    const rectOut = [null];
    const err = _AXUIElementCopyParameterizedAttributeValue(
      focused, _kBoundsForRange, lastCharVal, rectOut);
    if (err !== 0) return { text, editable, endX: null, centerY: null, via: 'range' };
    axRect = rectOut[0] || null;
    if (!axRect) return { text, editable, endX: null, centerY: null, via: 'range' };

    const rectBuf = Buffer.alloc(32);           // CGRect { origin{x,y}, size{w,h} } — 4 doubles
    if (!_AXValueGetValue(axRect, kAXValueCGRectType, rectBuf)) {
      return { text, editable, endX: null, centerY: null, via: 'range' };
    }
    const x = rectBuf.readDoubleLE(0);
    const y = rectBuf.readDoubleLE(8);
    const w = rectBuf.readDoubleLE(16);
    const h = rectBuf.readDoubleLE(24);
    if (![x, y, w, h].every(Number.isFinite)) return { text, editable, endX: null, centerY: null, via: 'range' };

    // AX reports screen coordinates with a TOP-LEFT origin — the same space
    // Electron's screen API uses on macOS, so no flip is needed.
    // via 'range': the LAST CHARACTER's own box — exact, on any line.
    return { text, editable, endX: Math.round(x + w), centerY: Math.round(y + h / 2), via: 'range' };
  } catch (e) {
    console.warn('[mac-ax] probe failed:', e && e.message);
    return { unreadable: true };
  } finally {
    _release(axRect); _release(lastCharVal); _release(axRange);
    _release(cfText); _release(focused); _release(sysWide);
    // Returning AT ALL is what the fuse tests — the answer's usefulness is
    // beside the point. Clear only once several probes have come back, since
    // whether this crashes depends on the focused app's string, not on which
    // probe it is.
    if (_armed && ++_returned >= FUSE_SETTLE_PROBES) { _clearFuse(); _armed = false; }
  }
}

/** Is the AX path usable at all? Cheap; used to decide whether to try. */
function isAvailable() {
  if (!_init()) return false;
  try { return !!_AXIsProcessTrusted(); } catch { return false; }
}

/**
 * Arm the fuse from the last session's clean/dirty verdict — the SAME outcome
 * backdrop.noteLaunchOutcome consumes (main.js).
 *
 * The fuse marker is written before the first probe and only cleared after 8
 * settle without incident, so a graceful quit (or a dev Ctrl+C) in between
 * leaves it behind and DISABLES AX on the next launch even though nothing
 * crashed. That is a false trip: the AX probe only takes the process down with
 * a segfault, which shows up as a DIRTY session. So a clean previous session
 * clears the marker (the probe plainly did not crash); a dirty one keeps it.
 */
function noteLaunchOutcome(outcome) {
  try {
    if (outcome && outcome.prevClean === true) { _clearFuse(); _dead = false; }
  } catch {}
}

/**
 * The focused window's title, or null. QuickDot uses it to recognise editors
 * that draw their text on a canvas (Google Docs / Sheets / Slides), where the
 * focused element is a hidden input whose selection and geometry are not the
 * user's. In a browser this is the tab's title.
 */
function focusedWindowTitle() {
  if (!_init() || !_kFocusedApp || !_kFocusedWindow || !_kTitle) return null;
  let sysWide = null, app = null, win = null, title = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    app = _copyAttr(sysWide, _kFocusedApp);
    if (!app) return null;
    win = _copyAttr(app, _kFocusedWindow);
    if (!win) return null;
    title = _copyAttr(win, _kTitle);
    return title ? (_cfToString(title) || null) : null;
  } catch { return null; }
  finally { _release(title); _release(win); _release(app); _release(sysWide); }
}

/**
 * The focused window's frame, { x, y, w, h } in screen points with a TOP-LEFT
 * origin (the same space as the selection geometry above), or null. QuickDot
 * uses it to refuse a selection end point that lies outside the app's window,
 * which some apps (Electron ones especially) report.
 */
function focusedWindowFrame() {
  if (!_init() || !_kFocusedApp || !_kFocusedWindow || !_kPosition || !_kSize) return null;
  let sysWide = null, app = null, win = null, pos = null, size = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    app = _copyAttr(sysWide, _kFocusedApp);
    if (!app) return null;
    win = _copyAttr(app, _kFocusedWindow);
    if (!win) return null;
    pos = _copyAttr(win, _kPosition);
    size = _copyAttr(win, _kSize);
    if (!pos || !size) return null;
    const pb = Buffer.alloc(16), sb = Buffer.alloc(16);   // CGPoint / CGSize — 2 doubles each
    if (!_AXValueGetValue(pos, kAXValueCGPointType, pb) || !_AXValueGetValue(size, kAXValueCGSizeType, sb)) return null;
    const f = { x: pb.readDoubleLE(0), y: pb.readDoubleLE(8), w: sb.readDoubleLE(0), h: sb.readDoubleLE(8) };
    return [f.x, f.y, f.w, f.h].every(Number.isFinite) && f.w > 0 && f.h > 0 ? f : null;
  } catch { return null; }
  finally { _release(size); _release(pos); _release(win); _release(app); _release(sysWide); }
}

/**
 * The name of the app in front, the one with the keyboard ("Google Chrome",
 * "Messages"), or null when accessibility cannot say.
 *
 * A dictation pastes back into this app. It used to come only from an
 * osascript asking System Events, launched at the hotkey with a 600 ms limit;
 * a slow start (a cold System Events, a busy Mac) killed it, the answer from
 * an EARLIER dictation stayed in place, and the text was pasted into that app
 * instead of the Gmail reply the user had just clicked into (2026-10-24).
 * One attribute of the system-wide element, answered in a millisecond.
 */
function frontmostAppName() {
  if (!_init() || !_kFocusedApp || !_kTitle) return null;
  let sysWide = null, app = null, title = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    app = _copyAttr(sysWide, _kFocusedApp);
    if (!app) return null;
    title = _copyAttr(app, _kTitle);
    return title ? (_cfToString(title) || null) : null;
  } catch { return null; }
  finally { _release(title); _release(app); _release(sysWide); }
}

/**
 * The pid of the app in front, read in this process: the system-wide element's
 * focused application, then the pid that element holds. Unlike
 * frontmostAppName, nothing here asks the app itself for anything (its title
 * is not read), so it launches no process and an app that is busy is not
 * interrupted. null when it cannot say: no Accessibility grant, nothing in
 * front, or the binding unavailable.
 *
 * The front-app check (lib/focusTracker.js) asks it every half second to learn
 * whether the app in front changed, before it launches its AppleScript.
 */
function frontmostPid() {
  if (!_init() || !_kFocusedApp || !_AXUIElementGetPid) return null;
  let sysWide = null, app = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    app = _copyAttr(sysWide, _kFocusedApp);
    if (!app) return null;
    const out = [0];
    if (_AXUIElementGetPid(app, out) !== 0) return null;
    const pid = Number(out[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
  finally { _release(app); _release(sysWide); }
}

/**
 * Up to `max` characters just BEFORE the caret in the focused field: '' at
 * the very start of a field, null when accessibility cannot say (no grant,
 * nothing focused, an element without a caret or that will not hand back a
 * range of its text).
 *
 * Dictation reads it to decide its first letter: a capital to start a
 * sentence, lowercase to carry one on (server/dictationCase.js). It used to
 * read the field's whole value and take its END, which is the text AFTER the
 * caret whenever the caret is not at the end: a Gmail reply's signature and
 * quoted thread. A field ending in "Sami" or "wrote:" made every reply start
 * in lowercase.
 *
 * Only the stretch before the caret is copied (AXStringForRange), never the
 * whole document.
 */
function textBeforeCaret(max = 500) {
  if (!_init() || !_kStringForRange) return null;
  let sysWide = null, focused = null, axRange = null, want = null, str = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return null;
    axRange = _copyAttr(focused, _kSelRange);
    if (!axRange) return null;
    const rangeBuf = Buffer.alloc(16);          // CFRange { CFIndex location, length } on LP64
    if (!_AXValueGetValue(axRange, kAXValueCFRangeType, rangeBuf)) return null;
    const loc = Number(rangeBuf.readBigInt64LE(0));
    if (!Number.isSafeInteger(loc) || loc < 0) return null;
    if (loc === 0) return '';
    const start = Math.max(0, loc - Math.max(1, max));
    const wantBuf = Buffer.alloc(16);
    wantBuf.writeBigInt64LE(BigInt(start), 0);
    wantBuf.writeBigInt64LE(BigInt(loc - start), 8);
    want = _AXValueCreate(kAXValueCFRangeType, wantBuf);
    if (!want) return null;
    const out = [null];
    if (_AXUIElementCopyParameterizedAttributeValue(focused, _kStringForRange, want, out) !== 0) return null;
    str = out[0] || null;
    if (!str) return null;
    return _cfToString(str);
  } catch { return null; }
  finally { _release(str); _release(want); _release(axRange); _release(focused); _release(sysWide); }
}

/**
 * The frame of the element that has the keyboard (an app's Find field, say),
 * in screen points with a top-left origin, or null. QuickMind Assistant's hand
 * points at it while it searches, so the user can see where it is working.
 */
function focusedFrame() {
  if (!_init() || !_kPosition || !_kSize) return null;
  let sysWide = null, focused = null, pos = null, size = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return null;
    pos = _copyAttr(focused, _kPosition);
    size = _copyAttr(focused, _kSize);
    if (!pos || !size) return null;
    const pb = Buffer.alloc(16), sb = Buffer.alloc(16);
    if (!_AXValueGetValue(pos, kAXValueCGPointType, pb) || !_AXValueGetValue(size, kAXValueCGSizeType, sb)) return null;
    const f = { x: pb.readDoubleLE(0), y: pb.readDoubleLE(8), w: sb.readDoubleLE(0), h: sb.readDoubleLE(8) };
    return [f.x, f.y, f.w, f.h].every(Number.isFinite) && f.w > 0 && f.h > 0 ? f : null;
  } catch { return null; }
  finally { _release(size); _release(pos); _release(focused); _release(sysWide); }
}

/**
 * Is the element that has the keyboard writable? true, false, or null (no
 * grant, nothing focused, or the app did not answer). QuickMind Assistant asks
 * before it pastes or replaces text, so it never types blind into whatever
 * happens to have focus. readSelection answers this only when text is
 * selected; this answers it for a bare caret.
 */
function focusedEditable() {
  if (!_init()) return null;
  let sysWide = null, focused = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return null;
    return _readEditable(focused);
  } catch { return null; }
  finally { _release(focused); _release(sysWide); }
}

/**
 * The focused element's role and subrole ("AXTextField", "AXSearchField"…),
 * or null when accessibility cannot say. QuickMind Assistant checks it before
 * typing into an app's Find field, so text it searches for never lands in the
 * document itself.
 */
function focusedRole() {
  if (!_init()) return null;
  let sysWide = null, focused = null, roleRef = null, subRef = null;
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    focused = _copyAttr(sysWide, _kFocused);
    if (!focused) return null;
    roleRef = _copyAttr(focused, _kRole);
    subRef = _kSubrole ? _copyAttr(focused, _kSubrole) : null;
    return { role: _cfToString(roleRef) || '', subrole: _cfToString(subRef) || '' };
  } catch { return null; }
  finally { _release(subRef); _release(roleRef); _release(focused); _release(sysWide); }
}

/**
 * The element at a screen point: its role, title and description (all
 * CFStrings; AXValue is not read, it can be a number), or null. QuickMind
 * Assistant reads it before each click, so a Send button is known by what it
 * says, not only by what the model called it.
 */
function elementAt(x, y) {
  if (!_init()) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  let sysWide = null, el = null;
  const refs = [];
  try {
    if (!_AXIsProcessTrusted()) return null;
    sysWide = _AXUIElementCreateSystemWide();
    if (!sysWide) return null;
    const out = [null];
    if (_AXUIElementCopyElementAtPosition(sysWide, x, y, out) !== 0) return null;
    el = out[0] || null;
    if (!el) return null;
    const str = (key) => {
      if (!key) return '';
      const r = _copyAttr(el, key);
      if (!r) return '';
      refs.push(r);
      return _cfToString(r) || '';
    };
    return { role: str(_kRole), title: str(_kTitle), description: str(_kDescription) };
  } catch (e) {
    console.warn('[mac-ax] element probe failed:', e && e.message);
    return null;
  } finally {
    for (const r of refs) _release(r);
    _release(el); _release(sysWide);
  }
}

module.exports = { readSelection, isAvailable, noteLaunchOutcome, pointIsTexty, focusedWindowTitle, focusedWindowFrame };
// QuickMind Assistant's probes (ADR 0025): is the caret in something writable,
// and what is under a click.
module.exports.focusedEditable = focusedEditable;
module.exports.elementAt = elementAt;
module.exports.focusedRole = focusedRole;
// Dictation: the app to paste back into, and what is before the caret.
module.exports.frontmostAppName = frontmostAppName;
// The front-app check: has the app in front changed? (no process, no app asked)
module.exports.frontmostPid = frontmostPid;
module.exports.textBeforeCaret = textBeforeCaret;
module.exports.focusedFrame = focusedFrame;
