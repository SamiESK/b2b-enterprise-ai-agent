'use strict';


const HKEY_CURRENT_USER   = 0x80000001;
const KEY_READ            = 0x20019;
const ERROR_NO_MORE_ITEMS = 259;
const NAME_MAX            = 512;
const VALNAME             = Buffer.from('LastUsedTimeStop\0', 'utf16le');

const BASES = [
  'Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged',
  'Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone',
];

let _koffi, _advapi32, _loaded = false;
let _RegOpenKeyExW, _RegEnumKeyExW, _RegQueryValueExW, _RegCloseKey;

function _init() {
  if (_loaded) return true;
  if (process.platform !== 'win32') return false;
  try { _koffi = require('koffi'); } catch { return false; }
  try {
    _advapi32 = _koffi.load('advapi32.dll');
    _RegOpenKeyExW    = _advapi32.func('__stdcall', 'RegOpenKeyExW', 'long', ['intptr', 'void *', 'uint32', 'uint32', 'void *']);
    _RegEnumKeyExW    = _advapi32.func('__stdcall', 'RegEnumKeyExW', 'long', ['intptr', 'uint32', 'void *', 'void *', 'void *', 'void *', 'void *', 'void *']);
    _RegQueryValueExW = _advapi32.func('__stdcall', 'RegQueryValueExW', 'long', ['intptr', 'void *', 'void *', 'void *', 'void *', 'void *']);
    _RegCloseKey      = _advapi32.func('__stdcall', 'RegCloseKey', 'long', ['intptr']);
    _loaded = true;
    return true;
  } catch { return false; }
}

function _openKey(hParent, subPath) {
  const phk = Buffer.alloc(8);
  const sub = Buffer.from(subPath + '\0', 'utf16le');
  if (_RegOpenKeyExW(hParent, sub, 0, KEY_READ, phk) !== 0) return null;
  return phk.readBigInt64LE(0);
}

function _isInUse(hSub) {
  const data = Buffer.alloc(8);
  const cb = Buffer.alloc(4); cb.writeUInt32LE(8, 0);
  if (_RegQueryValueExW(hSub, VALNAME, null, null, data, cb) !== 0) return false;
  return data.readBigUInt64LE(0) === 0n;
}

function getActiveMicApps() {
  try {
    const live = require('./winMicLive').current();
    if (live !== null) { _source = 'audio engine'; return live; }
  } catch { }
  _source = 'registry';
  return _registryMicApps();
}

let _source = 'registry';
function micSource() { return _source; }

function _registryMicApps() {
  if (!_init()) return [];
  const out = [];
  for (const base of BASES) {
    const hRoot = _openKey(HKEY_CURRENT_USER, base);
    if (hRoot == null) continue;
    try {
      for (let i = 0; ; i++) {
        const nameBuf = Buffer.alloc(NAME_MAX * 2);
        const cch = Buffer.alloc(4); cch.writeUInt32LE(NAME_MAX, 0);
        const rc = _RegEnumKeyExW(hRoot, i, nameBuf, cch, null, null, null, null);
        if (rc === ERROR_NO_MORE_ITEMS || rc !== 0) break;
        const len = cch.readUInt32LE(0);
        const name = nameBuf.toString('utf16le', 0, len * 2);
        const hSub = _openKey(hRoot, name);
        if (hSub == null) continue;
        try { if (_isInUse(hSub)) out.push(name); }
        finally { _RegCloseKey(hSub); }
      }
    } finally { _RegCloseKey(hRoot); }
  }
  return out;
}

const CONSENT_VALNAME = Buffer.from('Value\0', 'utf16le');

function _consentAt(base) {
  const hk = _openKey(HKEY_CURRENT_USER, base);
  if (hk === null) return null;
  try {
    const data = Buffer.alloc(64);
    const cb = Buffer.alloc(4); cb.writeUInt32LE(64, 0);
    if (_RegQueryValueExW(hk, CONSENT_VALNAME, null, null, data, cb) !== 0) return null;
    const s = data.toString('utf16le', 0, cb.readUInt32LE(0)).replace(/\0.*$/, '');
    return s === 'Allow' ? 'Allow' : s === 'Deny' ? 'Deny' : null;
  } finally { try { _RegCloseKey(hk); } catch {} }
}

function getMicConsent() {
  if (!_init()) return 'unknown';
  try {
    let sawAny = false;
    for (const base of BASES) {
      const v = _consentAt(base);
      if (v === 'Deny') return 'denied';
      if (v) sawAny = true;
    }
    return sawAny ? 'granted' : 'unknown';
  } catch { return 'unknown'; }
}

module.exports = { getActiveMicApps, getMicConsent, micSource };
