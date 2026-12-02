'use strict';


const kAudioObjectSystemObject                      = 1;
const kAudioObjectPropertyScopeGlobal               = 0x676C6F62;
const kAudioObjectPropertyElementMain               = 0;

const kAudioHardwarePropertyDefaultInputDevice      = 0x64496E20;
const kAudioDevicePropertyDeviceIsRunningSomewhere  = 0x676F6E65;

const kAudioHardwarePropertyProcessObjectList       = 0x70727323;
const kAudioProcessPropertyIsRunningInput           = 0x70697269;
const kAudioProcessPropertyIsRunningOutput          = 0x7069726F;
const kAudioProcessPropertyBundleID                 = 0x70626964;

const kAudioHardwarePropertyDefaultOutputDevice     = 0x644F7574;
const kAudioDevicePropertyNominalSampleRate         = 0x6E737274;
const kAudioDevicePropertyTransportType             = 0x7472616E;
const kAudioObjectPropertyName                      = 0x6C6E616D;
const kAudioDeviceTransportTypeBluetooth            = 0x626C7565;
const kAudioDeviceTransportTypeBluetoothLE          = 0x626C6561;

const kCFStringEncodingUTF8                         = 0x08000100;

let _koffi, _loaded = false;
let _AudioObjectGetPropertyData, _AudioObjectGetPropertyDataSize;
let _CFStringGetCString, _CFRelease;
let _hasProcessApi = false;

function _init() {
  if (_loaded) return true;
  if (process.platform !== 'darwin') return false;
  try { _koffi = require('koffi'); } catch { return false; }
  try {
    const ca = _koffi.load('/System/Library/Frameworks/CoreAudio.framework/CoreAudio');
    _AudioObjectGetPropertyData = ca.func('AudioObjectGetPropertyData', 'int',
      ['uint32', 'void *', 'uint32', 'void *', 'void *', 'void *']);
    _AudioObjectGetPropertyDataSize = ca.func('AudioObjectGetPropertyDataSize', 'int',
      ['uint32', 'void *', 'uint32', 'void *', 'void *']);

    const cf = _koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
    _CFStringGetCString = cf.func('CFStringGetCString', 'bool', ['intptr', 'void *', 'long', 'uint32']);
    _CFRelease          = cf.func('CFRelease', 'void', ['intptr']);

    _loaded = true;
    return true;
  } catch { return false; }
}

function _addr(selector) {
  const b = Buffer.alloc(12);
  b.writeUInt32LE(selector >>> 0, 0);
  b.writeUInt32LE(kAudioObjectPropertyScopeGlobal, 4);
  b.writeUInt32LE(kAudioObjectPropertyElementMain, 8);
  return b;
}

function _getU32(objID, selector) {
  const sz = Buffer.alloc(4); sz.writeUInt32LE(4, 0);
  const buf = Buffer.alloc(4);
  if (_AudioObjectGetPropertyData(objID, _addr(selector), 0, null, sz, buf) !== 0) return null;
  return buf.readUInt32LE(0);
}

function _getCFString(objID, selector) {
  const sz = Buffer.alloc(4); sz.writeUInt32LE(8, 0);
  const out = Buffer.alloc(8);
  if (_AudioObjectGetPropertyData(objID, _addr(selector), 0, null, sz, out) !== 0) return '';
  const ref = out.readBigUInt64LE(0);
  if (ref === 0n) return '';
  try {
    const str = Buffer.alloc(512);
    const ok = _CFStringGetCString(ref, str, 512, kCFStringEncodingUTF8);
    let s = '';
    if (ok) {
      const z = str.indexOf(0);
      s = str.toString('utf8', 0, z < 0 ? 512 : z);
    }
    return s;
  } finally {
    try { _CFRelease(ref); } catch {}
  }
}

function getActiveMicApps() {
  return _appsRunning(kAudioProcessPropertyIsRunningInput);
}

function getActiveOutputApps() {
  return _appsRunning(kAudioProcessPropertyIsRunningOutput);
}

function _appsRunning(selector) {
  if (!_init()) return null;
  try {
    const sizeBuf = Buffer.alloc(4);
    if (_AudioObjectGetPropertyDataSize(kAudioObjectSystemObject,
          _addr(kAudioHardwarePropertyProcessObjectList), 0, null, sizeBuf) !== 0) {
      _hasProcessApi = false;
      return null;
    }
    _hasProcessApi = true;
    const byteLen = sizeBuf.readUInt32LE(0);
    const count = Math.floor(byteLen / 4);
    if (count <= 0) return [];

    const listBuf = Buffer.alloc(byteLen);
    const io = Buffer.alloc(4); io.writeUInt32LE(byteLen, 0);
    if (_AudioObjectGetPropertyData(kAudioObjectSystemObject,
          _addr(kAudioHardwarePropertyProcessObjectList), 0, null, io, listBuf) !== 0) {
      return [];
    }
    const n = Math.floor(io.readUInt32LE(0) / 4);

    const out = [];
    let recording = 0;
    for (let i = 0; i < n; i++) {
      const objID = listBuf.readUInt32LE(i * 4);
      if (!objID) continue;
      if (!_getU32(objID, selector)) continue;
      recording++;
      const bundleId = _getCFString(objID, kAudioProcessPropertyBundleID);
      if (bundleId) out.push(bundleId);
    }
    if (recording > 0 && out.length === 0) return null;
    return out;
  } catch { return null; }
}

function isInputInUse() {
  if (!_init()) return false;
  try {
    const devSize = Buffer.alloc(4); devSize.writeUInt32LE(4, 0);
    const devBuf = Buffer.alloc(4);
    if (_AudioObjectGetPropertyData(kAudioObjectSystemObject,
          _addr(kAudioHardwarePropertyDefaultInputDevice), 0, null, devSize, devBuf) !== 0) return false;
    const devID = devBuf.readUInt32LE(0);
    if (!devID) return false;

    const runVal = _getU32(devID, kAudioDevicePropertyDeviceIsRunningSomewhere);
    return runVal != null && runVal !== 0;
  } catch { return false; }
}

function getDefaultOutput() {
  if (!_init()) return null;
  try {
    const id = _getU32(kAudioObjectSystemObject, kAudioHardwarePropertyDefaultOutputDevice);
    if (!id) return null;
    const sz = Buffer.alloc(4); sz.writeUInt32LE(8, 0);
    const rateBuf = Buffer.alloc(8);
    if (_AudioObjectGetPropertyData(id, _addr(kAudioDevicePropertyNominalSampleRate), 0, null, sz, rateBuf) !== 0) return null;
    const transport = _getU32(id, kAudioDevicePropertyTransportType);
    return {
      id,
      name: _getCFString(id, kAudioObjectPropertyName),
      rate: rateBuf.readDoubleLE(0),
      bluetooth: transport === kAudioDeviceTransportTypeBluetooth || transport === kAudioDeviceTransportTypeBluetoothLE,
    };
  } catch { return null; }
}

module.exports = { getActiveMicApps, getActiveOutputApps, isInputInUse, getDefaultOutput };
