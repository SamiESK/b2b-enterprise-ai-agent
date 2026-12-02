'use strict';


const { execFile } = require('child_process');

const MOVED_REASON = 'You’d moved to another tab, so QuickMind didn’t paste it there.';
const GONE_REASON = 'That tab was closed or went to another page, so QuickMind didn’t paste it anywhere else.';

function _chromeFamily() {
  try { return require('./macCapture').CHROME_FAMILY; } catch { return new Set(); }
}

function isTabBrowser(app) {
  return app === 'Safari' || _chromeFamily().has(app);
}

const RESTORABLE = new Set(['Safari', 'Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Vivaldi']);

function sameTab(a, b) {
  const n = (s) => String(s || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\(\d+\+?\)/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  return !!n(a) && n(a) === n(b);
}

function siteOf(url) {
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)/i.exec(String(url || ''));
  return m ? `${m[1]}/` : '';
}

const _esc = (s) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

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

function macRestoreAndPasteScript(app, tab) {
  const safari = app === 'Safari';
  const site = siteOf(tab.url);
  const at = tab.index > 0 ? Math.floor(tab.index) : 0;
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

function restoreResult(out) {
  const s = String(out || '').trim();
  if (s === 'PASTED') return 'pasted';
  if (s === 'GONE') return 'gone';
  if (s === 'MOVED') return 'moved';
  return 'error';
}

function readMacTab(app, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile('osascript', ['-e', macTabSnapshotScript(app)], { timeout: timeoutMs }, (err, out) => {
        resolve(err ? { error: err.killed ? 'timeout' : 'error' } : parseMacTabSnapshot(out));
      });
    } catch { resolve({ error: 'error' }); }
  });
}

function recordOriginTab(origin, { state, platform = process.platform } = {}) {
  if (!origin || !state) return;
  const apps = Array.isArray(state.recentApps) ? state.recentApps : [];
  if (platform === 'win32') {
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

async function macPastePlan(origin, { pasteApp = '', recentApps = [], waitMs = 400 } = {}) {
  if (!origin || !origin.browser || (pasteApp && pasteApp !== origin.browser)) return { kind: 'app' };
  let tab = origin.tab || null;
  if (!tab && origin.tabRead) {
    tab = await Promise.race([origin.tabRead, new Promise((r) => setTimeout(() => r(null), waitMs))]);
  }
  const label = (tab && tab.title) || origin.tabTitle || origin.browser;
  if (tab) return { kind: 'tab', script: macRestoreAndPasteScript(origin.browser, tab), label };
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
