'use strict';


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

const CHROME_FAMILY = new Set([
  'Google Chrome', 'Chromium', 'Brave Browser', 'Arc',
  'Opera', 'Vivaldi', 'Microsoft Edge',
]);

const JS_AE_OFF_RE = /Apple Events|JavaScript through AppleScript is turned off/i;
const AUTOMATION_DENIED_RE = /-1743|not authori[sz]ed|not allowed to send/i;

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
  return String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const _normDash = (s) => String(s || '').replace(/[‒–—―−]/g, '-');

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

function _titleMatch(a, b) {
  const x = _normDash(cleanBrowserTitle(a)).toLowerCase();
  const y = _normDash(cleanBrowserTitle(b)).toLowerCase();
  return !!x && !!y && (x.includes(y) || y.includes(x));
}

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


function hasScreenRecordingPermission() {
  if (process.platform !== 'darwin') return true;
  try {
    const { systemPreferences } = require('electron');
    return systemPreferences.getMediaAccessStatus('screen') === 'granted';
  } catch { return true; }
}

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


async function _switchTabMacNoActivate(appName, tabTitle) {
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
    return;
  }

  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 4000);
  console.log(`[QM _switchTabMacNoActivate] app="${appName}" title="${tabTitle}" → ${err ? 'exec-err' : out}`);
}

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
    script = `try\n  tell application "${safeApp}" to activate\n  return "OK"\non error errMsg\n  return "ERR:" & errMsg\nend try`;
  }

  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 4000);
  console.log(`[QM activateTabMac] app="${appName}" title="${tabTitle}" → ${err ? 'exec-err' : out}`);
}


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


const NO_PAGE_TEXT_NOTE =
  '(page text could not be read — this tab is NOT known to be empty. Some editors, '
  + 'Google Docs among them, paint their text into a canvas that exposes no readable '
  + 'text. Any screenshot attached to this turn is the only view of the content.)';

function jsAeOffNote(appName, { fetched = false } = {}) {
  return `(this tab could not be read from ${appName} itself: its "Allow JavaScript from Apple Events" setting is off`
    + (fetched ? ', so any text above is the page at its public address, which for a signed-in app such as WhatsApp or Gmail is only its sign-in page' : '')
    + '. The tab is NOT known to be empty.)';
}

function jsFromAeNotice(appNames) {
  const names = [...new Set((appNames || []).filter(Boolean))];
  if (!names.length) return null;
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const viaSettings = names.includes('Google Chrome') ? ', or in QuickMind, Settings → Permissions → Chrome Page Reading → Enable' : '';
  return `[QuickMind can't read tabs in the background in ${list} because the browser's "Allow JavaScript from Apple Events" setting is off. `
    + `Tell the user that turning it on lets QuickMind read any tab without switching to it: in ${names[0]}, View → Developer → Allow JavaScript from Apple Events `
    + `(in a window of the profile they use)${viaSettings}. Then they can ask again. `
    + `Do not ask them to bring the tab to the front instead.]`;
}

const GDOC_EXPORT_MARK = 'QMGDOC>>>';
const GDOC_EXPORT_JS = "(function(){try{var p=location.pathname.split('/');var i=p.indexOf('d');"
  + "if(location.hostname==='docs.google.com'&&p[1]==='document'&&i>1&&p[i+1]){"
  + "var x=new XMLHttpRequest();x.open('GET',p.slice(0,i+2).join('/')+'/export?format=txt',false);x.send();"
  + "if(x.status===200&&x.responseText){return '" + GDOC_EXPORT_MARK + "'+x.responseText;}}}catch(e){}return '';})()";
const GDOC_MAX_CHARS = SCREEN_TEXT_MAX;
const GDOC_NOT_READ_NOTE =
  '(Google Docs paints the document into a canvas, so the text above is the page around it '
  + '(menus, toolbar, outline), not the document itself. Its own text is read when the browser '
  + 'allows JavaScript from Apple Events: in Safari, Settings ▸ Advanced ▸ Show features for web '
  + 'developers, then Develop ▸ Allow JavaScript from Apple Events; in Chrome, View ▸ Developer ▸ '
  + 'Allow JavaScript from Apple Events.)';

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
const GSHEET_EXPORT_HEADER = '(The cells of this Google Sheet, from its own CSV export, one block per sheet tab. '
  + 'A cell whose column is mostly another type can come back blank.)';
const GSHEET_NOT_READ_NOTE = `${pageOnlyNote('sheet')} (Its cells are read when the browser allows JavaScript from `
  + 'Apple Events: in Safari, Settings ▸ Advanced ▸ Show features for web developers, then Develop ▸ Allow JavaScript '
  + 'from Apple Events; in Chrome, View ▸ Developer ▸ Allow JavaScript from Apple Events.)';

const _isGoogleDoc = (url, title) => canvasEditorKind(url, title) === 'doc';

const _isExport = (raw) => typeof raw === 'string'
  && (raw.startsWith(GDOC_EXPORT_MARK) || raw.startsWith(GSHEET_EXPORT_MARK));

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

async function _extractPageTextMac(appName, charLimit) {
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
    return null;
  }

  const _once = async () => {
    const p = _writeScript(script);
    return await _runScript(p, 10000, 20);
  };
  let { err, out } = await _once();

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
      const why = AUTOMATION_DENIED_RE.test(out) ? ' (macOS Automation: QuickMind may not control this browser)' : '';
      console.log(`[QM extractPageTextMac] ${appName}: AppleScript error${why} — ${out}`);
    }
    return null;
  }

  return _isExport(out) ? out : cutWithNote(out, charLimit);
}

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

async function _extractMessagesDbMac(charLimit) {
  if (process.platform !== 'darwin') return null;
  const src = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');
  if (!fs.existsSync(src)) { console.log('[QM messagesDb] chat.db not found'); return null; }

  const tmp = path.join(os.tmpdir(), `qm_msg_${Date.now()}_${Math.random().toString(16).slice(2)}.db`);
  const _cleanup = () => { for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmp + ext); } catch {} } };
  try {
    fs.copyFileSync(src, tmp);
    for (const ext of ['-wal', '-shm']) { try { if (fs.existsSync(src + ext)) fs.copyFileSync(src + ext, tmp + ext); } catch {} }
  } catch (e) {
    _cleanup();
    console.log('[QM messagesDb] copy failed (grant Full Disk Access?):', e.message);
    if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
      try { require('./permissionGuard').explain('fullDisk'); } catch { }
    }
    return null;
  }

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
  rows.reverse();
  const lines = rows.map(r => `${r.me ? 'Me' : (r.who || 'Them')}: ${String(r.t || '').replace(/\s+/g, ' ').trim()}`);
  let text = '[iMessage — most recent conversation]\n' + lines.join('\n');
  if (text.length > charLimit) text = text.slice(text.length - charLimit);
  console.log(`[QM messagesDb] ${rows.length} messages → ${text.length} chars`);
  return text;
}

async function _extractWhatsAppStoreMac(charLimit, command, appName) {
  const r = await require('./whatsappStore').readChat({ command, charLimit, visibleText: () => _whatsAppWindowText(appName) })
    .catch((e) => ({ text: null, reason: 'unreadable', detail: e && e.message }));
  if (r.text) {
    console.log(`[QM whatsappDb] "${r.chat && r.chat.name}" (${r.chat && r.chat.how}) → ${r.text.length} chars`);
    return { text: r.text, note: null };
  }
  console.log(`[QM whatsappDb] not read (${r.reason}${r.detail ? `: ${r.detail}` : ''}) — reading the window instead`);
  if (r.reason === 'permission') {
    try { require('./permissionGuard').explain('fullDisk'); } catch { }
    return { text: null, note: 'its messages are on this Mac, but QuickMind is not allowed to read them yet: macOS needs Full Disk Access for QuickMind (System Settings → Privacy & Security → Full Disk Access).' };
  }
  if (r.reason === 'timeout') {
    return { text: null, note: 'its messages are on this Mac, but macOS did not let QuickMind read them in time (it may be asking whether QuickMind may access data from other apps).' };
  }
  return { text: null, note: null };
}

async function _whatsAppWindowText(appName) {
  const w = await require('./macWindowProbe').frontWindowOf(appName).catch(() => null);
  if (w && w.id == null) return null;
  return _extractAXTextMac(appName, 30000);
}

// Chrome/Chromium (and Electron/CEF apps) expose their web page content to the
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
  if (ok) { _axManualEnabled.add(appName); await new Promise(r => setTimeout(r, 1500)); }
  console.log(`[QM enableChromeAXMac] ${appName}: ${err ? 'exec-err ' + err.message : out}`);
  return ok;
}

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

  if (_isCanvasApp(appName)) {
    console.log(`[QM extractAXTextMac] ${appName}: canvas app — skipping AX, will screenshot`);
    return null;
  }

  const LIMIT = Math.max(1000, charLimit | 0);
  let timedOut = false;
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
    let t = await _tryChrome(_axRawTreeScript(appName, LIMIT), 'chrome-raw', 10000);
    if (!t) t = await _tryChrome(_axChromeWebScript(appName, LIMIT), 'chrome-web', 9000);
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

  const entire = async () => {
    const out = await _run(_axEntireScript(appName, LIMIT), 3500, 'entire');
    if (timedOut) _slowEntire.add(appName); else if (out) _slowEntire.delete(appName);
    if (out && out.trim().length > 40) { console.log(`[QM extractAXTextMac] ${appName}: entire → ${out.length} chars`); return cutWithNote(out, charLimit); }
    return null;
  };
  if (!_slowEntire.has(appName)) { const t = await entire(); if (t) return t; }

  const raw = await _runRawNative(appName, LIMIT, charLimit);
  if (raw.text) return raw.text;

  if (raw.bridgeFailed) {
    const out = await _run(_axDfsScript(appName, LIMIT), 3000, 'dfs');
    if (out && out.trim().length > 40) { console.log(`[QM extractAXTextMac] ${appName}: dfs → ${out.length} chars`); return cutWithNote(out, charLimit); }
  }

  return null;
}

const _slowEntire = new Set();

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
    if (AUTOMATION_DENIED_RE.test(out)) { _jsAeWhy[appName] = 'macOS Automation does not let QuickMind control it'; return 'unknown'; }
    if (JS_AE_OFF_RE.test(out)) return 'off';
    _jsAeWhy[appName] = out.slice(6, 120);
    return 'unknown';
  } catch { _jsAeWhy[appName] = 'probe failed'; return 'unknown'; }
}

async function _jsFromAeWorks(appName) {
  return (await _jsFromAeState(appName)) === 'on';
}

let _jsAePrompt = null;
const _jsAeLast = {};

function _jsAeOptOutMarker() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), '.qm-jsae-prompt-optout');
}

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

async function promptEnableJsFromAE(appName = 'Google Chrome', force = false) {
  if (process.platform !== 'darwin') return false;
  if (_jsAePrompt) return _jsAePrompt;
  if (!force) {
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

let _jsAeLastOfferAt = 0;
const _jsAeOfferSaid = {};
async function offerJsAeIfOff(appName) {
  if (process.platform !== 'darwin' || !CHROME_FAMILY.has(appName)) return false;
  if (_jsAePrompt) return false;
  if (Date.now() - _jsAeLastOfferAt < 60000) return false;
  try { if (fs.existsSync(_jsAeOptOutMarker())) return false; } catch {}
  const state = await _jsFromAeState(appName);
  const why = state === 'unknown' ? (_jsAeWhy[appName] || 'no reason given') : '';
  const said = _jsAeOfferSaid[appName];
  _jsAeOfferSaid[appName] = `${state}|${why}`;
  if (state === 'on') return true;
  if (state !== 'off') {
    if (said !== `${state}|${why}`) console.log(`[QM jsae] ${appName}: frontmost, probe inconclusive (${state}: ${why}) — not asking. A new window's New Tab page, a window still opening and a missing Automation grant all look like this.`);
    return false;
  }
  _jsAeLastOfferAt = Date.now();
  console.log(`[QM jsae] ${appName}: frontmost with JS-from-AE OFF — offering enable (proactive)`);
  return await promptEnableJsFromAE(appName);
}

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

  if (state !== 'off') {
    console.log(`[QM ensureChromeJSFromAE] ${appName}: probe inconclusive (${state}) — not prompting.`);
    return false;
  }

  console.log(`[QM ensureChromeJSFromAE] ${appName}: "Allow JavaScript from Apple Events" is OFF — offering to enable it.`);
  let enabled = false;
  try { enabled = await promptEnableJsFromAE(appName); } catch { enabled = false; }
  if (enabled) console.log(`[QM ensureChromeJSFromAE] ${appName}: enabled from the offer — reading the page for this question.`);
  return !!enabled;
}

function jsFromAeOff(appName) {
  return _jsAeLast[appName] === 'off';
}

async function enableBrowserDomAccessMac() {
  if (process.platform !== 'darwin') return;
  try {
    const apps = await getOpenAppsMac();
    const browsers = apps.filter(a => CHROME_FAMILY.has(a.appName));
    for (const b of browsers) {
      try { getBrowserTabsMac(b.appName).catch(() => {}); } catch {}
      await _ensureChromeJSFromAE(b.appName);
    }
    console.log(`[QM enableBrowserDomAccessMac] processed ${browsers.length} browser(s)`);
  } catch (e) {
    console.log('[QM enableBrowserDomAccessMac]', e.message);
  }
}

async function _extractTabByTitleMac(appName, tabTitle, charLimit) {
  const isChrome = CHROME_FAMILY.has(appName);
  const isSafari = appName === 'Safari';
  if ((!isChrome && !isSafari) || !tabTitle) return { url: null, body: null };

  const safeApp   = _esc(appName);
  const safeTitle = _esc(cleanBrowserTitle(tabTitle, appName));
  const jsExpr    = `"document.body ? (document.body.innerText || document.body.textContent || '') : ''"`;
  const titleProp = isSafari ? 'name' : 'title';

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
    return { url: u, body: b ? (_isExport(b) ? b : cutWithNote(b, charLimit)) : null };
  };

  let res = await runOnce();
  if (isChrome && res.url && !res.body) {
    await _ensureChromeJSFromAE(appName);
    const retry = await runOnce();
    if (retry.body) res = retry;
    else if (jsFromAeOff(appName)) res.jsOff = true;
  }
  return res;
}

async function _extractBrowserTextMac(appName, charLimit, tabTitle, { focused = false } = {}) {
  let url = null;
  let title = tabTitle || null;
  let body = null;

  let visible = true;
  let whole = false;
  let jsOff = false;
  let fetched = false;
  if (!require('./automationPermission').isBrowserScriptable(appName)) {
    if (focused || !tabTitle) {
      body = await _extractAXTextMac(appName, charLimit).catch(() => null);
    } else {
      visible = false;
    }
  } else if (tabTitle) {
    const r = await _extractTabByTitleMac(appName, tabTitle, charLimit);
    url = r.url;
    jsOff = !!r.jsOff;
    ({ body, whole } = _docsText(r.body, charLimit));
    if (!whole && (!body || body.trim().length < 150) && url && /^https?:\/\//i.test(url) && !canvasEditorKind(url, tabTitle)) {
      try {
        const page = await require('./urlFetch').fetchUrlAsText(url);
        if (page && page.trim().length > (body ? body.trim().length : 0)) { body = cutWithNote(page, charLimit); fetched = true; }
      } catch (e) { console.log(`[QM extractBrowserTextMac] fetch ${appName} tab failed: ${e && e.message}`); }
    }
    if (!whole && (!body || body.trim().length < 150)) {
      const active = await _getActiveTabTitleMac(appName).catch(() => null);
      visible = !!active && require('./tabTitleMatch').tabTitlesMatch(active, tabTitle);
      if (visible) {
        const ax = await _extractAXTextMac(appName, charLimit);
        if (ax && ax.trim().length > (body ? body.trim().length : 0)) { body = ax; fetched = false; jsOff = false; }
      }
    }
  } else {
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

  const hasBody = trimmed.length > 150 && !pageOnly;

  let text = null;
  if (trimmed) {
    text = header ? `${header}\n${trimmed}` : trimmed;
    if (jsOff && fetched) text += `\n\n${jsAeOffNote(appName, { fetched: true })}`;
  } else if (header && jsOff) {
    text = `${header}\n${jsAeOffNote(appName)}`;
  } else if (header) {
    text = `${header}\n${NO_PAGE_TEXT_NOTE}`;
  }
  console.log(`[QM extractBrowserTextMac] ${appName} tab="${tabTitle || '(active)'}": hasBody=${hasBody} len=${text ? text.length : 0} url=${url ? 'y' : 'n'} visible=${visible}${jsOff ? ' js-from-ae=off' : ''}${editor ? ` ${editor}=${whole ? 'whole' : 'page only'}` : ''}`);
  return { text, hasBody: hasBody && !(jsOff && fetched), visible, jsOff };
}

async function extractTextMac(specs, { command = '' } = {}) {
  if (process.platform !== 'darwin' || !specs || specs.length === 0) {
    return { text: null, failedSpecs: [], appNotes: [] };
  }
  const appNotes = [];

  const { tryExtractFromBrowser } = require('./pdfExtract');
  const charLimit   = perSourceLimit(specs.length);
  const blocks      = [];
  const failedSpecs = [];
  const jsOffApps   = new Set();

  for (const spec of specs) {
    try {
      const { appName, tabTitle, displayName } = spec;
      if (!appName) { failedSpecs.push(spec); continue; }
      const label = displayName || tabTitle || appName;

      const extracted = await tryExtractFromBrowser(spec);
      if (extracted) {
        blocks.push(specs.length > 1 ? `[${label}]\n${extracted}` : extracted);
        continue;
      }

      const isBrowser = appName === 'Safari' || CHROME_FAMILY.has(appName);
      if (isBrowser) {
        const { text, hasBody, visible, jsOff } = await _extractBrowserTextMac(appName, charLimit, tabTitle);
        if (jsOff) jsOffApps.add(appName);
        if (text) {
          blocks.push(specs.length > 1 ? `[${label}]\n${text}` : text);
          if (!hasBody && visible !== false) failedSpecs.push(spec);
        } else if (visible === false) {
          blocks.push(`[${label}]\n${NO_PAGE_TEXT_NOTE}`);
        } else {
          failedSpecs.push(spec);
        }
      } else {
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


async function _getFrontmostAppMac() {
  const script = `tell application "System Events" to return name of first application process whose frontmost is true`;
  const p = _writeScript(script);
  const { err, out } = await _runScript(p, 3000);
  if (err || !out) return null;
  return out.trim() || null;
}

async function captureFrontmostTextMac(charLimit = SCREEN_TEXT_MAX) {
  const r = await captureFrontmostContextMac(charLimit);
  return r && r.hasBody ? r.text : null;
}

function usableFocusedTitle(focusedTitle) {
  return focusedTitle && focusedTitle.length >= 3
    && !CHROME_FAMILY.has(focusedTitle) && focusedTitle !== 'Safari'
    ? focusedTitle : undefined;
}

async function captureFrontmostContextMac(charLimit = SCREEN_TEXT_MAX, known = {}) {
  if (process.platform !== 'darwin') return null;
  const appName = known.appName || await _getFrontmostAppMac();
  if (!appName) return null;
  if (require('./ownApp').anyRe().test(appName) || /osascript/i.test(appName)) return null;

  const isBrowser = appName === 'Safari' || CHROME_FAMILY.has(appName);
  if (isBrowser) {
    const focusedTitle = known.focusedTitle !== undefined ? known.focusedTitle : await _getFocusedWindowTitleMac();
    const { text, hasBody } = await _extractBrowserTextMac(appName, charLimit, usableFocusedTitle(focusedTitle), { focused: true });
    return { appName, text: text || null, hasBody: !!(text && hasBody) };
  }
  const text = await _extractAXTextMac(appName, charLimit);
  if (!text || text.trim().length <= 40) return { appName, text: null, hasBody: false };
  console.log(`[QM captureFrontmostTextMac] ${appName}: ${text.trim().length} chars (AX)`);
  if (isWhatsAppApp(appName)) {
    const whole = await _whatsAppOpenChatMac(charLimit, text);
    if (whole) return { appName, text: whole, hasBody: true };
  }
  return { appName, text: text.trim(), hasBody: true };
}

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

function _stitchVertical(imgs) {
  if (imgs.length === 1) return imgs[0];

  const { nativeImage } = require('electron');
  const sizes       = imgs.map(img => img.getSize());
  const maxWidth    = Math.max(...sizes.map(s => s.width));
  const totalHeight = sizes.reduce((acc, s) => acc + s.height, 0);

  const combined = Buffer.alloc(maxWidth * totalHeight * 4, 0);
  let yOffset = 0;

  for (let i = 0; i < imgs.length; i++) {
    const bitmap         = imgs[i].toBitmap();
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

async function captureFocusedWindowMac(appName = null) {
  if (process.platform !== 'darwin') return null;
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

async function captureAppFrontWindowMac(appName) {
  if (process.platform !== 'darwin' || !appName) return null;
  try {
    const probe = await require('./macWindowProbe').frontWindowOf(appName);
    const wid = probe && probe.id;
    if (!wid) {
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

async function captureWindowsMac(specs) {
  if (process.platform !== 'darwin' || !specs || specs.length === 0) return null;

  const { desktopCapturer } = require('electron');
  const images = [];
  const _restoreMap = new Map();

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
          const WAITS = [600, 900, 1300];
          let notCapturable = false;
          for (let i = 0; i < WAITS.length && !src; i++) {
            await _switchTabMacNoActivate(spec.appName, spec.tabTitle);
            await new Promise(r => setTimeout(r, WAITS[i]));
            sources = await getSources();
            src = sources.find(s => s.name && _titleMatch(s.name, spec.tabTitle));
            if (src) break;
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
          sources = await getSources();
          src = sources.find(s => s.name && _titleMatch(s.name, spec.tabTitle));
          if (!src) { console.log(`[QM captureWindowsMac] NO MATCH for tab "${spec.tabTitle}"`); continue; }
        }
      } else {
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

  for (const [app, origTitle] of _restoreMap) {
    _switchTabMacNoActivate(app, origTitle).catch(() => {});
  }

  if (images.length === 0) return null;

  const stitched   = _stitchVertical(images);
  const { width }  = stitched.getSize();
  const final      = width > 1280 ? stitched.resize({ width: 1280, quality: 'best' }) : stitched;
  const finalBuf   = final.toJPEG(82);

  return { imageBuffer: finalBuf, mimeType: 'image/jpeg' };
}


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


const TAB_SEP = '\u001f';

const _AS_TAB_ID = `on qmTabId(v)
	try
		return (((v div 100000) as integer) as text) & (text -5 thru -1 of ("00000" & (((v mod 100000) as integer) as text)))
	on error
		return ""
	end try
end qmTabId
`;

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
const _tabsInFlight = new Map();
const _tabsAccess = new Map();

function browserTabsAccess(appName) {
  try {
    const auto = require('./automationPermission');
    const key = auto.APP_NAME_KEYS && auto.APP_NAME_KEYS[appName];
    const st = key ? auto.check(auto.TARGETS[key].bundleId) : 'unknown';
    if (st === 'denied') return 'denied';
    if (st === 'not-determined') return 'waiting';
    if (st === 'granted' && _tabsAccess.get(appName) === 'denied') return 'ok';
  } catch { }
  return _tabsAccess.get(appName) || 'ok';
}

async function _withoutFoldedTabs(appName, tabs) {
  if (!tabs.length || !CHROME_FAMILY.has(appName)) return tabs;
  const session = require('./browserSession');
  let folded = null;
  try { folded = await session.foldedTabsMac(appName); } catch { }
  if (!folded || !folded.size) return tabs;
  const kept = tabs.filter((t) => !session.isFoldedTab(folded, t));
  console.log(`[tabs] ${appName}: ${tabs.length - kept.length} of ${tabs.length} tab(s) left out, folded into collapsed groups`
    + ` (session file: ${folded.size} folded; ${tabs.filter((t) => t.tabId != null).length} tab(s) came with an id)`);
  return kept;
}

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

async function getAppIconMac(appBundlePath) {
  if (process.platform !== 'darwin' || !appBundlePath) return null;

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

  return null;
}


const MAC_NOT_OPEN_APPS = new Set([
  'Finder', 'Dock', 'SystemUIServer', 'WindowServer', 'loginwindow',
  'Spotlight', 'NotificationCenter', 'ControlCenter', 'AirPlayUIAgent',
  'Accessibility Inspector', 'QuickMind', 'Electron', 'osascript',
]);
function _keepOpenApp(appName) {
  if (!appName || MAC_NOT_OPEN_APPS.has(appName)) return false;
  return !require('./ownApp').anyRe().test(appName) && !require('./ownApp').exactRe().test(appName);
}

let _openAppsVia = '';
async function getOpenAppsMac() {
  if (process.platform !== 'darwin') return [];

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


function _plistIconName(bundlePath) {
  try {
    const plistPath = path.join(bundlePath, 'Contents', 'Info.plist');
    const buf = fs.readFileSync(plistPath);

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

    try {
      if (fs.existsSync(path.join(resourcesDir, 'Assets.car'))) return null;
    } catch {}

    let iconName = _plistIconName(bundlePath);
    if (!iconName.endsWith('.icns')) iconName += '.icns';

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
          if (size.width >= 16 && size.height >= 16) return img.toDataURL();
        }
      } catch {}
    }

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


const _iconLedger = createIconLedger();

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

    const { generic, alsoDrop } = _iconLedger.record(bundlePath, verdict.print);
    if (generic) return { ok: false, reason: 'generic', print: verdict.print, alsoDrop };
    return verdict;
  } catch {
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
let _lastAlsoDrop = [];
function takeStaleIconPaths() {
  const out = _lastAlsoDrop;
  _lastAlsoDrop = [];
  return out;
}

async function resolveMacAppIcon(bundlePath) {
  if (process.platform !== 'darwin' || !bundlePath) return null;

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
  docsText: _docsText,
  isGoogleDoc: _isGoogleDoc,
  GDOC_EXPORT_JS,
  GDOC_NOT_READ_NOTE,
  GSHEET_EXPORT_JS,
  GSHEET_NOT_READ_NOTE,
};
