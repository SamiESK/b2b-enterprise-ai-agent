'use strict';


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
  r.int();
  const url = r.str();
  const title = r.str16();
  return { tabId, url, title };
}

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

let _cache = null;
const _CACHE_MS = 5000;

const _loose = (t) => t.replace(/[^\x20-\x7E]/g, '').trim();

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

function urlForTitle(map, title) {
  if (!map || !title) return null;
  if (map.has(title)) return map.get(title);
  const l = _loose(title);
  if (l.length >= 4 && map.has('~' + l)) return map.get('~' + l);
  return null;
}


const _noFragment = (u) => String(u || '').split('#')[0];

function foldedTabsFromSnss(buf) {
  const commands = _snssCommands(buf);
  if (!commands) return null;
  const groupOf = new Map();
  const collapsed = new Map();
  const urls = new Map();
  for (const { id, content } of commands) {
    try {
      if (id === KCOMMAND_SET_TAB_GROUP && content.length >= 25) {
        const tabId = content.readInt32LE(0);
        if (content[24]) groupOf.set(tabId, content.toString('hex', 8, 24));
        else groupOf.delete(tabId);
      } else if (id === KCOMMAND_SET_TAB_GROUP_METADATA2) {
        const r = _pickleReader(content);
        const token = r.hex(16);
        r.str16();
        r.uint();
        collapsed.set(token, r.bool());
      } else if (id === KCOMMAND_UPDATE_TAB_NAVIGATION) {
        const { tabId, url } = _parseUpdateTabNavigation(content);
        if (!urls.has(tabId)) urls.set(tabId, new Set());
        urls.get(tabId).add(_noFragment(url));
      } else if (id === KCOMMAND_TAB_CLOSED && content.length >= 4) {
        const tabId = content.readInt32LE(0);
        groupOf.delete(tabId);
        urls.delete(tabId);
      }
    } catch { }
  }
  const folded = new Map();
  for (const [tabId, token] of groupOf) {
    if (collapsed.get(token) === true) folded.set(tabId, urls.get(tabId) || new Set());
  }
  return folded;
}

function isFoldedTab(folded, tab) {
  if (!folded || !tab || !Number.isSafeInteger(tab.tabId)) return false;
  const seen = folded.get(tab.tabId);
  if (!seen) return false;
  return !tab.url || seen.size === 0 || seen.has(_noFragment(tab.url));
}

const USER_DATA_MAC = {
  'Google Chrome': ['Google', 'Chrome'],
  'Chromium': ['Chromium'],
  'Brave Browser': ['BraveSoftware', 'Brave-Browser'],
  'Microsoft Edge': ['Microsoft Edge'],
};

const _foldedCache = new Map();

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
      } catch { }
    }
  }
  return read ? merged : null;
}

module.exports = {
  getOpenTabUrlsByTitle, urlForTitle,
  foldedTabsMac, foldedTabsFromSnss, isFoldedTab,
  navigationsFromSnss: _parseSnss,
};
