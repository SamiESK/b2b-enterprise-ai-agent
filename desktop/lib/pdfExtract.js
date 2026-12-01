'use strict';

/**
 * pdfExtract.js — URL-aware full-content extraction for browser tabs.
 *
 * Reads the live browser URL (UIAutomation on Windows, AppleScript on macOS)
 * then dispatches to the right handler:
 *
 *   PDF  (*.pdf)        → download / read from disk + pdf-parse (all pages)
 *   Gmail thread        → fetch via the QuickMind API using stored OAuth token
 *                          (all messages, including Gmail-clipped ones)
 *
 * Falls through to null so the caller can use its normal extraction path
 * (UIAutomation TextPattern / JS-injection) for any other URL.
 *
 * Exports:
 *   tryExtractFromBrowser(spec) → Promise<string|null>
 *     Single entry point — dispatches to the Windows (UIAutomation) or macOS
 *     (AppleScript) URL reader internally based on process.platform. Callers
 *     pass a spec ({ hwnd } on Windows, { appName } on macOS) and never branch.
 */

const { exec }         = require('child_process');
const { fileURLToPath } = require('url');
const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const os    = require('os');
const { app } = require('electron');
const { activeTabServes } = require('./activeTabGate');

// The requested title may arrive CLEANED (macOS strips browser suffixes and
// "- Pinned"/"- Sharing…" from focused-window titles; cleanBrowserTitle) while
// AppleScript and the extension report the tab's title raw. Accept a match on
// either form so the frontmost tab is never refused for a formatting difference.
function _servesTab(want, activeRaw) {
  if (activeTabServes(want, activeRaw)) return true;
  if (process.platform !== 'darwin' || !activeRaw) return false;
  try { return activeTabServes(want, require('./macCapture').cleanBrowserTitle(activeRaw)); }
  catch { return false; }
}

// A PDF goes whole up to the screen-text budget (lib/contextBudget.js); past
// it, cut with a note. Gmail threads are formatted compactly and stay within it.
const { SCREEN_TEXT_MAX, cutWithNote } = require('./contextBudget');
const PDF_CHAR_LIMIT = SCREEN_TEXT_MAX;

// ── Server path (to reach apiClient) ─────────────────────────────────────────

function _serverPath() {
  // desktop/lib/__dirname → desktop/lib/
  // packaged: resources/app/lib/ → resources/app/server/
  // dev:      desktop/lib/       → server/ (one level up from desktop/)
  if (app.isPackaged) {
    return path.join(__dirname, '..', 'server');
  }
  return path.join(__dirname, '..', '..', 'server');
}

// ── Shared helpers ────────────────────────────────────────────────────────────

function _esc(str) {
  // Escape backslash and double-quote for AppleScript string literals.
  // Also strip newlines/CRs — a newline in an app name would break out of
  // the AppleScript string and allow script injection.
  return String(str || '').replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Returns true when the URL's pathname ends with .pdf */
function _isPdfUrl(url) {
  try { return new URL(url).pathname.toLowerCase().endsWith('.pdf'); }
  catch { return false; }
}

/**
 * Extract the Gmail thread ID from a Gmail URL, or null if not a Gmail thread.
 * Gmail thread URLs look like:
 *   https://mail.google.com/mail/u/0/#inbox/FMfcgzGxRKFKQlcSnqJddmXmhkLGrBhM
 *   https://mail.google.com/mail/u/0/#label/Work/FMfcgzGxRKFKQlcSnqJddmXmhkLGrBhM
 */
function _extractGmailThreadId(url) {
  try {
    const u = new URL(url);
    if (!u.hostname.includes('mail.google.com')) return null;
    // Fragment example: "#inbox/FMfcgzGxRKFKQlcSnqJddmXmhkLGrBhM"
    // Thread IDs are alphanumeric, 10–32 chars, at the end of the fragment
    const match = (u.hash || '').match(/\/([A-Za-z0-9]{10,32})$/);
    return match ? match[1] : null;
  } catch { return null; }
}

// ── PDF fetch + parse ─────────────────────────────────────────────────────────

// Block requests to RFC-1918 / link-local addresses to prevent SSRF
// (e.g. http://169.254.169.254/ AWS metadata, http://192.168.x.x/ LAN hosts).
function _isSsrfUrl(urlStr) {
  try {
    const { hostname } = new URL(urlStr);
    // Reject plain IPs in private/loopback/link-local ranges
    if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0|::1|localhost)/i.test(hostname)) return true;
    // Reject non-public schemes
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
    // Validate %PDF- magic bytes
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

// ── Gmail thread fetch ────────────────────────────────────────────────────────

/** Format the server response into readable text for the AI. */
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

/**
 * Extract the email subject from a browser tab title for a Gmail (incl. Google
 * Workspace) tab. Strips Chrome's window-chrome noise (memory-saver badge, Pinned,
 * the " - <Browser> - <Profile>" suffix), then peels off the " - <account-email>
 * - <Brand>" tail — where <Brand> is "Gmail" OR a custom Workspace brand like
 * "Dimpey Mail". Pass isGmailUrl=true (from a mail.google.com URL) to recognize the
 * tab even when its brand isn't the literal word "Gmail".
 *   "Emochi x Dimpey New Campaign - ahmad@dimpey.com - Dimpey Mail - Pinned - High memory usage - 1.5 GB - Google Chrome - Ahmad (Dimpey Studios)"
 *     → "Emochi x Dimpey New Campaign"
 *   "Document Review - seskirjeh@gmail.com - Gmail" → "Document Review"
 *   "Invoices - Gmail" → "Invoices"
 */
function _gmailSubjectFromTitle(tabTitle, isGmailUrl) {
  if (!tabTitle) return null;
  let t = String(tabTitle)
    // Trailing " - <Browser> - <Profile>" suffix (and everything after it).
    .replace(/\s+[-–—]\s+(?:Google Chrome|Chromium|Brave(?: Browser)?|Microsoft Edge|Opera|Vivaldi|Arc|Safari)\b.*$/i, '')
    // Chrome tab badges.
    .replace(/\s*[-–—]\s*(?:High\s+)?memory usage\s*[-–—]\s*[\d.,]+\s*[KMGT]?B\b/gi, '')
    .replace(/\s*[-–—]\s*Pinned\b/gi, '')
    .replace(/\s*[-–—]\s*(?:Audio playing|Muted)\b/gi, '')
    .trim();
  // Confirm this is a mail tab: known from the URL, or the title still ends in a
  // "<something> Mail" / "Gmail" brand.
  const looksMail = !!isGmailUrl || /\bGmail\b/i.test(t) || /\s[-–—]\s[\w .]*\bMail\b\s*$/i.test(t);
  if (!looksMail) return null;
  t = t
    // "<subject> - <account-email> - <Brand>" (Gmail or Workspace) → subject
    .replace(/\s+[-–—]\s+[\w.+%-]+@[\w.-]+\s+[-–—]\s+.*$/i, '')
    // "<subject> - Gmail" / "<subject> - <Brand> Mail" (no account segment)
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
    // 0 msg(s) here almost always means the thread lives in a DIFFERENT Google
    // account than the one connected to QuickMind (the search hits the connected
    // mailbox, not whatever account owns the tab) — surface that explicitly.
    console.log(`[QM gmailThread] by-subject "${subject}" → ${data ? n + ' msg(s)' : 'null'}${n === 0 ? ' (thread not in the connected Google account?)' : ''}`);
    return _formatGmailData(data);
  } catch (err) {
    console.log('[QM gmailThread] subject search failed:', err.message);
    return null;
  }
}

// ── URL + title dispatch ──────────────────────────────────────────────────────

/**
 * Given a browser URL (and optionally the tab title), attempt full extraction.
 * Priority:
 *   1. PDF URL             → parse all pages with pdf-parse
 *   2. Gmail URL with ID   → fetch thread by ID via Gmail API
 *   3. Gmail tab title     → search Gmail API by subject (fallback when hash is missing)
 */
// ── Tab-account vs connected-account gate ─────────────────────────────────────
// A Gmail tab title carries the SIGNED-IN address ("Subject - user@gmail.com -
// Gmail"). The Gmail API can only read the mailbox of the account connected in
// QuickMind — when the tab belongs to a different account (multi-profile /
// multi-account users), both API fetches are doomed by construction. Detect the
// mismatch up front and skip straight to on-screen extraction: no burned
// round-trips, no misleading "0 msg(s)" logs, works with ANY signed-in account.
function _gmailAccountFromTitle(tabTitle) {
  if (!tabTitle) return null;
  const m = String(tabTitle).match(/\s[-–—]\s([\w.+%-]+@[\w.-]+)\s[-–—]\s/);
  return m ? m[1].toLowerCase() : null;
}
// undefined = never fetched; null = not connected (shorter TTL so a fresh
// connect is picked up quickly).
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
    // A Gmail LIST view (inbox, a label, a search) is not one conversation —
    // never "find the thread by subject" for it (activeTabGate.isGmailThreadUrl).
    if (isGmailUrl && !require('./activeTabGate').isGmailThreadUrl(url)) {
      console.log('[QM browserExtract] Gmail list view — not read as a thread');
      return null;
    }
    const threadId = _extractGmailThreadId(url);
    if (threadId) {
      console.log(`[QM browserExtract] Gmail thread ID: ${threadId}`);
      const text = await _fetchGmailThread(threadId);
      if (text) return text;
      // Modern Gmail URLs carry a web-permalink id (FMfcg…) that the Gmail API
      // rejects with 400 — so this almost always falls through to subject search.
    }
  }

  // Subject fallback — the reliable full-thread path. Works for Google Workspace
  // tabs with a custom brand ("Dimpey Mail"), not just literal "Gmail", by keying
  // off the mail.google.com URL. Returns the COMPLETE thread (every message),
  // independent of what's scrolled into view — unlike a screenshot.
  //
  // ONLY when an address says this tab is ONE conversation — the live one, or
  // the tab's cached one (knownUrl) when the live read was not possible (a
  // background tab; the address-bar helper failing; Automation denied). From
  // a title alone, a label tab "Receipts - me@x.com - Gmail" searched
  // subject:"Receipts" and presented "Your Receipts for Oct" as its content.
  const { isGmailThreadUrl } = require('./activeTabGate');
  const _threadAddr = (url && isGmailUrl) ? url : knownUrl;
  if (!_threadAddr || !isGmailThreadUrl(_threadAddr)) return null;
  // The TITLE must look like mail too (false = do not take the URL's word for
  // it): Chrome's "Name window…" replaces the window title with the user's own
  // label, and a mail-thread URL would otherwise search Gmail for that label.
  const subject = _gmailSubjectFromTitle(tabTitle, false);
  if (subject) {
    console.log(`[QM browserExtract] Gmail subject search: "${subject}"`);
    return await _fetchGmailThreadBySubject(subject);
  }

  return null;
}

// ── Windows ───────────────────────────────────────────────────────────────────

async function _getUrlWin(hwnd) {
  // Signed native helper first (no powershell.exe → not flagged by EDR).
  const helperUrl = await require('./uiaHelper').run('url', [String(hwnd)], { timeout: 8000 });
  if (helperUrl && (helperUrl.startsWith('http') || helperUrl.startsWith('file://'))) return helperUrl;
  // The 'url' command only accepts an address WITH its scheme, and Chrome and
  // Edge show it without one by default (Firefox trims https:// too), so it
  // often answers nothing. The 'omnibox' read — the one the favicon fetcher
  // uses — returns the address bar as typed; add the scheme back. Without this
  // a Gmail tab's thread address was never known on Windows, so the full-thread
  // read (which now requires one) never ran.
  try {
    const out = await require('./uiaHelper').run('omnibox', [String(hwnd)], { timeout: 3000, trim: false });
    if (out) {
      for (const line of String(out).trim().split('\n')) {
        const parts = line.trim().split('\t');
        if (parts[0] !== 'URL' || parts.length < 2) continue;
        const v = parts.slice(1).join('\t').trim();
        if (/^(https?:\/\/|file:\/\/)/i.test(v)) return v;
        // a bare host[/path] — never a search phrase (no spaces, has a dot or is localhost)
        if (v && !/\s/.test(v) && /^(localhost(:\d+)?|[\w-]+(\.[\w-]+)+)(:\d+)?([/?#]|$)/i.test(v)) return `https://${v}`;
      }
    }
  } catch {}
  // No PowerShell fallback — helper-only (EDR safety).
  return null;
}

/**
 * For a Windows browser-tab spec, try URL-based full extraction.
 * Returns text (PDF or Gmail thread) or null.
 *
 * @param {{ hwnd: string, tabTitle?: string }} spec
 */
async function _tryExtractFromBrowserWin(spec) {
  if (process.platform !== 'win32' || !spec?.hwnd || spec.hwnd === '0') return null;
  try {
    // The helper reads the WINDOW's address bar — its ACTIVE tab. For a pinned
    // background tab that is a different page, so the URL is only trusted when
    // the window is showing the tab that was asked for (activeTabGate). The
    // title-only Gmail path below still runs: it keys off the requested tab's
    // own title, never the active tab.
    // Check WHICH tab the window shows first — one in-process title read —
    // and skip the address-bar helper (a process spawn, up to 8 s) entirely
    // when it is not the requested tab: its URL would be thrown away anyway.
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

// ── macOS ─────────────────────────────────────────────────────────────────────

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

// URL AND title of the front window's active tab, read in ONE script so the two
// describe the same tab. The title is what lets the caller tell whether this
// active tab is the one it was asked about (activeTabGate) — the URL alone
// cannot, and a pinned background tab used to get the active tab's PDF/Gmail.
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

/**
 * For a macOS browser spec, try URL-based full extraction.
 * Returns text (PDF or Gmail thread) or null.
 *
 * @param {{ appName: string, tabTitle?: string }} spec
 */
async function _tryExtractFromBrowserMac(spec) {
  if (process.platform !== 'darwin' || !spec?.appName) return null;
  try {
    // Command-time Automation gate: if the user has never answered the
    // "QuickMind wants to control <browser>" consent, this SUMMONS the native
    // macOS Allow dialog right now — they click Allow and THIS command's
    // extraction proceeds with permission. Re-fires on every command until
    // answered; a granted state is a no-op check; a denied state falls through
    // to non-AppleScript paths (AX/screenshot) after the once-per-boot
    // Settings pointer.
    // FIRST USE: the consent dialog is summoned here, but the command no longer
    // waits up to 20 s for the click. It waits ~1.5 s (a quick "Allow" still
    // counts); unanswered, THIS command reads the page another way (Accessibility,
    // screenshot) and the next command — consent given — gets the full read.
    // No browser AppleScript is sent while consent is pending: macOS would hold
    // it until the dialog is answered.
    let consent = 'unknown';
    try { consent = await require('./automationPermission').ensureConsentInteractive(spec.appName, 1500); } catch {}
    if (consent === 'not-determined' || consent === 'denied') {
      console.log(`[QM browserExtract] Mac: ${spec.appName} not scriptable yet (${consent}) — skipping the address read`);
      return await _dispatch(null, spec.tabTitle, spec.url || null);
    }
    const active = await _getActiveTabMac(spec.appName).catch(() => null);
    let url = active ? active.url : null;
    // `active tab of front window` is the page that is SHOWING. For a pinned
    // background tab that is another page — trust its URL only when its title
    // is the requested tab's (activeTabGate). The Gmail subject path in
    // _dispatch keys off the requested tab's own title, so it still runs.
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

/**
 * URL-based full-content extraction for a browser-tab spec. Dispatches to the
 * platform URL reader internally, then runs the shared PDF/Gmail handler.
 *   Windows → spec { hwnd, tabTitle? }
 *   macOS   → spec { appName, tabTitle? }
 * @returns {Promise<string|null>}  extracted text, or null to fall through.
 */
async function tryExtractFromBrowser(spec) {
  // Rung 0: the QuickMind Connector extension — full document.body.innerText
  // of the active tab, any profile, any signed-in account, no AppleScript and
  // no "Allow JavaScript from Apple Events". Fast-timeout ask; when the
  // extension isn't installed (or its worker is asleep) this resolves null in
  // ~1s and everything below behaves exactly as before. Gated to Chromium
  // browsers — the extension answers about Chrome's active tab, so asking it
  // while the user is in Safari would return the wrong page.
  const appName = spec && (spec.appName || spec.displayName);
  if (appName && _CHROME_FAMILY.has(appName)) {
    try {
      const ext = require('./extensionBridge');
      if (ext.isConnected()) {
        const r = await ext.getActiveTabText(1200);
        // The extension only ever sees Chrome's ACTIVE tab. When a specific tab
        // was asked for (a pinned chip, or the focused window's title on the
        // hotkey path) its answer counts only if it is that tab — otherwise the
        // active page was returned labelled as the pinned one.
        if (r && r.text && r.text.trim().length > 40 && !_servesTab(spec.tabTitle, r.title)) {
          console.log(`[QM ext] active tab is "${r.title || '?'}", not "${spec.tabTitle}" — extension answer ignored`);
        } else if (r && r.text && r.text.trim().length > 40) {
          console.log(`[QM ext] active-tab text via extension: ${r.text.length} chars (${r.url ? new URL(r.url).hostname : 'no url'})`);
          return `Browser page: ${r.title || ''}\nURL: ${r.url || ''}\n\n${r.text}`;
        }
      }
      // No install prompt here — the JIT dialog for Chrome page reading is
      // the "Allow JavaScript from Apple Events" one (macCapture, fired from
      // _ensureChromeJSFromAE when DOM reading is attempted). The extension
      // stays a silent bonus path for anyone who installed it manually.
    } catch { /* bridge unavailable — fall through to the platform paths */ }
  }
  if (process.platform === 'win32')  return _tryExtractFromBrowserWin(spec);
  if (process.platform === 'darwin') return _tryExtractFromBrowserMac(spec);
  return null;
}

module.exports = { tryExtractFromBrowser };
