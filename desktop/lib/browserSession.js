'use strict';

/**
 * browserSession.js — read the *currently open* Chromium tabs straight from the
 * browser's on-disk session file:
 *   · URL + title, so favicons can be resolved from the REAL page URL instead
 *     of guessing a domain from the title (Windows tab list);
 *   · which tabs are folded into a collapsed tab group, which no scripting
 *     interface says (macOS picker, foldedTabsMac).
 *
 * Chrome / Edge / Brave persist every open window+tab in an SNSS-format file
 * (`<profile>/Sessions/Session_<ts>`, or the legacy `<profile>/Current Session`).
 *
 * Strictly read-only: the file is never modified. Anything unexpected (wrong
 * magic, an encrypted file, a malformed record) yields an empty result, so
 * every caller falls back to what it did without the file.
 *
 * SNSS framing (little-endian), checked against files Chromium 141 wrote:
 *   header  = "SNSS" (4 bytes) + int32 version. 1 is plain; 3 is plain with a
 *             marker command (id 255, empty) after each full rewrite, and is
 *             what current Chrome writes; 2 and 4 are encrypted (not read).
 *   command = uint16 size  +  size bytes, where byte[0] = command id and the
 *             remaining (size-1) bytes are the contents.
 *   pickle  = uint32 payloadSize + payload (each field 4-byte aligned).
 * The records read here:
 *   6  UpdateTabNavigation   pickle: int32 tabId, int32 navIndex,
 *                            string virtualUrl, string16 title, …(ignored)
 *   16 TabClosed             struct: int32 tabId, (pad), int64 closeTime
 *   25 SetTabGroup           struct: int32 tabId, (pad), 16-byte group token,
 *                            bool hasGroup at byte 24, (pad) — 32 bytes
 *   27 SetTabGroupMetadata2  pickle: 16-byte group token, string16 title,
 *                            uint32 colour, bool collapsed, …(ignored)
 * The tab ids are Chrome's session ids: the same numbers its extension API and
 * its AppleScript `id of tab` report.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const KCOMMAND_UPDATE_TAB_NAVIGATION = 6;
const KCOMMAND_TAB_CLOSED = 16;
const KCOMMAND_SET_TAB_GROUP = 25;
const KCOMMAND_SET_TAB_GROUP_METADATA2 = 27;
let _tmpSeq = 0;

function _chromiumUserDataDirs() {
  if (process.platform === 'darwin') {
    const base = path.join(os.homedir(), 'Library', 'Application Support');
    return [
      path.join(base, 'Google', 'Chrome'),
      path.join(base, 'Microsoft Edge'),
      path.join(base, 'BraveSoftware', 'Brave-Browser'),
    ];
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return [
    path.join(localAppData, 'Google', 'Chrome', 'User Data'),
    path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
    path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
  ];
}

function _profileDirs(userDataDir) {
  const profiles = ['Default'];
  try {
    for (const e of fs.readdirSync(userDataDir)) {
      if (/^Profile \d+$/i.test(e)) profiles.push(e);
    }
  } catch {}
  return profiles.map(p => path.join(userDataDir, p));
}

// The current session lives in the newest Sessions/Session_<ts> (NOT Tabs_<ts>,
// which is the closed-tab restore list). Older Chrome used "Current Session".
function _sessionFilesForProfile(profileDir) {
  const files = [];
  try {
    const sessDir = path.join(profileDir, 'Sessions');
    let newest = null;
    for (const n of fs.readdirSync(sessDir)) {
      if (!/^Session_\d+$/.test(n)) continue;
      const full = path.join(sessDir, n);
      try {
        const st = fs.statSync(full);
        if (!newest || st.mtimeMs > newest.mtimeMs) newest = { full, mtimeMs: st.mtimeMs };
      } catch {}
    }
    if (newest) files.push(newest.full);
  } catch {}
  try {
    const cur = path.join(profileDir, 'Current Session');
    if (fs.existsSync(cur)) files.push(cur);
  } catch {}
  return files;
}

const _align4 = (n) => (n + 3) & ~3;

/** A pickle's fields, read in order. A read past its end throws. */
function _pickleReader(content) {
  if (content.length < 4) throw new Error('eof');
  const payloadSize = content.readUInt32LE(0);
  const data = content.subarray(4, Math.min(content.length, 4 + payloadSize));
  let p = 0;
  const need = (n) => { if (n < 0 || p + n > data.length) throw new Error('eof'); };
  const r = {
    int()  { need(4); const v = data.readInt32LE(p);  p += 4; return v; },
    uint() { need(4); const v = data.readUInt32LE(p); p += 4; return v; },
    bool() { return r.int() !== 0; },
    hex(n) { need(n); const v = data.toString('hex', p, p + n); p += _align4(n); return v; },
    str()  { const n = r.uint(); need(n); const s = data.toString('latin1', p, p + n); p += _align4(n); return s; },
    str16() { const n = r.uint(); need(n * 2); const s = data.toString('utf16le', p, p + n * 2); p += _align4(n * 2); return s; },
  };
  return r;
}

function _parseUpdateTabNavigation(content) {
  const r = _pickleReader(content);
  const tabId = r.int();
  r.int();               // navigation index
  const url = r.str();   // virtual_url spec
  const title = r.str16();
  return { tabId, url, title };
}

/**
 * The file's commands in order, [{ id, content }], or null when it is not a
 * session file this can read. A command cut short (Chrome mid-write) ends it.
 */
function _snssCommands(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf.toString('latin1', 0, 4) !== 'SNSS') { console.log('[browserSession] not an SNSS file'); return null; }
  const version = buf.readInt32LE(4);
  if (version !== 1 && version !== 3) { console.log(`[browserSession] session file version=${version} (encrypted) — not read`); return null; }
  const out = [];
  let pos = 8;
  while (pos + 2 <= buf.length) {
    const size = buf.readUInt16LE(pos);
    pos += 2;
    if (size === 0 || pos + size > buf.length) break;
    out.push({ id: buf[pos], content: buf.subarray(pos + 1, pos + size) });
    pos += size;
  }
  return out;
}

function _parseSnss(buf) {
  const out = [];
  for (const { id, content } of _snssCommands(buf) || []) {
    if (id !== KCOMMAND_UPDATE_TAB_NAVIGATION) continue;
    try {
      const { url, title } = _parseUpdateTabNavigation(content);
      if (title && /^https?:\/\//i.test(url)) out.push({ url, title });
    } catch {}
  }
  return out;
}

let _cache = null; // { ts, map }
const _CACHE_MS = 5000;

const _loose = (t) => t.replace(/[^\x20-\x7E]/g, '').trim();

/**
 * Map<title, url> for currently-open Chromium tabs. Stores each title both
 * verbatim and under a loose ASCII-only key ("~<ascii>") so it still matches
 * when UIAutomation and the session file disagree on punctuation/encoding.
 * Later navigations overwrite earlier ones (current page wins). Cached briefly.
 */
function getOpenTabUrlsByTitle() {
  if (_cache && (Date.now() - _cache.ts) < _CACHE_MS) return _cache.map;
  const map = new Map();
  let files = 0, tabs = 0;
  try {
    for (const udd of _chromiumUserDataDirs()) {
      for (const profDir of _profileDirs(udd)) {
        for (const sf of _sessionFilesForProfile(profDir)) {
          let buf = null;
          const tmp = path.join(os.tmpdir(), `qm_sess_${process.pid}_${_tmpSeq++}.bin`);
          try { fs.copyFileSync(sf, tmp); buf = fs.readFileSync(tmp); }
          catch { try { buf = fs.readFileSync(sf); } catch { buf = null; } }
          finally { try { fs.unlinkSync(tmp); } catch {} }
          if (!buf) continue;
          files++;
          for (const { url, title } of _parseSnss(buf)) {
            tabs++;
            map.set(title, url);
            const l = _loose(title);
            if (l.length >= 4) map.set('~' + l, url);
          }
        }
      }
    }
  } catch (e) { console.log('[browserSession] error:', e.message); }
  console.log(`[browserSession] parsed ${files} session file(s), ${tabs} tab navigation(s)`);
  _cache = { ts: Date.now(), map };
  return map;
}

/** Look up a UIAutomation tab title in the session map (exact, then loose). */
function urlForTitle(map, title) {
  if (!map || !title) return null;
  if (map.has(title)) return map.get(title);
  const l = _loose(title);
  if (l.length >= 4 && map.has('~' + l)) return map.get('~' + l);
  return null;
}

// ── Tabs folded into a collapsed tab group ────────────────────────────────────
// A collapsed group's tabs are open as far as Chrome is concerned: they sit in
// the tab bar, folded into the group's coloured label. Its AppleScript lists
// them with the rest and says nothing about groups, so the picker listed every
// one (2026-10-27). Chrome also shows saved groups in the bookmarks bar, so to
// the user those tabs were saved ones, like bookmarks, not open ones. The
// session file records each tab's group (25) and each group's collapsed state
// (27); the latest record wins.

const _noFragment = (u) => String(u || '').split('#')[0];

/**
 * The tabs a session file shows folded into a collapsed group, as
 * Map<tabId, Set<url>>: each with the addresses the file saw it at (no
 * #fragment), so a caller can confirm it has the same tab. null when the file
 * cannot be read.
 */
function foldedTabsFromSnss(buf) {
  const commands = _snssCommands(buf);
  if (!commands) return null;
  const groupOf = new Map();     // tab id → group token
  const collapsed = new Map();   // group token → collapsed?
  const urls = new Map();        // tab id → addresses
  for (const { id, content } of commands) {
    try {
      if (id === KCOMMAND_SET_TAB_GROUP && content.length >= 25) {
        const tabId = content.readInt32LE(0);
        if (content[24]) groupOf.set(tabId, content.toString('hex', 8, 24));
        else groupOf.delete(tabId);
      } else if (id === KCOMMAND_SET_TAB_GROUP_METADATA2) {
        const r = _pickleReader(content);
        const token = r.hex(16);
        r.str16();   // title
        r.uint();    // colour
        collapsed.set(token, r.bool());   // a record without it (Chrome < 88) throws: open
      } else if (id === KCOMMAND_UPDATE_TAB_NAVIGATION) {
        const { tabId, url } = _parseUpdateTabNavigation(content);
        if (!urls.has(tabId)) urls.set(tabId, new Set());
        urls.get(tabId).add(_noFragment(url));
      } else if (id === KCOMMAND_TAB_CLOSED && content.length >= 4) {
        const tabId = content.readInt32LE(0);
        groupOf.delete(tabId);
        urls.delete(tabId);
      }
    } catch { /* one malformed record never sinks the rest */ }
  }
  const folded = new Map();
  for (const [tabId, token] of groupOf) {
    if (collapsed.get(token) === true) folded.set(tabId, urls.get(tabId) || new Set());
  }
  return folded;
}

/**
 * Is this tab ({ tabId, url } from the browser's own tab list) folded into a
 * collapsed group? The id decides and the address confirms: an id that
 * matches by accident (a stale file, a browser whose ids mean something else)
 * leaves the tab listed.
 */
function isFoldedTab(folded, tab) {
  if (!folded || !tab || !Number.isSafeInteger(tab.tabId)) return false;
  const seen = folded.get(tab.tabId);
  if (!seen) return false;
  return !tab.url || seen.size === 0 || seen.has(_noFragment(tab.url));
}

// Where each browser keeps its profiles on macOS, under Application Support.
// Only browsers whose groups are Chromium's own tab groups: Arc, Opera and
// Vivaldi group tabs their own way.
const USER_DATA_MAC = {
  'Google Chrome': ['Google', 'Chrome'],
  'Chromium': ['Chromium'],
  'Brave Browser': ['BraveSoftware', 'Brave-Browser'],
  'Microsoft Edge': ['Microsoft Edge'],
};

const _foldedCache = new Map();   // session file → { mtimeMs, size, folded }

/**
 * Every tab of this macOS browser that is folded into a collapsed group,
 * across its profiles: Map<tabId, Set<url>>, as foldedTabsFromSnss. null when
 * no session file could be read, so the caller lists every tab as before.
 * Each profile's newest Session_ file is the running session's (Chrome starts
 * a new one at launch and on each full rewrite); tab ids are unique across a
 * browser's profiles. A file is parsed again only when it has changed.
 */
async function foldedTabsMac(appName) {
  const rel = USER_DATA_MAC[appName];
  if (process.platform !== 'darwin' || !rel) return null;
  const userData = path.join(os.homedir(), 'Library', 'Application Support', ...rel);
  const merged = new Map();
  let read = 0;
  for (const profileDir of _profileDirs(userData)) {
    for (const file of _sessionFilesForProfile(profileDir)) {
      try {
        const st = await fs.promises.stat(file);
        let hit = _foldedCache.get(file);
        if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
          hit = { mtimeMs: st.mtimeMs, size: st.size, folded: foldedTabsFromSnss(await fs.promises.readFile(file)) };
          _foldedCache.set(file, hit);
        }
        if (!hit.folded) continue;
        read++;
        for (const [tabId, seen] of hit.folded) merged.set(tabId, seen);
      } catch { /* unreadable: this file says nothing */ }
    }
  }
  return read ? merged : null;
}

module.exports = {
  getOpenTabUrlsByTitle, urlForTitle,
  foldedTabsMac, foldedTabsFromSnss, isFoldedTab,
  navigationsFromSnss: _parseSnss,
};
