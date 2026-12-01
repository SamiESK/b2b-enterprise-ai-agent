'use strict';

/**
 * magicDot.js — IPC handlers for the magic dot feature.
 *
 * When the user highlights text anywhere on their computer, a small green dot
 * appears near the cursor. Clicking/hovering expands it into a mini AI chat
 * about the highlighted text. The response can be typed back, copied, or
 * continued in the full strip.
 */

const { ipcMain, BrowserWindow, screen, clipboard, globalShortcut } = require('electron');
const path = require('path');
const state = require('../lib/appState');
const windowManager = require('../lib/windowManager');
const backdrop = require('../lib/backdrop');
const { dotCentre, watchDotHover } = require('../lib/quickDotHover');
const { implausibleEnd, firstPlausible, dragEnd, macSelectionEnd } = require('../lib/quickDotPlace');
const { buildTransformCommand, readTransformResult } = require('../lib/transformCommand');
const { createPromptSave } = require('../lib/quickdotPromptSave');
const _isMac = process.platform === 'darwin';

// The picker's rounded-corner radius (matches magic-dot.html `.picker`).
const _DOT_GLASS_RADIUS = 10;
// Re-assert the native mask to the LIVE window rect (w/h omitted → the native
// side resolves them from the current client rect). Called on every resize so
// the glass tracks the picker as it grows/shrinks.
function _reshapeDotGlass() {
  const win = state.magicDotWindow;
  if (!_isMac || !win || win.isDestroyed()) return;
  if (!backdrop.isNativeShape(win)) return;
  try { backdrop.setShape(win, { x: 0, y: 0, radius: _DOT_GLASS_RADIUS }); } catch {}
}

// Apply native glass to the QuickDot window WHILE the picker is open, and remove
// it when collapsed. The window is mostly transparent (a tiny click-through dot
// in the corner) until the picker expands to fill it — so acrylic must toggle,
// or a frosted rectangle would sit behind the bare dot. Matches the acrylic
// strategy used for the notification / memory / context-picker windows.
function _setMagicDotGlass(on) {
  const win = state.magicDotWindow;
  if (!win || win.isDestroyed()) return;
  try {
    // macOS: use the NATIVE backdrop engine (NSVisualEffectView + CALayer mask),
    // NOT Electron's setVibrancy. Both give real blur, but Electron's setVibrancy
    // installs a sibling effect view that ends up ABOVE the web content the moment
    // the window becomes the KEY window — which it must, on a click, to stop that
    // click summoning the main app — leaving the picker as empty glass. The native
    // engine masks a single effect view that stays BEHIND the content (the strip,
    // notif and context-picker windows all use it), so it survives becoming key
    // and every resize without blanking. The shape is re-asserted on resize by
    // _reshapeDotGlass.
    if (_isMac) {
      if (on) {
        let attached = null;
        if (!backdrop.isNativeShape(win)) {
          attached = backdrop.attach(win, { material: 'acrylic', shape: { x: 0, y: 0, radius: _DOT_GLASS_RADIUS } });
        }
        const mat = backdrop.setMaterial(win, 'acrylic');
        // THE SHADE, INSIDE THE GLASS. The material alone is the system
        // `popover` effect, which follows the OS appearance: in Light Mode over
        // a white page it is a pale grey sheet, and the picker's white text
        // vanished on it ("its transparent like this and not the glass/acrylic
        // fix we did"). The strip and every anchored popover paint the tint
        // slider's colour into their glass (backdrop.applyNativeTint); the dot
        // never did. The native side remembers the colour across the
        // collapse → expand material toggle (`none` drops the layer with the
        // view; the next build re-adds it), so once per window is enough.
        const tinted = backdrop.applyNativeTint(win);
        if ((attached && attached.ok === false) || (mat && mat.ok === false) || !tinted) {
          console.warn('[quickdot] glass:', JSON.stringify({ attach: attached, material: mat, tinted }));
        }
        _reshapeDotGlass();
      } else if (backdrop.isNativeShape(win)) {
        // Keep the attachment + mask; just drop the material so the bare collapsed
        // dot isn't a frosted rectangle. Re-enabled instantly on the next expand.
        backdrop.setMaterial(win, 'none');
      }
      return;
    }
    if (on) windowManager.applyAcrylic(win);
    else windowManager.clearAcrylic(win);
  } catch (_e) { /* glass is best-effort — CSS fallback still renders the panel */ }
}

const MAGIC_DOT_ENABLED = process.env.MAGIC_DOT_ENABLED !== 'false';
const MIN_SELECTION_LENGTH = 1;     // minimum chars to trigger the dot
const SELECTION_DELAY_MS   = 200;   // wait after mouse-up before checking selection
const DOT_W = 300, DOT_H = 500;    // window size for QuickDot picker (auto-shrinks to content after load)

// Polish, Shorten, Explain (lib/quickdotDefaults.js, the app's copy of
// server/quickdotDefaults.js), in the shape the picker reads.
const DEFAULT_QUICKDOT_PROMPTS = require('../lib/quickdotDefaults').DEFAULT_PROMPTS.map((p) => ({
  id: p.id, name: p.name, description: p.description, shortcut: p.shortcut, prompt: p.prompt,
  isBuiltin: true, settings: p.settings, kind: (p.settings && p.settings.kind) || 'replace',
}));
// The same swap the server makes, on the cached list, so the app shows the new
// presets before its first sync (and offline). Untouched ones only.
function _retireCachedPresets(store) {
  try {
    const list = store.get('quickDotPrompts', null);
    if (!Array.isArray(list)) return;
    const plan = require('../lib/quickdotDefaults').planRetirement(list);
    if (!plan.length) return;
    const next = list.map((p) => {
      const hit = plan.find((x) => x.from === p);
      if (!hit) return p;
      const d = DEFAULT_QUICKDOT_PROMPTS.find((q) => q.id === hit.to.id);
      return { ...d, shortcut: p.shortcut, position: p.position };
    });
    store.set('quickDotPrompts', next);
    console.log(`[quickdot] presets: ${plan.map((x) => `${x.from.name} → ${x.to.name}`).join(', ')}`);
  } catch {}
}

let _selectionTimer = null;
let _scrollRetrackTimer = null; // debounce: re-anchor the dot to the selection after a scroll
let _scrollWatch = false;       // a selection is active and worth re-anchoring on scroll —
                                // stays true while the dot is scroll-hidden (text off-screen)
                                // so scrolling the text back into view re-shows it; cleared by
                                // any explicit dismiss (click away / deselect key / run).
let _lastSelectionText = '';   // dedup: prevents re-triggering on same selection
let _activeSelectionText = ''; // the text to send to the AI — never cleared until a new valid selection
// The selection's RICH form, when it was read through the clipboard from an app
// that puts HTML there (Google Docs, Word, Pages, Notion, mail). Sent to the
// model as Markdown so it sees the headings, emphasis, lists, checkboxes and
// tables, and the answer is pasted back as rich text (lib/richText.js).
let _activeSelectionHtml = '';
let _activeSelectionHtmlText = null; // the text that HTML was copied with (_selectionForModel)
let _lastResultRich = false;    // the last run worked on a rich selection → paste it rich
let _targetHwnd = null;        // hwnd of the app that had the selection — saved at capture time
let _mouseupHwnd = null;       // hwnd snapshot from GetForegroundWindow at mouseup time
let _isEditable = false;       // true when the selection is inside an editable control
// A decision the slow osascript probe must NOT overwrite when it lands (null =
// none). Set for Google Docs/Sheets/Slides, whose hidden input always reads
// selLen=0 and so "not editable"; reset at every new gesture.
let _editableOverride = null;
let _dotExpanded = false;      // true when the panel is open — blocks selection detection
let _dotCorner = null;         // {flipx,flip} — which window corner the collapsed dot sits in,
                               // so a click-to-dismiss hit-tests the small VISIBLE dot, not the
                               // big (mostly transparent) picker-sized window.
let _dotHovered = false;       // true when mouse is physically over the dot element
let _dotRunning = false;       // true when a prompt is being processed — blocks dismiss
let _sourceIsOwnWindow = false; // the selection was in a QuickMind window (see _handBackFocus)
let _checkBusy = false;        // concurrency guard: only one _checkSelection at a time
let _fadeOutTimer = null;      // interval handle for the dismiss fade-out animation
let _pendingSelectionRead = false; // true when the selection text wasn't captured up
                                   // front (non-UIA app) and must be read — possibly
                                   // via the clipboard — only when an action is picked

// macOS: is the HIGHLIGHTED TEXT editable? Runs osascript ASYNCHRONOUSLY (it's
// ~100-300ms — must never block the Electron main thread) and sets _isEditable
// when it resolves. The dot's Replace gating reads _isEditable at interaction
// time, by which point it's ready.
//
// `get role of` returns the AX role CONSTANT — "AXTextField", "AXTextArea",
// "AXComboBox" (no spaces) — not the spaced "role description". The pattern below
// allows optional whitespace so it matches both the AX constants and the
// human-readable descriptions. (The old pattern required literal spaces, so it
// never matched the AX constants → editability was always false on macOS.)
//
// Checking the focused element's ROLE alone isn't enough: focus and the actual
// highlighted selection are NOT the same thing. Slack/Discord/Mail deliberately
// leave their compose box AX-focused (blinking caret) while you drag-select a
// read-only message/email elsewhere — focus doesn't move just because you're
// selecting something else to copy it. That reported the read-only selection
// as editable the moment a compose box existed anywhere in the app. So also
// read the focused element's AXSelectedText: only trust its role when it's
// ALSO the element that actually owns the highlight (AXSelectedText is
// non-empty). If AXSelectedText is empty/unsupported, the highlight lives in a
// different, unfocused element — report non-editable rather than trusting a
// focused control that isn't the one being selected.
function _checkMacEditable() {
  // Sets _editablePromise so the picker (quickdot:get-prompts-filtered) can AWAIT
  // this before it decides the Replace/Read split — otherwise the osascript below
  // (~100-300ms) lands after the picker has already read _isEditable=false, and
  // every field looks non-editable (only Read prompts show). This is the ONLY
  // editability signal when the native AX probe is fused off (mac-ax DISABLED),
  // which is exactly when the bug showed up.
  _editablePromise = new Promise((resolve) => {
    try {
      // Read the FOCUSED element (via AXFocusedUIElement — `focused UI element`
      // does not parse on this macOS), then its AXRole, whether AXValue is
      // SETTABLE, and its AXSelectedText. Each read is in its own `try` so a
      // missing attribute can't abort the script. Variable names avoid `st`,
      // which AppleScript treats as a reserved token (it broke the parse).
      console.log('[magic-dot] editability: probing focused element via osascript…');
      require('child_process').exec(
        [
          `osascript`,
          `-e 'tell application "System Events"'`,
          `-e 'set theRole to ""'`,
          `-e 'set valSet to "false"'`,
          `-e 'set selTxt to ""'`,
          `-e 'try'`,
          `-e 'set fe to value of attribute "AXFocusedUIElement" of (first application process whose frontmost is true)'`,
          `-e 'try'`,
          `-e 'set theRole to (value of attribute "AXRole" of fe) as text'`,
          `-e 'end try'`,
          `-e 'try'`,
          `-e 'set valSet to (settable of attribute "AXValue" of fe) as text'`,
          `-e 'end try'`,
          `-e 'try'`,
          `-e 'set selTxt to (value of attribute "AXSelectedText" of fe) as text'`,
          `-e 'end try'`,
          `-e 'end try'`,
          `-e 'return theRole & "|" & valSet & "|" & selTxt'`,
          `-e 'end tell'`,
        ].join(' '),
        { timeout: 1500 },
        (err, stdout, stderr) => {
          try {
            if (err) {
              console.log(`[magic-dot] editability osascript ERROR: ${err.message} · stderr="${(stderr || '').trim()}"`);
              return; // leave _isEditable false
            }
            const out = (stdout || '').trim();
            const parts = out.split('|');
            const role = parts[0] || '';
            const valSettable = /true/i.test(parts[1] || '');
            const selText = parts.slice(2).join('|'); // selection may contain '|'
            // Editable = the focused element's AXValue is settable AND something is
            // actually selected in it. This is right for the general case: real text
            // inputs are settable; read-only web areas / static text are not.
            // KNOWN LIMIT — Messages: its compose field AND its read-only bubbles
            // expose IDENTICAL AX (both AXValue-settable, neither AXSelectedText-
            // settable), so nothing read from the FOCUSED element can tell them
            // apart. Getting that right needs the element UNDER THE CURSOR (a
            // position hit-test), which is the native AX path (mac-ax). Replace on a
            // read-only surface degrades to copy, so over-including is the safe way
            // to be wrong.
            _isEditable = _editableOverride !== null ? _editableOverride : (valSettable && selText.length > 0);
            console.log(`[magic-dot] macOS editability: ${_isEditable} (role="${role}", settable=${valSettable}, selLen=${selText.length})`);
          } finally { resolve(_isEditable); }
        }
      );
    } catch (e) { console.log(`[magic-dot] editability threw: ${e && e.message}`); resolve(_isEditable); }
  });
  return _editablePromise;
}
// What the model gets for the active selection: its Markdown form when it came
// from a rich app and actually has structure, else the plain text
// (lib/richText.js selectionForModel). The HTML counts only when it is the copy
// of THIS text: a selection read without the clipboard (UIAutomation, AX)
// leaves the last copy's HTML behind, and it was sent in place of the new
// selection, so another text came back and replaced the one selected.
function _selectionForModel() {
  const html = _activeSelectionHtmlText === _activeSelectionText ? _activeSelectionHtml : '';
  try { return require('../lib/richText').selectionForModel(_activeSelectionText, html); }
  catch { return { text: _activeSelectionText, rich: false }; }
}
// Put a result on the clipboard: as rich text (HTML + a readable plain form)
// when it came from a rich selection and carries structure, else verbatim.
function _writeResultToClipboard(text) {
  try {
    const f = require('../lib/richText').clipboardFlavours(text, { rich: _lastResultRich });
    if (f.html) { clipboard.write(f); return 'rich'; }
  } catch {}
  clipboard.writeText(text);
  return 'plain';
}
// Google Docs / Sheets / Slides, by the focused window's (tab's) title. See the
// canvas-editor note in _checkSelection.
const GOOGLE_CANVAS_TITLE = /\bGoogle (?:Docs|Sheets|Slides)\b/;
function _isGoogleCanvasEditor() {
  try {
    const t = require('../lib/macSelection').focusedWindowTitle();
    return !!t && GOOGLE_CANVAS_TITLE.test(t);
  } catch { return false; }
}
// Why a reported selection end cannot be where the selection ends, or null if
// it can (lib/quickDotPlace.js): (1) on a display, (2) inside the focused app's
// window where that is known, and (3) for a drag, vertically between where the
// drag started and where it ended (a line's slack either side); for a
// double-click, on the clicked line. Cmd+A has no gesture to compare with, so
// only (1) and (2). Both platforms, each in its own space: AX answers in
// Electron's DIP space on macOS; on Windows the probes and uiohook (the gesture)
// speak physical pixels, so the displays are measured in those.
function _endContext(source) {
  let win = null;
  if (_isMac) {
    try {
      const f = require('../lib/macSelection').focusedWindowFrame();
      if (f) win = { x: f.x, y: f.y, width: f.w, height: f.h };
    } catch {}
  }
  let displays = null;
  try {
    displays = screen.getAllDisplays().map(({ bounds }) =>
      (!_isMac && typeof screen.dipToScreenRect === 'function') ? screen.dipToScreenRect(null, bounds) : bounds);
  } catch {}
  return { source, bounds: _selectionBounds, gesture: _gesturePoint, displays, window: win };
}
function _implausibleEnd(x, y, source) {
  return implausibleEnd({ x, y }, _endContext(source));
}
let _mousedownPos = null;      // position of last mousedown (for drag detection)
let _selectionAnchor = null;   // preferred top-left for the dot window
let _selectionBounds = null;   // { leftX, rightX, topY, bottomY } of the selection rectangle
let _selectionEndPoint = null; // { x, centerY } in DIP — true end of the last selected
                               // line (UIA/caret). When set, the dot is placed neatly
                               // at the line end, centered; else we fall back to mouse.
let _gesturePoint = null;      // { x, y } PHYSICAL px of the gesture (mouse-up release
                               // / Ctrl+A cursor). Used to hit-test the selection and as
                               // the mouse-fallback anchor.
let _dragFrom = null;          // { x, y } where a drag was pressed (same space), or null —
                               // with _gesturePoint, which end of the drag the text ends at
let _editablePromise = null;   // in-flight editability probe — awaited lazily by the
                               // picker so it never blocks the dot from appearing.
let _lastClickTime = 0;        // timestamp of last mouseup (for double-click detection)
let _lastClickPos  = null;     // position of last mouseup
let _lastClipboardProbeTime = 0; // throttle: minimum 3s between clipboard-based probes
let _resizeAnim = null;        // interval handle for the in-flight auto-fit resize tween
let _fadeInTimer = null;       // interval handle for the in-flight scroll-reposition fade-in
let _dotHoverWatch = null;     // Windows: main's watch on the collapsed dot's hover (_watchDotHover)

// Smoothly tween the window from its CURRENT bounds to a target height (and Y,
// in flip mode) instead of snapping instantly — auto-fit resizes (list ↔
// loading ↔ done ↔ read-result) used to be a jarring instant jump even though
// the CONTENT inside was already animating (fade/scale). Any in-flight tween
// is cancelled first so rapid state changes (e.g. loading → done) don't fight
// each other.
const _EASE_OUT_CUBIC = (t) => 1 - Math.pow(1 - t, 3);
function _animateResize(win, targetY, targetH, duration = 180) {
  if (_resizeAnim) { clearInterval(_resizeAnim); _resizeAnim = null; }
  const start = win.getBounds();
  const dY = targetY - start.y, dH = targetH - start.height;
  if (Math.abs(dY) < 1 && Math.abs(dH) < 1) return; // already there — skip the tween entirely
  const t0 = Date.now();
  _resizeAnim = setInterval(() => {
    if (win.isDestroyed()) { clearInterval(_resizeAnim); _resizeAnim = null; return; }
    const t = Math.min(1, (Date.now() - t0) / duration);
    const e = _EASE_OUT_CUBIC(t);
    try {
      win.setBounds({
        x: start.x,
        y: Math.round(start.y + dY * e),
        width: start.width,
        height: Math.round(start.height + dH * e),
      });
    } catch {}
    _reshapeDotGlass(); // keep the native mask matched to the growing window
    if (t >= 1) { clearInterval(_resizeAnim); _resizeAnim = null; }
  }, 16);
}

// Smoothly fade the window's opacity back to 1 — used after a scroll re-anchor
// repositions an existing (hidden) dot window, so it reappears gently instead
// of snapping instantly back into view.
function _fadeIn(win, duration = 160) {
  if (_fadeInTimer) { clearInterval(_fadeInTimer); _fadeInTimer = null; }
  const t0 = Date.now();
  try { win.setOpacity(0); } catch {}
  _fadeInTimer = setInterval(() => {
    if (win.isDestroyed()) { clearInterval(_fadeInTimer); _fadeInTimer = null; return; }
    const t = Math.min(1, (Date.now() - t0) / duration);
    try { win.setOpacity(t); } catch {}
    if (t >= 1) { clearInterval(_fadeInTimer); _fadeInTimer = null; }
  }, 16);
}

/**
 * The prompt list: QuickDot's prompts, which are also Notes' own transforms
 * (ADR 0041). Registered in EVERY app, a company's too: a company's app has no
 * dot (lib/companyFeatures.js), and its people's custom transforms are saved
 * and listed through these same calls.
 *   quickdot:get-prompts          → the list, from the server (the cache offline)
 *   quickdot:save-prompt          → the list (the QuickDot page's presets)
 *   quickdot:save-prompt-checked  → { ok, prompts } | { ok:false, error, code }
 *                                   (Notes' transforms, the page's Create)
 *   quickdot:delete-prompt        → the list
 *   quickdot:reset-prompts        → the defaults
 * A save the server refused (Free's cap) is taken back out of the cache and
 * comes back with its reason; a write queued offline keeps the cache
 * (lib/quickdotPromptSave.js). `onChange` runs after each save and delete.
 */
function registerPromptList({ store, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI, onChange = () => {} }) {
  async function syncPromptsFromServer() {
    try {
      const prompts = await getQuickDotPromptsAPI();
      store.set('quickDotPrompts', prompts);
      return prompts;
    } catch {
      return store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    }
  }

  ipcMain.handle('quickdot:get-prompts', () => syncPromptsFromServer());

  const promptSave = createPromptSave({
    store,
    defaults: DEFAULT_QUICKDOT_PROMPTS,
    saveApi: saveQuickDotPromptAPI,
    deleteApi: deleteQuickDotPromptAPI,
    onChange: () => onChange(),
    log: (...a) => console.error(...a),
  });
  ipcMain.handle('quickdot:save-prompt', async (_, prompt) => (await promptSave.save(prompt)).prompts);
  ipcMain.handle('quickdot:save-prompt-checked', (_, prompt) => promptSave.save(prompt));
  ipcMain.handle('quickdot:delete-prompt', (_, { id }) => promptSave.remove(id));

  ipcMain.handle('quickdot:reset-prompts', async () => {
    store.set('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    try {
      const serverPrompts = await resetQuickDotPromptsAPI();
      store.set('quickDotPrompts', serverPrompts);
      return serverPrompts;
    } catch (err) {
      console.error('[quickdot] Failed to reset on server:', err.message);
      return DEFAULT_QUICKDOT_PROMPTS;
    }
  });

  return { syncPromptsFromServer };
}

function register(deps) {
  const { store, streamAICommand, streamQuickDot, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI } = deps;
  // Whether the dot is on: the stored switch, read through lib/companyPolicy.js.
  const _policy = require('../lib/companyPolicy');
  // Use the lean QuickDot endpoint when available; fall back to the command path.
  const _runStream = streamQuickDot || streamAICommand;
  // Untouched Prompt Engineer / Improve → Shorten / Explain in the cached list.
  _retireCachedPresets(store);

  // The prompt list, in every app (registerPromptList). A save or delete
  // re-registers the dot's preset hotkeys once the dot is set up below; an app
  // with no dot has none to follow.
  let _afterPromptChange = () => {};
  const { syncPromptsFromServer } = registerPromptList({
    store, getQuickDotPromptsAPI, saveQuickDotPromptAPI, deleteQuickDotPromptAPI, resetQuickDotPromptsAPI,
    onChange: () => _afterPromptChange(),
  });

  if (!MAGIC_DOT_ENABLED) return;
  // A COMPANY'S OWN APP HAS NO DOT (lib/companyFeatures.js, ADR 0037 addendum
  // 2026-11-08): nothing below runs there. No selection watch on every mouse-up
  // and key, no window, no preset hotkeys taken from other apps, no right-click
  // presets (state.listQuickDotPresets is never set, and windowManager offers
  // none). Its people keep their prompts as Notes' transforms, above.
  if (!require('../lib/companyFeatures').has('quickDot')) {
    console.log('[quickdot] this app has no MagicDot: only the prompt list, for Notes\' transforms');
    return;
  }
  _afterPromptChange = () => _registerQuickDotShortcuts();

  // ── Selection detection via uiohook mouse-up ────────────────────────────
  // When the user releases the mouse after a drag, check if text was selected.
  // We delay slightly to let the OS finish updating the selection/clipboard.

  const { uIOhook } = require('uiohook-napi');
  const MIN_DRAG_PX = 8; // minimum pixel movement to count as a drag-select (not a plain click)

  // Track mousedown position so we can detect drags vs plain clicks on mouseup.
  uIOhook.on('mousedown', (e) => {
    if (e.button === 1) {
      _mousedownPos = { x: e.x, y: e.y };
    }
  });

  // Dismiss dot on non-modifier keypress while it is visible but not expanded.
  // Covers Escape, arrow keys, typing — all of which deselect text.
  // Modifier-only keys (Ctrl, Alt, Shift, Meta) are ignored so hotkey combos work.
  // A short delay allows Electron's globalShortcut to fire first — if the hotkey
  // handler shows a new dot or sets _dotRunning, the dismiss is cancelled.
  const MODIFIER_KEYCODES = new Set([
    29, 97,     // Ctrl left/right
    56, 100,    // Alt left/right
    42, 54,     // Shift left/right
    3675, 3676, // Meta left/right (Cmd on macOS, Win key elsewhere)
  ]);
  // uiohook-napi VC keycodes: Ctrl_L=0x1D(29) Ctrl_R=0x0E1D(3613), Alt_L=0x38(56)
  // Alt_R=0x0E38(3640), A=0x1E(30). Meta is EXTENDED on both sides (unlike
  // Ctrl/Alt, which are only extended on the right) — PC/AT scancode set 1 has
  // no plain-byte code for either Windows key, only E0 5B / E0 5C. libuiohook's
  // extension offset is +0x0E00 (3584), same offset Ctrl_R/Alt_R already use
  // above, giving Meta_L=3584+0x5B=3675, Meta_R=3584+0x5C=3676. Confirmed live:
  // a real Cmd press on macOS reports keycode 3675, not the 125/126 this used
  // to assume (which never matched anything, silently breaking Cmd+A — see
  // quickdot-select-all.test.js).
  const VC_A = 30;
  const CTRL_CODES = new Set([29, 3613]);
  const ALT_CODES  = new Set([56, 3640]);
  const META_CODES = new Set([3675, 3676]);
  let _ctrlDown = false, _altDown = false, _metaDown = false;
  uIOhook.on('keyup', (e) => {
    if (CTRL_CODES.has(e.keycode)) _ctrlDown = false;
    if (ALT_CODES.has(e.keycode))  _altDown = false;
    if (META_CODES.has(e.keycode)) _metaDown = false;
  });

  // Select-all → treat as a selection gesture and summon QuickDot: Cmd+A on
  // macOS, Ctrl+A on Windows — THE SAME OS-LEVEL SHORTCUT, different modifier
  // key. This used to check only _ctrlDown, so it worked on Windows and never
  // on macOS at all ("only drag/double-click show the dot, not Cmd+A") — Cmd
  // is Select All's modifier there, and nothing was tracking it. No drag
  // bounds for a keyboard select-all, so anchor the dot at the cursor.
  // Editability/text are resolved in _checkSelection; the 'ctrla' source gates
  // out a select-all with no text under it (e.g. a file manager, an empty
  // field, empty desktop space) so it doesn't pop a spurious dot — see the
  // AX positive-proof-of-text requirement inside _checkSelection.
  function _onSelectAllSummon() {
    if (!MAGIC_DOT_ENABLED || !_policy.isOn('magicDot')) return;
    if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
    if (state.floatingPillRecording || state.meetingRecording || state.shortcutCaptureActive) return;
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed() && state.miniStripWindow.isFocused()) return;

    _isEditable = false;
    _editableOverride = null;
    _mouseupHwnd = null;
    if (process.platform === 'win32') {
      try {
        const wf = require('../lib/winFocus');
        const focus = wf.captureFocus();
        _mouseupHwnd = focus.hwnd;
        _isEditable = wf.isFocusedControlEditable ? wf.isFocusedControlEditable() : false;
      } catch {}
    } else if (process.platform === 'darwin') {
      _checkMacEditable();
    }

    const cur = screen.getCursorScreenPoint();
    _selectionBounds = null;
    _gesturePoint = { x: cur.x, y: cur.y };
    _dragFrom = null;
    _selectionAnchor = { x: cur.x + 8, y: cur.y + 4 };

    if (_selectionTimer) clearTimeout(_selectionTimer);
    _selectionTimer = setTimeout(() => _checkSelection('ctrla'), SELECTION_DELAY_MS);
  }

  let _keyDismissTimer = null;
  uIOhook.on('keydown', (e) => {
    if (CTRL_CODES.has(e.keycode)) _ctrlDown = true;
    if (ALT_CODES.has(e.keycode))  _altDown = true;
    if (META_CODES.has(e.keycode)) _metaDown = true;
    // The platform's OWN select-all shortcut, without Alt: Cmd+A on macOS,
    // Ctrl+A everywhere else. Checking the wrong modifier per OS is exactly
    // what left this dead on macOS before — Ctrl+A there is not Select All.
    const selectAllDown = _isMac ? _metaDown : _ctrlDown;
    if (selectAllDown && !_altDown && e.keycode === VC_A) {
      console.log(`[magic-dot] ${_isMac ? 'Cmd' : 'Ctrl'}+A detected → summon`);
      _onSelectAllSummon();
      return;
    }

    if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
    if (MODIFIER_KEYCODES.has(e.keycode)) return;
    // A real keypress (arrows / typing / Escape) collapses the selection — stop
    // watching for a scroll re-anchor even if the dot is currently scroll-hidden.
    _scrollWatch = false;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      if (_keyDismissTimer) clearTimeout(_keyDismissTimer);
      _keyDismissTimer = setTimeout(() => {
        _keyDismissTimer = null;
        if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
        if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
          _fadeOutAndClose(); // deselecting by typing fades away, same as every other exit
        }
      }, 150);
    }
  });

  uIOhook.on('mouseup', (e) => {
    if (e.button !== 1) return;
    if (state.floatingPillRecording || state.meetingRecording || state.shortcutCaptureActive) return;
    if (!_policy.isOn('magicDot')) return;

    // Calculate drag distance from mousedown
    const downPos = _mousedownPos;
    _mousedownPos = null;
    const dx = downPos ? Math.abs(e.x - downPos.x) : 0;
    const dy = downPos ? Math.abs(e.y - downPos.y) : 0;
    const wasDrag = dx > MIN_DRAG_PX || dy > MIN_DRAG_PX;

    // Detect double-click (rapid second click at nearly the same position = word selection)
    const now = Date.now();
    const isDoubleClick = _lastClickPos &&
      Math.abs(e.x - _lastClickPos.x) < 8 && Math.abs(e.y - _lastClickPos.y) < 8 &&
      now - _lastClickTime < 400;
    _lastClickTime = now;
    _lastClickPos = { x: e.x, y: e.y };

    const mightHaveSelection = wasDrag || isDoubleClick;

    // If a dot window is currently visible, handle dismiss logic first.
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      try {
        const bounds = state.magicDotWindow.getBounds();
        const cursor = screen.getCursorScreenPoint();
        let inside;
        if (_dotExpanded) {
          // Picker is open — the whole window is interactive, so a click anywhere in
          // it must not dismiss.
          inside = cursor.x >= bounds.x && cursor.x <= bounds.x + bounds.width &&
                   cursor.y >= bounds.y && cursor.y <= bounds.y + bounds.height;
        } else {
          // Collapsed: only the small VISIBLE dot (pinned to a window corner) counts as
          // "inside". The window is picker-sized (mostly transparent), so testing the
          // full bounds made clicks anywhere near the just-highlighted text register as
          // inside — the dot then lingered until you happened to click far enough away
          // (the "click 4–5 times to dismiss" bug). A click is on the dot only when it's
          // within ~R px of its corner centre; everything else dismisses immediately.
          const R = 30;
          const c = dotCentre(bounds, _dotCorner);   // the hover's own rule (lib/quickDotHover.js)
          inside = Math.abs(cursor.x - c.x) <= R && Math.abs(cursor.y - c.y) <= R;
        }
        if (inside) return; // click is on the dot / inside the open picker — let it handle it
        _fadeOutAndClose(); // anywhere else — dismiss, fading out (clears _dotExpanded, _dotHovered, _lastSelectionText)
      } catch {
        _dismissDot(); // bounds/cursor lookup failed — just close, don't risk a stuck fade
      }
      // After dismiss: if this was a plain click, stop here.
      // If it was a drag/double-click, fall through to show the new dot.
      if (!mightHaveSelection) return;
    } else if (!mightHaveSelection) {
      // Plain click with no dot showing. If we were still watching a scroll-hidden
      // selection, this click ends it (the user clicked elsewhere / deselected) — stop
      // watching so we don't keep re-probing on scroll.
      _scrollWatch = false;
      return;
    }

    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed() && state.miniStripWindow.isFocused()) return;

    // Snapshot the foreground window + editability NOW — probes/trackers can change it during the delay
    _isEditable = false;
    _editableOverride = null;
    _mouseupHwnd = null;
    if (process.platform === 'win32') {
      try {
        const wf = require('../lib/winFocus');
        const focus = wf.captureFocus();
        _mouseupHwnd = focus.hwnd;
        _isEditable = wf.isFocusedControlEditable ? wf.isFocusedControlEditable() : false;
        console.log(`[magic-dot] editability: ${_isEditable} (hwnd=${_mouseupHwnd}, focusedCtrl=${focus.focusedControl})`);
      } catch {}
    } else if (process.platform === 'darwin') {
      // macOS: async editability check (never block the main thread).
      _checkMacEditable();
    }

    // Place the dot at the top-left of the selection.
    // For drags: leftmost X of down/up, topmost Y.
    // For double-clicks: down and up are the same point (middle of the word),
    //   so offset further left to approximate the word's left edge.
    _gesturePoint = { x: e.x, y: e.y };  // mouse-up = release point (≈ selection end for a forward drag)
    _dragFrom = downPos ? { x: downPos.x, y: downPos.y } : null;
    if (downPos) {
      const upPos   = { x: e.x, y: e.y };
      const leftX   = Math.min(downPos.x, upPos.x);
      const rightX  = Math.max(downPos.x, upPos.x);
      const topY    = Math.min(downPos.y, upPos.y);
      const bottomY = Math.max(downPos.y, upPos.y);
      _selectionBounds = { leftX, rightX, topY, bottomY };
      _selectionAnchor = { x: rightX + 8, y: bottomY + 4 };
    } else {
      _selectionBounds = null;
      _selectionAnchor = { x: e.x + 8, y: e.y + 4 };
    }

    if (_selectionTimer) clearTimeout(_selectionTimer);
    _selectionTimer = setTimeout(_checkSelection, SELECTION_DELAY_MS);
  });

  // Scroll re-anchors the dot to the TEXT. The dot is a fixed-screen overlay, so on
  // its own it stays pinned to the screen while the document scrolls underneath —
  // looking like it floats, detached from the highlight. Instead: hide it the moment
  // a scroll starts (so it never floats mid-scroll), then when scrolling settles
  // re-query the selection's CURRENT on-screen rect and snap the dot back onto it.
  // If the highlighted text scrolled out of view, _checkSelection finds it off-screen
  // (or gone) and leaves the dot hidden. The selection itself persists, so no
  // re-select is needed. Ignored while the picker is open or a prompt is running.
  uIOhook.on('wheel', () => {
    if (!_policy.isOn('magicDot')) return;
    if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
    const win = state.magicDotWindow;
    const hasDot = win && !win.isDestroyed();
    // Keep responding to scroll while a selection is being watched, even with no dot
    // currently shown — that's what lets the dot RE-APPEAR when you scroll the text
    // back into view after it had scrolled out.
    if (!hasDot && !_scrollWatch && !_scrollRetrackTimer) return;
    // Hide (not destroy) for the duration of the scroll — the SAME window is
    // reused: once scrolling settles, _showDot() repositions it in place and
    // fades it back in, instead of tearing down and recreating the whole
    // BrowserWindow (fresh loadFile + prompts IPC round trip + replaying the
    // full entrance animation) for what is fundamentally the same dot just
    // following its text.
    if (hasDot) {
      if (_fadeInTimer) { clearInterval(_fadeInTimer); _fadeInTimer = null; }
      try { win.setOpacity(0); win.setIgnoreMouseEvents(true, { forward: true }); } catch {}
    }
    _scrollWatch = true;
    if (_scrollRetrackTimer) clearTimeout(_scrollRetrackTimer);
    _scrollRetrackTimer = setTimeout(() => {
      _scrollRetrackTimer = null;
      if (_dotExpanded || _dotRunning || _hotkeyFiring) return;
      _checkSelection('scroll'); // re-anchor via UIA only (no clipboard); stay hidden if off-screen/gone
    }, 180);
  });

  // source: 'mouse' (drag/double-click, default) or 'ctrla' (Ctrl+A select-all).
  async function _checkSelection(source) {
    if (_checkBusy) { if (source === 'ctrla') console.log('[magic-dot] Cmd+A: a selection check is already running — skipped'); return; }
    _checkBusy = true;
    const _t0 = Date.now();
    try {
      _targetHwnd = _mouseupHwnd || state.lastFocusedApp?.hwnd || null;
      // New selection — assume the text must be (re)read at action time. The FindText
      // path below clears this when it reads the text up front; the OS-geometry path
      // (Chrome/Word) doesn't read text on highlight, so the action reads it fresh.
      _pendingSelectionRead = true;
      const wf = process.platform === 'win32' ? require('../lib/winFocus') : null;
      const _toDip = (pt) => (typeof screen.screenToDipPoint === 'function') ? screen.screenToDipPoint(pt) : pt;

      // Editability runs in PARALLEL and is awaited lazily by the picker — it must NOT
      // sit on the dot's critical path (the MSAA probe alone is ~1s). It only matters
      // when the picker opens, which is after the user hovers.
      _editablePromise = (async () => {
        let v = _isEditable;
        if (wf && wf.isFocusedControlEditableUIA) {
          try { const u = await wf.isFocusedControlEditableUIA(); if (u === true) v = true; else if (u === false) v = false; } catch {}
        }
        _isEditable = v;
        return v;
      })();

      // Geometry comes from the text selection (Canvas-style), never the mouse: the
      // dot goes where the TEXT ends. selection-rect/caret + IA2 read the FOCUSED
      // element; FindText searches the focused/foreground document for the text
      // itself. The gesture only VOUCHES for an answer (_implausibleEnd): an end point
      // nowhere near the drag or the double-click is someone else's (the caret in a
      // chat's message box, a stale selection in another pane) and is passed over.
      // And it picks between FindText's hits, below.
      let endRect = null;
      if (wf) {
        const [os, ia2Rect] = await Promise.all([
          wf.getSelectionEndRects ? wf.getSelectionEndRects().catch(() => ({})) : {},
          wf.ia2SelectionRect ? wf.ia2SelectionRect().catch(() => null) : null,
        ]);
        const asEnd = (r) => (r ? { end: { x: r.endX, y: r.centerY }, via: r.source, rect: r } : null);
        // IA2 before the caret: it measures the selection's last character, and
        // the caret is where the mouse let go, the START after a drag upward.
        const { pick, rejected } = firstPlausible([asEnd(os.sel), asEnd(ia2Rect), asEnd(os.caret)], _endContext(source));
        for (const r of rejected) console.log(`[magic-dot] ${r.via} end point ${r.why} — not used`);
        endRect = pick ? pick.rect : null;

        // For Ctrl+A we need editability before deciding whether to clipboard-probe.
        if (source === 'ctrla') { try { await _editablePromise; } catch {} }
        // Clipboard + FindText fallback. Skip it for a NON-editable Ctrl+A — Ctrl+A in
        // a file manager etc. would make Ctrl+C copy file paths, not text. Also skip it
        // for a scroll re-anchor: re-positioning shouldn't simulate Ctrl+C on every
        // scroll-settle (apps without UIA selection geometry simply won't re-anchor).
        const allowClipboard = source !== 'scroll' && (source !== 'ctrla' || _isEditable);
        if (!endRect && allowClipboard && wf.findTextRect) {
          const text = await _readSelectedText();
          if (text && text.length >= MIN_SELECTION_LENGTH) {
            _activeSelectionText = text; _pendingSelectionRead = false;
            // Chats repeat words and phrases, and the search took the LAST one in
            // the conversation: a double-clicked word put the dot on another
            // message (scripts/quickdot-place-probe.js). Searched near where the
            // double-click or the drag's end was; Ctrl+A has no such point (the
            // pointer can be anywhere), so it keeps the last match.
            const found = await wf.findTextRect(text, source === 'ctrla' ? null : _gesturePoint);
            const why = found && _implausibleEnd(found.endX, found.centerY, source);
            if (why) console.log(`[magic-dot] findtext end point ${why} — not used`);
            endRect = why ? null : found;
          }
        }
      }

      // ── macOS: WHY QUICKDOT NEVER APPEARED THERE ──────────────────────────
      // Everything above is Windows-only: `wf` is null off win32, so none of the
      // geometry probes run, `endRect` stays null, and the guard below returned
      // on EVERY selection. Not a permission problem and not a setting — there
      // was simply no path to _showDot on a Mac.
      //
      // The guard has two jobs and both are met here rather than skipped:
      //
      //   PLACEMENT — _computeDotPosition already carries a complete mouse-based
      //   branch built from the drag's own rect, which has been unreachable
      //   behind this return. For a drag selection the release point IS the end
      //   of the selected text, so that branch is accurate for the common case;
      //   a double-click anchors mid-word instead of at the word's end.
      //
      //   NO STRAY DOTS on icons, images or empty space — met by requiring REAL
      //   SELECTED TEXT before showing anything. That is a stronger signal than
      //   geometry, not a weaker one: an icon has bounds, it does not have a
      //   selection.
      //
      // The read is the existing darwin clipboard probe, which saves and
      // restores the clipboard and already carries the cooldown, throttle and
      // busy guards. Windows prefers UIA precisely to avoid that keystroke; the
      // macOS equivalent is the Accessibility API's kAXSelectedTextAttribute,
      // which would read the selection without touching the clipboard at all.
      // That is the upgrade, not a prerequisite for working at all.
      let macSelected = false;
      let _axUnreadable = false;   // AX could not SEE the selection (web view / no grant)
      if (_isMac && !endRect && source !== 'scroll') {
        // ── FIRST CHOICE: the Accessibility API (lib/macSelection.js) ───────
        // Reads the selected text AND the exact right edge of its LAST
        // CHARACTER, which is the same answer Windows gets from UIA — and gets
        // it for a double-click, where there is no drag to infer an end from.
        // It also costs no clipboard: the fallback below presses Cmd+C in the
        // user's app and puts it back, which works but is rude to do on every
        // selection.
        //
        // Three-way answer (macSelection.js): a real {text,…}; null for a
        // readable-but-EMPTY field (definitively no selection → show nothing);
        // or {unreadable:true} when the selection cannot be seen from the AX tree
        // (a web view, no grant, an error) — there may well be a selection, so
        // the gesture fallback below shows the dot and DEFERS the text read.
        let ax = { unreadable: true };
        try { ax = require('../lib/macSelection').readSelection(); } catch { ax = { unreadable: true }; }
        if (ax && ax.unreadable) {
          _axUnreadable = true;
        } else if (ax && ax.text && ax.text.length >= MIN_SELECTION_LENGTH) {
          _activeSelectionText = ax.text;
          _activeSelectionHtml = '';
          _pendingSelectionRead = false;
          macSelected = true;
          // EDITABILITY from the same probe, on the same focused element, and
          // SYNCHRONOUSLY. _checkMacEditable fires an osascript that can land
          // after the picker has already read _isEditable — this cannot, so the
          // Replace/Read split is right the first time the picker opens.
          if (typeof ax.editable === 'boolean') {
            _isEditable = ax.editable;
            // The promise above resolved with the pre-AX value; hand the picker
            // the settled answer rather than the one it was built with.
            _editablePromise = Promise.resolve(_isEditable);
            console.log(`[magic-dot] macOS editability: ${_isEditable} (via AX)`);
          }
          // Where the text ends, from how AX measured it (lib/quickDotPlace.js):
          // the last character's own box, or for web content (Slack, Discord,
          // browsers) a bounding box that is only right on one line — a drag
          // across lines ends where the drag ended, Ctrl+A at the box's visible
          // bottom right, never at the mouse pointer.
          const end = macSelectionEnd(ax, { source, from: _dragFrom, to: _gesturePoint, window: _endContext(source).window });
          if (end) endRect = { endX: end.x, centerY: end.y, source: end.via };
        }
      }

      // ── GOOGLE DOCS / SHEETS / SLIDES: TEXT ON A CANVAS ─────────────────
      // Field report: "I can't see the QuickDot in Google Sheets when
      // highlighting text, or all text, or some selected text." These editors
      // draw their text on a canvas and keep keyboard focus in a HIDDEN input.
      // The AX probe reads that input: on a drag it can return text but the
      // input's geometry, so the dot was placed somewhere off the selection
      // ("show dot … via=ax" in the log, nothing on screen); on Cmd+A it reads
      // an EMPTY selection, a definitive "nothing selected", so no dot at all.
      // Here the gesture is the only honest position: the mouse release (end
      // of the drag) or, for Cmd+A, the cursor. When AX had no text, the text
      // is read at action time, the same deferred read as any web view.
      const _gCanvas = _isMac && source !== 'scroll' && !!_gesturePoint && _isGoogleCanvasEditor();
      if (_isMac && source === 'ctrla' && !_gCanvas) {
        let _t = null;
        try { _t = require('../lib/macSelection').focusedWindowTitle(); } catch {}
        console.log(`[magic-dot] Cmd+A: not a Google canvas editor (window "${_t == null ? '(unreadable)' : String(_t).slice(0, 60)}")`);
      }
      if (_gCanvas) {
        const _g = dragEnd(_dragFrom, _gesturePoint);
        endRect = { endX: _g.x, centerY: _g.y, source: 'gesture' };
        // ALWAYS the deferred read here, even when AX returned text: that text
        // is the hidden input's, which need not be what the user selected. The
        // read at action time copies the real selection (and restores the
        // clipboard), which is what the user sees highlighted.
        _activeSelectionText = '';
        _pendingSelectionRead = true;
        macSelected = true;
        // EDITABLE, and locked: the document is what the user is editing, but
        // the osascript probe reads the hidden input (selLen=0 → "not editable")
        // and lands ~0.2s later, so it hid Replace and turned Replace into Copy
        // ("it says the text isn't editable… it doesn't actually replace").
        // A view-only doc still degrades safely: the paste simply does nothing.
        _editableOverride = true;
        _isEditable = true;
        _editablePromise = Promise.resolve(true);
        console.log(`[magic-dot] Google canvas editor — dot at the ${source === 'ctrla' ? 'cursor' : 'mouse release'}, text read when an action is picked`);
      } else if (_isMac && endRect && (endRect.source === 'ax' || endRect.source === 'box-corner')) {
        // Anywhere else: the AX end point is trusted only if it agrees with
        // what the user actually did. "Sometimes it puts the dot somewhere in
        // the middle, outside the app" (the Claude desktop app: Electron apps
        // can report selection geometry that is not where the text is). Placed
        // by the gesture instead when it does not.
        const why = _implausibleEnd(endRect.endX, endRect.centerY, source);
        if (why) {
          console.log(`[magic-dot] AX end point ${why} — placing by the gesture`);
          endRect = null;
        }
      }

      // ── FALLBACK: gesture-placed dot, NO clipboard at highlight time ──────
      //
      // AX could not SEE the selection (a web view like Chrome, or no grant).
      // The old path pressed Cmd+C here on EVERY highlight to fetch the text and
      // confirm a selection, then restored the clipboard — which hijacked the
      // clipboard constantly and fought the user's own copy/paste (the reported
      // "it's always copying then clearing the clipboard"). We don't do that any
      // more. `_checkSelection` already only runs on a real drag / double-click
      // (mouseup gates it on mightHaveSelection), so treat the gesture as a
      // likely text selection, place the dot at the release point, and DEFER the
      // text read to action time — the picker's `_pendingSelectionRead` path is
      // the ONE place the clipboard is meant to be touched, and only when the
      // user actually commits to an action.
      //
      // Gated on _axUnreadable, NOT merely "AX gave no text": a readable field
      // that came back EMPTY (ax === null) is a real "nothing selected", so an
      // empty-space or caret-placing drag in a text app still shows no dot.
      //
      // The release point is the END of a forward drag (same answer Windows gets
      // from UIA geometry); a double-click has no drag so the dot lands mid-word,
      // which is why the AX path above is tried first.
      //
      // ── AND IT NEEDS POSITIVE PROOF OF TEXT ──────────────────────────────
      // "Treat the gesture as a likely selection" was the bug: a drag onto
      // blank space and a double-click on empty desktop are gestures too, so
      // the dot appeared on anything. Before trusting the gesture, ask the AX
      // tree what is UNDER THE CURSOR and require it to be selectable text.
      //
      // POSITIVE proof, not "not an image": the probe must return true. `null`
      // — no Accessibility grant, or an app that answers nothing — is NOT
      // "there is text", it is "we cannot tell", and a dot on a guess is
      // exactly the complaint. If the dot stops appearing entirely, that is
      // the grant: QuickMind needs Accessibility to see selections at all.
      //
      // A drag has TWO ends; a selection touches text at least at one of them,
      // so either end being text is enough (a drag that ends just past a line
      // still counts). A double-click has the single point.
      let _pointHasText = null;
      if (_isMac && !macSelected && !endRect && _axUnreadable && _gesturePoint) {
        const probe = [_gesturePoint];
        if (_selectionBounds) {
          probe.push({ x: _selectionBounds.leftX, y: _selectionBounds.topY });
          probe.push({ x: _selectionBounds.rightX, y: _selectionBounds.bottomY });
        }
        try {
          const ax = require('../lib/macSelection');
          const answers = probe.map((p) => ax.pointIsTexty(p.x, p.y));
          if (answers.some((a) => a === true)) _pointHasText = true;
          else if (answers.some((a) => a === false)) _pointHasText = false;   // asked, none was text
          // else: every answer null → cannot tell → stays null → no dot
        } catch {}
        if (_pointHasText !== true) {
          console.log(`[magic-dot] no dot — no selectable text at the gesture (${_pointHasText === false ? 'non-text target' : 'AX could not read — check Accessibility grant'})`);
        }
      }
      if (_isMac && !macSelected && !endRect && source !== 'scroll' && _axUnreadable && _gesturePoint
          && _pointHasText === true) {
        // The end of the drag in reading order: a drag upward ends where it began.
        const _g = dragEnd(_dragFrom, _gesturePoint);
        endRect = { endX: _g.x, centerY: _g.y, source: 'gesture' };
        _activeSelectionText = '';       // unknown until the user picks an action
        _pendingSelectionRead = true;    // read lazily via clipboard THEN, never now
        macSelected = true;
        // The AX probe couldn't see the selection (fused off, or a web view), so
        // its editability answer never came — determine it here via osascript so
        // the picker still shows Replace prompts on an editable field. Sets
        // _editablePromise, which the picker awaits.
        _checkMacEditable();
      }

      // No TEXT geometry → DON'T show. The dot is only ever placed at the end of the
      // selected text; if we can't locate that text geometrically we show nothing rather
      // than guess from the mouse. This also stops a double-click (or Ctrl+A) on a
      // NON-text element — icon, image, empty space — from popping a stray dot.
      if (!endRect && !macSelected) {
        if (_isMac && source === 'ctrla') console.log('[magic-dot] Cmd+A: no selection found — no dot');
        if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) _dismissDot();
        // A scroll re-anchor that finds no rect usually means the selection scrolled
        // out of view (some providers report no rect for off-screen text) — keep
        // watching so scrolling it back into view re-shows the dot. An explicit
        // dismiss (click/key) is what actually stops the watch.
        if (source === 'scroll') _scrollWatch = true;
        return;
      }

      const allPrompts = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
      if (!allPrompts.length) { console.log('[magic-dot] No presets — hiding dot'); return; }

      // Position: end of the last selected line, vertically centred — from the TEXT only.
      // With no rect (macOS), leave this NULL so _computeDotPosition falls through
      // to its gesture-rect branch rather than reusing a stale point from the
      // previous selection, which would strand the dot where the last one was.
      if (endRect) {
        const dip = _toDip({ x: endRect.endX, y: endRect.centerY });
        _selectionEndPoint = { x: Math.round(dip.x), centerY: Math.round(dip.y) };
      } else {
        _selectionEndPoint = null;
      }

      console.log(`[magic-dot] show dot in ${Date.now() - _t0}ms (source=${source || 'mouse'} via=${endRect ? endRect.source : 'gesture'} endPt=${endRect ? 'yes' : 'no'}) presets=${allPrompts.length}`);
      _showDot(_activeSelectionText || '', { offscreenGuard: source === 'scroll' });
    } finally {
      _checkBusy = false;
    }
  }

  // UIAutomation only — NEVER touches the clipboard. Used at highlight time so
  // merely selecting text doesn't hijack Ctrl+C. Returns '' for apps whose selection
  // UIA can't read (e.g. Discord); those are read lazily (clipboard) at action time.
  async function _readSelectedTextUIAOnly() {
    if (process.platform === 'win32') {
      try {
        const { readSelectedText } = require('../lib/winFocus');
        const text = await readSelectedText();
        if (text) return text;
      } catch {}
    }
    return '';
  }

  // Primary: UIAutomation (no clipboard modification, works in Chrome/VS Code/Word/etc.)
  // Fallback: simulate Ctrl+C and poll clipboard (covers apps without TextPattern support)
  async function _readSelectedText(opts) {
    if (process.platform === 'win32') {
      try {
        const { readSelectedText } = require('../lib/winFocus');
        const text = await readSelectedText();
        if (text) return text;
      } catch {}
      // Fallback: clipboard approach
      return _readSelectionViaClipboard(opts);
    } else if (process.platform === 'darwin') {
      return _readSelectionViaClipboard(opts);
    }
    return '';
  }

  // Apps where clipboard-based selection detection should be skipped
  const _CLIPBOARD_SKIP_APPS = /snipping\s*tool|snippingtool|screenshot|snip\s*&\s*sketch|greenshot|sharex|lightshot|screenclip/i;

  async function _readSelectionViaClipboard(opts) {
    // DELIBERATE = the user actually picked a QuickDot action (or pressed a
    // preset hotkey). The 1.5s user-clipboard cooldown and the 3s throttle exist
    // to keep BACKGROUND highlight probes from clobbering a copy the user just
    // made — but now that macOS never probes on highlight, those guards would
    // instead block the ONE read the user is explicitly asking for, and two
    // quick actions in a row would fail "No text selected". A deliberate read
    // skips both: it still saves and restores the clipboard, so it cannot lose
    // the user's copy, and it still yields to an in-flight QM clipboard op.
    const deliberate = !!(opts && opts.deliberate);
    // ── Clipboard coordination guards ──────────────────────────────────────
    // Skip if user recently pressed Ctrl+C/V (1.5s cooldown) — background only.
    if (!deliberate && state.userClipboardActive) { console.log(`[clipboard] magicDot SKIPPED — user clipboard active`); return ''; }
    // Skip if another QM operation is using the clipboard (always — avoids a race).
    if (state.clipboardBusy) { console.log(`[clipboard] magicDot SKIPPED — clipboard busy`); return ''; }
    // Throttle: max one background probe every 3 seconds — never throttle a
    // deliberate action, or a second QuickDot in 3s silently reads nothing.
    const now = Date.now();
    if (!deliberate) {
      if (now - _lastClipboardProbeTime < 3000) { return ''; }
      _lastClipboardProbeTime = now;
    }

    // Don't hijack clipboard for screenshot/snipping tools
    // lastFocusedApp only has hwnd — check recentApps for the app name
    const _lfa = state.lastFocusedApp;
    const recentApp = state.recentApps?.[0];
    const focusedApp = _lfa?.name || _lfa?.title || _lfa?.displayName || recentApp?.name || recentApp?.displayName || recentApp?.title || '';
    console.log(`[clipboard] magicDot skip check: focusedApp="${focusedApp}"`);
    if (_CLIPBOARD_SKIP_APPS.test(focusedApp)) { console.log(`[clipboard] magicDot SKIPPED — matched skip list`); return ''; }

    // Never simulate Ctrl+C into a fullscreen-exclusive app (game, fullscreen
    // video) — there's no text selection to read and the keystroke can trigger
    // in-game actions. Maximized windows don't match this check.
    if (process.platform === 'win32') {
      try {
        if (require('../lib/winFocus').isForegroundFullscreen()) {
          console.log('[clipboard] magicDot SKIPPED — fullscreen app');
          return '';
        }
      } catch {}
    }

    state.clipboardBusy = true;
    const saved = clipboard.readText() || '';
    let savedHtml = '';
    try { savedHtml = clipboard.readHTML() || ''; } catch {}
    _activeSelectionHtml = '';
    console.log(`[clipboard] magicDot._readSelectionViaClipboard: saving clipboard, simulating Ctrl+C`);
    try {
      clipboard.clear();
      if (process.platform === 'win32') {
        try { require('../lib/winFocus').sendCtrlC(); } catch { return ''; }
      } else if (process.platform === 'darwin') {
        await new Promise(resolve =>
          require('child_process').exec(
            `osascript -e 'tell application "System Events" to keystroke "c" using command down'`,
            { timeout: 1000 }, resolve
          )
        );
      }
      // Poll up to 400ms for the clipboard to be written
      let text = '';
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 50));
        text = clipboard.readText().trim();
        if (text) break;
      }
      // The rich flavour of the same copy, when the app wrote one, and the
      // text it belongs to.
      if (text) { try { _activeSelectionHtml = clipboard.readHTML() || ''; } catch { _activeSelectionHtml = ''; } }
      _activeSelectionHtmlText = text || null;
      console.log(`[clipboard] magicDot._readSelectionViaClipboard: got "${text.slice(0, 40)}..." (${text.length} chars${_activeSelectionHtml ? ', with formatting' : ''})`);
      // Safe restore: if clipboard changed unexpectedly (user copied), don't overwrite
      const currentClip = clipboard.readText().trim();
      if (!currentClip || currentClip === text) {
        if (savedHtml) clipboard.write({ text: saved, html: savedHtml });
        else clipboard.writeText(saved);
      } else {
        console.log(`[clipboard] magicDot: clipboard modified externally — skipping restore`);
      }
      return text;
    } finally {
      state.clipboardBusy = false;
      console.log(`[clipboard] magicDot._readSelectionViaClipboard: done`);
    }
  }

  // ── Show the magic dot window ───────────────────────────────────────────

  // Where should the dot sit for the CURRENT selection, or null if the text is
  // off-screen (only ever checked for scroll re-anchors — offscreenGuard).
  // flip  = picker opens UPWARD  (dot in a BOTTOM corner) — near the screen bottom.
  // flipx = picker opens LEFTWARD (dot in a RIGHT  corner) — near the screen right.
  // The dot always lands in the window corner nearest the text, so the picker
  // expands away from the screen edge. The dot's centre within the window is
  // (16,16) top-left, (16,DOT_H-18) bottom-left, (DOT_W-16,16) top-right, etc.
  function _computeDotPosition(offscreenGuard) {
    const cursor = screen.getCursorScreenPoint();
    let x, y, flip = false, flipx = false;

    if (_selectionEndPoint) {
      // Precise placement: dot just past the END of the last selected line, centred
      // vertically on that line.
      const { x: endX, centerY } = _selectionEndPoint;
      const _disp = screen.getDisplayNearestPoint({ x: endX, y: centerY });
      // If the selection has scrolled OUT of view, its rect sits beyond the display
      // edges. Don't clamp the dot to a screen edge (which would strand it at the top/
      // bottom, detached from the now-hidden text) — just don't show it. The re-anchor
      // after a scroll relies on this so the dot stays hidden until the text is back.
      const _b = _disp.bounds;
      if (offscreenGuard &&
          (endX < _b.x - 4 || endX > _b.x + _b.width + 4 ||
           centerY < _b.y - 4 || centerY > _b.y + _b.height + 4)) {
        return null; // selection still exists, just off-screen
      }
      const wa = _disp.workArea;
      const GAP = 4;                                  // space between text end and dot
      flipx = (endX + DOT_W) > (wa.x + wa.width);     // no room to the right → open left
      flip  = (centerY + 300) > (wa.y + wa.height);   // no room below (~picker height) → open up
      const dotCenterX = endX + GAP + 10;             // dot centre: just right of the text end
      const dotCenterY = centerY;                     // …vertically on the line
      const relX = flipx ? (DOT_W - 16) : 16;
      const relY = flip  ? (DOT_H - 18) : 16;
      x = Math.round(dotCenterX - relX);
      y = Math.round(dotCenterY - relY);
      x = Math.max(wa.x, Math.min(x, wa.x + wa.width - DOT_W));
      y = Math.max(wa.y, Math.min(y, wa.y + wa.height - DOT_H));
    } else {
      // Fallback: mouse-based placement (apps that expose no UIA/caret geometry).
      const refPoint = _selectionAnchor || cursor;
      const wa = screen.getDisplayNearestPoint(refPoint).workArea;
      const { leftX = 0, rightX = refPoint.x, bottomY = refPoint.y } = _selectionBounds || {};
      x = rightX + 8;
      if (x + DOT_W > wa.x + wa.width) { x = leftX - DOT_W - 8; flipx = true; }
      x = Math.max(wa.x, Math.min(x, wa.x + wa.width - DOT_W));
      const candidateY = bottomY + 4;
      flip = candidateY + DOT_H > wa.y + wa.height;
      y = flip ? Math.max(wa.y, bottomY - DOT_H + 8) : Math.min(candidateY, wa.y + wa.height - DOT_H);
    }

    return { x, y, flip, flipx };
  }

  function _showDot(text, opts) {
    const _offscreenGuard = !!(opts && opts.offscreenGuard); // only scroll re-anchors bail off-screen
    const pos = _computeDotPosition(_offscreenGuard);
    if (!pos) {
      // Text scrolled out of view — drop any existing (hidden) dot outright.
      // It'll reappear with its normal entrance if the text scrolls back into
      // view; no benefit to keeping a hidden window alive indefinitely if the
      // user just scrolls away and stops interacting.
      _dismissDot();
      _scrollWatch = true;
      return;
    }
    const { x, y, flip, flipx } = pos;

    // Remember which corner the visible dot sits in, so the click-to-dismiss
    // hit-test can target the small dot rather than the whole picker-sized window.
    _dotCorner = { flipx, flip };

    // Scroll re-anchor of the SAME still-active selection, while the window from
    // that selection is still alive (just hidden for the duration of the scroll —
    // see the wheel handler) — reposition it in place and fade back in, instead
    // of destroying and recreating the whole BrowserWindow (fresh loadFile +
    // prompts IPC round trip + replaying the entrance animation) for what is
    // fundamentally the same dot just following its text.
    if (_offscreenGuard && state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      const existing = state.magicDotWindow;
      try {
        const b = existing.getBounds();
        existing.setBounds({ x, y, width: b.width, height: b.height });
        existing.webContents.send('magic-dot:reposition', { flip, flipx });
        existing.setIgnoreMouseEvents(true, { forward: true });
      } catch {}
      if (_dotHoverWatch) _dotHoverWatch.restart();   // the dot moved under a still cursor
      _scrollWatch = true;
      _fadeIn(existing);
      return;
    }

    _dismissDot();

    // Read before the dot exists (it is shown inactive, so it never answers
    // this itself): a QuickMind window holding the focus is the selection's
    // home, e.g. the right-click menu in the main window.
    _sourceIsOwnWindow = !!BrowserWindow.getFocusedWindow();

    const win = new BrowserWindow({
      width: DOT_W,
      height: DOT_H,
      x, y,
      minWidth: 220,
      minHeight: 72,   // small floor so a 1-option picker fits its content (no empty space)
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      // resizable:false, like the strip (and every other overlay here). A
      // RESIZABLE transparent window is a known macOS trigger for the web content
      // painting fully transparent (blank) when the window becomes the key window
      // — which is exactly what happened when an option was clicked (the hotkey
      // path never keys the window, so it never blanked). The dot never uses
      // NATIVE edge-resize anyway: auto-fit and the corner grips both drive
      // setBounds, which works regardless of this flag (the strip morphs the same
      // way while resizable:false).
      resizable: false,
      fullscreenable: false,
      // ── MUST NOT TAKE FOCUS, AND focusable:false IS NOT ENOUGH ON macOS ──
      // Electron only applies NSWindowStyleMaskNonactivatingPanel when the
      // window is an NSPanel. Without `type:'panel'` this was a plain NSWindow
      // and SHOWING it activated QuickMind — the app under the selection lost
      // key focus the instant the dot appeared ("when quickdot appears, it
      // makes the app lose focus").
      //
      // Every other always-on-top overlay in this app already learned this:
      // the strip (windowManager), the permission coach, the context picker.
      // The dot was the only one that had not. minimizable/maximizable go with
      // it — a frameless panel that says yes to either makes AppKit build a
      // window button it has nowhere to host.
      focusable: false,  // must NOT steal focus — keeps selection alive in target app
      minimizable: false,
      maximizable: false,
      // visualEffectState:'active' keeps the vibrancy at full strength on a
      // panel that is never key (else macOS renders it dimmed).
      ...(process.platform === 'darwin' ? { type: 'panel', visualEffectState: 'active' } : {}),
      // Shown INACTIVE below rather than at construction: `show:true` orders
      // the window front through the activating path even on a panel.
      show: false,
      hasShadow: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload-magic-dot.js'),
        contextIsolation: true,
        nodeIntegration: false,
        // A floating overlay that is never the key window is exactly what
        // Chromium likes to throttle — its paint pipeline can stall while it
        // sits unfocused over another app. The strip carries this flag for the
        // same reason: an overlay's content must keep painting regardless of
        // focus/occlusion.
        backgroundThrottling: false,
      },
    });
    require('../lib/windowList').keepOutOfWindowList(win);   // not a window of its own (lib/windowList.js)
    state.magicDotWindow = win;
    _scrollWatch = true; // dot is up for an active selection — track it across scrolls

    // skipTransformProcessType: the plain call runs an app-wide accessory
    // demotion (Dock icon blink) on every dot creation — see windowManager.js.
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.setAlwaysOnTop(true, 'screen-saver', 1);
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // Click-through on transparent areas — only the dot itself is interactive.
    // forward: true means mouse events on transparent parts pass through to apps below
    // but the dot/panel elements still receive hover/click.
    win.setIgnoreMouseEvents(true, { forward: true });
    // showInactive, never show/focus: the selection in the other app has to
    // survive the dot appearing, and a dot that steals the caret is worse than
    // no dot at all.
    try { win.showInactive(); } catch {}
    // Make the dot focusable RIGHT AFTER the inactive reveal — before any click.
    // The dot is placed under the cursor, so the user's very first action is
    // often an immediate click with no hover; a click on a focusable:false dot
    // activates the app and macOS summons the MAIN window. Being focusable, the
    // click makes the DOT the key window instead, and only that window is raised.
    // setFocusable(true) does NOT move focus (unlike focus()), and the selection
    // was already captured before the dot was shown, so nothing is stolen. The
    // blank this key-transition causes on the setVibrancy glass is repaired by
    // the 'focus' handler above.
    if (_isMac) { try { win.setFocusable(true); } catch {} }
    win.loadFile(path.join(__dirname, '..', 'magic-dot.html'));
    if (process.platform === 'win32') _watchDotHover(win);

    // Send highlighted text + layout direction once the window loads
    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.send('magic-dot:text', text);
        if (flip)  win.webContents.send('magic-dot:flip');
        if (flipx) win.webContents.send('magic-dot:flipx');
      }
    });

    win.on('closed', () => {
      // Only clear the global reference if it still points to THIS window.
      // If _showDot() was called again before this fires, a new window has already
      // replaced this one in state — don't null it out.
      if (state.magicDotWindow === win) state.magicDotWindow = null;
      // main.js's reopen guard keeps covering the dot for a moment after it goes
      // (lib/quickDotReopen.js). Every close lands here, whoever closed it.
      state.magicDotClosedAt = Date.now();
    });

    // Clamp to screen bounds
    win.on('moved', () => {
      if (win.isDestroyed()) return;
      const bounds = win.getBounds();
      const display = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y });
      const wa = display.workArea;
      const nx = Math.max(wa.x, Math.min(bounds.x, wa.x + wa.width - bounds.width));
      const ny = Math.max(wa.y, Math.min(bounds.y, wa.y + wa.height - bounds.height));
      if (nx !== bounds.x || ny !== bounds.y) win.setPosition(nx, ny);
    });
  }

  // ── WINDOWS: THE COLLAPSED DOT'S HOVER IS MAIN'S TO ANSWER ────────────────
  // "When I hover over it, it doesn't expand it… there's a certain point where
  // it does" (2026-10-29, Windows only). Two things kept the page's mouseenter
  // from opening it there, both seen on a Windows runner by
  // scripts/quickdot-hover-probe.js: the picker header's window-drag area lay
  // over the collapsed dot (magic-dot.html), and becoming clickable on
  // mouseenter made Windows report a mouseleave at once, which cancelled the
  // open and made the window click-through again. So, as for the pill
  // (windowManager "Pill hover open/close"), main hit-tests the real cursor
  // against the dot and tells the page; the page then runs the same
  // enter/leave it ran on its own events. macOS keeps those events.
  function _watchDotHover(win) {
    if (_dotHoverWatch) _dotHoverWatch.stop();
    _dotHoverWatch = watchDotHover({
      getWindow: () => (state.magicDotWindow === win ? win : null),
      getCorner: () => _dotCorner,
      getCursor: () => screen.getCursorScreenPoint(),
      // The open picker, a running prompt, a dot hidden for a scroll or fading
      // out: none of those is a collapsed dot to hover.
      paused: () => _dotExpanded || _dotRunning || !!_scrollRetrackTimer || !!_fadeOutTimer || win.getOpacity() === 0,
      send: (w, over) => { try { w.webContents.send('magic-dot:hover', over); } catch {} },
    });
  }

  function _dismissDot(force) {
    if (_dotRunning && !force) return; // don't dismiss while a prompt is processing
    // Cancel any in-flight fade-out/fade-in so its interval can't keep running
    // against a window that's about to close (or a newly-created one, since
    // _showDot routes through here first).
    if (_fadeOutTimer) { clearInterval(_fadeOutTimer); _fadeOutTimer = null; }
    if (_fadeInTimer)  { clearInterval(_fadeInTimer);  _fadeInTimer  = null; }
    // Cancel a pending scroll re-anchor so an explicit dismiss (click/key) can't be
    // undone by a stale retrack. The wheel handler calls _dismissDot BEFORE arming its
    // timer, so this never cancels its own legitimate re-anchor.
    if (_scrollRetrackTimer) { clearTimeout(_scrollRetrackTimer); _scrollRetrackTimer = null; }
    // Stop watching for scroll re-anchor by default. The scroll path re-arms this
    // immediately after calling _dismissDot, so a scroll-hide keeps watching while an
    // explicit dismiss (click/key/run) ends it.
    _scrollWatch = false;
    _dotExpanded = false;
    _dotHovered = false;
    _dotRunning = false;
    _dotCorner = null;
    if (_dotHoverWatch) { _dotHoverWatch.stop(); _dotHoverWatch = null; }
    _lastSelectionText = ''; // allow re-triggering on same text next time
    // NOTE: _activeSelectionText is NEVER cleared here — it persists until
    // a new valid selection overwrites it. This prevents the race condition
    // where dismiss fires between capture and command execution.
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      if (_isMac) { try { backdrop.detach(state.magicDotWindow); } catch {} }
      state.magicDotWindow.close();
      state.magicDotWindow = null;
    }
  }

  // Fade the whole window out (opacity), then close — a smooth disappearance for
  // every EXPLICIT user dismissal (X button, Escape, click-away, deselecting by
  // typing), not just the passive cursor-leave timeout. Done at the WINDOW level
  // so the native acrylic fades with the content (a CSS-only fade would leave the
  // bare acrylic rectangle visible during the animation).
  // ── THE DOT GOES; THE APP UNDER IT KEEPS THE FOCUS ─────────────────────────
  // A click on the dot makes it the key window of an active QuickMind (it has
  // to be focusable, or the click summons the main window: _showDot). Closing
  // the key window of the active app hands key to the app's next window, the
  // main window, which came back from the Dock even when minimized ("I hit the x
  // button for the quick dot menu, it brings up the overlay"). So before it
  // goes, focus goes back to the app the selection is in: the same
  // [NSApp deactivate] defocus-for-render uses. Not when that app is QuickMind
  // itself (the right-click menu): the user is already where they belong.
  function _handBackFocus() {
    if (!_isMac || _sourceIsOwnWindow) return;
    const win = state.magicDotWindow;
    if (!win || win.isDestroyed() || !win.isFocused()) return;
    const r = backdrop.deactivateApp();
    console.log(`[magic-dot] closing: focus back to the app under the selection${r && r.ok ? '' : ` — not possible (${r && r.reason})`}`);
  }

  function _fadeOutAndClose() {
    const win = state.magicDotWindow;
    if (!win || win.isDestroyed()) return;
    if (_dotRunning) return; // never animate-away mid-prompt
    if (_fadeOutTimer) return; // already fading
    _handBackFocus();
    // 220ms — slightly LONGER than the picker's own CSS close transition
    // (magic-dot.js's dismiss() removes .open at the same moment, which
    // plays a 0.2s scale/fade in reverse). The window used to close at the
    // ~160ms mark, a beat before that content transition finished, cutting
    // its last ~40ms off — the window would already be gone.
    const duration = 220;
    const t0 = Date.now();
    _fadeOutTimer = setInterval(() => {
      if (!state.magicDotWindow || state.magicDotWindow.isDestroyed()) {
        clearInterval(_fadeOutTimer); _fadeOutTimer = null; return;
      }
      const t = Math.min(1, (Date.now() - t0) / duration);
      if (t >= 1) {
        clearInterval(_fadeOutTimer); _fadeOutTimer = null;
        _dismissDot(); // closes + nulls the window
      } else {
        try { state.magicDotWindow.setOpacity(1 - t); } catch {}
      }
    }, 16);
  }

  // ── IPC handlers ────────────────────────────────────────────────────────

  ipcMain.on('magic-dot:expanded', () => {
    _dotExpanded = true;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      // Do NOT call focus() — that steals focus from the target app and clears the selection.
      // setIgnoreMouseEvents(false) is enough for the picker to receive clicks.
      // (Focusability is set once, at show time — see _showDot — so BOTH the
      // collapsed dot and the open picker claim key on click and never summon
      // the main window.)
      state.magicDotWindow.setIgnoreMouseEvents(false);
      // Picker now fills the window — turn on native glass behind it.
      _setMagicDotGlass(true);
    }
  });

  ipcMain.on('magic-dot:collapsed', () => {
    _dotExpanded = false;
    _dotHovered = false;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.setIgnoreMouseEvents(true, { forward: true });
      // Back to just the dot — drop the glass so it doesn't linger behind it.
      // (Focusability stays ON — a click on the collapsed dot must still claim
      // key rather than summon the main window; see _showDot.)
      _setMagicDotGlass(false);
    }
  });

  ipcMain.on('magic-dot:set-running', (_, val) => {
    _dotRunning = !!val;
  });

  // Return the dot to the HOTKEY window state before it renders a result: a mouse
  // click on the picker makes this window the KEY window, and a keyed transparent
  // window paints its web content blank (the hotkey path never keys it, so it
  // never blanks). Hiding the dot hands focus back to the source app — exactly
  // what the paste-back path relies on, so the MAIN window is NOT summoned — and
  // showInactive re-reveals it without taking focus, i.e. the same non-key,
  // floating-over-the-source-app state a hotkey run has. The picker's DOM and its
  // native glass survive the hide/show (same window, no reload).
  ipcMain.handle('magic-dot:defocus-for-render', () => {
    if (!_isMac) return false;
    const win = state.magicDotWindow;
    if (!win || win.isDestroyed()) return false;
    if (!win.isFocused()) return true; // not the key window — nothing to leave
    // Preferred: [NSApp deactivate] — leaves the key-window state by handing
    // focus back to the previous app, hiding/moving NOTHING. No close-and-reopen
    // flicker, and the main window is not summoned (focus goes to the source app,
    // not another QuickMind window).
    const r = backdrop.deactivateApp();
    if (r && r.ok) return true;
    // Fallback for a platform/binary without the native deactivate: the older
    // hide→showInactive, which also returns focus to the source app but blinks
    // the window.
    try { win.hide(); win.showInactive(); } catch {}
    return true;
  });

  // True cursor-inside test for the picker's leave detection. The renderer can't
  // know this reliably from DOM events — a stationary cursor emits no pointermove,
  // which the old heuristic misread as "cursor left" and collapsed the picker
  // under the user's pointer.
  ipcMain.handle('magic-dot:cursor-inside', () => {
    try {
      const win = state.magicDotWindow;
      if (!win || win.isDestroyed()) return false;
      const b = win.getBounds();
      const c = screen.getCursorScreenPoint();
      const M = 8; // small margin so edge pixels don't flicker
      return c.x >= b.x - M && c.x <= b.x + b.width + M &&
             c.y >= b.y - M && c.y <= b.y + b.height + M;
    } catch { return false; }
  });

  ipcMain.on('magic-dot:set-interactive', (_, val) => {
    _dotHovered = !!val;
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      state.magicDotWindow.setIgnoreMouseEvents(!val, { forward: !val });
    }
  });

  // Manual window drag — transparent windows don't support -webkit-app-region: drag on Windows
  ipcMain.on('magic-dot:drag-start', () => {
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      // Use Electron's built-in startDrag equivalent — move window with mouse
      const win = state.magicDotWindow;
      const { screen: electronScreen } = require('electron');
      const startCursor = electronScreen.getCursorScreenPoint();
      const startBounds = win.getBounds();

      const moveHandler = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(moveHandler); return; }
        const cursor = electronScreen.getCursorScreenPoint();
        const dx = cursor.x - startCursor.x;
        const dy = cursor.y - startCursor.y;
        win.setPosition(startBounds.x + dx, startBounds.y + dy);
      }, 16);

      // Stop drag on next mouseup
      const { uIOhook } = require('uiohook-napi');
      const stopDrag = () => {
        clearInterval(moveHandler);
        uIOhook.off('mouseup', stopDrag);
      };
      uIOhook.on('mouseup', stopDrag);
    }
  });

  // Manual resize via corner grips (transparent + non-focusable windows lack native resize handles)
  ipcMain.on('magic-dot:resize-start', (_, dir = 'br') => {
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      if (_resizeAnim) { clearInterval(_resizeAnim); _resizeAnim = null; } // don't fight a user drag
      const win = state.magicDotWindow;
      const { screen: electronScreen } = require('electron');
      const sc = electronScreen.getCursorScreenPoint();
      const sb = win.getBounds();

      const resizeHandler = setInterval(() => {
        if (win.isDestroyed()) { clearInterval(resizeHandler); return; }
        const c = electronScreen.getCursorScreenPoint();
        const dx = c.x - sc.x, dy = c.y - sc.y;
        let nx = sb.x, ny = sb.y, nw = sb.width, nh = sb.height;
        if (dir === 'br') { nw = sb.width + dx; nh = sb.height + dy; }
        else if (dir === 'bl') { nx = sb.x + dx; nw = sb.width - dx; nh = sb.height + dy; }
        else if (dir === 'tr') { ny = sb.y + dy; nw = sb.width + dx; nh = sb.height - dy; }
        else if (dir === 'tl') { nx = sb.x + dx; ny = sb.y + dy; nw = sb.width - dx; nh = sb.height - dy; }
        nw = Math.max(220, nw); nh = Math.max(72, nh);
        win.setBounds({ x: Math.round(nx), y: Math.round(ny), width: Math.round(nw), height: Math.round(nh) });
        _reshapeDotGlass(); // keep the native mask matched during a manual resize
      }, 16);

      const { uIOhook } = require('uiohook-napi');
      const stopResize = () => { clearInterval(resizeHandler); uIOhook.off('mouseup', stopResize); };
      uIOhook.on('mouseup', stopResize);
    }
  });

  // Auto-fit window height to picker content
  // In flip mode the dot is anchored at the BOTTOM of the window — keep bottom edge fixed.
  // In normal mode the dot is anchored at the TOP — keep top edge (y) fixed.
  ipcMain.on('magic-dot:set-height', (_, { h, flip, instant } = {}) => {
    if (state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
      const win = state.magicDotWindow;
      const bounds = win.getBounds();
      // Fit to content — floor at 72px (header + one row) so a single-option picker
      // doesn't leave a big empty acrylic gap below the row.
      const newH = Math.max(72, Math.min(800, Math.round(h || 280)));
      const newY = flip ? bounds.y + bounds.height - newH : bounds.y;
      if (instant) {
        // Still collapsed — only the small dot is visible, so there's nothing
        // to see this resize move. Snap it instantly rather than tweening a
        // resize no one should be watching (see magic-dot.js's _fitToContent).
        if (_resizeAnim) { clearInterval(_resizeAnim); _resizeAnim = null; }
        try { win.setBounds({ x: bounds.x, y: Math.round(newY), width: bounds.width, height: newH }); } catch {}
        _reshapeDotGlass();
      } else {
        _animateResize(win, Math.round(newY), newH);
      }
    }
  });

  // Instant close — kept only as the renderer's fallback if dismissAnimated's
  // IPC send itself throws (see magic-dot.js's dismiss()). Every normal exit
  // path now goes through _fadeOutAndClose() below.
  ipcMain.on('magic-dot:dismiss', () => {
    _handBackFocus();
    _dismissDot();
  });

  ipcMain.on('magic-dot:dismiss-animated', () => {
    _fadeOutAndClose();
  });

  // Process a command about the highlighted text
  ipcMain.handle('magic-dot:command', async (_, command) => {
    console.log(`[magic-dot] Command: "${command.slice(0, 50)}" | Selection: "${(_activeSelectionText || '').slice(0, 50)}"`);
    if (!_activeSelectionText) {
      console.warn('[magic-dot] No selection text available');
      return 'No text was selected. Please highlight text and try again.';
    }

    try {
      let fullResult = '';
      let intent = 'general';
      const stream = streamAICommand({
        command,
        screenContext: _activeSelectionText,
        conversationHistory: [],
        skipSave: true,
      });

      for await (const event of stream) {
        if (event.type === 'intent') intent = event.intent;
        else if (event.type === 'chunk') fullResult += event.content;
        else if (event.type === 'error') {
          console.error('[magic-dot] Stream error:', event.error || event.message);
          // A plan cap is not "something went wrong" — say what it is, here and on the pill.
          try { if (require('./pill').notifyPlanLimit(event.code)) return event.error || 'You\u2019ve reached today\u2019s limit.'; } catch {}
          // The user's own AI key could not be used (ADR 0022): the server's
          // sentence says which key and what to do; "went wrong" would not.
          if (typeof event.code === 'string' && event.code.startsWith('byok_')) return event.error || event.message;
          return 'Something went wrong. Please try again.';
        }
      }

      // Strip ACTION_JSON and INTENT prefix if present
      fullResult = fullResult.replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
      console.log(`[magic-dot] Response (${intent}): "${fullResult.slice(0, 80)}"`);
      return fullResult || 'No response generated.';
    } catch (err) {
      console.error('[magic-dot] Command failed:', err.message);
      return 'Something went wrong. Please try again.';
    }
  });

  // Type response into the original app (use _targetHwnd saved at capture time)
  ipcMain.on('magic-dot:type', (_, text) => {
    if (!text) return;
    const savedClipboard = clipboard.readText() || '';
    const hwnd = _targetHwnd;
    // Morph the window closed (fade + the picker's own reverse CSS transition,
    // already playing from the renderer's dismiss()) instead of yanking it
    // away with an instant hide(). That hide() ran FIRST, well before the
    // renderer's 700ms setTimeout(dismiss, 700) ever got a chance to fire —
    // so no matter how nice dismiss()/_fadeOutAndClose()'s animation was, the
    // window was already gone by the time it ran. The expanded dot is now
    // focusable on macOS (so a click claims key instead of summoning the main
    // window — see magic-dot:expanded), which means it CAN hold focus while the
    // picker is open. That is fine here: _fadeOutAndClose() hides the window
    // FIRST, and hiding it returns key focus to the original app (the macOS
    // branch below depends on exactly that), so the target app is frontmost and
    // receives the paste as soon as it has the focus back (at most 400 ms
    // later, the flat wait it used to be). _dotRunning normally blocks
    // _fadeOutAndClose() mid-prompt; this handler only ever fires once a
    // result is in hand, so it's correct to clear it here.
    _dotRunning = false;
    _fadeOutAndClose();
    // Write the result to clipboard immediately — as formatted text when the
    // selection was formatted (headings, bold, lists, tables land as such).
    console.log(`[magic-dot:type] pasting as ${_writeResultToClipboard(text)} text`);
    // Focus the target app, then paste once it has the focus back
    // (lib/pasteWhenFocused.js): it waited a flat 400 ms on every action.
    if (hwnd) {
      try { require('../lib/winFocus').focusWindow(hwnd); } catch {}
    }
    require('../lib/pasteWhenFocused').whenFocusIsBack({
      targetHasFocus: () => _targetHasFocus(hwnd),
      log: (line) => console.log(`[magic-dot:type] ${line}`),
    }, () => {
      if (process.platform === 'darwin') {
        // macOS: hiding the dot returned focus to the original app — paste with
        // Cmd+V via System Events (mirrors the macOS Cmd+C selection read). The
        // Windows path below can't run here (no hwnd / Win32). Needs Accessibility
        // permission, same as the copy.
        console.log('[magic-dot:type] sending Cmd+V (osascript) on macOS');
        require('child_process').exec(
          `osascript -e 'tell application "System Events" to keystroke "v" using command down'`,
          { timeout: 1500 },
          (err) => {
            if (err) console.error('[magic-dot:type] Cmd+V error:', err.message);
            setTimeout(() => { clipboard.writeText(savedClipboard); }, 500);
          }
        );
        return;
      }
      // Native Ctrl+V via Win32 SendInput — no powershell.exe (not flagged by EDR).
      console.log(`[magic-dot:type] sending Ctrl+V (native) to hwnd=${hwnd}`);
      try { require('../lib/winFocus').sendCtrlV(); }
      catch (e) { console.error('[magic-dot:type] sendCtrlV error:', e.message); }
      setTimeout(() => { clipboard.writeText(savedClipboard); }, 500);
    });
  });

  // Does the app under the selection have the keyboard again? macOS: the
  // focused app (an in-process Accessibility read, no Apple Event) is no longer
  // QuickMind, which the dot hands back when it closes. Windows: the window
  // the selection was in is in front. null when it cannot be told.
  function _targetHasFocus(hwnd) {
    try {
      if (process.platform === 'darwin') {
        const pid = require('../lib/macSelection').frontmostPid();
        return pid == null ? null : pid !== process.pid;
      }
      if (process.platform === 'win32' && hwnd) {
        return Number(require('../lib/winFocus').getForegroundWindow()) === Number(hwnd);
      }
    } catch {}
    return null;
  }

  // Copy response to clipboard
  ipcMain.on('magic-dot:copy', (_, text) => {
    if (text) { console.log(`[clipboard] magic-dot:copy — writing "${text.slice(0, 40)}..." (${_writeResultToClipboard(text)})`); }
  });

  // Open full chat in the strip with context
  ipcMain.on('magic-dot:open-chat', (_, { highlighted, response }) => {
    const { expandStrip } = require('../lib/windowManager');
    expandStrip(store, { screenContext: highlighted || '', mode: 'command' });

    // Pre-populate the strip with the conversation so far
    if (highlighted && response) {
      state.lastConversation = [
        { role: 'user', content: highlighted },
        { role: 'assistant', content: response },
      ];
    }
  });

  // ── QuickDot: the picker's prompts (the list itself: registerPromptList) ──

  // Prompts for the magic dot picker. Includes the current selection's editability
  // so the renderer can hide Replace actions when the highlighted text can't be
  // written back to (e.g. an article on a web page).
  ipcMain.handle('quickdot:get-prompts-filtered', async () => {
    // ── THE PICKER RENDERS FROM CACHE, INSTANTLY ─────────────────────────────
    // This used to `await syncPromptsFromServer()` before returning, so opening
    // the picker paid a full server round-trip EVERY time — and when auth was
    // failing (e.g. a token that could not refresh) that was ~3 seconds of
    // ret/refresh before it fell back to the cache, which is the "hover the dot,
    // then blank for 3s, then the options appear" report. The prompt list is
    // already on disk (syncPromptsFromServer writes it); a few-seconds-stale
    // list is invisible, a 3s blank picker is not.
    //
    // Editability resolves synchronously on the AX path but the osascript
    // fallback can take ~150ms — cap the wait so a slow probe can't stall the
    // picker either. A momentarily-wrong Replace/Read split self-corrects on
    // the background refresh below.
    try {
      if (_editablePromise) {
        await Promise.race([_editablePromise, new Promise((r) => setTimeout(r, 250))]);
      }
    } catch {}
    const cached = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    // Refresh in the background — never on the picker's critical path. If the
    // server has newer prompts, push them so THIS open updates too.
    syncPromptsFromServer().then((fresh) => {
      try {
        if (fresh && JSON.stringify(fresh) !== JSON.stringify(cached)
            && state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
          state.magicDotWindow.webContents.send('magic-dot:prompts-updated', { prompts: fresh, editable: _isEditable });
        }
      } catch {}
    }).catch(() => {});
    return { prompts: cached, editable: _isEditable };
  });

  // ── QuickDot: run a prompt on the active selection ───────────────────────

  ipcMain.handle('quickdot:run-prompt', async (_, { promptId }) => {
    const prompts = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    const prompt = prompts.find(p => p.id === promptId);
    if (!prompt) return { error: 'Prompt not found' };
    const _tRun = Date.now();
    // Read the selection NOW — including the clipboard Ctrl+C fallback — if it wasn't
    // captured up front (non-UIA apps). This is the ONLY place the clipboard is
    // touched, and only because the user actually picked an action.
    if (_pendingSelectionRead || !_activeSelectionText) {
      const t = await _readSelectedText({ deliberate: true });
      if (t) _activeSelectionText = t;
      _pendingSelectionRead = false;
    }
    const _tRead = Date.now() - _tRun;
    // No text — either the selection is gone, or this was a dot placed from a
    // gesture in an unreadable app (Chrome) that turned out not to be over text.
    // `noSelection` tells the picker to just close quietly rather than flash an
    // error, so an occasional stray dot in a web view costs nothing when clicked.
    if (!_activeSelectionText) return { error: 'No text selected', noSelection: true };
    try {
      let fullResult = '';
      // Embed the highlighted text directly in the command so the AI knows what to
      // act on. The protocol line lets the model decline cleanly: if the selection
      // is empty / gibberish / can't be processed for this action, it must reply
      // with a CANNOT_FULFILL sentinel instead of a chatty refusal — which the
      // client then SHOWS in the picker rather than pasting over the user's text.
      // A FORMATTED selection goes to the model as Markdown that mirrors its
      // formatting, with the rule to keep that structure; the answer is pasted
      // back as rich text. A plain one is told not to invent Markdown, since it
      // will be pasted exactly as written.
      // The request and the reading of its answer are lib/transformCommand.js,
      // shared with Notes' transforms (ipc/notes.js), so a prompt does the
      // same thing on a selection here as on a note there.
      const sel = _selectionForModel();
      _lastResultRich = sel.rich;
      const fullCommand = buildTransformCommand({ instruction: prompt.prompt, text: sel.text, rich: sel.rich });
      const stream = _runStream({ command: fullCommand });
      for await (const event of stream) {
        if (event.type === 'chunk') fullResult += event.content;
        else if (event.type === 'error') return { error: event.error || event.message || 'Something went wrong', code: event.code || null };
      }
      const read = readTransformResult(fullResult);
      // The measurement for "it is slow": the whole action up to the paste.
      console.log(`[quickdot] "${prompt.name || prompt.id}" answered in ${Date.now() - _tRun} ms (selection read ${_tRead} ms, ${sel.rich ? 'formatted' : 'plain'}, ${fullResult.length} chars)`);
      // Model declined — return the reason with fulfilled:false so the client shows
      // it in the menu instead of pasting it into the user's document.
      if (read.declined) {
        return { result: read.reason, kind: prompt.kind || 'replace', editable: _isEditable, fulfilled: false };
      }
      fullResult = read.text;
      // editable rides along so a Replace action triggered on non-editable text
      // (e.g. via global hotkey on an article) degrades to copy-to-clipboard
      // instead of failing to paste.
      return { result: fullResult || '', kind: prompt.kind || 'replace', editable: _isEditable, fulfilled: true };
    } catch (err) {
      console.error('[quickdot] run-prompt error:', err.message);
      return { error: err.message };
    }
  });

  // ── QuickDot: run a preset on text already in hand, through the dot UI ────
  // The tail of the hotkey path, and now the whole of the right-click path
  // (lib/windowManager.js attachContextMenu): show the dot, and once its page is
  // up tell it to run `prompt`. The dot renderer then does what it does for a
  // hovered pick — `quickdot:run-prompt` above, the Replace/Copy split, the
  // decline sentinel. Neither caller re-implements any of that; a second way to
  // run a preset is exactly how "Polish from the hotkey" and "Polish from the
  // menu" would come to disagree.
  function _showDotAndAutoRun(prompt, text, via) {
    _showDot(text);
    const win = state.magicDotWindow;
    if (!win || win.isDestroyed()) { console.log(`[quickdot] ${via}: dot window missing after show — aborting`); return false; }

    // Wait for page to be ready, then send auto-run
    const sendAutoRun = () => {
      if (!win.isDestroyed()) {
        win.webContents.send('magic-dot:auto-run', {
          promptId: prompt.id,
          promptName: prompt.name,
        });
        console.log(`[quickdot] Auto-run sent: ${prompt.name} (${via})`);
      }
    };

    // Check if already loaded (race-safe)
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', sendAutoRun);
    } else {
      sendAutoRun();
    }
    return true;
  }

  // The list the dot and the hotkeys work from — ONE default, this file's.
  // windowManager reads it through `state` (it is required by this module, so
  // it cannot require this module back) to build the right-click menu. A
  // company's app never gets here, so its right-click menu has no presets.
  state.listQuickDotPresets = () => store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);

  /**
   * Run one preset on text the caller already has — the right-click menu in
   * QuickMind's own windows. Unlike the hotkey there is nothing to probe: the
   * selection and its editability come from the renderer's own `context-menu`
   * event, which is exact where the AX/UIA probes are a guess. `targetHwnd` is
   * the QuickMind window holding the selection (Windows), so a Replace pastes
   * back into it rather than into whatever app main last saw focused.
   */
  state.runQuickDotPreset = (promptId, { text, editable = false, anchor = null, targetHwnd = null } = {}) => {
    const prompt = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS).find((p) => p.id === promptId);
    if (!prompt) { console.warn(`[quickdot] Context menu: preset ${promptId} not found`); return false; }
    const t = String(text == null ? '' : text);
    if (!t.trim()) return false;
    _activeSelectionText = t;
    _activeSelectionHtml = '';
    _pendingSelectionRead = false;     // the text is in hand — never touch the clipboard for it
    _isEditable = !!editable;
    _editablePromise = Promise.resolve(_isEditable);
    _targetHwnd = targetHwnd || null;
    // No text geometry from a right-click; the dot lands beside the pointer,
    // the same fallback the hotkey takes when UIA has no rect.
    _selectionEndPoint = null;
    _selectionBounds = null;
    _selectionAnchor = anchor || (() => { const c = screen.getCursorScreenPoint(); return { x: c.x + 8, y: c.y + 4 }; })();
    return _showDotAndAutoRun(prompt, t, 'Context menu');
  };

  // ── QuickDot: dynamic global shortcuts ───────────────────────────────────
  // Registers a global hotkey for every prompt that has a shortcut defined.
  // Re-registers whenever prompts are saved.

  const { app } = require('electron');
  let _registeredQdShortcuts = [];
  let _hotkeyFiring = false; // true while a QuickDot hotkey is being processed

  function _registerQuickDotShortcuts() {
    // Unregister previous QuickDot shortcuts
    for (const sc of _registeredQdShortcuts) {
      try { globalShortcut.unregister(sc); } catch {}
    }
    _registeredQdShortcuts = [];

    // QuickDot is disabled during onboarding — its global hotkeys (Alt+1/2/3)
    // must not fire while the user is in the tour. complete-onboarding calls
    // this again (via state.registerQuickDotShortcuts) once onboarding is done.
    if (state.isOnboarding()) return;

    const prompts = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
    // Collected so the user hears about a refused hotkey ONCE, by name, instead
    // of it living only in a log file nobody reads — see the notify below.
    const _refused = [];
    for (const prompt of prompts) {
      const sc = prompt.shortcut;
      if (!sc) continue;
      try {
        const _ok = globalShortcut.register(sc, async () => {
          if (state.floatingPillRecording || state.meetingRecording) return;
          _hotkeyFiring = true;
          try {
            const currentPrompts = store.get('quickDotPrompts', DEFAULT_QUICKDOT_PROMPTS);
            const currentPrompt = currentPrompts.find(p => p.shortcut === sc);
            if (!currentPrompt) return;
            // Capture the REAL foreground window now (the global hotkey doesn't change
            // focus, so this is the app holding the selection). state.lastFocusedApp can
            // be stale / a different hwnd, which sent the replace paste-back to the wrong
            // window — the mouse path uses captureFocus() for exactly this reason.
            _targetHwnd = null;
            try {
              if (process.platform === 'win32') {
                const _focus = require('../lib/winFocus').captureFocus();
                if (_focus && _focus.hwnd) _targetHwnd = _focus.hwnd;
              }
            } catch {}
            if (!_targetHwnd) _targetHwnd = state.lastFocusedApp?.hwnd || null;
            let text = await _readSelectedText({ deliberate: true });
            // If the QuickDot is ALREADY up (typically the picker is expanded, so
            // it now holds focus and a fresh Cmd+C reads nothing from the source
            // app), reuse the selection captured when the dot first appeared
            // instead of aborting. Without this, the option hotkeys did nothing
            // once the picker was open — they only worked while the bare collapsed
            // dot was showing (source app still focused). The picker is showing the
            // options for that captured selection, so running one on it is exactly
            // the intent.
            if (!text && _activeSelectionText &&
                state.magicDotWindow && !state.magicDotWindow.isDestroyed()) {
              console.log(`[quickdot] Hotkey ${sc}: re-read empty but the dot is up — reusing the captured selection`);
              text = _activeSelectionText;
            }
            if (!text) { console.log(`[quickdot] Hotkey ${sc}: no selected text — aborting`); return; }
            _activeSelectionText = text;

            // Recompute editability for this selection (the hotkey bypasses the
            // mouseup capture) so a Replace prompt fired on read-only text knows
            // to copy instead of paste.
            _isEditable = false;
            try {
              if (process.platform === 'win32') {
                const wf = require('../lib/winFocus');
                _isEditable = wf.isFocusedControlEditable ? wf.isFocusedControlEditable() : false;
                if (!_isEditable && wf.isFocusedControlEditableUIA) {
                  const uia = await wf.isFocusedControlEditableUIA();
                  if (uia === true) _isEditable = true;
                }
              } else if (process.platform === 'darwin') {
                _checkMacEditable();
              }
            } catch {}

            // Smart-place the popup at the end of the selection (falls back to the
            // cursor when geometry isn't available). Cleared first so a stale point
            // from a previous mouse selection isn't reused.
            _selectionEndPoint = null;
            try {
              const _wf = require('../lib/winFocus');
              const rect = _wf.getSelectionEndRect ? await _wf.getSelectionEndRect() : null;
              if (rect) {
                const dip = (typeof screen.screenToDipPoint === 'function')
                  ? screen.screenToDipPoint({ x: rect.endX, y: rect.centerY })
                  : { x: rect.endX, y: rect.centerY };
                _selectionEndPoint = { x: Math.round(dip.x), centerY: Math.round(dip.y) };
              } else {
                const c = screen.getCursorScreenPoint();
                _selectionBounds = null;
                _selectionAnchor = { x: c.x + 8, y: c.y + 4 };
              }
            } catch {}

            // Show the QuickDot popup — run the prompt through the UI. A user-initiated
            // hotkey always shows (no off-screen guard).
            _showDotAndAutoRun(currentPrompt, text, `Hotkey ${sc}`);
          } catch (err) {
            console.error(`[quickdot] Hotkey ${sc} error:`, err.message);
          } finally {
            _hotkeyFiring = false;
          }
        });
        // globalShortcut.register returns false (without throwing) when the OS or
        // another app already owns the accelerator — log that instead of pretending
        // it registered, so a silent conflict (e.g. Alt+1 grabbed elsewhere) is visible.
        if (_ok) {
          _registeredQdShortcuts.push(sc);
          console.log(`[quickdot] Registered shortcut: ${sc} → "${prompt.name}"`);
        } else {
          console.warn(`[quickdot] FAILED to register ${sc} → "${prompt.name}" — already taken by the OS or another app?`);
          _refused.push({ sc, name: prompt.name });
        }
      } catch (err) {
        console.warn(`[quickdot] Could not register shortcut ${sc}:`, err.message);
        _refused.push({ sc, name: prompt.name });
      }
    }

    // ── A HOTKEY THE OS REFUSED IS NOT A SAVED HOTKEY ─────────────────────
    //
    // From a field log: Meta+4 and Meta+6 failed to register on EVERY launch,
    // for weeks, and the only trace was this warning. The user's reading was
    // "my hotkeys keep resetting to default after a reinstall" — the prompts
    // and their bindings were in fact stored and restored perfectly. Windows
    // simply reserves Win+1..Win+9 for launching taskbar apps and will not
    // hand them over, so those two could never fire and the three that could
    // (Alt+1/2/3) looked like "the defaults came back".
    //
    // Said once per registration pass, keyed so a re-register does not stack
    // toasts, and it names the combos — a silent failure sent us chasing a
    // sync bug that did not exist.
    if (_refused.length) {
      const _what = _refused.map(r => `${_prettyAccel(r.sc)} (${r.name})`).join(', ');
      try {
        require('./pill').notify({
          tier: 'informational',
          key: 'quickdot-hotkey-refused',
          icon: 'alert',
          title: _refused.length === 1 ? 'A shortcut could not be claimed' : `${_refused.length} shortcuts could not be claimed`,
          sub: `${_what} — the OS or another app already owns ${_refused.length === 1 ? 'it' : 'them'}. Pick a different combo in Settings.`,
        });
      } catch { /* no strip window yet at boot — the log still has it */ }
    }
  }

  /** Win+4 rather than Meta+4 — the label the user's keyboard actually has. */
  function _prettyAccel(sc) {
    const mac = process.platform === 'darwin';
    return String(sc || '')
      .replace(/\bCommandOrControl\b/g, mac ? 'Cmd' : 'Ctrl')
      .replace(/\bMeta\b|\bSuper\b/g, mac ? 'Cmd' : 'Win')
      .replace(/\bControl\b/g, 'Ctrl')
      .replace(/\bAlt\b/g, mac ? 'Option' : 'Alt');
  }

  // Expose so complete-onboarding can (re-)register QuickDot once the tour ends.
  state.registerQuickDotShortcuts = _registerQuickDotShortcuts;

  // The switch changed under the app (lib/companyPolicy.js tells of a cloud
  // pull or a sign-out that changed it). Off closes a dot that is up and lets
  // go of the preset hotkeys; on takes them again. Both windows hear it, so
  // the switches in Settings and the strip follow.
  _policy.onChange(({ changed }) => {
    if (!changed.includes('magicDot')) return;
    const on = _policy.isOn('magicDot');
    if (!on) { try { _dismissDot(true); } catch {} }
    try { _registerQuickDotShortcuts(); } catch (e) { console.warn('[quickdot] re-register after a policy change failed:', e.message); }
    state.sendToWindow(state.miniStripWindow, 'settings:magic-dot-changed', on);
    state.sendToWindow(state.mainWindow, 'settings:magic-dot-changed', on);
  });

  app.whenReady().then(() => _registerQuickDotShortcuts());
}

module.exports = { register };
