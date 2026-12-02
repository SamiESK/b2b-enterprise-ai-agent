'use strict';


const { exec }         = require('child_process');
const { fileURLToPath } = require('url');
const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const os    = require('os');
const { app } = require('electron');
const { activeTabServes } = require('./activeTabGate');

function _servesTab(want, activeRaw) {
  if (activeTabServes(want, activeRaw)) return true;
  if (process.platform !== 'darwin' || !activeRaw) return false;
  try { return activeTabServes(want, require('./macCapture').cleanBrowserTitle(activeRaw)); }
  catch { return false; }
}

const { SCREEN_TEXT_MAX, cutWithNote } = require('./contextBudget');
const PDF_CHAR_LIMIT = SCREEN_TEXT_MAX;


function _serverPath() {
  if (app.isPackaged) {
    return path.join(__dirname, '..', 'server');
  }
  return path.join(__dirname, '..', '..', 'server');
}


function _esc(str) {
  return String(str || '').replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function _isPdfUrl(url) {
  try { return new URL(url).pathname.toLowerCase().endsWith('.pdf'); }
  catch { return false; }
}

function _extractGmailThreadId(url) {
  try {
    const u = new URL(url);
    if (!u.hostname.includes('mail.google.com')) return null;
    const match = (u.hash || '').match(/\/([A-Za-z0-9]{10,32})$/);
    return match ? match[1] : null;
  } catch { return null; }
}


function _isSsrfUrl(urlStr) {
  try {
    const { hostname } = new URL(urlStr);
    if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0|::1|localhost)/i.test(hostname)) return true;
    if (!/^https?:\/\//i.test(urlStr)) return true;
    return false;
  } catch { return true; }
}

function _downloadBuffer(url, maxBytes = 50 * 1024 * 1024, _depth = 0) {
  return new Promise((resolve, reject) => {
    if (_isSsrfUrl(url)) return reject(new Error('Blocked: private/internal URL'));
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { timeout: 30_000 }, (res) => {
      const loc = res.headers.location;
      if ((res.statusCode === 301 || res.statusCode === 302) && loc && _depth < 3) {
        res.resume();
        if (_isSsrfUrl(loc)) return reject(new Error('Blocked: redirect to private URL'));
        return _downloadBuffer(loc, maxBytes, _depth + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) { req.destroy(); reject(new Error('PDF > 50 MB')); }
        else chunks.push(chunk);
      });
      res.on('end',   () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('error',   reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Download timeout')); });
  });
}

async function _parsePdf(url) {
  try {
    let buffer;
    if (url.startsWith('file://')) {
      buffer = fs.readFileSync(fileURLToPath(url));
    } else {
      buffer = await _downloadBuffer(url);
    }
    if (!buffer || buffer.length < 5 || buffer.slice(0, 5).toString('ascii') !== '%PDF-') return null;

    const pdfParse = require('pdf-parse');
    const data = await pdfParse(buffer);
    const text = (data.text || '').trim();
    return text.length >= 50 ? cutWithNote(text, PDF_CHAR_LIMIT) : null;
  } catch (err) {
    console.error('[QM pdfExtract] PDF parse error:', err.message);
    return null;
  }
}


function _formatGmailData(data) {
  if (!data || !Array.isArray(data.messages) || data.messages.length === 0) return null;
  const lines = [
    `Gmail Thread: "${data.subject}" (${data.messageCount} message${data.messageCount !== 1 ? 's' : ''})`,
    '',
  ];
  for (let i = 0; i < data.messages.length; i++) {
    const m = data.messages[i];
    lines.push(`--- Message ${i + 1} of ${data.messageCount} ---`);
    if (m.from) lines.push(`From: ${m.from}`);
    if (m.to)   lines.push(`To: ${m.to}`);
    if (m.date) lines.push(`Date: ${m.date}`);
    lines.push('');
    if (m.body) lines.push(m.body.trim());
    lines.push('');
  }
  return lines.join('\n');
}

async function _fetchGmailThread(threadId) {
  try {
    const { fetchGmailThread } = require(path.join(_serverPath(), 'apiClient'));
    const data = await fetchGmailThread(threadId);
    console.log(`[QM gmailThread] by-id → ${data ? (data.messageCount || 0) + ' msg(s), subject="' + (data.subject || '') + '"' : 'null'}`);
    return _formatGmailData(data);
  } catch (err) {
    console.log('[QM gmailThread] threadId fetch failed:', err.message);
    return null;
  }
}

function _gmailSubjectFromTitle(tabTitle, isGmailUrl) {
  if (!tabTitle) return null;
  let t = String(tabTitle)
    .replace(/\s+[-–—]\s+(?:Google Chrome|Chromium|Brave(?: Browser)?|Microsoft Edge|Opera|Vivaldi|Arc|Safari)\b.*$/i, '')
    .replace(/\s*[-–—]\s*(?:High\s+)?memory usage\s*[-–—]\s*[\d.,]+\s*[KMGT]?B\b/gi, '')
    .replace(/\s*[-–—]\s*Pinned\b/gi, '')
    .replace(/\s*[-–—]\s*(?:Audio playing|Muted)\b/gi, '')
    .trim();
  const looksMail = !!isGmailUrl || /\bGmail\b/i.test(t) || /\s[-–—]\s[\w .]*\bMail\b\s*$/i.test(t);
  if (!looksMail) return null;
  t = t
    .replace(/\s+[-–—]\s+[\w.+%-]+@[\w.-]+\s+[-–—]\s+.*$/i, '')
    .replace(/\s+[-–—]\s+Gmail.*$/i, '')
    .replace(/\s+[-–—]\s+[\w .]*\bMail\b\s*$/i, '')
    .trim();
  return t || null;
}

async function _fetchGmailThreadBySubject(subject) {
  try {
    const { fetchGmailThreadBySubject } = require(path.join(_serverPath(), 'apiClient'));
    const data = await fetchGmailThreadBySubject(subject);
    const n = data ? (data.messageCount || 0) : 0;
    console.log(`[QM gmailThread] by-subject "${subject}" → ${data ? n + ' msg(s)' : 'null'}${n === 0 ? ' (thread not in the connected Google account?)' : ''}`);
    return _formatGmailData(data);
  } catch (err) {
    console.log('[QM gmailThread] subject search failed:', err.message);
    return null;
  }
}


function _gmailAccountFromTitle(tabTitle) {
  if (!tabTitle) return null;
  const m = String(tabTitle).match(/\s[-–—]\s([\w.+%-]+@[\w.-]+)\s[-–—]\s/);
  return m ? m[1].toLowerCase() : null;
}
let _acctCache = { email: undefined, at: 0 };
async function _connectedGmailAccount() {
  const now = Date.now();
  const ttl = _acctCache.email === null ? 60000 : 600000;
  if (_acctCache.at && now - _acctCache.at < ttl) return _acctCache.email;
  try {
    const { fetchGoogleAccountEmail } = require(path.join(_serverPath(), 'apiClient'));
    const data = await fetchGoogleAccountEmail();
    _acctCache = { email: (data && data.email) ? String(data.email).toLowerCase() : null, at: now };
  } catch { _acctCache = { email: null, at: now }; }
  return _acctCache.email;
}

async function _dispatch(url, tabTitle, knownUrl = null) {
  if (url && _isPdfUrl(url)) {
    console.log(`[QM browserExtract] PDF: ${url}`);
    return await _parsePdf(url);
  }

  const tabAcct = _gmailAccountFromTitle(tabTitle);
  if (tabAcct) {
    const connected = await _connectedGmailAccount();
    if (connected && connected !== tabAcct) {
      console.log(`[QM gmailThread] tab account ${tabAcct} ≠ connected ${connected} — skipping Gmail API, using on-screen extraction`);
      return null;
    }
  }

  let isGmailUrl = false;
  if (url) {
    try { isGmailUrl = new URL(url).hostname.includes('mail.google.com'); } catch {}
    if (isGmailUrl && !require('./activeTabGate').isGmailThreadUrl(url)) {
      console.log('[QM browserExtract] Gmail list view — not read as a thread');
      return null;
    }
    const threadId = _extractGmailThreadId(url);
    if (threadId) {
      console.log(`[QM browserExtract] Gmail thread ID: ${threadId}`);
      const text = await _fetchGmailThread(threadId);
      if (text) return text;
    }
  }

  const { isGmailThreadUrl } = require('./activeTabGate');
  const _threadAddr = (url && isGmailUrl) ? url : knownUrl;
  if (!_threadAddr || !isGmailThreadUrl(_threadAddr)) return null;
  const subject = _gmailSubjectFromTitle(tabTitle, false);
  if (subject) {
    console.log(`[QM browserExtract] Gmail subject search: "${subject}"`);
    return await _fetchGmailThreadBySubject(subject);
  }

  return null;
}


async function _getUrlWin(hwnd) {
  const helperUrl = await require('./uiaHelper').run('url', [String(hwnd)], { timeout: 8000 });
  if (helperUrl && (helperUrl.startsWith('http') || helperUrl.startsWith('file://'))) return helperUrl;
  try {
    const out = await require('./uiaHelper').run('omnibox', [String(hwnd)], { timeout: 3000, trim: false });
    if (out) {
      for (const line of String(out).trim().split('\n')) {
        const parts = line.trim().split('\t');
        if (parts[0] !== 'URL' || parts.length < 2) continue;
        const v = parts.slice(1).join('\t').trim();
        if (/^(https?:\/\/|file:\/\/)/i.test(v)) return v;
        if (v && !/\s/.test(v) && /^(localhost(:\d+)?|[\w-]+(\.[\w-]+)+)(:\d+)?([/?#]|$)/i.test(v)) return `https://${v}`;
      }
    }
  } catch {}
  return null;
}

async function _tryExtractFromBrowserWin(spec) {
  if (process.platform !== 'win32' || !spec?.hwnd || spec.hwnd === '0') return null;
  try {
    let url = null;
    let showing = true;
    if (spec.tabTitle) {
      const active = require('./winCapture').getActiveTabTitle(spec.hwnd);
      showing = activeTabServes(spec.tabTitle, active);
      if (!showing) console.log(`[QM browserExtract] Win: window shows "${active || '?'}", not "${spec.tabTitle}" — active-tab URL not read`);
    }
    if (showing) url = await _getUrlWin(spec.hwnd).catch(() => null);
    return await _dispatch(url, spec.tabTitle, spec.url || null);
  } catch (err) {
    console.error('[QM browserExtract] Win error:', err.message);
    return null;
  }
}


const _CHROME_FAMILY = new Set([
  'Google Chrome', 'Chromium', 'Brave Browser', 'Arc',
  'Opera', 'Vivaldi', 'Microsoft Edge',
]);

function _writeScript(content) {
  const uid = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const p   = path.join(os.tmpdir(), `qm_pdfurl_${uid}.applescript`);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

function _runScript(scriptPath, timeoutMs = 5_000) {
  return new Promise(resolve => {
    exec(`osascript "${scriptPath}"`, { timeout: timeoutMs },
      (err, out) => {
        try { fs.unlinkSync(scriptPath); } catch {}
        resolve({ err, out: String(out || '').trim() });
      }
    );
  });
}

async function _getActiveTabMac(appName) {
  let script;
  if (appName === 'Safari') {
    script = `try\n  tell application "Safari"\n    set t to current tab of front window\n    return (URL of t) & linefeed & (name of t)\n  end tell\non error\n  return ""\nend try`;
  } else if (_CHROME_FAMILY.has(appName)) {
    script = `try\n  tell application "${_esc(appName)}"\n    set t to active tab of front window\n    return (URL of t) & linefeed & (title of t)\n  end tell\non error\n  return ""\nend try`;
  } else {
    return null;
  }
  const p = _writeScript(script);
  const { err, out } = await _runScript(p);
  if (err || !out) return null;
  const nl = out.indexOf('\n');
  const rawUrl = (nl === -1 ? out : out.slice(0, nl)).trim();
  const title = nl === -1 ? '' : out.slice(nl + 1).trim();
  const url = (rawUrl.startsWith('http') || rawUrl.startsWith('file://')) ? rawUrl : null;
  return { url, title };
}

async function _tryExtractFromBrowserMac(spec) {
  if (process.platform !== 'darwin' || !spec?.appName) return null;
  try {
    let consent = 'unknown';
    try { consent = await require('./automationPermission').ensureConsentInteractive(spec.appName, 1500); } catch {}
    if (consent === 'not-determined' || consent === 'denied') {
      console.log(`[QM browserExtract] Mac: ${spec.appName} not scriptable yet (${consent}) — skipping the address read`);
      return await _dispatch(null, spec.tabTitle, spec.url || null);
    }
    const active = await _getActiveTabMac(spec.appName).catch(() => null);
    let url = active ? active.url : null;
    if (url && !_servesTab(spec.tabTitle, active.title)) {
      console.log(`[QM browserExtract] Mac: active tab is "${active.title || '?'}", not "${spec.tabTitle}" — active-tab URL ignored`);
      url = null;
    }
    return await _dispatch(url, spec.tabTitle, spec.url || null);
  } catch (err) {
    console.error('[QM browserExtract] Mac error:', err.message);
    return null;
  }
}

async function tryExtractFromBrowser(spec) {
  const appName = spec && (spec.appName || spec.displayName);
  if (appName && _CHROME_FAMILY.has(appName)) {
    try {
      const ext = require('./extensionBridge');
      if (ext.isConnected()) {
        const r = await ext.getActiveTabText(1200);
        if (r && r.text && r.text.trim().length > 40 && !_servesTab(spec.tabTitle, r.title)) {
          console.log(`[QM ext] active tab is "${r.title || '?'}", not "${spec.tabTitle}" — extension answer ignored`);
        } else if (r && r.text && r.text.trim().length > 40) {
          console.log(`[QM ext] active-tab text via extension: ${r.text.length} chars (${r.url ? new URL(r.url).hostname : 'no url'})`);
          return `Browser page: ${r.title || ''}\nURL: ${r.url || ''}\n\n${r.text}`;
        }
      }
    } catch { }
  }
  if (process.platform === 'win32')  return _tryExtractFromBrowserWin(spec);
  if (process.platform === 'darwin') return _tryExtractFromBrowserMac(spec);
  return null;
}

module.exports = { tryExtractFromBrowser };
