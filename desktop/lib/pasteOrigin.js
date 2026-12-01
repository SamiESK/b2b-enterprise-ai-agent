'use strict';

/**
 * pasteOrigin.js — the browser TAB a command came from, and putting it back in
 * front before the answer is pasted there.
 *
 * 2026-10-29: in Gmail, the user asked for a reply by voice, moved to a Claude
 * tab while it was being written, and the reply was pasted into Claude. A
 * command's answer goes back to where it was asked (state.cmdOriginTarget,
 * taken at the hotkey), so the user can fire one and walk away; but that origin
 * named the APP on macOS and the WINDOW on Windows, never the tab. Bringing the
 * browser back showed whichever tab was current, and the paste went into it.
 *
 * Now the origin carries its tab too:
 *   macOS    read by AppleScript at the hotkey: its window, the tab's id (the
 *            Chrome family; Safari has none, so its address, title and position
 *            stand in). The paste selects that tab again, brings its window to
 *            the front and pastes, in one script.
 *   Windows  its title (a browser window's title is its active tab's). The
 *            paste switches the window back to that tab when it shows another.
 * A tab that is gone, or cannot be put back, gets NO paste: the answer stays on
 * the clipboard and a notice says why. A paste never lands in a tab the user
 * moved to.
 */

const { execFile } = require('child_process');

// Why the answer was not pasted, for notifyPasteFailed (which adds that it is
// on the clipboard).
const MOVED_REASON = 'You’d moved to another tab, so QuickMind didn’t paste it there.';
const GONE_REASON = 'That tab was closed or went to another page, so QuickMind didn’t paste it anywhere else.';

function _chromeFamily() {
  try { return require('./macCapture').CHROME_FAMILY; } catch { return new Set(); }
}

/** A macOS browser: its window shows one of several tabs. */
function isTabBrowser(app) {
  return app === 'Safari' || _chromeFamily().has(app);
}

// The browsers whose AppleScript reads a tab's id or position and selects a tab
// by it (Chrome's dictionary, and Safari's). Arc and Opera script tabs their
// own ways: there the paste only refuses a tab the user moved to (macPastePlan).
const RESTORABLE = new Set(['Safari', 'Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Vivaldi']);

/**
 * Two tab titles name the same tab: case, spacing, invisible characters and
 * unread counts aside, since a mail tab's title counts new mail while the user
 * writes ("Inbox (3)" is still "Inbox (4)").
 */
function sameTab(a, b) {
  const n = (s) => String(s || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\(\d+\+?\)/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  return !!n(a) && n(a) === n(b);
}

/** scheme://host/ of an address, or '' (a page on the same site is still the tab's). */
function siteOf(url) {
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)/i.exec(String(url || ''));
  return m ? `${m[1]}/` : '';
}

const _esc = (s) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

// A tab's or window's id as plain digits (Chrome's pass AppleScript's 2^29
// integers: macCapture's qmTabId), else as text (Arc's are strings), else "".
const AS_IDS = `on qmTabId(v)
	try
		return (((v div 100000) as integer) as text) & (text -5 thru -1 of ("00000" & (((v mod 100000) as integer) as text)))
	on error
		return ""
	end try
end qmTabId
on qmAnyId(v)
	set k to my qmTabId(v)
	if k is "" then
		try
			set k to v as text
		end try
	end if
	return k
end qmAnyId
`;

/**
 * AppleScript: the front window's id and the tab it shows (id, position,
 * address, title). Values are coerced after the `tell` ends: Safari's own
 * terms (its `text`) can capture `text` inside it, and `as` binds looser
 * than `&`.
 */
function macTabSnapshotScript(app) {
  const safari = app === 'Safari';
  return `${AS_IDS}set sep to character id 31
try
	tell application "${_esc(app)}"
		set w to front window
		set t to ${safari ? 'current tab of w' : 'active tab of w'}
		set wid to id of w
		set tid to ${safari ? '""' : 'id of t'}
		set ti to ${safari ? 'index of t' : 'active tab index of w'}
		set u to URL of t
		set n to ${safari ? 'name' : 'title'} of t
	end tell
	if u is missing value then set u to ""
	if n is missing value then set n to ""
	set tidText to ""
	if tid is not "" then set tidText to my qmAnyId(tid)
	return (my qmAnyId(wid)) & sep & tidText & sep & (ti as text) & sep & u & sep & n
on error errMsg number errNum
	return "QMERR" & sep & errNum & sep & errMsg
end try`;
}

/** The snapshot script's output → { windowId, tabId, index, url, title } | { error }. */
function parseMacTabSnapshot(out) {
  const parts = String(out || '').replace(/\r?\n$/, '').split('\u001f');
  if (parts[0] === 'QMERR') {
    const num = parseInt(parts[1], 10);
    return { error: num === -1743 || num === -10004 ? 'denied' : String(num || 'error') };
  }
  if (parts.length < 5 || !parts[0]) return { error: 'unreadable' };
  const index = parseInt(parts[2], 10);
  return { windowId: parts[0], tabId: parts[1] || '', index: Number.isFinite(index) ? index : 0, url: parts[3], title: parts.slice(4).join('\u001f') };
}

/**
 * AppleScript: select the origin tab again, bring its window to the front and
 * paste (Cmd+V). Answers PASTED, GONE (no such tab any more), MOVED (the tab is
 * on another site now), or QMERR…. Nothing is pasted unless it answers PASTED.
 *   Chrome family  the tab by its id, in whichever window it is now.
 *   Safari         in the origin window: the same address (and title, when two
 *                  match), else the same position if it is still on that site.
 */
function macRestoreAndPasteScript(app, tab) {
  const safari = app === 'Safari';
  const site = siteOf(tab.url);
  const at = tab.index > 0 ? Math.floor(tab.index) : 0;
  // Its old position, when no tab has its address now (a mail draft's address
  // changes as it saves): only if that tab is still on the same site.
  const byPosition = at ? `
			if hitT = 0 and ${at} <= (count of tUrls) then
				set u to item ${at} of tUrls
				if u is missing value then set u to ""
				if "${_esc(site)}" is not "" and u starts with "${_esc(site)}" then set hitT to ${at}
			end if` : '';
  const find = (!safari && tab.tabId) ? `
		repeat with wi from 1 to (count of windows)
			set tIds to id of every tab of window wi
			repeat with ti from 1 to (count of tIds)
				if my qmAnyId(item ti of tIds) is "${_esc(tab.tabId)}" then
					set hitW to wi
					set hitT to ti
					exit repeat
				end if
			end repeat
			if hitW > 0 then exit repeat
		end repeat` : `
		repeat with wi from 1 to (count of windows)
			if my qmAnyId(id of window wi) is "${_esc(tab.windowId)}" then
				set hitW to wi
				exit repeat
			end if
		end repeat
		if hitW > 0 then
			set tUrls to URL of every tab of window hitW
			set tNames to ${safari ? 'name' : 'title'} of every tab of window hitW
			repeat with ti from 1 to (count of tUrls)
				set u to item ti of tUrls
				if u is missing value then set u to ""
				if u is "${_esc(tab.url)}" then
					set hitT to ti
					if (item ti of tNames) is "${_esc(tab.title)}" then exit repeat
				end if
			end repeat${byPosition}
		end if`;
  const select = safari ? 'set current tab of w to tab hitT of w' : 'set active tab index of w to hitT';
  return `${AS_IDS}set sep to character id 31
try
	tell application "${_esc(app)}"
		set hitW to 0
		set hitT to 0${find}
		if hitW = 0 or hitT = 0 then return "GONE"
		set w to window hitW
		set u to URL of tab hitT of w
		if u is missing value then set u to ""
		if "${_esc(site)}" is not "" and u does not start with "${_esc(site)}" then return "MOVED"
		${select}
		set index of w to 1
		activate
	end tell
	delay 0.15
	tell application "System Events" to keystroke "v" using command down
	return "PASTED"
on error errMsg number errNum
	return "QMERR" & sep & errNum & sep & errMsg
end try`;
}

/** The restore script's answer → 'pasted' | 'gone' | 'moved' | 'error'. */
function restoreResult(out) {
  const s = String(out || '').trim();
  if (s === 'PASTED') return 'pasted';
  if (s === 'GONE') return 'gone';
  if (s === 'MOVED') return 'moved';
  return 'error';
}

/** macOS: read the tab the browser in front is showing (resolves; never throws). */
function readMacTab(app, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile('osascript', ['-e', macTabSnapshotScript(app)], { timeout: timeoutMs }, (err, out) => {
        resolve(err ? { error: err.killed ? 'timeout' : 'error' } : parseMacTabSnapshot(out));
      });
    } catch { resolve({ error: 'error' }); }
  });
}

/**
 * Adds the tab to a command's origin, when the app in front is a browser.
 * Called wherever an origin is taken (lib/shortcuts.js at the Command hotkey,
 * ipc/pill.js at every recording start). macOS reads the tab in the
 * background; the paste waits for that read a moment at most (macPastePlan).
 */
function recordOriginTab(origin, { state, platform = process.platform } = {}) {
  if (!origin || !state) return;
  const apps = Array.isArray(state.recentApps) ? state.recentApps : [];
  if (platform === 'win32') {
    // A browser window is one the focus tracker made a tab chip for.
    if (!origin.hwnd || !apps.some((a) => a && String(a.hwnd) === String(origin.hwnd) && a.tabTitle != null)) return;
    let live = null;
    try { live = require('./winCapture').getActiveTabTitle(origin.hwnd); } catch {}
    const chip = apps.find((a) => a && String(a.hwnd) === String(origin.hwnd) && a.tabTitle != null);
    origin.tabTitle = live || (chip && chip.tabTitle) || null;
    return;
  }
  if (platform !== 'darwin') return;
  const app = state.lastFocusedApp && state.lastFocusedApp.app;
  if (!isTabBrowser(app)) return;
  origin.browser = app;
  const chip = apps.find((a) => a && a.appName === app && a.tabTitle != null);
  if (chip) origin.tabTitle = chip.tabTitle;
  if (!RESTORABLE.has(app)) return;
  origin.tabRead = readMacTab(app).then((tab) => {
    if (tab && !tab.error) origin.tab = tab;
    else origin.tabError = (tab && tab.error) || 'error';
    return origin.tab || null;
  });
}

/**
 * How a macOS paste goes, for an origin and the app the paste brings back:
 *   { kind: 'tab', script, label }  select the origin tab, then paste (one script)
 *   { kind: 'hold', reason, label } paste nothing: the tab it came from is not
 *                                   the one showing, and it cannot be put back
 *   { kind: 'app' }                 not a browser tab: bring the app back and paste
 * Waits for the origin's tab read up to `waitMs` (it started at the hotkey).
 */
async function macPastePlan(origin, { pasteApp = '', recentApps = [], waitMs = 400 } = {}) {
  if (!origin || !origin.browser || (pasteApp && pasteApp !== origin.browser)) return { kind: 'app' };
  let tab = origin.tab || null;
  if (!tab && origin.tabRead) {
    tab = await Promise.race([origin.tabRead, new Promise((r) => setTimeout(() => r(null), waitMs))]);
  }
  const label = (tab && tab.title) || origin.tabTitle || origin.browser;
  if (tab) return { kind: 'tab', script: macRestoreAndPasteScript(origin.browser, tab), label };
  // No tab of its own (AppleScript refused or too slow): the focus tracker's
  // view of that browser's tab decides whether the paste would land elsewhere.
  const chip = (recentApps || []).find((a) => a && a.appName === origin.browser && a.tabTitle != null);
  if (origin.tabTitle && chip && !sameTab(origin.tabTitle, chip.tabTitle)) return { kind: 'hold', reason: MOVED_REASON, label };
  return { kind: 'app' };
}

module.exports = {
  MOVED_REASON, GONE_REASON,
  isTabBrowser, sameTab, siteOf,
  macTabSnapshotScript, parseMacTabSnapshot, macRestoreAndPasteScript, restoreResult,
  readMacTab, recordOriginTab, macPastePlan,
};
