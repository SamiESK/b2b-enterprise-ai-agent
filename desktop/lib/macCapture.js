'use strict';

/**
 * macCapture.js — macOS equivalents of the Windows UIAutomation + PowerShell pipeline.
 *
 * Provides the same API surface as the Windows functions in screenCapture.js so
 * callers (pill.js, focusTracker.js) need no platform-awareness beyond the branch:
 *
 *   extractAccessibleText(specs)    → extractTextMac(specs)
 *   captureAppWindowsByHwnds(specs) → captureWindowsMac(specs)
 *   activateTab(hwnd, title)        → activateTabMac(appName, title)
 *
 * Text extraction uses JavaScript injection via AppleScript:
 *   - Chrome family: requires  View > Developer > "Allow JavaScript from Apple Events"
 *   - Safari:        requires  Settings > Developer > "Allow JavaScript from Apple Events"
 *                    (lib/safariSetup.js walks the user there)
 *
 * Screenshots use Electron desktopCapturer (requires Screen Recording permission).
 * Image stitching is done in-process with raw RGBA bitmaps — no external dependencies.
 */

const { exec } = require('child_process');
const path = require('path');
const os   = require('os');
const fs   = require('fs');
const {
  judgeIconBitmap, createIconLedger, bplistIconName: _bplistIconName,
} = require('./macAppIcon');
const { canvasEditorKind, pageOnlyNote } = require('./canvasEditor');
const { SCREEN_TEXT_MAX, perSourceLimit, cutWithNote } = require('./contextBudget');
const { isWhatsAppApp } = require('./whatsappStore');

// Chromium-family browsers that share the Chrome AppleScript dictionary
const CHROME_FAMILY = new Set([
  'Google Chrome', 'Chromium', 'Brave Browser', 'Arc',
  'Opera', 'Vivaldi', 'Microsoft Edge',
]);

// The ONE error string that means "Allow JavaScript from Apple Events" is off,
// as opposed to the many that mean the question never reached Chrome (no front
// window, a chrome:// tab, Automation not granted, timeout). Shared by the
// extraction path and the probe so those two can never drift into disagreeing
// about what off looks like.
const JS_AE_OFF_RE = /Apple Events|JavaScript through AppleScript is turned off/i;
// macOS refusing QuickMind the right to script the browser at all (System
// Settings ▸ Privacy & Security ▸ Automation, error -1743). Its text, "Not
// authorized to send Apple events", ALSO matches JS_AE_OFF_RE, so it is
// checked FIRST wherever a refusal is classified: a different permission, a
// different fix, and the JavaScript switch cannot help. Same pattern as
// safariSetup.js and browserMediaMac.js (appleEventsRefusal.js), which
// already checked it first; this file did not, and a missing Automation grant
// read as "JavaScript is off" (2026-10-26).
const AUTOMATION_DENIED_RE = /-1743|not authori[sz]ed|not allowed to send/i;

// Apps whose real content is a GPU/canvas surface — their Accessibility tree
// exposes only toolbar/sidebar chrome ("Layer 1", "Fill", "Stroke"), NOT what
// the user is actually looking at. Reading AX text here would send misleading
// chrome instead of the design, so we skip AX entirely and let the caller fall
// back to a screenshot (mirrors the Windows behaviour, where these apps have no
// text-bearing Document control). Matched as a case-insensitive substring.
const CANVAS_APP_TOKENS = [
  'figma', 'sketch', 'framer', 'spline', 'rive', 'principle',
  'photoshop', 'illustrator', 'indesign', 'after effects', 'premiere',
  'lightroom', 'adobe xd', 'affinity', 'pixelmator', 'procreate',
  'blender', 'cinema 4d', 'cinema4d', 'unity', 'unreal',
];
function _isCanvasApp(appName) {
  const n = (appName || '').toLowerCase();
  return CANVAS_APP_TOKENS.some(t => n.includes(t));
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function _esc(str) {
  // Escape double-quotes for inline AppleScript string literals
  return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Normalize dash variants (figure/en/em/horizontal-bar/minus) to a plain hyphen.
// Google Meet etc. render their tab title with an en-dash ("Meet – <code>") while
// the selected chip title can carry a hyphen, so an exact `contains` match misses.
const _normDash = (s) => String(s || '').replace(/[‒–—―−]/g, '-');

// Strip Chrome/Chromium WINDOW-chrome noise so a window title reduces to the real
// page <title>. Chrome's memory-saver badge ("- High memory usage - 1.5 GB"), the
// "- Pinned"/"- Audio playing"/"- Muted" tab badges, and the trailing
// "- <Browser> - <Profile>" suffix all appear in the OS window title but NOT in
// Chrome's `title of tab`. Left in, they made the captured title LONGER than the
// real tab title, so `cleanTabTitle contains noisyTitle` was always false — which
// silently broke tab matching for Gmail/Workspace threads (NOMATCH → no capture).
// Idempotent: cleaning an already-clean page title is a no-op.
function cleanBrowserTitle(title, appName) {
  if (!title) return '';
  let t = String(title);
  const cut = (name) => { if (!name) return; const i = t.lastIndexOf(` - ${name}`); if (i > 0) t = t.slice(0, i); };
  cut(appName);
  for (const b of ['Google Chrome', 'Chromium', 'Brave Browser', 'Brave', 'Microsoft Edge', 'Opera', 'Vivaldi', 'Arc', 'Safari']) cut(b);
  return t
    .replace(/\s*[-–—]\s*(?:High\s+)?memory usage\s*[-–—]\s*[\d.,]+\s*[KMGT]?B\b/gi, '')
    .replace(/\s*[-–—]\s*Pinned\b/gi, '')
    .replace(/\s*[-–—]\s*(?:Audio playing|Muted|Casting|Recording|Sharing[^-–—]*)\b/gi, '')
    .trim();
}

// Symmetric title match: clean Chrome-chrome + normalize dashes on BOTH sides, then
// accept either as a substring of the other. Handles the window-name vs tab-title
// asymmetry (one carries badges/suffix the other doesn't, plus unread "(3) " prefixes).
function _titleMatch(a, b) {
  const x = _normDash(cleanBrowserTitle(a)).toLowerCase();
  const y = _normDash(cleanBrowserTitle(b)).toLowerCase();
  return !!x && !!y && (x.includes(y) || y.includes(x));
}

// AppleScript counterpart of _normDash. Defined via `character id` so no raw
// unicode is embedded in the script file. Prepend to a script and call `my qmN(x)`.
const _AS_NORM = `on qmN(s)
	set s to (s as text)
	set _tid to AppleScript's text item delimiters
	repeat with d in {character id 8210, character id 8211, character id 8212, character id 8213, character id 8722}
		set AppleScript's text item delimiters to (d as text)
		set _ps to text items of s
		set AppleScript's text item delimiters to "-"
		set s to (_ps as text)
	end repeat
	set AppleScript's text item delimiters to _tid
	return s
end qmN
`;

/**
 * AppleScript handler: the window of `fp` the user is actually WORKING IN.
 * Prepend to a script and call `my qmFW(fp)`.
 *
 * Not `front window`, and not `window 1` — those are the process's z-order, and
 * an always-on-top panel sits at the top of it while never being the window you
 * are using. Google Meet is the case that made this obvious: sharing your
 * screen gives Chrome a floating "you are sharing your screen" bar (and Meet's
 * mini window) that outranks every real Chrome window. Ask for the front window
 * and you get the bar, so the chip title, the focused-window screenshot, and
 * the browser text read all stayed pinned to Meet no matter which tab or app
 * the user moved to. QuickMind looked stubborn because every one of its eyes
 * was pointed at the same floating strip.
 *
 * AXFocusedWindow is the window with keyboard focus; AXMain is the process's
 * main window. A floating utility panel is neither. Falls back to `front
 * window` so behaviour is unchanged wherever the AX attributes aren't exposed.
 */
const _AS_FOCUSED_WINDOW = `on qmFW(fp)
	tell application "System Events"
		try
			set fw to value of attribute "AXFocusedWindow" of fp
			if fw is not missing value then return fw
		end try
		try
			repeat with w in windows of fp
				try
					if (value of attribute "AXMain" of w) is true then return w
				end try
			end repeat
		end try
		try
			return front window of fp
		end try
	end tell
	return missing value
end qmFW
`;

function _writeScript(content) {
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const p   = path.join(os.tmpdir(), `qm_mac_${uid}.applescript`);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

function _runScript(scriptPath, timeoutMs = 6000, maxBufMb = 20) {
  return new Promise(resolve => {
    exec(
      `osascript "${scriptPath}"`,
      { timeout: timeoutMs, maxBuffer: maxBufMb * 1024 * 1024 },
      (err, out) => {
        try { fs.unlinkSync(scriptPath); } catch {}
        resolve({ err, out: String(out || '').trim() });
      }
    );
  });
}

// Run a JavaScript-for-Automation (JXA) script. JXA exposes the same
// Accessibility API as AppleScript's System Events but with real control flow,
// which makes a bounded AX-tree traversal far easier and faster to express.
function _runJxa(content, timeoutMs = 6000, maxBufMb = 20) {
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const p   = path.join(os.tmpdir(), `qm_mac_${uid}.js`);
  fs.writeFileSync(p, content, 'utf8');
  return new Promise(resolve => {
    exec(
      `osascript -l JavaScript "${p}"`,
      { timeout: timeoutMs, maxBuffer: maxBufMb * 1024 * 1024 },
      (err, out) => {
        try { fs.unlinkSync(p); } catch {}
        resolve({ err, out: String(out || '').trim() });
      }
    );
  });
}

// ── Permission check ──────────────────────────────────────────────────────────

/**
 * Returns true when Screen Recording permission is granted.
 * Without it desktopCapturer thumbnails are black.
 */
function hasScreenRecordingPermission() {
  if (process.platform !== 'darwin') return true;
  try {
    const { systemPreferences } = require('electron');
    return systemPreferences.getMediaAccessStatus('screen') === 'granted';
  } catch { return true; }
}

/**
 * macOS screen-context permission status. Screen Recording is needed for any
 * screenshot; Accessibility is needed for AX text + System Events (frontmost
 * app, AppleScript control). Without these, screen context cannot work.
 */
function getMacPermissionStatus() {
  if (process.platform !== 'darwin') return { screen: true, accessibility: true };
  try {
    const { systemPreferences } = require('electron');
    return {
      screen: systemPreferences.getMediaAccessStatus('screen') === 'granted',
      accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    };
  } catch { return { screen: true, accessibility: true }; }
}

/**
 * If a macOS permission required for screen context is missing, return a short
 * instruction the model can relay to the user; otherwise null. Used so a missing
 * permission surfaces as actionable guidance instead of a silent "I can't see it".
 */
function macPermissionHint() {
  if (process.platform !== 'darwin') return null;
  const { screen, accessibility } = getMacPermissionStatus();
  const missing = [];
  if (!screen) missing.push('Screen Recording');
  if (!accessibility) missing.push('Accessibility');
  if (missing.length === 0) return null;
  return `[QuickMind can't read the screen because macOS ${missing.join(' and ')} permission is not granted. `
    + `Tell the user to open System Settings → Privacy & Security → ${missing.join(' and ')}, enable QuickMind, then quit and reopen QuickMind.]`;
}

// ── Tab activation ────────────────────────────────────────────────────────────

/**
 * Switch a browser tab IN THE BACKGROUND — no `activate`, no `set index of w to 1`.
 * The app stays wherever it is on screen; only its internal active-tab state changes.
 * Mirrors the Windows UIAutomation InvokePattern approach that avoids hijacking focus.
 */
async function _switchTabMacNoActivate(appName, tabTitle) {
  if (process.platform !== 'darwin') return;

  const safeApp   = _esc(appName);
  const safeTitle = _esc(cleanBrowserTitle(tabTitle, appName));

  let script;

  if (appName === 'Safari') {
    // Use an explicit indexed reference (tab i of w) — Safari's "current tab"
    // setter is unreliable when given a `repeat with t` loop variable: it can
    // return without error yet leave the visible tab unchanged.
    script = `${_AS_NORM}
try
  tell application "Safari"
    repeat with w in (every window)
      try
        set tc to (count of tabs of w)
        repeat with i from 1 to tc
          if my qmN(name of tab i of w) contains my qmN("${safeTitle}") then
            set current tab of w to (tab i of w)
            return "OK"
          end if
        end repeat
      end try
    end repeat
    return "NOMATCH"
  end tell
on error errMsg
  return "ERR:" & errMsg
end try`;

  } else if (CHROME_FAMILY.has(appName)) {
    script = `${_AS_NORM}
try
  tell application "${safeApp}"
    repeat with w in (every window)
      try
        repeat with t in (every tab of w)
          if my qmN(title of t) contains my qmN("${safeTitle}") then
            set active tab index of w to (index of t)
            return "OK"
          end if
        end repeat
      end try
    end repeat
    return "NOMATCH"
  end tell
on error errMsg
  return "ERR:" & errMsg
end try`;

  } else {
    // Non-browser: nothing to switch, skip entirely
    return;
  }

  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 4000);
  console.log(`[QM _switchTabMacNoActivate] app="${appName}" title="${tabTitle}" → ${err ? 'exec-err' : out}`);
}

/**
 * Switch a browser to the tab whose title contains `tabTitle`, then bring the
 * window to the front.  Falls back to a simple activate for non-browser apps.
 *
 * Only use this when the user has explicitly requested focus (e.g. clicking a chip
 * to open it). For background content reading, use _switchTabMacNoActivate instead.
 *
 * Automation permission dialog will appear on first call — this is expected macOS
 * behaviour and cannot be suppressed.
 */
async function activateTabMac(appName, tabTitle) {
  if (process.platform !== 'darwin') return;

  const safeApp   = _esc(appName);
  const safeTitle = _esc(cleanBrowserTitle(tabTitle, appName));

  let script;

  if (appName === 'Safari') {
    script = `${_AS_NORM}
try
  tell application "Safari"
    repeat with w in (every window)
      try
        repeat with t in (every tab of w)
          if my qmN(name of t) contains my qmN("${safeTitle}") then
            set current tab of w to t
            set index of w to 1
            activate
            return "OK"
          end if
        end repeat
      end try
    end repeat
    return "NOMATCH"
  end tell
on error errMsg
  return "ERR:" & errMsg
end try`;

  } else if (CHROME_FAMILY.has(appName)) {
    script = `${_AS_NORM}
try
  tell application "${safeApp}"
    repeat with w in (every window)
      try
        repeat with t in (every tab of w)
          if my qmN(title of t) contains my qmN("${safeTitle}") then
            set active tab index of w to (index of t)
            set index of w to 1
            activate
            return "OK"
          end if
        end repeat
      end try
    end repeat
    return "NOMATCH"
  end tell
on error errMsg
  return "ERR:" & errMsg
end try`;

  } else {
    // Non-browser: just bring it to front
    script = `try\n  tell application "${safeApp}" to activate\n  return "OK"\non error errMsg\n  return "ERR:" & errMsg\nend try`;
  }

  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 4000);
  console.log(`[QM activateTabMac] app="${appName}" title="${tabTitle}" → ${err ? 'exec-err' : out}`);
}

// ── Tab title reader ─────────────────────────────────────────────────────────

/**
 * Returns the title of the currently active tab in a browser, or null.
 * Used to record the pre-capture state so we can restore it afterwards.
 */
async function _getActiveTabTitleMac(appName) {
  try {
    let script;
    if (appName === 'Safari') {
      script = `try\n  tell application "Safari" to return name of current tab of front window\non error\n  return ""\nend try`;
    } else if (CHROME_FAMILY.has(appName)) {
      script = `try\n  tell application "${_esc(appName)}" to return title of active tab of front window\non error\n  return ""\nend try`;
    } else {
      return null;
    }
    const p = _writeScript(script);
    const { out } = await _runScript(p, 3000);
    return out || null;
  } catch { return null; }
}

// ── Text extraction ─────────────────────────────────────────────────────────

// What a browser tab's block says when the page yielded no text at all. It must
// not read as "the page is empty" — see the branch that uses it.
const NO_PAGE_TEXT_NOTE =
  '(page text could not be read — this tab is NOT known to be empty. Some editors, '
  + 'Google Docs among them, paint their text into a canvas that exposes no readable '
  + 'text. Any screenshot attached to this turn is the only view of the content.)';

/**
 * Why a tab in the background came back empty, when the reason is the
 * browser's "Allow JavaScript from Apple Events" being off. Descriptive, like
 * the note above: it rides in capture text. What to tell the user is the
 * notice line commandContext adds (jsFromAeNotice).
 */
function jsAeOffNote(appName, { fetched = false } = {}) {
  return `(this tab could not be read from ${appName} itself: its "Allow JavaScript from Apple Events" setting is off`
    + (fetched ? ', so any text above is the page at its public address, which for a signed-in app such as WhatsApp or Gmail is only its sign-in page' : '')
    + '. The tab is NOT known to be empty.)';
}

/**
 * The notice to the model when a picked tab could not be read because that
 * setting is off: name it and say how to turn it on, rather than asking the
 * user to bring the tab to the front (2026-10-24: a tester asked about a
 * WhatsApp tab and was told to do exactly that). One bracketed line, so the
 * desktop and the server keep it in the prompt but never treat it as screen
 * content (contextRules.js, server/contextNotices.js).
 */
function jsFromAeNotice(appNames) {
  const names = [...new Set((appNames || []).filter(Boolean))];
  if (!names.length) return null;
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  // QuickMind's own Settings row turns it on for Google Chrome only.
  const viaSettings = names.includes('Google Chrome') ? ', or in QuickMind, Settings → Permissions → Chrome Page Reading → Enable' : '';
  return `[QuickMind can't read tabs in the background in ${list} because the browser's "Allow JavaScript from Apple Events" setting is off. `
    + `Tell the user that turning it on lets QuickMind read any tab without switching to it: in ${names[0]}, View → Developer → Allow JavaScript from Apple Events `
    + `(in a window of the profile they use)${viaSettings}. Then they can ask again. `
    + `Do not ask them to bring the tab to the front instead.]`;
}

// ── GOOGLE DOCS: THE DOCUMENT, NOT THE PAGE AROUND IT ───────────────────────
// Docs paints the document into a <canvas>, so innerText (and Safari's `text
// of tab`) come back with the menus, the toolbar and the outline, and none of
// the document. 2026-10-12: "update this document and mark all of it
// complete" read 1129 characters of a long plan, and the Assistant edited a
// heading from the outline. The tab can still ask Docs for the document's own
// plain-text export: a GET of /document/d/<id>/export?format=txt, same origin,
// with the user's own session, read-only. Marked, so the caller knows it is
// the whole document. One expression with no double quotes or backslashes,
// so it sits inside an AppleScript string as it is.
const GDOC_EXPORT_MARK = 'QMGDOC>>>';
const GDOC_EXPORT_JS = "(function(){try{var p=location.pathname.split('/');var i=p.indexOf('d');"
  + "if(location.hostname==='docs.google.com'&&p[1]==='document'&&i>1&&p[i+1]){"
  + "var x=new XMLHttpRequest();x.open('GET',p.slice(0,i+2).join('/')+'/export?format=txt',false);x.send();"
  + "if(x.status===200&&x.responseText){return '" + GDOC_EXPORT_MARK + "'+x.responseText;}}}catch(e){}return '';})()";
// A document is sent whole up to the screen-text budget (lib/contextBudget.js);
// one longer than that is marked cut, and is never edited in place.
const GDOC_MAX_CHARS = SCREEN_TEXT_MAX;
// A Google Doc whose page was read but whose document was not. The server
// reads "not the document itself" as "not the whole document"
// (server/assistantCapabilities.js screenTextComplete), so it never offers an
// edit built from the outline. Descriptive: it rides in quarantined capture text.
const GDOC_NOT_READ_NOTE =
  '(Google Docs paints the document into a canvas, so the text above is the page around it '
  + '(menus, toolbar, outline), not the document itself. Its own text is read when the browser '
  + 'allows JavaScript from Apple Events: in Safari, Settings ▸ Advanced ▸ Show features for web '
  + 'developers, then Develop ▸ Allow JavaScript from Apple Events; in Chrome, View ▸ Developer ▸ '
  + 'Allow JavaScript from Apple Events.)';

// ── GOOGLE SHEETS: THE CELLS, NOT THE PAGE AROUND THEM ──────────────────────
// Sheets draws its cells on a canvas too (lib/canvasEditor.js), so its page
// text is menus and sheet tab names. 2026-10-27: "read the emails listed in the
// clips engine tabs" got exactly that, and no cell. The tab can ask the sheet
// for its cells through Google's own query export (gviz, as CSV): same origin,
// the user's own session, read-only. Every sheet tab named in the tab bar,
// labelled, within 8 tabs, the screen-text budget and 5 s (each request holds
// the page); the open tab by its gid when the bar's names cannot be found. An
// answer that is gviz's error wrapper counts as none. One expression with no
// double quotes or backslashes, like GDOC_EXPORT_JS.
const GSHEET_EXPORT_MARK = 'QMGSHEET>>>';
const GSHEET_EXPORT_JS = "(function(){try{var p=location.pathname.split('/');var i=p.indexOf('d');"
  + "if(location.hostname!=='docs.google.com'||p[1]!=='spreadsheets'||i<2||!p[i+1]){return '';}"
  + "var base=p.slice(0,i+2).join('/');var t0=Date.now();var nl=String.fromCharCode(10);"
  + "var get=function(q){var x=new XMLHttpRequest();x.open('GET',base+'/gviz/tq?tqx=out:csv&'+q,false);x.send();"
  + "var r=x.status===200?x.responseText:null;return r&&r.indexOf('google.visualization')<0?r:null;};"
  + "var out=[];var total=0;var els=document.querySelectorAll('.docs-sheet-tab-name');"
  + "for(var j=0;j<els.length&&j<8&&total<" + SCREEN_TEXT_MAX + "&&Date.now()-t0<5000;j++){var n=(els[j].textContent||'').trim();"
  + "if(n){var c=get('sheet='+encodeURIComponent(n));if(c!==null){out.push('[Sheet tab: '+n+']'+nl+c);total+=c.length;}}}"
  + "if(!out.length){var h=location.hash+'&'+location.search;var a=h.indexOf('gid=');"
  + "var g=a<0?0:parseInt(h.slice(a+4),10);var c2=get('gid='+(g>=0?g:0));if(c2!==null){out.push(c2);}}"
  + "return out.length?'" + GSHEET_EXPORT_MARK + "'+out.join(nl+nl):'';}catch(e){}return '';})()";
const GSHEET_MAX_CHARS = SCREEN_TEXT_MAX;
// Said above the cells, so the model knows what it has. gviz types each column
// by its majority, and a cell of another type in it can come back blank.
const GSHEET_EXPORT_HEADER = '(The cells of this Google Sheet, from its own CSV export, one block per sheet tab. '
  + 'A cell whose column is mostly another type can come back blank.)';
// A Sheet whose page was read but whose cells were not.
const GSHEET_NOT_READ_NOTE = `${pageOnlyNote('sheet')} (Its cells are read when the browser allows JavaScript from `
  + 'Apple Events: in Safari, Settings ▸ Advanced ▸ Show features for web developers, then Develop ▸ Allow JavaScript '
  + 'from Apple Events; in Chrome, View ▸ Developer ▸ Allow JavaScript from Apple Events.)';

const _isGoogleDoc = (url, title) => canvasEditorKind(url, title) === 'doc';

// A read that came back as an editor's own export: its whole content.
const _isExport = (raw) => typeof raw === 'string'
  && (raw.startsWith(GDOC_EXPORT_MARK) || raw.startsWith(GSHEET_EXPORT_MARK));

/**
 * A tab's raw text as the caller keeps it: a Google Doc's or Sheet's export
 * unwrapped (`whole`: it is the whole content, so no other rung replaces it),
 * anything else cut to `charLimit`, saying so.
 */
function _docsText(raw, charLimit) {
  if (!_isExport(raw)) {
    return { body: cutWithNote(raw, charLimit), whole: false };
  }
  const sheet = raw.startsWith(GSHEET_EXPORT_MARK);
  const text = raw.slice((sheet ? GSHEET_EXPORT_MARK : GDOC_EXPORT_MARK).length)
    .replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text) return { body: sheet ? '(This Google Sheet is empty.)' : '(This Google Doc is empty.)', whole: true };
  const limit = Math.max(charLimit, sheet ? GSHEET_MAX_CHARS : GDOC_MAX_CHARS);
  const body = cutWithNote(text, limit);
  return { body: sheet ? `${GSHEET_EXPORT_HEADER}\n${body}` : body, whole: true };
}

/**
 * Inject `document.body.innerText` into the frontmost tab via AppleScript.
 * Returns the page text, or null if permission is denied or the call fails.
 * A Google Doc answers with its own export instead (GDOC_EXPORT_JS), marked
 * and uncut: the caller unwraps it (_docsText).
 */
async function _extractPageTextMac(appName, charLimit) {
  // The JS expression returns page text without triggering DOM mutations
  const jsExpr = `"(function(){var g=${GDOC_EXPORT_JS};if(g){return g;}var s=${GSHEET_EXPORT_JS};if(s){return s;}return document.body ? (document.body.innerText || document.body.textContent || '') : '';})()"`;

  let script;

  if (appName === 'Safari') {
    script = `
try
  tell application "Safari"
    set r to do JavaScript ${jsExpr} in current tab of front window
    return r
  end tell
on error errMsg
  return "QMERR:" & errMsg
end try`;

  } else if (CHROME_FAMILY.has(appName)) {
    script = `
try
  tell application "${_esc(appName)}"
    set r to execute active tab of front window javascript ${jsExpr}
    return r
  end tell
on error errMsg
  return "QMERR:" & errMsg
end try`;

  } else {
    return null; // No JS injection path for non-browser apps
  }

  const _once = async () => {
    const p = _writeScript(script);
    return await _runScript(p, 10000, 20);
  };
  let { err, out } = await _once();

  // Self-heal: Chrome refused because "Allow JavaScript from Apple Events" is off.
  // Turn it on (we hold Accessibility permission) and retry once — so DOM text
  // reading works instead of collapsing to a screenshot.
  if (!err && out && out.startsWith('QMERR:') && CHROME_FAMILY.has(appName)
      && !AUTOMATION_DENIED_RE.test(out) && JS_AE_OFF_RE.test(out)) {
    const enabled = await _ensureChromeJSFromAE(appName);
    if (enabled) ({ err, out } = await _once());
  }

  if (err) {
    console.log(`[QM extractPageTextMac] ${appName}: exec error — ${err.message}`);
    return null;
  }
  if (!out || out.startsWith('QMERR:')) {
    if (out?.startsWith('QMERR:')) {
      // Common causes: "Allow JavaScript from Apple Events" not enabled
      // (Safari: Settings ▸ Developer; Chrome: View ▸ Developer), or macOS not
      // letting QuickMind control the browser at all (Automation).
      const why = AUTOMATION_DENIED_RE.test(out) ? ' (macOS Automation: QuickMind may not control this browser)' : '';
      console.log(`[QM extractPageTextMac] ${appName}: AppleScript error${why} — ${out}`);
    }
    return null;
  }

  return _isExport(out) ? out : cutWithNote(out, charLimit);
}

/**
 * Extract readable text from a NON-browser macOS app via the Accessibility (AX) tree —
 * the macOS analog of the Windows UIAutomation TextPattern path. Reads the front
 * window's AXStaticText / AXTextArea / AXTextField values so native apps (Messages,
 * Slack, Mail, Notes, etc.) get their actual on-screen content extracted as clean
 * text instead of falling straight through to a low-res screenshot.
 *
 * Requires Accessibility permission (already requested for the magic-dot focus
 * tracker). Returns the collected text, or null if AX is unavailable / yields nothing.
 */
// JXA #1: pull the window's entire AX subtree in one shot, then keep the
// text-bearing roles. Fast for small/normal trees (Notes, Mail), but on huge
// trees (Messages with a long history) entireContents() itself can run for ages.
function _axEntireScript(appName, LIMIT) {
  return `
function run() {
  const APP = ${JSON.stringify(appName)};
  const LIMIT = ${LIMIT};
  const NODE_CAP = 2500;
  const se = Application("System Events");
  let proc;
  try { proc = se.processes.byName(APP); proc.name(); } catch (e) { return "QMERR:noproc"; }
  let win;
  try { win = proc.windows[0]; win.name(); } catch (e) { return "QMERR:nowin"; }
  let all;
  try { all = win.entireContents(); } catch (e) { return "QMERR:nocontents"; }
  if (!all || !all.length) return "";
  const WANT = { "AXStaticText": 1, "AXTextArea": 1, "AXTextField": 1, "AXText": 1 };
  const out = [];
  let total = 0;
  const cap = Math.min(all.length, NODE_CAP);
  for (let i = 0; i < cap && total < LIMIT; i++) {
    const el = all[i];
    let role;
    try { role = el.role(); } catch (e) { continue; }
    if (!WANT[role]) continue;
    let v = null;
    try { v = el.value(); } catch (e) { v = null; }
    if (typeof v !== "string" || !v) { try { v = el.description(); } catch (e) { v = null; } }
    if (typeof v !== "string") continue;
    v = v.trim();
    if (!v) continue;
    out.push(v);
    total += v.length + 1;
  }
  const dedup = []; let prev = null;
  for (const line of out) { if (line !== prev) dedup.push(line); prev = line; }
  let text = dedup.join("\\n");
  if (text.length > LIMIT) text = text.substring(0, LIMIT);
  return text;
}`;
}

// JXA #2: bounded depth-first walk for huge trees (Messages). Never calls
// entireContents() — it descends node-by-node with a node cap AND an internal
// time budget, so it returns partial text instead of timing out to nothing. It
// keeps the TAIL of the collected text because recent messages come last in tree
// order, so "the last message" survives the truncation.
function _axDfsScript(appName, LIMIT) {
  return `
function run() {
  const APP = ${JSON.stringify(appName)};
  const LIMIT = ${LIMIT};
  const NODE_CAP = 6000;
  const TIME_MS = 2200;
  const t0 = Date.now();
  const se = Application("System Events");
  let proc;
  try { proc = se.processes.byName(APP); proc.name(); } catch (e) { return "QMERR:noproc"; }
  let win;
  try { win = proc.windows[0]; win.name(); } catch (e) { return "QMERR:nowin"; }
  const WANT = { "AXStaticText": 1, "AXTextArea": 1, "AXTextField": 1, "AXText": 1 };
  const out = [];
  let visited = 0;
  const stack = [win];
  while (stack.length && visited < NODE_CAP) {
    if ((visited & 63) === 0 && (Date.now() - t0) > TIME_MS) break;
    const el = stack.pop();
    visited++;
    let role = null;
    try { role = el.role(); } catch (e) {}
    if (role && WANT[role]) {
      let v = null;
      try { v = el.value(); } catch (e) {}
      if (typeof v !== "string" || !v) { try { v = el.description(); } catch (e) {} }
      if (typeof v === "string") { v = v.trim(); if (v) out.push(v); }
    }
    let kids = null;
    try { kids = el.uiElements(); } catch (e) {}
    if (kids && kids.length) { for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]); }
  }
  const dedup = []; let prev = null;
  for (const line of out) { if (line !== prev) dedup.push(line); prev = line; }
  let text = dedup.join("\\n");
  if (text.length > LIMIT) text = text.substring(text.length - LIMIT); // keep the tail (recent)
  return text;
}`;
}

// Read the most-recent iMessage/SMS conversation straight from the local
// Messages database. macOS' accessibility tree for Messages is too large to read
// in-process (it times out), so chat.db is the reliable path. Requires Full Disk
// Access for QuickMind (System Settings ▸ Privacy & Security ▸ Full Disk Access);
// without it the copy throws EPERM and we return null (caller falls back to AX).
async function _extractMessagesDbMac(charLimit) {
  if (process.platform !== 'darwin') return null;
  const src = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');
  if (!fs.existsSync(src)) { console.log('[QM messagesDb] chat.db not found'); return null; }

  const tmp = path.join(os.tmpdir(), `qm_msg_${Date.now()}_${Math.random().toString(16).slice(2)}.db`);
  const _cleanup = () => { for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmp + ext); } catch {} } };
  try {
    // Copy db + WAL + SHM so the newest (un-checkpointed) messages are included.
    fs.copyFileSync(src, tmp);
    for (const ext of ['-wal', '-shm']) { try { if (fs.existsSync(src + ext)) fs.copyFileSync(src + ext, tmp + ext); } catch {} }
  } catch (e) {
    _cleanup();
    console.log('[QM messagesDb] copy failed (grant Full Disk Access?):', e.message);
    // Refused: no Full Disk Access. Ask now, the moment it matters, never
    // during setup (docs/adr/0030). Once per boot; this command reads the
    // Messages window instead meanwhile.
    if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
      try { require('./permissionGuard').explain('fullDisk'); } catch { /* best effort */ }
    }
    return null;
  }

  // Last messages of the conversation that contains the single most recent message
  // (i.e. the chat the user is most likely looking at). `text` is NULL for some
  // rich messages (attributedBody only) — those are skipped.
  const sql = `SELECT m.text AS t, m.is_from_me AS me, h.id AS who
    FROM message m
    JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
    LEFT JOIN handle h ON h.ROWID = m.handle_id
    WHERE cmj.chat_id = (
      SELECT cmj2.chat_id FROM message m2
      JOIN chat_message_join cmj2 ON cmj2.message_id = m2.ROWID
      ORDER BY m2.date DESC LIMIT 1)
      AND m.text IS NOT NULL AND length(m.text) > 0
    ORDER BY m.date DESC LIMIT 40;`.replace(/\s+/g, ' ');

  let rows = [];
  try {
    const out = await new Promise((resolve) => {
      exec(`sqlite3 -readonly -json "${tmp}" "${sql.replace(/"/g, '\\"')}"`,
        { timeout: 4000, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => resolve(err ? '' : String(stdout || '')));
    });
    rows = out.trim() ? JSON.parse(out) : [];
  } catch (e) {
    console.log('[QM messagesDb] query/parse failed:', e.message);
  } finally { _cleanup(); }

  if (!Array.isArray(rows) || rows.length === 0) return null;
  rows.reverse(); // newest-first → chronological
  const lines = rows.map(r => `${r.me ? 'Me' : (r.who || 'Them')}: ${String(r.t || '').replace(/\s+/g, ' ').trim()}`);
  let text = '[iMessage — most recent conversation]\n' + lines.join('\n');
  if (text.length > charLimit) text = text.slice(text.length - charLimit); // keep the recent tail
  console.log(`[QM messagesDb] ${rows.length} messages → ${text.length} chars`);
  return text;
}

// A WhatsApp chat from WhatsApp's own message store (lib/whatsappStore.js):
// the chat the request names, else the one open in its window, else the most
// recent, whole up to the budget, whatever its window is doing. `note` says why
// it was not read, for the note on what was not read; a refused copy asks for
// Full Disk Access once, as Messages does, and the window is read instead
// meanwhile.
async function _extractWhatsAppStoreMac(charLimit, command, appName) {
  const r = await require('./whatsappStore').readChat({ command, charLimit, visibleText: () => _whatsAppWindowText(appName) })
    .catch((e) => ({ text: null, reason: 'unreadable', detail: e && e.message }));
  if (r.text) {
    console.log(`[QM whatsappDb] "${r.chat && r.chat.name}" (${r.chat && r.chat.how}) → ${r.text.length} chars`);
    return { text: r.text, note: null };
  }
  console.log(`[QM whatsappDb] not read (${r.reason}${r.detail ? `: ${r.detail}` : ''}) — reading the window instead`);
  if (r.reason === 'permission') {
    try { require('./permissionGuard').explain('fullDisk'); } catch { /* best effort */ }
    return { text: null, note: 'its messages are on this Mac, but QuickMind is not allowed to read them yet: macOS needs Full Disk Access for QuickMind (System Settings → Privacy & Security → Full Disk Access).' };
  }
  if (r.reason === 'timeout') {
    return { text: null, note: 'its messages are on this Mac, but macOS did not let QuickMind read them in time (it may be asking whether QuickMind may access data from other apps).' };
  }
  return { text: null, note: null };
}

// WhatsApp's window text, asked for only when the request names no chat: it
// shows which chat is open. With no window on this desktop there is nothing to
// read, and the accessibility walk is not started.
async function _whatsAppWindowText(appName) {
  const w = await require('./macWindowProbe').frontWindowOf(appName).catch(() => null);
  if (w && w.id == null) return null;
  return _extractAXTextMac(appName, 30000);
}

// Chrome/Chromium (and Electron/CEF apps) expose their web page content to the
// macOS accessibility (AX) tree ONLY after an app requests it — otherwise the tree
// is just window chrome (which is why entireContents() returned nothing / hung).
// Windows gets this content for free via UI Automation; on macOS we have to ASK,
// by setting the app-level `AXManualAccessibility` attribute to true (the documented
// switch Chromium honors to turn on its renderer accessibility without VoiceOver).
// Done once per app per session via the JXA ObjC bridge to the C AX API. After it
// flips, Chrome builds the tree asynchronously, so we settle briefly before reading.
const _axManualEnabled = new Set();
async function _enableChromeAXMac(appName) {
  if (process.platform !== 'darwin' || !CHROME_FAMILY.has(appName)) return false;
  if (_axManualEnabled.has(appName)) return true;
  const script = `
function run() {
  ObjC.import('Cocoa');
  ObjC.import('ApplicationServices');
  const APP = ${JSON.stringify(appName)};
  let pid;
  try { pid = Application('System Events').processes.byName(APP).unixId(); }
  catch (e) { return 'QMERR:nopid'; }
  try {
    const axApp = $.AXUIElementCreateApplication(pid);
    const TRUE = ($.kCFBooleanTrue !== undefined) ? $.kCFBooleanTrue : $(true);
    // AXManualAccessibility turns on Chromium's web-content a11y tree; the
    // EnhancedUserInterface flag is the same request AppKit apps honor.
    $.AXUIElementSetAttributeValue(axApp, 'AXManualAccessibility', TRUE);
    $.AXUIElementSetAttributeValue(axApp, 'AXEnhancedUserInterface', TRUE);
    return 'OK';
  } catch (e) { return 'QMERR:' + e; }
}`;
  const { err, out } = await _runJxa(script, 4000, 20);
  const ok = !err && out === 'OK';
  // Chrome builds its renderer a11y tree asynchronously after the flag flips —
  // give a complex page (Gmail) time to populate before we walk it.
  if (ok) { _axManualEnabled.add(appName); await new Promise(r => setTimeout(r, 1500)); }
  console.log(`[QM enableChromeAXMac] ${appName}: ${err ? 'exec-err ' + err.message : out}`);
  return ok;
}

// Chrome web content via the RAW AX C API (AXUIElementCopyAttributeValue /
// AXChildren) — NOT System Events. System Events' high-level object model can't
// cross into Chrome's web-content tree (it saw only ~128 chrome nodes; its
// entireContents() hangs). The raw API — what screen readers use — descends into
// the web tree properly. Same JXA ObjC bridge that successfully set
// AXManualAccessibility. Bounded by node + time caps; keeps the head; reports QMN:.
//
// NATIVE MODE (`opts.native`, 2026-10-25: "quickmind is unable to read
// whatsapp") is the same walker for a native window whose tree System Events
// cannot read in time — WhatsApp, Messages, any Mac Catalyst app, where ONE
// children fetch can stall for seconds. Three things change:
//   · a per-call messaging timeout on the app (AXUIElementSetMessagingTimeout):
//     a stalled request fails in under a second instead of holding the walk —
//     System Events has no such control, which is why its passes died at
//     their caps with nothing;
//   · an element's LABEL is text too: a Catalyst chat row is one element whose
//     description reads "Mom, 3 unread messages, …", and the texts inside it
//     never say "unread"; of a list, the rows on screen are preferred when the
//     app can say which they are;
//   · both ends are kept over LIMIT (the list with its badges comes first in
//     tree order, the newest messages last), and the header is QMX: with the
//     counts a log line needs — nodes, stalls, labels, milliseconds.
function _axRawTreeScript(appName, LIMIT, opts) {
  const native = !!(opts && opts.native);
  return `
function run() {
  ObjC.import('Cocoa');
  ObjC.import('ApplicationServices');
  const APP = ${JSON.stringify(appName)};
  const LIMIT = ${LIMIT};
  const NATIVE = ${native ? 'true' : 'false'};
  const NODE_CAP = ${native ? 8000 : 15000}, TIME_MS = ${native ? 4500 : 6000};
  const CALL_TIMEOUT_S = ${native ? 0.6 : 0};
  const FMT = /[\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF]/g;
  const norm = (s) => { let t = String(s === null || s === undefined ? '' : s); try { t = t.normalize('NFC'); } catch (e) {} return t.replace(FMT, '').trim(); };
  const t0 = $.NSDate.date;
  const elapsed = () => (-t0.timeIntervalSinceNow) * 1000;

  // The app's pid: System Events by name, else NSWorkspace by its localized
  // name compared alike — an app whose name carries an invisible mark
  // (WhatsApp's starts with a LEFT-TO-RIGHT MARK) is not found by the exact name.
  let pid = null;
  try { pid = Application('System Events').processes.byName(APP).unixId(); } catch (e) { pid = null; }
  if (!pid) {
    try {
      const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
      const n = apps.count;
      for (let i = 0; i < n; i++) {
        const a = apps.objectAtIndex(i);
        if (norm(ObjC.unwrap(a.localizedName)) === norm(APP)) { pid = a.processIdentifier; break; }
      }
    } catch (e) {}
  }
  if (!pid) return "QMERR:nopid";
  const app = $.AXUIElementCreateApplication(pid);
  // Native mode: every request to this app is bounded (an app-level timeout
  // covers all of its elements), so one stalled fetch cannot hold the walk.
  if (CALL_TIMEOUT_S > 0) { try { $.AXUIElementSetMessagingTimeout(app, CALL_TIMEOUT_S); } catch (e) {} }

  // Read a CFTypeRef out-param WITHOUT trusting the bridged return code (JXA may
  // hand it back as undefined even on success) — just take out[0] if it populated.
  // The code is still counted when it IS a number: -25204 (kAXErrorCannotComplete)
  // is a request the app did not answer in time.
  let stalls = 0;
  function copyAttr(el, name) {
    const out = Ref();
    let rc;
    try { rc = $.AXUIElementCopyAttributeValue(el, name, out); } catch (e) { return null; }
    if (rc === -25204) stalls++;
    let v; try { v = out[0]; } catch (e) { return null; }
    return (v === undefined || v === null) ? null : v;
  }
  // Turn a CFArray-of-AXUIElement out-param into a JS array of element refs. JXA's
  // bridging of these is inconsistent (sometimes an NSArray with objectAtIndex,
  // sometimes needs ObjC.deepUnwrap, sometimes already array-like) — try each.
  function toEls(ref) {
    if (!ref) return [];
    try { const c = ref.count; const n = (typeof c === 'number') ? c : (c && c.valueOf ? c.valueOf() : undefined);
      if (n !== undefined && typeof ref.objectAtIndex === 'function') { const a = []; for (let i = 0; i < n; i++) a.push(ref.objectAtIndex(i)); return a; } } catch (e) {}
    try { const u = ObjC.unwrap(ref); if (u && u.length !== undefined) return Array.prototype.slice.call(u); } catch (e) {}
    try { if (ref.length !== undefined) return Array.prototype.slice.call(ref); } catch (e) {}
    // CF C-API fallback: AXChildren is a CFArray, and on some macOS/JXA
    // combinations NONE of the NS-style bridges above can index it — the walk
    // then silently died at the window element (the observed nodes=1 / 0
    // chars while the shallow System Events walker still got 160 nodes).
    // CFArrayGetCount/GetValueAtIndex bypass NS bridging entirely and hand
    // back raw AXUIElementRefs, which feed straight back into
    // AXUIElementCopyAttributeValue.
    try {
      const n = $.CFArrayGetCount(ref);
      if (typeof n === 'number' && n >= 0) { const a = []; for (let i = 0; i < n; i++) a.push($.CFArrayGetValueAtIndex(ref, i)); return a; }
    } catch (e) {}
    return null; // unknown shape
  }
  function strAttr(el, name) {
    const v = copyAttr(el, name);
    if (!v) return null;
    try { const s = ObjC.unwrap(v); return (typeof s === 'string') ? s : null; } catch (e) { return null; }
  }

  // Root at the FOCUSED window (the one the user is actually on), NOT AXWindows[0]:
  // window 0 is the app's z-order top, which an always-on-top surface (e.g. a Google
  // Meet participants/controls mini-window) can occupy — reading it returns the
  // wrong tab. Fall back to window 0 / focused element only if there's no focused window.
  let startEl = copyAttr(app, 'AXFocusedWindow');
  if (!startEl) {
    const wins = toEls(copyAttr(app, 'AXWindows'));
    if (wins === null) { const r = copyAttr(app, 'AXWindows'); return "QMERR:winshape:" + Object.prototype.toString.call(r); }
    if (wins.length) startEl = wins[0];
  }
  if (!startEl) startEl = copyAttr(app, 'AXFocusedUIElement');
  if (!startEl) return "QMERR:nostart";

  const WANT = { "AXStaticText":1,"AXTextArea":1,"AXTextField":1,"AXText":1,"AXHeading":1,"AXLink":1 };
  // Native mode: elements whose LABEL is the text (a Catalyst chat row, a button).
  const LABELLED = NATIVE ? { "AXCell":1,"AXRow":1,"AXOutlineRow":1,"AXButton":1,"AXGroup":1,"AXImage":1,"AXPopUpButton":1,"AXMenuButton":1,"AXCheckBox":1,"AXRadioButton":1 } : {};
  // Native mode: of these, the children on screen first, when the app says which.
  const VISIBLE_OF = NATIVE ? { "AXList":1,"AXTable":1,"AXOutline":1,"AXScrollArea":1,"AXBrowser":1,"AXGrid":1 } : {};
  const out = [];
  let visited = 0, labels = 0;
  const stack = [startEl];
  while (stack.length && visited < NODE_CAP) {
    if ((visited & 31) === 0 && elapsed() > TIME_MS) break;
    const el = stack.pop();
    visited++;
    const role = strAttr(el, 'AXRole');
    if (role && WANT[role]) {
      let v = strAttr(el, 'AXValue');
      if (!v) v = strAttr(el, 'AXDescription');
      if (!v) v = strAttr(el, 'AXTitle');
      if (v) { v = v.trim(); if (v) out.push(v); }
    } else if (role && LABELLED[role]) {
      let v = strAttr(el, 'AXDescription');
      if (!v) v = strAttr(el, 'AXTitle');
      if (v) { v = v.trim(); if (v.length > 1 && v !== role) { out.push(v); labels++; } }
    }
    let kids = null;
    if (role && VISIBLE_OF[role]) {
      kids = toEls(copyAttr(el, 'AXVisibleChildren'));
      if (!kids || !kids.length) kids = toEls(copyAttr(el, 'AXVisibleRows'));
      if (!kids || !kids.length) kids = toEls(copyAttr(el, 'AXVisibleCells'));
    }
    if (!kids || !kids.length) kids = toEls(copyAttr(el, 'AXChildren'));
    if (kids && kids.length) { for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]); }
  }
  const dedup = []; let prev = null;
  for (const line of out) { if (line !== prev) dedup.push(line); prev = line; }
  let text = dedup.join("\\n");
  if (text.length > LIMIT) {
    // Chrome keeps the head (a thread's first email is at the top). A native
    // window keeps both ends: the list with its badges comes first in tree
    // order, the newest messages last.
    text = NATIVE
      ? text.substring(0, Math.floor(LIMIT * 0.4)) + "\\n…\\n" + text.substring(text.length - Math.floor(LIMIT * 0.6))
      : text.substring(0, LIMIT);
  }
  if (NATIVE) return "QMX:" + visited + "," + stalls + "," + labels + "," + Math.round(elapsed()) + "|" + text;
  return "QMN:" + visited + "|" + text;
}`;
}

// Chrome web-content via entireContents(): with AXManualAccessibility on, asking
// for the WHOLE subtree in one call forces macOS to materialize the web tree that a
// lazy uiElements() descent misses (that descent saw only ~128 chrome nodes). Flat
// array → filter text roles in DOM order (head kept). Reports node count (QMN:).
function _axChromeEntireScript(appName, LIMIT) {
  return `
function run() {
  const APP = ${JSON.stringify(appName)};
  const LIMIT = ${LIMIT};
  const se = Application("System Events");
  let proc;
  try { proc = se.processes.byName(APP); proc.name(); } catch (e) { return "QMERR:noproc"; }
  let win;
  try { win = proc.windows[0]; win.name(); } catch (e) { return "QMERR:nowin"; }
  let all;
  try { all = win.entireContents(); } catch (e) { return "QMERR:entire:" + e; }
  const n = all ? all.length : 0;
  if (!n) return "QMN:0|";
  const WANT = { "AXStaticText":1, "AXTextArea":1, "AXTextField":1, "AXText":1, "AXHeading":1, "AXLink":1 };
  const out = [];
  let total = 0;
  for (let i = 0; i < n && total < LIMIT; i++) {
    const el = all[i];
    let role; try { role = el.role(); } catch (e) { continue; }
    if (!WANT[role]) continue;
    let v = null;
    try { v = el.value(); } catch (e) {}
    if (typeof v !== "string" || !v) { try { v = el.description(); } catch (e) {} }
    if (typeof v !== "string" || !v) { try { v = el.title(); } catch (e) {} }
    if (typeof v !== "string") continue;
    v = v.trim(); if (!v) continue;
    out.push(v); total += v.length + 1;
  }
  const dedup = []; let prev = null;
  for (const line of out) { if (line !== prev) dedup.push(line); prev = line; }
  let text = dedup.join("\\n");
  if (text.length > LIMIT) text = text.substring(0, LIMIT);
  return "QMN:" + n + "|" + text;
}`;
}

// Chrome web-content walker: after AXManualAccessibility is on, the page's text is
// deep in the tree. Descend from the front window with generous caps, collect text
// roles, keep the HEAD (a thread's first email is at the top), and report how many
// nodes we visited (QMN:) so a thin result is diagnosable. Robust to elements that
// throw mid-walk (skips them) so one bad node can't crash the whole osascript.
function _axChromeWebScript(appName, LIMIT) {
  return `
function run() {
  const APP = ${JSON.stringify(appName)};
  const LIMIT = ${LIMIT};
  const NODE_CAP = 40000;
  const TIME_MS = 5000;
  const t0 = Date.now();
  const se = Application("System Events");
  let proc;
  try { proc = se.processes.byName(APP); proc.name(); } catch (e) { return "QMERR:noproc"; }
  let win;
  try { win = proc.windows[0]; win.name(); } catch (e) { return "QMERR:nowin"; }
  const WANT = { "AXStaticText":1, "AXTextArea":1, "AXTextField":1, "AXText":1, "AXHeading":1, "AXLink":1 };
  const out = [];
  let visited = 0;
  const stack = [win];
  while (stack.length && visited < NODE_CAP) {
    if ((visited & 31) === 0 && (Date.now() - t0) > TIME_MS) break;
    const el = stack.pop();
    visited++;
    let role = null;
    try { role = el.role(); } catch (e) { continue; }
    if (role && WANT[role]) {
      let v = null;
      try { v = el.value(); } catch (e) {}
      if (typeof v !== "string" || !v) { try { v = el.description(); } catch (e) {} }
      if (typeof v !== "string" || !v) { try { v = el.title(); } catch (e) {} }
      if (typeof v === "string") { v = v.trim(); if (v) out.push(v); }
    }
    let kids = null;
    try { kids = el.uiElements(); } catch (e) {}
    if (kids && kids.length) { for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]); }
  }
  const dedup = []; let prev = null;
  for (const line of out) { if (line !== prev) dedup.push(line); prev = line; }
  let text = dedup.join("\\n");
  if (text.length > LIMIT) text = text.substring(0, LIMIT); // HEAD — first email is at the top
  return "QMN:" + visited + "|" + text;
}`;
}

async function _extractAXTextMac(appName, charLimit) {
  if (process.platform !== 'darwin' || !appName) return null;

  // Canvas/design apps: their AX tree is just chrome — skip straight to a
  // screenshot rather than sending the model misleading toolbar/sidebar labels.
  if (_isCanvasApp(appName)) {
    console.log(`[QM extractAXTextMac] ${appName}: canvas app — skipping AX, will screenshot`);
    return null;
  }

  const LIMIT = Math.max(1000, charLimit | 0);
  let timedOut = false;   // the last _run was killed at its cap (a blank "Command failed" used to say nothing)
  const _run = async (script, timeoutMs, tag) => {
    timedOut = false;
    const { err, out } = await _runJxa(script, timeoutMs, 20);
    if (err) {
      timedOut = !!err.killed;
      console.log(`[QM extractAXTextMac] ${appName}: ${tag} ${timedOut ? `timed out at ${timeoutMs} ms` : `exec error — ${err.message}`}`);
      return null;
    }
    if (!out || out.startsWith('QMERR:')) {
      if (out?.startsWith('QMERR:')) console.log(`[QM extractAXTextMac] ${appName}: ${tag} AX unavailable — ${out}`);
      return null;
    }
    return out;
  };

  // Chrome-family: web content is only in the AX tree after we request it
  // (AXManualAccessibility). Turn it on, then walk it with the dedicated Chrome
  // web walker (bigger budget, keeps the head, reports node count). Skip
  // entireContents() — a full page tree hangs it.
  if (CHROME_FAMILY.has(appName)) {
    await _enableChromeAXMac(appName);
    const _tryChrome = async (script, tag, timeout) => {
      const { err, out } = await _runJxa(script, timeout, 40);
      if (err) { console.log(`[QM extractAXTextMac] ${appName}: ${tag} exec error — ${err.message}`); return null; }
      if (!out || out.startsWith('QMERR:')) { if (out) console.log(`[QM extractAXTextMac] ${appName}: ${tag} ${out}`); return null; }
      let text = out, nodes = -1;
      const m = out.match(/^QMN:(\d+)\|/);
      if (m) { nodes = +m[1]; text = out.slice(m[0].length); }
      console.log(`[QM extractAXTextMac] ${appName}: ${tag} → ${text.length} chars (nodes=${nodes})`);
      return text.trim().length > 20 ? cutWithNote(text, charLimit) : null;
    };
    // Raw AX C-API traversal — the only method that crosses into the web tree.
    let t = await _tryChrome(_axRawTreeScript(appName, LIMIT), 'chrome-raw', 10000);
    // Fallbacks (chrome UI only, but better than nothing) if the raw walk failed.
    if (!t) t = await _tryChrome(_axChromeWebScript(appName, LIMIT), 'chrome-web', 9000);
    // Chrome can expose the web a11y tree LATE after AXManualAccessibility
    // flips on — a thin first harvest (or an outright failed one: a 5-char
    // read returns null above) may be a race, not the page's real content.
    // Re-walk with short waits and keep the best harvest. Field note: when the
    // tree is genuinely capped shallow (System Events bridge showing only
    // Gmail's outer UI), retries plateau — the deep chrome-raw walker with the
    // CF-array fallback is the path that actually crosses into web content;
    // this retry loop is the cheap second chance, not the cure.
    const THIN_CHARS = 600;
    if (!t || t.trim().length < THIN_CHARS) {
      for (const waitMs of [700, 1100, 1500]) {
        await new Promise(r => setTimeout(r, waitMs));
        const retry = await _tryChrome(_axChromeWebScript(appName, LIMIT), 'chrome-web-retry', 9000);
        if (retry && (!t || retry.trim().length > t.trim().length)) t = retry;
        if (t && t.trim().length >= THIN_CHARS) break;
      }
    }
    return t;
  }

  // Attempt 1: entireContents() — fast for a normal tree (Notes, Mail), and a
  // dead 3.5 s on a big one (WhatsApp, Messages: every pass died at its cap).
  // An app that timed it out is remembered for the process and skips it next
  // time; one that answered is forgotten again.
  const entire = async () => {
    const out = await _run(_axEntireScript(appName, LIMIT), 3500, 'entire');
    if (timedOut) _slowEntire.add(appName); else if (out) _slowEntire.delete(appName);
    if (out && out.trim().length > 40) { console.log(`[QM extractAXTextMac] ${appName}: entire → ${out.length} chars`); return cutWithNote(out, charLimit); }
    return null;
  };
  if (!_slowEntire.has(appName)) { const t = await entire(); if (t) return t; }

  // Attempt 2: the raw accessibility API, every request bounded, labels and
  // visible rows included (the walker's native mode, above).
  const raw = await _runRawNative(appName, LIMIT, charLimit);
  if (raw.text) return raw.text;

  // Attempt 3, only when the raw bridge could not even start (no pid, no
  // window shape it could read): the bounded System Events DFS. Capped tight
  // (3 s) because a Catalyst app blocks on a single uiElements() call before
  // the internal budget trips; better to bail fast than burn ~5 s for nothing.
  if (raw.bridgeFailed) {
    const out = await _run(_axDfsScript(appName, LIMIT), 3000, 'dfs');
    if (out && out.trim().length > 40) { console.log(`[QM extractAXTextMac] ${appName}: dfs → ${out.length} chars`); return cutWithNote(out, charLimit); }
  }

  return null;
}

/** Apps whose entireContents() timed out in this process (see _extractAXTextMac). */
const _slowEntire = new Set();

/**
 * The raw walker in native mode, with its log line: the measurement of how a
 * slow tree reads. A time cap is not a bridge failure (the tree is just big);
 * a QMERR is (no pid, no window the bridge can read), and only then is the
 * System Events DFS worth a try.
 * @returns {Promise<{ text: string|null, bridgeFailed: boolean }>}
 */
async function _runRawNative(appName, LIMIT, charLimit) {
  const CAP_MS = 6000;
  const t0 = Date.now();
  const { err, out } = await _runJxa(_axRawTreeScript(appName, LIMIT, { native: true }), CAP_MS, 40);
  const wall = Date.now() - t0;
  if (err) {
    console.log(`[QM extractAXTextMac] ${appName}: raw-native ${err.killed ? `timed out at ${CAP_MS} ms` : `exec error — ${err.message}`}`);
    return { text: null, bridgeFailed: false };
  }
  if (!out || out.startsWith('QMERR:')) {
    console.log(`[QM extractAXTextMac] ${appName}: raw-native ${out || 'no output'} (${wall} ms)`);
    return { text: null, bridgeFailed: true };
  }
  const m = out.match(/^QMX:(\d+),(\d+),(\d+),(\d+)\|/);
  const text = m ? out.slice(m[0].length) : out;
  const stat = m ? `nodes=${m[1]}, stalled=${m[2]}, labels=${m[3]}, ${m[4]} ms in the walk` : 'no stats';
  console.log(`[QM extractAXTextMac] ${appName}: raw-native → ${text.trim().length} chars (${stat}, ${wall} ms wall)`);
  return { text: text.trim().length > 40 ? cutWithNote(text, charLimit) : null, bridgeFailed: false };
}

// Cheap probe: does `execute javascript` actually work right now? This is the
// ONLY reliable signal for whether "Allow JavaScript from Apple Events" is on —
// far more reliable than reading the menu item's checkmark (which returns stale
// values when the menu hasn't been opened, the bug that made auto-enable a no-op).
/**
 * Tri-state probe: is "Allow JavaScript from Apple Events" on, off, or did the
 * question fail to reach Chrome at all?
 *
 * THE THIRD ANSWER IS THE POINT. This used to be a boolean, and every way of
 * failing collapsed into "off" — which is only one of them. The same script
 * errors when Chrome has no front window (all minimised, or only a profile
 * picker), when the active tab is a chrome:// page or the Web Store where Chrome
 * refuses to run injected JS at all, when Automation permission has not been
 * granted for Chrome, and when the 4s timeout wins during startup. None of those
 * mean the toggle is off, and treating them as if they did produced the
 * user-visible bug: a "please enable it" dialog about CHROME while the user was
 * working in SAFARI, on a machine where it had been enabled for weeks. The log
 * caught it red-handed — "is OFF — offering auto-enable" at 18:19:29, then
 * "QMOPEN:already-on" from the menu path at 18:19:36.
 *
 * Chrome names the real refusal, and this file already relied on that string in
 * the extraction path (see the QMERR branch in the text reader). Only that
 * message means off. Everything else is `unknown`, and the caller must not
 * prompt on an answer it did not get.
 */
// Why the last probe of each browser was inconclusive, for the log line that
// says so (offerJsAeIfOff). Never a reason to prompt.
const _jsAeWhy = {};
async function _jsFromAeState(appName) {
  if (!CHROME_FAMILY.has(appName)) return 'unknown';
  const script = `try
  tell application "${_esc(appName)}"
    set r to execute active tab of front window javascript "1"
    return "OK:" & r
  end tell
on error errMsg
  return "QMERR:" & errMsg
end try`;
  try {
    const p = _writeScript(script);
    const { err, out } = await _runScript(p, 4000);
    if (err || typeof out !== 'string') { _jsAeWhy[appName] = err && err.killed ? 'no answer in 4 s' : 'osascript failed'; return 'unknown'; }
    if (out.startsWith('OK:')) return 'on';
    // Automation refused reads "not authorized to send Apple events", which
    // the off pattern below matches too. Checked first: that is not the
    // JavaScript switch, and asking the user to flip it cannot help.
    if (AUTOMATION_DENIED_RE.test(out)) { _jsAeWhy[appName] = 'macOS Automation does not let QuickMind control it'; return 'unknown'; }
    // The one error that actually answers the question. Same discriminator the
    // extraction path uses; keep them in step.
    if (JS_AE_OFF_RE.test(out)) return 'off';
    _jsAeWhy[appName] = out.slice(6, 120);
    return 'unknown';
  } catch { _jsAeWhy[appName] = 'probe failed'; return 'unknown'; }
}

/** Boolean form for callers that only care whether the DOM tier is available
 *  right now. `unknown` is not available, but it is also not proof of anything —
 *  use _jsFromAeState before deciding to nag the user about it. */
async function _jsFromAeWorks(appName) {
  return (await _jsFromAeState(appName)) === 'on';
}

// Chrome-family browsers refuse AppleScript `execute javascript` unless
// "Allow JavaScript from Apple Events" (View → Developer) is enabled — OFF by
// default, PER PROFILE, with no CLI flag / `defaults` key / policy.
//
// SETTLED, DO NOT RE-LITIGATE (exhaustively field-tested 2026-08): the toggle
// CANNOT be actuated programmatically. AX presses, staged visible menu walks,
// and hardware-level CGEvent clicks (kCGHIDEventTap, trusted process,
// telemetry-confirmed to land inside the open menu and be consumed by it) all
// get IGNORED by Chrome for this one item — it demands physically-generated
// input, by design. The old warning to that effect was correct; the brief
// "misdiagnosis" theory (per-profile confusion + stale checkmarks) explained
// some false negatives but not the hardened item itself. What DOES work and
// is field-proven: opening View → Developer for the user via System Events
// and leaving it open — their single physical click actuates it, and the
// probe (the only reliable state check; the checkmark renders stale) detects
// the flip within a second. That guided one-click flow is implemented below.
// NO app-wide "confirmed on" cache: the toggle is PER PROFILE and the probe
// answers for the FRONTMOST window — a grant confirmed in one profile says
// nothing about the next (field bug: after enabling profile 1, profile 2's
// command skipped the probe on the cached yes, silently lost the DOM tier,
// and never got the enable dialog). Probe every time; it's one ~300ms
// osascript on a path that already spends seconds.
// The offer on screen, shared: a second read waiting on the same answer gets
// the same promise instead of a second dialog.
let _jsAePrompt = null;
// The last real answer about the setting, per browser: 'on' | 'off' | 'unknown'.
// Read by the tab reader to say WHY a tab came back empty.
const _jsAeLast = {};

// JIT enable dialog (permissionGuard-style): shown when a Chrome page-read
// runs while the toggle is OFF — once per boot per browser, persistent
// "Don't Ask Again" opt-out (marker file), force=true from the Settings
// "Fix" button bypasses both. Chrome only accepts a REAL human click on that
// menu item (synthetic clicks are ignored by design — see the note above), so
// the dialog teaches the two clicks and offers to bring the browser forward.
function _jsAeOptOutMarker() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), '.qm-jsae-prompt-optout');
}

/**
 * Flip Chrome's "Allow JavaScript from Apple Events" by clicking the actual
 * menu item — View → Developer → Allow JavaScript from Apple Events — in the
 * FRONTMOST window, which is exactly the profile the user is reading (the
 * setting is per-profile). Ordinary menu items carry no TCC protection, so a
 * System Events click IS a real menu action; only consent dialogs are
 * click-hardened. Verified afterwards with the live probe (the menu checkmark
 * renders stale and must never be trusted).
 * Needs Accessibility + Automation for System Events and the browser — all
 * already part of QuickMind's grant set. Returns true when the probe passes.
 */
/**
 * FINAL DESIGN — verdict from field telemetry: a trusted, hardware-level
 * CGEvent click landed on the item inside a genuinely open menu (menu
 * consumed it, viewSelAfter=0) and Chrome STILL did not flip the setting.
 * Chrome actuates this security toggle only for PHYSICALLY-generated input —
 * the original codebase warning was right, and no scriptable event class
 * (AX press, staged menu walk, kCGHIDEventTap posts) gets past it.
 *
 * So QuickMind does everything EXCEPT the one physical click: open View →
 * Developer in the frontmost window (per-profile by construction) and LEAVE
 * the menu open with "Allow JavaScript from Apple Events" one click away,
 * then poll the probe and confirm the moment the user's click lands.
 * Returns true once the probe passes (user clicked), false on timeout/decline.
 */
async function enableJsFromAeViaMenu(appName = 'Google Chrome') {
  if (process.platform !== 'darwin' || !CHROME_FAMILY.has(appName)) return false;
  if (await _jsFromAeWorks(appName)) return true;
  const script = `
function run() {
  ObjC.import('Cocoa');
  const SE = Application('System Events');
  const proc = SE.processes.byName(${JSON.stringify(appName)});
  proc.frontmost = true;
  delay(0.5);
  const mb = proc.menuBars[0];
  const viewItem = mb.menuBarItems.byName('View');
  try { viewItem.click(); } catch (e) {}
  delay(0.6);
  const devItem = viewItem.menus[0].menuItems.byName('Developer');
  try { devItem.click(); } catch (e) {}
  delay(0.4);
  const leaf = devItem.menus[0].menuItems.byName('Allow JavaScript from Apple Events');
  let pre = '';
  try { pre = leaf.attributes.byName('AXMenuItemMarkChar').value() || ''; } catch (e) { pre = '?'; }
  if (pre === '\\u2713') {
    SE.keyCode(53); delay(0.12); SE.keyCode(53);
    return 'QMOPEN:already-on';
  }
  // POINT at the item: park the pointer on it. Menu tracking natively
  // highlights whatever the pointer hovers, so the item lights up with the
  // cursor already in position — the user's physical click (the one thing
  // Chrome insists on) lands without aiming. Two small moves because some
  // menu tracking only re-highlights on MOVEMENT, not on a teleported point.
  let at = '?';
  try {
    const pos = leaf.position(); const sz = leaf.size();
    const cx = pos[0] + sz[0] / 2;
    const cy = pos[1] + Math.max(4, Math.min(sz[1] / 2, 12));
    function mv(x, y) {
      const e = $.CGEventCreateMouseEvent($(), $.kCGEventMouseMoved, $.CGPointMake(x, y), $.kCGMouseButtonLeft);
      $.CGEventPost($.kCGHIDEventTap, e);
    }
    mv(cx - 4, cy); delay(0.07); mv(cx, cy);
    at = Math.round(cx) + 'x' + Math.round(cy);
  } catch (e) { at = 'err'; }
  let open = '?';
  try { open = viewItem.attributes.byName('AXSelected').value() ? '1' : '0'; } catch (e) {}
  return 'QMOPEN:waiting|viewSel=' + open + ',pointer=' + at;
}`;
  try {
    const { err, out } = await _runJxa(script, 15000, 20);
    if (err) { console.warn(`[QM jsae] menu open failed: ${err.message}`); return false; }
    console.log(`[QM jsae] ${appName}: ${out || '(no output)'}`);
    if ((out || '').startsWith('QMOPEN:already-on')) return true;
  } catch (e) { console.warn('[QM jsae] menu open failed:', e.message); return false; }
  // The menu is open with the item in sight — wait for the USER's click.
  // Probe once a second; menus auto-dismiss if they click elsewhere, and the
  // probe just times out quietly in that case.
  for (let i = 0; i < 25; i++) {
    await new Promise(r => setTimeout(r, 1000));
    if (await _jsFromAeWorks(appName)) {
      _jsAeStatusCache = { st: 'granted', at: Date.now() };
      console.log(`[QM jsae] ${appName}: enabled — user clicked the item (probe verified)`);
      return true;
    }
  }
  console.log(`[QM jsae] ${appName}: menu was opened but the item wasn't clicked (probe still off after 25s)`);
  return false;
}

/**
 * Offer to switch "Allow JavaScript from Apple Events" on. Resolves true once
 * the probe confirms it is on (the user made the click), false otherwise —
 * declined, "Don't Ask Again", or the click never came.
 */
async function promptEnableJsFromAE(appName = 'Google Chrome', force = false) {
  if (process.platform !== 'darwin') return false;
  // Re-fires on EVERY command while the current profile's toggle is off —
  // per product spec ("keep asking each command until enabled"), because the
  // setting is per-profile and a new profile means a fresh ask. A read that
  // arrives while the offer is up waits on that same offer instead of
  // stacking a second dialog; "Don't Ask Again" (marker) remains the
  // permanent opt-out.
  if (_jsAePrompt) return _jsAePrompt;
  if (!force) {
    // Announce suppression — a permanent marker from a long-ago "Don't Ask
    // Again" click otherwise reads as "the popup is broken" in the field.
    try {
      if (fs.existsSync(_jsAeOptOutMarker())) {
        console.log(`[QM jsae] enable offer suppressed — "Don't Ask Again" marker present (${_jsAeOptOutMarker()}). Delete the file or use Settings → Permissions → Enable to override.`);
        return false;
      }
    } catch {}
  }
  _jsAePrompt = (async () => {
    try {
      const { dialog, app } = require('electron');
      // The proactive offer fires while the user is IN the browser — QuickMind
      // is a background app then, and macOS leaves a background app's modal
      // BEHIND the frontmost window (the "popup never appeared" field report:
      // it appeared, underneath Chrome). Steal focus for the ask.
      try { app.focus({ steal: true }); } catch {}
      const { response } = await dialog.showMessageBox({
        type: 'info',
        title: 'Enable full page reading',
        message: `Let QuickMind read full pages in ${appName}?`,
        detail: `One click enables it: QuickMind opens the exact menu in ${appName} and moves your pointer onto "Allow JavaScript from Apple Events" — the item will be highlighted, just click it. ${appName} requires that one click to come from you. Unlocks reading a page's complete text for the profile you're using.`,
        buttons: ['Open the Menu for Me', 'Not Now', "Don't Ask Again"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) {
        const ok = await enableJsFromAeViaMenu(appName);
        if (ok) { _jsAeLast[appName] = 'on'; return true; }
        // Menu didn't open, or the user didn't click the item in time —
        // leave the manual path on record once, browser already forward.
        await dialog.showMessageBox({
          type: 'info',
          title: 'One click still needed',
          message: `The setting wasn't enabled`,
          detail: `In ${appName}'s menu bar: View → Developer → click "Allow JavaScript from Apple Events". Do it in the window of the profile you browse with — the setting is per-profile. QuickMind detects it the moment it's on.`,
          buttons: ['OK'],
        });
      } else if (response === 2) {
        try { fs.writeFileSync(_jsAeOptOutMarker(), String(Date.now())); } catch {}
      }
    } catch (e) { console.warn('[QM jsae] enable prompt failed:', e.message); }
    return false;
  })().finally(() => { _jsAePrompt = null; });
  return _jsAePrompt;
}

/**
 * PROACTIVE offer — called by the focus tracker the moment the user lands in
 * a Chrome-family browser. This is the best possible moment to check/enable:
 * the frontmost window IS the profile they're using (the command-time flow
 * could re-raise the wrong profile's window after the dialog stole focus —
 * the exact failure seen enabling a second profile). Probe; enabled → silent;
 * off → the Enable dialog, and the menu walk lands in the window they're
 * standing in. The probe itself also summons the native Automation consent
 * when THAT was never answered — so a fresh user gets asked right as they
 * start browsing, before any command.
 *
 * ONLY A REAL "OFF" ASKS — the rule _ensureChromeJSFromAE has kept since the
 * Safari-time false alarm (see _jsFromAeState). This offer still read the
 * boolean, so every answer short of a clean "on" counted as off, and the
 * commonest such answer is a Chrome that has just opened: the front tab is
 * the New Tab page, where Chrome refuses page scripts with the setting on, or
 * the window is not up and the probe times out. Every launch asked to enable
 * a setting that was enabled (2026-10-26: "EVERY time I open Chrome even
 * though it's enabled, it will ALWAYS ask for it"). Now an inconclusive probe
 * is said once in the log and nothing more; a profile that really has it off
 * is asked the next time Chrome comes forward on a page Chrome will answer
 * from, or at the first question about a Chrome page.
 */
let _jsAeLastOfferAt = 0;
// The last proactive answer said in the log, per browser, so an inconclusive
// probe on every switch into Chrome is one line, not a line per switch.
const _jsAeOfferSaid = {};
async function offerJsAeIfOff(appName) {
  if (process.platform !== 'darwin' || !CHROME_FAMILY.has(appName)) return false;
  if (_jsAePrompt) return false;   // already asking
  // Asking is per-entry, but entries can churn (cmd-tab bursts, Space swipes
  // re-firing the transition seconds apart — observed 4s between offers).
  // One offer per minute keeps "keeps asking" from becoming "nags".
  if (Date.now() - _jsAeLastOfferAt < 60000) return false;
  try { if (fs.existsSync(_jsAeOptOutMarker())) return false; } catch {}
  const state = await _jsFromAeState(appName);
  const why = state === 'unknown' ? (_jsAeWhy[appName] || 'no reason given') : '';
  const said = _jsAeOfferSaid[appName];
  _jsAeOfferSaid[appName] = `${state}|${why}`;
  if (state === 'on') return true; // this profile is set — stay silent
  if (state !== 'off') {
    if (said !== `${state}|${why}`) console.log(`[QM jsae] ${appName}: frontmost, probe inconclusive (${state}: ${why}) — not asking. A new window's New Tab page, a window still opening and a missing Automation grant all look like this.`);
    return false;
  }
  _jsAeLastOfferAt = Date.now();
  console.log(`[QM jsae] ${appName}: frontmost with JS-from-AE OFF — offering enable (proactive)`);
  return await promptEnableJsFromAE(appName);
}

/** Settings-page status for the toggle: 'granted' | 'off' | 'unknown' | 'not-running'.
 *  Probe result cached briefly — the settings page polls every 3s and each
 *  probe spawns an osascript. */
let _jsAeStatusCache = { st: null, at: 0 };
async function chromeJsAeStatus(appName = 'Google Chrome') {
  if (process.platform !== 'darwin') return 'granted';
  const now = Date.now();
  if (_jsAeStatusCache.at && now - _jsAeStatusCache.at < 30000) return _jsAeStatusCache.st;
  let st;
  try {
    const auto = require('./automationPermission');
    if (auto.check(auto.TARGETS.chrome.bundleId) === 'not-running') st = 'not-running';
  } catch {}
  if (!st) {
    // 'unknown' is NOT 'off' — see _jsFromAeState. Reporting an unreachable
    // probe as off is what made the settings row claim the toggle was disabled
    // on machines where it had been on for weeks.
    const state = await _jsFromAeState(appName);
    st = state === 'on' ? 'granted' : state === 'off' ? 'off' : 'unknown';
  }
  _jsAeStatusCache = { st, at: now };
  return st;
}

async function _ensureChromeJSFromAE(appName) {
  if (process.platform !== 'darwin' || !CHROME_FAMILY.has(appName)) return false;
  const state = await _jsFromAeState(appName);
  _jsAeLast[appName] = state;
  if (state === 'on') return true;

  // ONLY NAG ON A REAL ANSWER. `unknown` means the probe never reached Chrome —
  // no front window, a chrome:// tab, Automation not granted, a startup timeout.
  // Prompting on those asked the user to turn on a setting that was already on,
  // about a browser they were not using, over and over. The DOM tier is still
  // unavailable this time round, so the caller falls down the ladder exactly as
  // before; the difference is that it does so silently.
  if (state !== 'off') {
    console.log(`[QM ensureChromeJSFromAE] ${appName}: probe inconclusive (${state}) — not prompting.`);
    return false;
  }

  // The user just asked about a Chrome page and the verbatim tier is off:
  // offer to switch it on, and WAIT for the answer. This read is for the
  // question they just asked, so if they turn it on now, the tab is read for
  // THAT question. (It used to be fire-and-forget: the command went on down the
  // ladder, and the question that brought up the offer was answered from the
  // tab's title alone even after the user said yes.)
  console.log(`[QM ensureChromeJSFromAE] ${appName}: "Allow JavaScript from Apple Events" is OFF — offering to enable it.`);
  let enabled = false;
  try { enabled = await promptEnableJsFromAE(appName); } catch { enabled = false; }
  if (enabled) console.log(`[QM ensureChromeJSFromAE] ${appName}: enabled from the offer — reading the page for this question.`);
  return !!enabled;
}

/** True when the last answer about this browser was a real "off" (not an unreachable probe). */
function jsFromAeOff(appName) {
  return _jsAeLast[appName] === 'off';
}

/**
 * Proactively set up Chrome-family DOM reading for every running browser:
 * trigger the macOS Automation prompt (URL/title access) AND enable "Allow
 * JavaScript from Apple Events" (page-text access) via UI scripting. Call this
 * from onboarding once Accessibility is granted so tab reading works from the
 * very first use instead of only after one failed read. Safe to call anytime —
 * per-app enable is idempotent and only clicks when the setting is off.
 */
async function enableBrowserDomAccessMac() {
  if (process.platform !== 'darwin') return;
  try {
    const apps = await getOpenAppsMac();
    const browsers = apps.filter(a => CHROME_FAMILY.has(a.appName));
    for (const b of browsers) {
      try { getBrowserTabsMac(b.appName).catch(() => {}); } catch {}   // Automation prompt (URL/title)
      await _ensureChromeJSFromAE(b.appName);                          // page-text setting
    }
    console.log(`[QM enableBrowserDomAccessMac] processed ${browsers.length} browser(s)`);
  } catch (e) {
    console.log('[QM enableBrowserDomAccessMac]', e.message);
  }
}

/**
 * Read a SPECIFIC browser tab by its title, directly — no switching the active
 * tab, no focus steal. This is the reliable way to read multiple tabs of the same
 * window: AppleScript runs the JS on the matched tab object itself, so reading 3
 * tabs no longer races on a shared "active tab". Returns { url, body }; url is
 * available with just Automation permission even when JS injection is disabled.
 */
async function _extractTabByTitleMac(appName, tabTitle, charLimit) {
  const isChrome = CHROME_FAMILY.has(appName);
  const isSafari = appName === 'Safari';
  if ((!isChrome && !isSafari) || !tabTitle) return { url: null, body: null };

  const safeApp   = _esc(appName);
  const safeTitle = _esc(cleanBrowserTitle(tabTitle, appName));
  const jsExpr    = `"document.body ? (document.body.innerText || document.body.textContent || '') : ''"`;
  const titleProp = isSafari ? 'name' : 'title';

  // Body extraction, no-setting paths FIRST:
  //   Safari — `text of t` is a native AppleScript property (rendered tab text)
  //   that needs NO "Allow JavaScript from Apple Events" setting and works even
  //   when the window is MINIMIZED. Fall back to JS injection only if it's empty.
  //   Chrome — no equivalent native property, so JS injection is the only path.
  //   A Google Doc first asks for its own export (GDOC_EXPORT_JS), a Sheet for
  //   its cells (GSHEET_EXPORT_JS): the rendered text of their tab is the page
  //   around the content, never the content.
  const gdocExtract = `if u starts with "https://docs.google.com/document/" then
            try
              set b to (${isSafari ? `do JavaScript "${GDOC_EXPORT_JS}" in t` : `execute t javascript "${GDOC_EXPORT_JS}"`})
            end try
            if b is missing value then set b to ""
          end if
          if u starts with "https://docs.google.com/spreadsheets/" then
            try
              set b to (${isSafari ? `do JavaScript "${GSHEET_EXPORT_JS}" in t` : `execute t javascript "${GSHEET_EXPORT_JS}"`})
            end try
            if b is missing value then set b to ""
          end if`;
  const bodyExtract = isSafari
    ? `${gdocExtract}
          if b is "" then
            try
              set b to (text of t)
            end try
          end if
          if b is "" then
            try
              set b to (do JavaScript ${jsExpr} in t)
            end try
          end if`
    : `${gdocExtract}
          if b is "" then
            try
              set b to (execute t javascript ${jsExpr})
            end try
          end if`;

  const script = `${_AS_NORM}
try
  tell application "${safeApp}"
    repeat with w in windows
      repeat with t in tabs of w
        if my qmN(${titleProp} of t) contains my qmN("${safeTitle}") then
          set u to ""
          try
            set u to (URL of t)
          end try
          set b to ""
          ${bodyExtract}
          return u & "<<<QMBODY>>>" & b
        end if
      end repeat
    end repeat
  end tell
  return ""
on error errMsg
  return "QMERR:" & errMsg
end try`;

  const runOnce = async () => {
    const p = _writeScript(script);
    const { err, out } = await _runScript(p, 10000, 20);
    if (err || !out || out.startsWith('QMERR:')) {
      if (out && out.startsWith('QMERR:')) console.log(`[QM extractTabByTitle] ${appName}/"${tabTitle}": ${out}`);
      return { url: null, body: null };
    }
    const idx = out.indexOf('<<<QMBODY>>>');
    if (idx === -1) return { url: out.trim() || null, body: null };
    const u = out.slice(0, idx).trim() || null;
    const b = out.slice(idx + '<<<QMBODY>>>'.length).trim();
    // A Doc's or Sheet's export comes back marked and whole; _docsText unwraps it.
    return { url: u, body: b ? (_isExport(b) ? b : cutWithNote(b, charLimit)) : null };
  };

  let res = await runOnce();
  // Chrome found the tab (URL resolved) but returned no page text → "Allow
  // JavaScript from Apple Events" is off. Offer to turn it on, wait for the
  // answer, and read once more, so a yes reads the tab for THIS question.
  if (isChrome && res.url && !res.body) {
    await _ensureChromeJSFromAE(appName);
    const retry = await runOnce();
    if (retry.body) res = retry;
    // Still nothing, and the setting is the reason: say so up the ladder.
    else if (jsFromAeOff(appName)) res.jsOff = true;
  }
  return res;
}

/**
 * Bulletproof browser text extraction. Browsers are the hardest case on macOS
 * because the cleanest method (AppleScript JS injection) needs Chrome's hidden
 * "Allow JavaScript from Apple Events" setting AND Automation permission — both
 * off by default. So we layer fallbacks that depend on DIFFERENT permissions:
 *
 *   1. JS injection      → full page text   (Automation + the JS-from-AE setting)
 *   2. AX tree           → full page text   (Accessibility — already used by
 *                                            dictation/magic-dot, usually granted)
 *   3. URL + tab title   → page identity    (Automation only — no JS setting)
 *
 * When `tabTitle` is given (a chip-selected tab), the tab is read DIRECTLY by
 * title so multiple tabs don't cross-contaminate. Without it (hotkey path) the
 * active tab is read. Returns { text, hasBody } — hasBody=false means "shallow"
 * (title/URL only) so the caller still attaches a screenshot.
 */
async function _extractBrowserTextMac(appName, charLimit, tabTitle, { focused = false } = {}) {
  let url = null;
  let title = tabTitle || null;
  let body = null;

  let visible = true;   // is the selected tab the one on screen? (see below)
  let whole = false;    // a Google Doc's own export: the whole document, kept as it is
  let jsOff = false;    // the browser refused to run script in the tab: its setting is off
  let fetched = false;  // the text came from the tab's public address, not the browser
  // CONSENT NOT GIVEN (yet): no AppleScript to the browser at all — macOS would
  // hold every one of them until the "control Chrome" dialog is answered, and
  // the command stalled for the full script timeout. The Accessibility read
  // (System Events, a separate and long-granted consent) still sees the window
  // on screen, so the focused tab (hotkey path) is read that way; a pinned tab
  // cannot be confirmed as the one showing, so it gets the honest note.
  if (!require('./automationPermission').isBrowserScriptable(appName)) {
    if (focused || !tabTitle) {
      body = await _extractAXTextMac(appName, charLimit).catch(() => null);
    } else {
      visible = false;
    }
  } else if (tabTitle) {
    // Specific / focused tab → read it directly by title (no active-tab race).
    const r = await _extractTabByTitleMac(appName, tabTitle, charLimit);
    url = r.url;
    jsOff = !!r.jsOff;
    ({ body, whole } = _docsText(r.body, charLimit));
    // SECOND RUNG: THE TAB'S ADDRESS, fetched silently — the same rung Windows
    // has had (commandContext.js "THE TAB LADDER"). It does not care whether the
    // tab is in the background or its window minimised. No browser session
    // travels with it, so a page behind a login comes back a wall and falls on.
    // Never over a Google Doc's own export: a short document is still the document.
    // Never for one of Google's editors at all: their page is built by script,
    // and a private one answers with Google's sign-in page (lib/canvasEditor.js).
    if (!whole && (!body || body.trim().length < 150) && url && /^https?:\/\//i.test(url) && !canvasEditorKind(url, tabTitle)) {
      try {
        const page = await require('./urlFetch').fetchUrlAsText(url);
        if (page && page.trim().length > (body ? body.trim().length : 0)) { body = cutWithNote(page, charLimit); fetched = true; }
      } catch (e) { console.log(`[QM extractBrowserTextMac] fetch ${appName} tab failed: ${e && e.message}`); }
    }
    // LAST: the Accessibility tree — but it reads what is ON SCREEN, which is
    // the window's ACTIVE tab. For a background tab that is a different page,
    // labelled as the one the user picked, and the screenshot fallback has the
    // same flaw. So both are used only when the selected tab IS the one showing.
    if (!whole && (!body || body.trim().length < 150)) {
      const active = await _getActiveTabTitleMac(appName).catch(() => null);
      visible = !!active && require('./tabTitleMatch').tabTitlesMatch(active, tabTitle);
      if (visible) {
        const ax = await _extractAXTextMac(appName, charLimit);
        if (ax && ax.trim().length > (body ? body.trim().length : 0)) { body = ax; fetched = false; jsOff = false; }
      }
    }
  } else {
    // Hotkey path: the active tab. JS injection → AX-tree fallback.
    const [u, t] = await Promise.all([
      getBrowserTabUrlMac(appName).catch(() => null),
      _getActiveTabTitleMac(appName).catch(() => null),
    ]);
    url = u; title = t;
    ({ body, whole } = _docsText(await _extractPageTextMac(appName, charLimit), charLimit));
    if (!whole && (!body || body.trim().length < 150)) {
      const ax = await _extractAXTextMac(appName, charLimit);
      if (ax && ax.trim().length > (body ? body.trim().length : 0)) body = ax;
    }
  }

  // One of Google's editors read without its export (a Doc's text, a Sheet's
  // cells; Slides has none): what came back is the page around the content.
  // Say so, to the model and to the server's whole-document check, and let the
  // caller take a screenshot: it is the only view of the content.
  const editor = canvasEditorKind(url, title);
  let pageOnly = false;
  if (!whole && body && body.trim() && editor) {
    const note = editor === 'doc' ? GDOC_NOT_READ_NOTE : editor === 'sheet' ? GSHEET_NOT_READ_NOTE : pageOnlyNote(editor);
    body = `${body.trim()}\n\n${note}`;
    pageOnly = true;
  }

  const header = (title || url)
    ? `[Browser tab — ${title || 'Untitled'}${url ? ` · ${url}` : ''}]`
    : '';
  const trimmed = (body || '').trim();

  // `hasBody` decides whether the CALLER also takes a screenshot, so it keeps
  // its 150-char bar: a page that yielded a scrap of text still wants one.
  const hasBody = trimmed.length > 150 && !pageOnly;

  let text = null;
  if (trimmed) {
    // Send whatever was captured, however little. This used to require >150
    // chars to be included at all, so a genuinely short page — a login screen, a
    // 404, a one-line note — had its entire content thrown away and arrived as a
    // bare title.
    text = header ? `${header}\n${trimmed}` : trimmed;
    // Read from its public address only, because the browser refused: a
    // signed-in app's address is its sign-in page. Say what this text is.
    if (jsOff && fetched) text += `\n\n${jsAeOffNote(appName, { fetched: true })}`;
  } else if (header && jsOff) {
    text = `${header}\n${jsAeOffNote(appName)}`;
  } else if (header) {
    // NOTHING WAS READ, AND THAT IS NOT THE SAME AS NOTHING BEING THERE.
    // Sent as a bare header, these two states are one string, and the only
    // reading available to a model is "a tab with a title and no content" — so
    // it answers, accurately and uselessly, that the document appears to be
    // empty. Google Docs is the case that makes this constant: it paints text
    // into a <canvas>, so innerText returns nothing and the AX tree is opaque
    // too unless the user has switched on Docs' own screen-reader support.
    // Descriptive, not imperative: this rides in quarantined capture text, where
    // instructions are correctly ignored. It states what happened and leaves the
    // conclusion to the caller.
    text = `${header}\n${NO_PAGE_TEXT_NOTE}`;
  }
  console.log(`[QM extractBrowserTextMac] ${appName} tab="${tabTitle || '(active)'}": hasBody=${hasBody} len=${text ? text.length : 0} url=${url ? 'y' : 'n'} visible=${visible}${jsOff ? ' js-from-ae=off' : ''}${editor ? ` ${editor}=${whole ? 'whole' : 'page only'}` : ''}`);
  // A page read only from its public address is not the tab: no hasBody for it
  // when the browser refused, so a tab on screen still gets its screenshot.
  return { text, hasBody: hasBody && !(jsOff && fetched), visible, jsOff };
}

/**
 * Extract page text from one or more macOS browser tabs.
 * Same return shape as extractAccessibleText on Windows:
 *   { text: string|null, failedSpecs: Array }
 *
 * Each spec must have { appName, tabTitle?, displayName? }. `command` (the
 * request) lets WhatsApp read the chat it names. `appNotes` says, per app, why
 * a store could not be read, for the caller's note on what was not read.
 */
async function extractTextMac(specs, { command = '' } = {}) {
  if (process.platform !== 'darwin' || !specs || specs.length === 0) {
    return { text: null, failedSpecs: [], appNotes: [] };
  }
  const appNotes = [];

  const { tryExtractFromBrowser } = require('./pdfExtract');
  // Whole text first: each source gets an even share of the screen-text
  // budget, never under its floor (lib/contextBudget.js).
  const charLimit   = perSourceLimit(specs.length);
  const blocks      = [];
  const failedSpecs = [];
  // Browsers whose tabs could not be read because their "Allow JavaScript
  // from Apple Events" is off — the caller tells the model to name it.
  const jsOffApps   = new Set();

  // Each spec is isolated in its own try/catch — one tab erroring (e.g. an
  // AppleScript timeout) must NOT abort the whole batch and drop the other tabs.
  for (const spec of specs) {
    try {
      const { appName, tabTitle, displayName } = spec;
      if (!appName) { failedSpecs.push(spec); continue; }
      const label = displayName || tabTitle || appName;

      // 1. URL-based fast-path (PDF or Gmail thread).
      const extracted = await tryExtractFromBrowser(spec);
      if (extracted) {
        blocks.push(specs.length > 1 ? `[${label}]\n${extracted}` : extracted);
        continue;
      }

      // 2. Extract text:
      //    - browsers   → read the specific tab DIRECTLY by title (no switching,
      //      no cross-tab contamination), with JS body / URL+title fallbacks.
      //    - native apps → Accessibility tree.
      const isBrowser = appName === 'Safari' || CHROME_FAMILY.has(appName);
      if (isBrowser) {
        const { text, hasBody, visible, jsOff } = await _extractBrowserTextMac(appName, charLimit, tabTitle);
        if (jsOff) jsOffApps.add(appName);
        // A screenshot of the browser shows its ACTIVE tab. For a background
        // tab that is somebody else's page, so it is only taken when the
        // selected tab is the one on screen; otherwise the honest note stands.
        if (text) {
          blocks.push(specs.length > 1 ? `[${label}]\n${text}` : text);
          if (!hasBody && visible !== false) failedSpecs.push(spec); // shallow → also screenshot
        } else if (visible === false) {
          blocks.push(`[${label}]\n${NO_PAGE_TEXT_NOTE}`);
        } else {
          failedSpecs.push(spec);
        }
      } else {
        // Messages → read chat.db directly (its AX tree is too large to read in
        // time). WhatsApp → its own message store (lib/whatsappStore.js): the
        // whole chat, whichever desktop its window is on, or none. Everything
        // else, and either of those when its store cannot be read → the
        // Accessibility tree.
        let text = null;
        if (appName === 'Messages') text = await _extractMessagesDbMac(charLimit);
        else if (isWhatsAppApp(appName)) {
          const r = await _extractWhatsAppStoreMac(charLimit, command, appName);
          text = r.text;
          if (r.note) appNotes.push({ appName, note: r.note });
        }
        if (!text) text = await _extractAXTextMac(appName, charLimit);
        if (text && text.trim().length > 40) {
          blocks.push(specs.length > 1 ? `[${label}]\n${text.trim()}` : text.trim());
        } else {
          failedSpecs.push(spec);
        }
      }
    } catch (e) {
      console.error(`[QM mac] extractTextMac spec failed (${spec?.appName}/"${spec?.tabTitle}"):`, e?.message);
      failedSpecs.push(spec);
    }
  }

  if (blocks.length === 0) return { text: null, failedSpecs: specs.slice(), jsOffApps: [...jsOffApps], appNotes };
  return { text: blocks.join('\n\n---\n\n'), failedSpecs, jsOffApps: [...jsOffApps], appNotes };
}

// ── Frontmost-app text (for the bare hotkey path, no chip selection) ──────────

/** Name of the frontmost (foreground) application process, or null. */
async function _getFrontmostAppMac() {
  const script = `tell application "System Events" to return name of first application process whose frontmost is true`;
  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 3000);
  if (err || !out) return null;
  return out.trim() || null;
}

/**
 * Extract readable text from whatever app is frontmost RIGHT NOW — used by the
 * plain hotkey capture (no context chips selected) so the model gets clean text
 * in addition to the screenshot. Must be called at hotkey-press time, while the
 * user's app is still frontmost (before QuickMind takes focus).
 *
 *   - browsers   → current tab's page text (JS injection)
 *   - native apps → Accessibility tree (AXStaticText / AXTextArea / AXTextField)
 *
 * Returns the text, or null when nothing meaningful is available (QuickMind's own
 * window is frontmost, AX permission missing, canvas-only app, etc.).
 */
async function captureFrontmostTextMac(charLimit = SCREEN_TEXT_MAX) {
  const r = await captureFrontmostContextMac(charLimit);
  return r && r.hasBody ? r.text : null;
}

/** Is a focused-window title real evidence of WHICH tab is showing? A blank or
 *  a bare browser name ("Google Chrome") is not. */
function usableFocusedTitle(focusedTitle) {
  return focusedTitle && focusedTitle.length >= 3
    && !CHROME_FAMILY.has(focusedTitle) && focusedTitle !== 'Safari'
    ? focusedTitle : undefined;
}

/**
 * The frontmost app's text WITH how much of it there is, so the caller can
 * decide about a screenshot itself.
 *
 * captureFrontmostTextMac (above) returns text only when the page had a real
 * body (> 150 chars) and null otherwise — which threw away a genuinely short
 * page (a login screen, a 404, a one-line note) AND the "page text could not be
 * read" note that Google Docs depends on, so the model saw a screenshot with no
 * word of explanation. This returns whatever was read plus `hasBody`; the
 * caller sends the text and ALSO screenshots whenever hasBody is false.
 *
 * `known` lets a caller that already read the frontmost app / focused title
 * (screenCapture's hotkey path) skip reading them again.
 *
 * @returns {Promise<{ appName: string, text: string|null, hasBody: boolean }|null>}
 */
async function captureFrontmostContextMac(charLimit = SCREEN_TEXT_MAX, known = {}) {
  if (process.platform !== 'darwin') return null;
  const appName = known.appName || await _getFrontmostAppMac();
  if (!appName) return null;
  if (require('./ownApp').anyRe().test(appName) || /osascript/i.test(appName)) return null; // never read ourselves

  const isBrowser = appName === 'Safari' || CHROME_FAMILY.has(appName);
  if (isBrowser) {
    // Read the tab the user is actually FOCUSED on (System Events front-window
    // title), NOT the browser's `front window` — an always-on-top surface like a
    // Google Meet mini-window tops the browser's own z-order and would otherwise
    // hijack every read (the "Meet always wins" bug). Passing the focused title
    // routes _extractBrowserTextMac through the non-mutating by-title reader. When
    // there's no usable focused title (blank / a bare browser name), fall back to
    // today's active-tab behavior. If the by-title read finds nothing, the caller
    // falls back to the focused-window SCREENSHOT — never to the wrong tab's text.
    const focusedTitle = known.focusedTitle !== undefined ? known.focusedTitle : await _getFocusedWindowTitleMac();
    const { text, hasBody } = await _extractBrowserTextMac(appName, charLimit, usableFocusedTitle(focusedTitle), { focused: true });
    return { appName, text: text || null, hasBody: !!(text && hasBody) };
  }
  const text = await _extractAXTextMac(appName, charLimit);
  if (!text || text.trim().length <= 40) return { appName, text: null, hasBody: false };
  console.log(`[QM captureFrontmostTextMac] ${appName}: ${text.trim().length} chars (AX)`);
  // WhatsApp: the chat its window shows, whole, from its own message store
  // (lib/whatsappStore.js, ADR 0034), found by the messages in view. The
  // window holds only the messages scrolled into view. When no chat matches,
  // what the window shows stays the answer: never some other chat.
  if (isWhatsAppApp(appName)) {
    const whole = await _whatsAppOpenChatMac(charLimit, text);
    if (whole) return { appName, text: whole, hasBody: true };
  }
  return { appName, text: text.trim(), hasBody: true };
}

// The chat WhatsApp's window shows, whole, or null. Silent when the store
// cannot be read: this runs on the hotkey's own capture, before the request is
// known, so it never asks for a permission (a selected WhatsApp does).
async function _whatsAppOpenChatMac(charLimit, windowText) {
  const r = await require('./whatsappStore').readChat({ charLimit, visibleText: () => windowText }).catch(() => null);
  if (r && r.text && r.chat && r.chat.how === 'open') {
    console.log(`[QM whatsappDb] in front: "${r.chat.name}" → ${r.text.length} chars`);
    return r.text;
  }
  console.log(`[QM whatsappDb] in front: ${r && r.reason ? `not read (${r.reason})` : 'no chat matched the window'} — the window's text is used`);
  return null;
}

// ── Screenshot ────────────────────────────────────────────────────────────────

/**
 * Stitch multiple NativeImages vertically using raw RGBA bitmaps.
 * Pure Electron — no external dependencies.
 */
function _stitchVertical(imgs) {
  if (imgs.length === 1) return imgs[0];

  const { nativeImage } = require('electron');
  const sizes       = imgs.map(img => img.getSize());
  const maxWidth    = Math.max(...sizes.map(s => s.width));
  const totalHeight = sizes.reduce((acc, s) => acc + s.height, 0);

  // Allocate combined RGBA buffer (zeroed = black background)
  const combined = Buffer.alloc(maxWidth * totalHeight * 4, 0);
  let yOffset = 0;

  for (let i = 0; i < imgs.length; i++) {
    const bitmap         = imgs[i].toBitmap(); // raw RGBA
    const { width, height } = sizes[i];
    for (let row = 0; row < height; row++) {
      const srcStart = row * width * 4;
      const dstStart = (yOffset + row) * maxWidth * 4;
      bitmap.copy(combined, dstStart, srcStart, srcStart + width * 4);
    }
    yOffset += height;
  }

  return nativeImage.createFromBitmap(combined, { width: maxWidth, height: totalHeight });
}

/**
 * Capture an arbitrary screen rectangle (whole-display capture) via
 * `screencapture -R`. Bounds are Electron display bounds (top-left origin).
 * @returns {Promise<{ buffer: Buffer, mimeType: string }|null>}
 */
async function captureRegion(x, y, w, h) {
  if (process.platform !== 'darwin') return null;
  const tmp = path.join(os.tmpdir(), `qm_region_${Date.now()}_${Math.random().toString(16).slice(2)}.png`);
  await new Promise((resolve) => {
    exec(`screencapture -R "${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}" -x "${tmp}"`,
      { timeout: 6000 }, () => resolve());
  });
  try {
    if (!fs.existsSync(tmp)) return null;
    const buffer = fs.readFileSync(tmp);
    try { fs.unlinkSync(tmp); } catch {}
    return { buffer, mimeType: 'image/png' };
  } catch { return null; }
}

/**
 * Capture ONLY the focused window (not the whole display). Resolves the
 * frontmost window's screen frame via System Events (Accessibility) and grabs
 * just that rectangle with screencapture -R — no native CGWindowList / FFI, so
 * it stays off the EDR-flagged surface. Returns null if the frame can't be
 * resolved (caller falls back to the display).
 * @returns {Promise<{ buffer: Buffer, mimeType: string }|null>}
 */
async function captureFocusedWindowMac(appName = null) {
  if (process.platform !== 'darwin') return null;
  // BY WINDOW, NOT BY REGION, when the app is known. A region grab
  // (screencapture -R) takes whatever is painted there — QuickMind's own
  // always-on-top pill/strip included when it overlaps the window. The window's
  // own image by id (owner-scoped: macWindowProbe.frontWindowIdOf, the same
  // lookup as captureAppFrontWindowMac) contains only that window. The region
  // read below stays as the fallback.
  if (appName) {
    try {
      const wid = await require('./macWindowProbe').frontWindowIdOf(appName);
      if (wid) {
        const img = await _captureWindowByIdMac(wid);
        if (img && !img.isEmpty()) return { buffer: img.toPNG(), mimeType: 'image/png' };
      }
    } catch {}
  }
  const script = _AS_FOCUSED_WINDOW + `set out to ""
tell application "System Events"
  try
    set fp to first application process whose frontmost is true
    set fw to my qmFW(fp)
    set {wx, wy} to position of fw
    set {ww, wh} to size of fw
    set out to (wx as string) & "," & (wy as string) & "," & (ww as string) & "," & (wh as string)
  end try
end tell
return out`;
  try {
    const p = _writeScript(script);
    const { err, out } = await _runScript(p, 4000);
    if (err || !out) return null;
    const n = out.trim().split(',').map(s => parseInt(s.trim(), 10));
    if (n.length !== 4 || n.some(v => isNaN(v)) || n[2] <= 1 || n[3] <= 1) return null;
    return captureRegion(n[0], n[1], n[2], n[3]);
  } catch { return null; }
}

/**
 * Title of the OS-FOCUSED window — the SAME source of truth the screenshot path
 * (captureFocusedWindowMac) and the chip tracker use. Read-only: never
 * activates, raises, or reorders anything. Returns the cleaned title (browser
 * suffix stripped) or null.
 *
 * This used to read `name of first window of fp`, which was only half the fix
 * it claimed to be. Swapping the browser's own AppleScript `front window` for
 * System Events' first window trades one z-order for another, and the Google
 * Meet sharing bar tops BOTH — so the read it was written to protect stayed
 * hijacked. `my qmFW(fp)` asks for the focused/main window instead, which a
 * floating panel never is.
 */
async function _getFocusedWindowTitleMac() {
  if (process.platform !== 'darwin') return null;
  const script = _AS_FOCUSED_WINDOW + `set out to ""
tell application "System Events"
  try
    set fp to first application process whose frontmost is true
    set out to name of (my qmFW(fp))
  end try
end tell
return out`;
  try {
    const p = _writeScript(script);
    const { err, out } = await _runScript(p, 3000);
    if (err || !out) return null;
    const t = cleanBrowserTitle(out.trim());
    return t && t.length > 0 ? t : null;
  } catch { return null; }
}

/**
 * Capture a single window by its CGWindowID via `screencapture -l`. Unlike
 * desktopCapturer thumbnails (empty for minimized / other-Space windows), this
 * grabs the window's backing image. Returns a NativeImage or null.
 */
async function _captureWindowByIdMac(windowId) {
  if (process.platform !== 'darwin' || !windowId) return null;
  const { nativeImage } = require('electron');
  const tmp = path.join(os.tmpdir(), `qm_win_${Date.now()}_${Math.random().toString(16).slice(2)}.png`);
  await new Promise((resolve) => {
    exec(`screencapture -l ${Number(windowId)} -o -x "${tmp}"`, { timeout: 5000 }, () => resolve());
  });
  try {
    if (!fs.existsSync(tmp)) return null;
    const buf = fs.readFileSync(tmp);
    try { fs.unlinkSync(tmp); } catch {}
    const img = nativeImage.createFromBuffer(buf);
    return (img && !img.isEmpty()) ? img : null;
  } catch { return null; }
}

/**
 * Screenshot the FRONT window of a named app WITHOUT activating, raising or
 * switching anything — for the case where QuickMind itself is frontmost (the
 * user is typing into the overlay or a clicked-into strip) and the screen
 * question is about the app behind it.
 *
 * The text-only retarget it backs up could never see a canvas app, an image, a
 * chart or a video: Figma asked about from the overlay always came back "screen
 * unavailable", while Windows screenshotted the same window fine.
 *
 * Strict on purpose — a wrong window is worse than none. The window is found
 * BY OWNER, not by title (macWindowProbe.frontWindowOf: the app's frontmost
 * on-screen, normal-layer window from CGWindowList). Matching capture sources
 * by title spanned every app, so a hidden/minimised/off-Space target let some
 * other app's same-titled window ("invoice.pdf", "Downloads") be captured under
 * its name, and Chrome's accessibility title (with tab-status text) often
 * matched nothing. Owner-scoped:
 *   · minimised, hidden (Cmd-H) or on another Space → not on screen → null,
 *   · always-on-top panels (the Meet bar) are not layer 0 → never chosen,
 *   · QuickMind's own windows have another owner → never chosen.
 * The picture is that window's own backing image (screencapture -l), so
 * QuickMind's window sitting on top of it is not in it.
 *
 * @returns {Promise<{ imageBuffer: Buffer, mimeType: string }|null>}
 */
async function captureAppFrontWindowMac(appName) {
  if (process.platform !== 'darwin' || !appName) return null;
  try {
    const probe = await require('./macWindowProbe').frontWindowOf(appName);
    const wid = probe && probe.id;
    if (!wid) {
      // Say what the window server listed: a miss used to be unreadable
      // (2026-10-25: the list itself could not be read on macOS 26, and
      // WhatsApp's owner name carries an invisible mark — neither showed here).
      const how = probe ? (probe.how || 'unknown') : 'no answer';
      const seen = probe && probe.seen.length ? probe.seen.join(', ') : 'none';
      console.log(`[QM captureAppFrontWindowMac] ${appName}: no on-screen window (minimised, hidden or on another Space) — no picture · list read via ${how}; normal windows on screen: ${seen}`);
      return null;
    }
    const thumb = await _captureWindowByIdMac(wid);
    if (!thumb || thumb.isEmpty()) return null;
    const { width } = thumb.getSize();
    const final = width > 1280 ? thumb.resize({ width: 1280, quality: 'best' }) : thumb;
    console.log(`[QM captureAppFrontWindowMac] ${appName}: captured window ${wid}`);
    return { imageBuffer: final.toJPEG(82), mimeType: 'image/jpeg' };
  } catch (e) {
    console.log(`[QM captureAppFrontWindowMac] ${appName}: ${e && e.message}`);
    return null;
  }
}

/**
 * Title of a NAMED app's focused/main window (qmFW), raw, or null — for an app
 * that need not be frontmost (QuickMind usually is, when this is asked).
 * Read-only; one System Events call with a 1.5 s cap.
 */
async function getAppWindowTitleMac(appName) {
  if (process.platform !== 'darwin' || !appName) return null;
  const script = _AS_FOCUSED_WINDOW + `set out to ""
tell application "System Events"
  try
    set fp to first application process whose name is "${_esc(appName)}"
    set out to (name of (my qmFW(fp))) as text
  end try
end tell
return out`;
  try {
    const p = _writeScript(script);
    const { err, out } = await _runScript(p, 1500);
    if (err || !out) return null;
    const t = out.trim();
    return t && t !== 'missing value' ? t : null;
  } catch { return null; }
}

/**
 * ALL window titles of an app (e.g. Mail → ["All Inboxes", …]). desktopCapturer
 * lists windows by TITLE, not app name, so matching a native app's window needs
 * its real window title(s). Needs Accessibility (System Events).
 */
async function _getAppWindowTitlesMac(appName) {
  if (process.platform !== 'darwin' || !appName) return [];
  const script = `set out to ""
tell application "System Events"
  try
    repeat with w in windows of (first process whose name is "${_esc(appName)}")
      try
        set out to out & (name of w) & linefeed
      end try
    end repeat
  end try
end tell
return out`;
  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 4000);
  if (err || !out) { console.log(`[QM windowTitles] ${appName}: (none / err=${err ? err.message.slice(0, 60) : 'empty'})`); return []; }
  const titles = out.split('\n').map(s => s.trim()).filter(Boolean);
  console.log(`[QM windowTitles] ${appName}: ${JSON.stringify(titles)}`);
  return titles;
}

/**
 * Capture one or more macOS windows by app name + tab title using desktopCapturer.
 * Activates each tab before capturing, then matches by window title.
 * Stitches multiple results vertically.
 *
 * Same return shape as captureAppWindowsByHwnds: { imageBuffer, mimeType } | null
 *
 * Requires Screen Recording permission.
 */
async function captureWindowsMac(specs) {
  if (process.platform !== 'darwin' || !specs || specs.length === 0) return null;

  const { desktopCapturer } = require('electron');
  const images = [];
  const _restoreMap = new Map(); // appName → original active tab title

  for (const spec of specs) {
    try {
      const getSources = () => desktopCapturer.getSources({
        types: ['window'],
        thumbnailSize: { width: 1280, height: 800 },
        fetchWindowIcons: false,
      });

      let src = null;
      let sources = null;

      if (spec.tabTitle) {
        const isBrowser = spec.appName === 'Safari' || CHROME_FAMILY.has(spec.appName);
        if (isBrowser) {
          if (!_restoreMap.has(spec.appName)) {
            const orig = await _getActiveTabTitleMac(spec.appName);
            if (orig && orig !== spec.tabTitle) _restoreMap.set(spec.appName, orig);
          }
          // Switch the tab in the background, then RETRY until the window title
          // actually reflects it. Safari often doesn't repaint a background tab
          // within a single fixed wait — the switch "takes" on a later attempt
          // (confirmed in the wild: same flow skips, then succeeds, then skips).
          const WAITS = [600, 900, 1300];
          let notCapturable = false;
          for (let i = 0; i < WAITS.length && !src; i++) {
            await _switchTabMacNoActivate(spec.appName, spec.tabTitle);
            await new Promise(r => setTimeout(r, WAITS[i]));
            sources = await getSources();
            src = sources.find(s => s.name && _titleMatch(s.name, spec.tabTitle));
            if (src) break;
            // Early-bail: is the browser window even capturable? If NONE of the
            // app's real window titles appear in the source list, the window is
            // minimized or on another Space/Desktop — desktopCapturer can't see
            // it, so switching tabs will never help. Stop retrying.
            if (i === 0) {
              const titles = await _getAppWindowTitlesMac(spec.appName);
              const present = titles.some(wt => wt && sources.some(s => s.name && _titleMatch(s.name, wt)));
              if (!present) { notCapturable = true; break; }
            }
            console.log(`[QM captureWindowsMac] "${spec.tabTitle}" not front yet — retry ${i + 1}/${WAITS.length}`);
          }
          if (!src) {
            if (notCapturable) {
              console.log(`[QM captureWindowsMac] "${spec.appName}" window not capturable (minimized or on another Space) — can't screenshot tab "${spec.tabTitle}"; skipping retries`);
            } else {
              console.log(`[QM captureWindowsMac] tab "${spec.tabTitle}" never came to front after ${WAITS.length} tries — skipping (no wrong-tab capture)`);
            }
            continue;
          }
          console.log(`[QM captureWindowsMac] matched: "${src.name}" (id=${src.id})`);
        } else {
          // Non-browser spec that carries a tabTitle — match by title, once.
          sources = await getSources();
          src = sources.find(s => s.name && _titleMatch(s.name, spec.tabTitle));
          if (!src) { console.log(`[QM captureWindowsMac] NO MATCH for tab "${spec.tabTitle}"`); continue; }
        }
      } else {
        // App spec (no tab) — match by display name / app name / real window title.
        sources = await getSources();
        console.log(`[QM captureWindowsMac] appName="${spec.appName}" tabTitle=""`);
        sources.forEach(s => console.log(`  src id="${s.id}" name="${s.name}"`));
        if (spec.displayName) {
          const lowerDN = spec.displayName.toLowerCase();
          src = sources.find(s => s.name && s.name.toLowerCase().includes(lowerDN));
        }
        if (!src && spec.appName) {
          const lowerApp = spec.appName.toLowerCase();
          src = sources.find(s => s.name && s.name.toLowerCase().includes(lowerApp));
        }
        // Final fallback: match against the app's REAL window titles (Mail's window
        // is "All Inboxes", not "Mail" — app-name matching misses it entirely).
        if (!src && spec.appName) {
          const titles = await _getAppWindowTitlesMac(spec.appName);
          for (const wt of titles) {
            if (!wt) continue;
            src = sources.find(s => s.name && _titleMatch(s.name, wt));
            if (src) { console.log(`[QM captureWindowsMac] matched via window title "${wt}" → "${src.name}"`); break; }
          }
        }
        if (!src) {
          console.log(`[QM captureWindowsMac] NO MATCH for "${spec.appName}" tab=""`);
          continue;
        }
      }

      // desktopCapturer returns an EMPTY thumbnail for windows that are minimized
      // or on another Space (Mail here). Fall back to `screencapture -l <id>`,
      // which grabs the window's backing image regardless of Space/occlusion.
      let thumb = src.thumbnail;
      if (!thumb || thumb.isEmpty()) {
        const wid = String(src.id || '').split(':')[1];
        const shot = wid ? await _captureWindowByIdMac(wid) : null;
        if (shot) { thumb = shot; console.log(`[QM captureWindowsMac] empty thumbnail → captured "${src.name}" via screencapture -l ${wid}`); }
      }
      if (!thumb || thumb.isEmpty()) {
        console.log(`[QM captureWindowsMac] matched "${src.name}" but thumbnail empty (off-Space/minimized, screencapture failed too)`);
        continue;
      }
      console.log(`[QM captureWindowsMac] matched: "${src.name}" (id=${src.id})`);
      images.push(thumb);

    } catch (e) {
      console.error('[QM captureWindowsMac] spec error:', e?.message);
    }
  }

  // Restore each browser to its original tab in the background (no focus steal)
  for (const [app, origTitle] of _restoreMap) {
    _switchTabMacNoActivate(app, origTitle).catch(() => {});
  }

  if (images.length === 0) return null;

  // Keep this on par with the no-selection hotkey path (captureScreenContext-
  // FromActiveWindow → 1280px / JPEG 85). The earlier 900px / Q70 made small UI
  // text (chat bubbles, message panes) unreadable, so the model would report that
  // on-screen content "isn't displayed" even though the window was captured.
  const stitched   = _stitchVertical(images);
  const { width }  = stitched.getSize();
  const final      = width > 1280 ? stitched.resize({ width: 1280, quality: 'best' }) : stitched;
  const finalBuf   = final.toJPEG(82);

  return { imageBuffer: finalBuf, mimeType: 'image/jpeg' };
}

// ── Favicon URL helper ────────────────────────────────────────────────────────

/**
 * Return the URL of the active/current tab in a macOS browser via AppleScript.
 * Used by focusTracker to fetch favicons for chip icons.
 */
async function getBrowserTabUrlMac(appName) {
  if (process.platform !== 'darwin') return null;

  let script;
  if (appName === 'Safari') {
    script = `try\n  tell application "Safari" to return URL of current tab of front window\non error\n  return ""\nend try`;
  } else if (CHROME_FAMILY.has(appName)) {
    script = `try\n  tell application "${_esc(appName)}" to return URL of active tab of front window\non error\n  return ""\nend try`;
  } else {
    return null;
  }

  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 3000);
  if (err || !out) return null;
  return out.startsWith('http') ? out : null;
}

// ── Browser tab enumeration (for the + picker tab sub-list) ──────────────────

// Field separator in the script's output: ASCII unit separator, which no
// title or URL contains (the old "|" did — titles like "Inbox | Gmail").
const TAB_SEP = '\u001f';

// AppleScript handler: a tab's id as plain digits, or "". Prepend to a script
// and call `my qmTabId(v)`. A Chrome-family tab's id is Chrome's session id
// (the one its session file records, lib/browserSession.js), up to 2^31, and
// AppleScript's integers stop at 2^29: a larger id arrives as a real, and a
// real as text reads "6.10615257E+8", with the user's own decimal mark. Two
// halves of plain digits keep every digit in any locale. A handler, not inline,
// so a browser's own terms (Safari's `text`) cannot capture `text … of`.
const _AS_TAB_ID = `on qmTabId(v)
	try
		return (((v div 100000) as integer) as text) & (text -5 thru -1 of ("00000" & (((v mod 100000) as integer) as text)))
	on error
		return ""
	end try
end qmTabId
`;

// Each window is read in a few Apple events — every tab's name, every tab's
// URL and, in the Chrome family, every tab's id — not per tab. Per-tab reads
// were the slow part: a browser with a hundred tabs could outrun the timeout,
// and a timed-out list is an empty one.
function _tabsScript(appName) {
  const isSafari = appName === 'Safari';
  const titleProp = (isSafari || appName === 'Firefox') ? 'name' : 'title';
  const readIds = CHROME_FAMILY.has(appName) ? `
        try
          set tIds to id of every tab of w
        end try` : '';
  return `${_AS_TAB_ID}
set sep to character id 31
set output to ""
try
  tell application "${_esc(appName)}"
    set wi to 0
    repeat with w in windows
      try
        set tNames to ${titleProp} of every tab of w
        set tUrls to {}
        try
          set tUrls to URL of every tab of w
        end try
        set tIds to {}${readIds}
        if (count of tNames) > 0 then
          set wi to wi + 1
          repeat with i from 1 to count of tNames
            set n to item i of tNames
            if n is missing value then set n to ""
            set u to ""
            if (count of tUrls) >= i then
              set u to item i of tUrls
              if u is missing value then set u to ""
            end if
            set k to ""
            if (count of tIds) >= i then set k to my qmTabId(item i of tIds)
            set output to output & wi & sep & i & sep & u & sep & n & sep & k & linefeed
          end repeat
        end if
      end try
    end repeat
  end tell
on error errMsg number errNum
  return "QMERR" & sep & errNum & sep & errMsg
end try
return output`;
}

// A tab id from the script: plain digits that fit Chrome's (an int32), else null.
function _tabIdOf(raw) {
  const s = String(raw || '').trim();
  if (!/^\d{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n > 0 && n <= 0x7fffffff ? n : null;
}

/**
 * The script's output → { tabs, error }. Each line is window, tab, URL, title
 * and (Chrome family) the tab's id; a line without the id field reads as
 * before. `error` is 'denied' when macOS refused the Apple event (Automation
 * not allowed, -1743), otherwise the raw error number; a browser that simply
 * has no tabs is { tabs: [], error: null }. Pure, tested directly.
 */
function parseBrowserTabsOutput(out) {
  const text = String(out || '');
  if (text.startsWith('QMERR' + TAB_SEP)) {
    const num = parseInt(text.split(TAB_SEP)[1], 10);
    return { tabs: [], error: num === -1743 || num === -10004 ? 'denied' : String(num || 'error') };
  }
  const tabs = [];
  for (const line of text.split('\n')) {
    const parts = line.replace(/\r$/, '').split(TAB_SEP);
    if (parts.length < 4) continue;
    const withId = parts.length >= 5;
    const title = parts.slice(3, withId ? -1 : undefined).join(' ').trim();
    if (!title) continue;
    tabs.push({
      title,
      url: parts[2].trim() || null,
      windowIndex: parseInt(parts[0], 10) || 1,
      tabIndex: parseInt(parts[1], 10) || 1,
      tabId: withId ? _tabIdOf(parts[parts.length - 1]) : null,
    });
  }
  return { tabs, error: null };
}

const TAB_BROWSERS = new Set([...CHROME_FAMILY, 'Safari', 'Firefox']);
const _tabsInFlight = new Map();   // appName → the running lookup
const _tabsAccess = new Map();     // appName → 'ok' | 'denied' | 'waiting' | 'error'

/**
 * Whether QuickMind may list this browser's tabs, as far as we know:
 *   'ok'       — the last lookup answered
 *   'denied'   — macOS refused (the user clicked Don't Allow, or turned it off
 *                in Privacy & Security → Automation); only Settings fixes it
 *   'waiting'  — macOS's "QuickMind wants to control …" prompt has not been
 *                answered yet
 *   'error'    — anything else
 * Uses the no-prompt permission check where it can, so asking never prompts.
 */
function browserTabsAccess(appName) {
  try {
    const auto = require('./automationPermission');
    const key = auto.APP_NAME_KEYS && auto.APP_NAME_KEYS[appName];
    const st = key ? auto.check(auto.TARGETS[key].bundleId) : 'unknown';
    if (st === 'denied') return 'denied';
    if (st === 'not-determined') return 'waiting';
    if (st === 'granted' && _tabsAccess.get(appName) === 'denied') return 'ok';
  } catch { /* fall back to what the last lookup saw */ }
  return _tabsAccess.get(appName) || 'ok';
}

/**
 * The tabs in a browser's tab bars: a tab folded into a collapsed tab group is
 * left out. Chrome lists those as open, but the user sees the group as saved,
 * like a bookmark (it sits in the bookmarks bar too), so a picker listing them
 * listed tabs nobody had open (2026-10-27). Only Chrome's session file knows
 * which they are (lib/browserSession.js); when it cannot be read, every tab is
 * listed as before.
 */
async function _withoutFoldedTabs(appName, tabs) {
  if (!tabs.length || !CHROME_FAMILY.has(appName)) return tabs;
  const session = require('./browserSession');
  let folded = null;
  try { folded = await session.foldedTabsMac(appName); } catch { /* listed as before */ }
  if (!folded || !folded.size) return tabs;
  const kept = tabs.filter((t) => !session.isFoldedTab(folded, t));
  console.log(`[tabs] ${appName}: ${tabs.length - kept.length} of ${tabs.length} tab(s) left out, folded into collapsed groups`
    + ` (session file: ${folded.size} folded; ${tabs.filter((t) => t.tabId != null).length} tab(s) came with an id)`);
  return kept;
}

/**
 * Every tab in a browser's tab bars, across all its windows (not those folded
 * into a collapsed group: _withoutFoldedTabs).
 * @returns {Promise<Array<{title, url, windowIndex, tabIndex, tabId}>>}
 *
 * FIRST LAUNCH is the case this is shaped around. The first Apple event to a
 * browser raises macOS's one-time "QuickMind wants to control Safari" prompt,
 * and the event blocks until it is answered. With a short timeout that read
 * as "Safari has no tabs". So the wait is long enough for a person to answer,
 * callers render each browser as it arrives rather than waiting for the
 * slowest, and concurrent callers (the launch warm-up and the picker) share
 * ONE lookup per browser instead of stacking a second prompt behind the first.
 * A refusal is known without asking (browserTabsAccess) and returns at once.
 */
function getBrowserTabsMac(appName) {
  if (process.platform !== 'darwin' || !TAB_BROWSERS.has(appName)) return Promise.resolve([]);
  if (browserTabsAccess(appName) === 'denied') {
    _tabsAccess.set(appName, 'denied');
    return Promise.resolve([]);
  }
  const running = _tabsInFlight.get(appName);
  if (running) return running;

  const job = (async () => {
    const { err, out } = await _runScript(_writeScript(_tabsScript(appName)), 30000);
    if (err && !out) {
      _tabsAccess.set(appName, err.killed ? 'waiting' : 'error');
      return [];
    }
    const { tabs, error } = parseBrowserTabsOutput(out);
    _tabsAccess.set(appName, error === 'denied' ? 'denied' : error ? 'error' : 'ok');
    if (error) console.log(`[tabs] ${appName}: lookup failed (${error})`);
    return _withoutFoldedTabs(appName, tabs);
  })().finally(() => _tabsInFlight.delete(appName));
  _tabsInFlight.set(appName, job);
  return job;
}

// ── App icon extraction ───────────────────────────────────────────────────────

/**
 * Get an app's icon as a base64 PNG data URL on macOS.
 *
 * Uses NSWorkspace.iconForFile_ via ASObjC — the same API macOS uses for Finder icons.
 * Works dynamically for any app regardless of bundle structure (Electron, native, etc.)
 *
 * Returns null if all methods fail.
 */
async function getAppIconMac(appBundlePath) {
  if (process.platform !== 'darwin' || !appBundlePath) return null;

  // ── Primary: NSRunningApplication.icon ───────────────────────────────────
  // Get the icon directly from the running app object — same source as the Dock.
  // No file-system access needed; works for any app regardless of bundle structure.
  // (Equivalent of the Windows HWND → GetClassLongPtr icon approach.)
  const escaped = _esc(appBundlePath);
  const script = `use framework "AppKit"
use framework "Foundation"
try
  set ws to current application's NSWorkspace's sharedWorkspace()
  set runningApps to ws's runningApplications()
  repeat with a in runningApps
    try
      set bPath to (a's bundleURL()'s path()) as text
      if bPath is "${escaped}" or bPath starts with "${escaped}" then
        set ico to a's icon()
        if ico is not missing value then
          ico's setSize_(current application's NSMakeSize(32, 32))
          set tiff to ico's TIFFRepresentation()
          set rep to current application's NSBitmapImageRep's imageRepWithData_(tiff)
          set pngData to rep's representationUsingType_properties_(4, missing value)
          return (pngData's base64EncodedStringWithOptions_(0)) as text
        end if
      end if
    end try
  end repeat
  -- Fallback: iconForFile_ if app not found in running list
  set ico to ws's iconForFile_("${escaped}")
  ico's setSize_(current application's NSMakeSize(32, 32))
  set tiff to ico's TIFFRepresentation()
  set rep to current application's NSBitmapImageRep's imageRepWithData_(tiff)
  set pngData to rep's representationUsingType_properties_(4, missing value)
  return (pngData's base64EncodedStringWithOptions_(0)) as text
on error
  return ""
end try`;

  const scriptPath = _writeScript(script);
  const { err, out } = await _runScript(scriptPath, 5000);
  if (!err && out && out.length > 32) return `data:image/png;base64,${out}`;

  // No last resort here any more. This used to fall back to Electron's
  // file-icon call, which is where the white squares came from: on macOS that
  // call answers for the file's TYPE, so for any .app it is the generic
  // application icon, returned as a success. It is no longer a source anywhere
  // on macOS (see the note above resolveMacAppIcon's ledger) — one source per
  // function, and a failure that says so.
  return null;
}

// ── Open apps enumeration (for the + picker in the context bar) ───────────────

/**
 * Return a list of visible (non-background) applications currently running,
 * with their display name, POSIX path, and window title.
 *
 * @returns {Promise<Array<{appName, exePath, name, title}>>}
 */
// System processes and QuickMind itself are never something to pick.
const MAC_NOT_OPEN_APPS = new Set([
  'Finder', 'Dock', 'SystemUIServer', 'WindowServer', 'loginwindow',
  'Spotlight', 'NotificationCenter', 'ControlCenter', 'AirPlayUIAgent',
  'Accessibility Inspector', 'QuickMind', 'Electron', 'osascript',
]);
function _keepOpenApp(appName) {
  if (!appName || MAC_NOT_OPEN_APPS.has(appName)) return false;
  // A company's app goes by the company's name (ADR 0037): lib/ownApp.js knows both.
  return !require('./ownApp').anyRe().test(appName) && !require('./ownApp').exactRe().test(appName);
}

let _openAppsVia = '';
async function getOpenAppsMac() {
  if (process.platform !== 'darwin') return [];

  // FIRST, WITHOUT ASKING ANY APP (lib/macOpenApps.js): NSWorkspace and the
  // on-screen window list. The script below asks every app for its focused
  // window, and one that does not answer (a Catalyst app on macOS 26) held the
  // whole list until its 6 s cap, then gave none — the context picker showed a
  // display and nothing else after a launch.
  const fast = await require('./macOpenApps').listOpenAppsMac().catch(() => null);
  if (fast && fast.apps.length) {
    const via = `workspace (list ${fast.how})`;
    if (via !== _openAppsVia || fast.ms > 1500) console.log(`[openapps] ${fast.apps.length} of ${fast.running} running apps via ${via} in ${fast.ms} ms`);
    _openAppsVia = via;
    return fast.apps
      .filter((a) => _keepOpenApp(a.name))
      .map((a) => ({ appName: a.name, exePath: a.path || a.name, name: a.name, title: a.title }));
  }
  if (_openAppsVia !== 'System Events') console.log('[openapps] workspace list unavailable — asking System Events');
  _openAppsVia = 'System Events';

  // Get all foreground processes with name, path, and focused-window title
  const script = _AS_FOCUSED_WINDOW + `
set results to {}
try
  tell application "System Events"
    set procs to every application process whose background only is false
    repeat with p in procs
      try
        set appName to name of p
        try
          set appPath to POSIX path of file of p
        on error
          set appPath to appName
        end try
        try
          -- Focused, not front: the picker row for Chrome should name the tab
          -- the user is on, not the screen-share bar floating above it.
          set winTitle to name of (my qmFW(p))
        on error
          set winTitle to ""
        end try
        set end of results to appName & tab & appPath & tab & winTitle
      end try
    end repeat
  end tell
end try
set output to ""
repeat with r in results
  set output to output & r & linefeed
end repeat
return output`;

  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 6000);
  if (err || !out) return [];

  const apps = [];
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts    = trimmed.split('\t');
    const appName  = parts[0]?.trim() || '';
    const appPath  = parts[1]?.trim() || appName;
    const winTitle = parts[2]?.trim() || '';
    if (!_keepOpenApp(appName)) continue;
    apps.push({ appName, exePath: appPath, name: appName, title: winTitle });
  }
  return apps;
}

// ── Fast bundle icon loader ───────────────────────────────────────────────────
//
// Reads the app icon directly from the .app bundle's .icns file using
// nativeImage.createFromPath() — no subprocess, no AppleScript, instant.
// Falls back to the AppleScript-based getAppIconMac() if the .icns path
// can't be resolved or the nativeImage comes back empty.

function _plistIconName(bundlePath) {
  try {
    const plistPath = path.join(bundlePath, 'Contents', 'Info.plist');
    const buf = fs.readFileSync(plistPath);

    // Binary plist. This used to give up here and answer 'AppIcon', which is
    // wrong for most of the Mac: Xcode writes binary plists by default, so the
    // majority of installed apps took the give-up path and we then looked for
    // an AppIcon.icns that mostly doesn't exist (Slack's is electron.icns).
    // We don't need a real bplist parser to answer one question — the value
    // sits immediately after the key in the string table, so read it there.
    if (buf[0] === 0x62 && buf[1] === 0x70) return _bplistIconName(buf);

    const content = buf.toString('utf8');
    const m = content.match(/<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/);
    return m ? m[1].trim() : 'AppIcon';
  } catch { return 'AppIcon'; }
}


async function getAppIconFromBundle(bundlePath) {
  if (!bundlePath || process.platform !== 'darwin') return null;
  try {
    const resourcesDir = path.join(bundlePath, 'Contents', 'Resources');

    // If an Assets.car catalog is present this is a modern system app (System Settings,
    // App Store, Messages, etc.). Their .icns files use the ic13/ic14 retina-only format
    // which nativeImage.createFromPath() may decode as a tiny or wrong image.
    // Return null immediately so the caller falls through to getAppIconMac() which
    // uses NSRunningApplication.icon() — the same source as the Dock, always correct.
    try {
      if (fs.existsSync(path.join(resourcesDir, 'Assets.car'))) return null;
    } catch {}

    let iconName = _plistIconName(bundlePath);
    if (!iconName.endsWith('.icns')) iconName += '.icns';

    // Try the plist-declared icon name first, then AppIcon.icns as fallback
    const candidates = [iconName];
    if (iconName !== 'AppIcon.icns') candidates.push('AppIcon.icns');

    for (const candidate of candidates) {
      const icnsPath = path.join(resourcesDir, candidate);
      try {
        if (!fs.existsSync(icnsPath)) continue;
        const { nativeImage } = require('electron');
        const img = nativeImage.createFromPath(icnsPath);
        if (img && !img.isEmpty()) {
          const size = img.getSize();
          // Sanity-check: must be at least 16×16 to be a real icon
          if (size.width >= 16 && size.height >= 16) return img.toDataURL();
        }
      } catch {}
    }

    // Any .icns file in Resources
    try {
      const files = fs.readdirSync(resourcesDir).filter(f => f.endsWith('.icns'));
      for (const f of files) {
        try {
          const { nativeImage } = require('electron');
          const img = nativeImage.createFromPath(path.join(resourcesDir, f));
          if (img && !img.isEmpty()) {
            const size = img.getSize();
            if (size.width >= 16 && size.height >= 16) return img.toDataURL();
          }
        } catch {}
      }
    } catch {}
  } catch {}
  return null;
}

// ── The one way to ask for a macOS app icon ───────────────────────────────────
//
// Everything above is a SOURCE. This is the resolver: it tries the sources in
// order of reliability, verifies whatever comes back, and returns null rather
// than a placeholder — so a failure reaches the UI as a failure and the
// renderer draws its letter tile instead of a white square.
//
// Source order, and why:
//   1. the bundle's own .icns, read with nativeImage — the app's icon by
//      definition, in-process, instant. Not every bundle has one nativeImage
//      can read: the modern system apps (Messages, Safari, System Settings…)
//      keep theirs in an Assets.car, and the reader says so with null.
//   2. AppleScript — NSRunningApplication.icon for a running app, else
//      NSWorkspace iconForFile: for the bundle PATH, which LaunchServices
//      resolves for any registered bundle, Assets.car ones included. Last, and
//      rate-limited: it spawns a process that enumerates every running
//      application, and N of those at once is how a whole batch used to time
//      out and fall through to a placeholder.
//
// NOT a source: app.getFileIcon. On macOS, Chromium's IconLoader answers for
// the file's content TYPE, not the file (chrome/browser/icon_loader_mac.mm:
// GroupForFilepath reads NSURLContentTypeKey, ReadIcon calls
// -[NSWorkspace iconForContentType:]), so for any .app it is the generic
// application icon by construction — the white square — and IconManager then
// caches that one image for every .app asked after it. It sat FIRST in this
// list believing it was per-file, and the ledger below condemns a print only
// once four bundles have shared it, so in every process the first three apps
// resolved wore the placeholder and were cached with it; Insights' lists made
// that visible (2026-10-25: Claude and Messages white, Safari a document). It
// is kept out for good; a test pins it. (Windows is a different IconLoader,
// per file; the Windows paths keep using it.)

const _iconLedger = createIconLedger();

/** At most this many osascript icon extractions in flight at once. */
const _AS_ICON_CONCURRENCY = 3;
let _asIconActive = 0;
const _asIconQueue = [];

function _withAppleScriptSlot(fn) {
  return new Promise((resolve) => {
    const run = async () => {
      _asIconActive++;
      try { resolve(await fn()); }
      catch { resolve(null); }
      finally {
        _asIconActive--;
        const next = _asIconQueue.shift();
        if (next) next();
      }
    };
    if (_asIconActive < _AS_ICON_CONCURRENCY) run();
    else _asIconQueue.push(run);
  });
}

/**
 * Is this data URL a real icon, or the system's stand-in?
 * @returns {{ ok: boolean, reason: string, print: string|null }}
 */
function _judgeIconDataUrl(dataUrl, bundlePath) {
  try {
    if (!dataUrl) return { ok: false, reason: 'empty', print: null };
    const { nativeImage } = require('electron');
    const img = nativeImage.createFromDataURL(dataUrl);
    if (!img || img.isEmpty()) return { ok: false, reason: 'empty', print: null };
    const { width, height } = img.getSize();
    if (width < 16 || height < 16) return { ok: false, reason: 'tiny', print: null };

    const verdict = judgeIconBitmap(img.toBitmap(), width, height);
    if (!verdict.ok) return verdict;

    // Shared with several unrelated bundles → whatever placeholder the system
    // is handing out today, even if we've never seen it before.
    const { generic, alsoDrop } = _iconLedger.record(bundlePath, verdict.print);
    if (generic) return { ok: false, reason: 'generic', print: verdict.print, alsoDrop };
    return verdict;
  } catch {
    // Can't judge it — say so rather than passing an unverified image through.
    return { ok: false, reason: 'unjudgeable', print: null };
  }
}

/**
 * Resolve a macOS .app bundle's icon, or null.
 *
 * NULL IS A REAL ANSWER and callers must honour it: it means "no icon could be
 * established", and the renderer turns that into a letter tile. Returning a
 * plausible-looking grey square instead is the bug this function exists to end.
 *
 * @param {string} bundlePath  path to the .app bundle
 * @returns {Promise<{ dataUrl: string, source: string }|null>}
 */
/** Bundles whose cached icon was retroactively found to be a placeholder. */
let _lastAlsoDrop = [];
function takeStaleIconPaths() {
  const out = _lastAlsoDrop;
  _lastAlsoDrop = [];
  return out;
}

async function resolveMacAppIcon(bundlePath) {
  if (process.platform !== 'darwin' || !bundlePath) return null;

  // Not app.getFileIcon: see the note above the ledger — on macOS it is the
  // icon of the file's TYPE, the generic application icon for every .app.
  const attempts = [
    ['bundle-icns', () => getAppIconFromBundle(bundlePath)],
    ['applescript', () => _withAppleScriptSlot(() => getAppIconMac(bundlePath))],
  ];

  let lastReason = 'none';
  for (const [source, get] of attempts) {
    let dataUrl = null;
    try { dataUrl = await get(); } catch { dataUrl = null; }
    if (!dataUrl) { lastReason = `${source}:none`; continue; }

    const verdict = _judgeIconDataUrl(dataUrl, bundlePath);
    if (verdict.ok) return { dataUrl, source, print: verdict.print };

    lastReason = `${source}:${verdict.reason}`;
    // A condemned image means every earlier holder is wrong too — tell the
    // caller so a cache written before we knew can be cleaned out.
    if (verdict.alsoDrop && verdict.alsoDrop.length) {
      _lastAlsoDrop = verdict.alsoDrop;
    }
  }

  console.warn(`[appicon] no real icon for ${bundlePath} (${lastReason})`);
  return null;
}

module.exports = {
  hasScreenRecordingPermission,
  getMacPermissionStatus,
  macPermissionHint,
  jsFromAeNotice,
  jsAeOffNote,
  activateTabMac,
  extractTextMac,
  captureFrontmostTextMac,
  captureFrontmostContextMac,
  usableFocusedTitle,
  cleanBrowserTitle,
  getAppWindowTitleMac,
  getFocusedWindowTitleMac: _getFocusedWindowTitleMac,
  getFrontmostAppMac: _getFrontmostAppMac,
  captureWindowsMac,
  captureAppFrontWindowMac,
  captureRegion,
  captureFocusedWindowMac,
  getBrowserTabUrlMac,
  getOpenAppsMac,
  getBrowserTabsMac, browserTabsAccess, parseBrowserTabsOutput,
  getAppIconMac,
  getAppIconFromBundle,
  resolveMacAppIcon,
  takeStaleIconPaths,
  AS_FOCUSED_WINDOW: _AS_FOCUSED_WINDOW,
  enableBrowserDomAccessMac,
  ensureChromeJSFromAE: _ensureChromeJSFromAE,
  promptEnableJsFromAE,
  enableJsFromAeViaMenu,
  offerJsAeIfOff,
  chromeJsAeStatus,
  CHROME_FAMILY,
  // Google Docs read whole (tested in gdoc-export.test.js)
  docsText: _docsText,
  isGoogleDoc: _isGoogleDoc,
  GDOC_EXPORT_JS,
  GDOC_NOT_READ_NOTE,
  GSHEET_EXPORT_JS,
  GSHEET_NOT_READ_NOTE,
};
