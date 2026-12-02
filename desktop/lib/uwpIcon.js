'use strict';


const fs   = require('fs');
const path = require('path');
const os   = require('os');

const MAX_ICON_ATTEMPTS = 4;
const _iconMemo     = new Map();
const _iconAttempts = new Map();
const _iconInFlight = new Map();

function getIconForProcess(processName) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  if (_iconMemo.has(processName)) return Promise.resolve(_iconMemo.get(processName));
  if (_iconInFlight.has(processName)) return _iconInFlight.get(processName);
  if ((_iconAttempts.get(processName) || 0) >= MAX_ICON_ATTEMPTS) return Promise.resolve(null);

  _iconAttempts.set(processName, (_iconAttempts.get(processName) || 0) + 1);
  const p = _getIconForProcessUncached(processName).then(result => {
    if (result) _iconMemo.set(processName, result);
    _iconInFlight.delete(processName);
    return result;
  }).catch(() => {
    _iconInFlight.delete(processName);
    return null;
  });
  _iconInFlight.set(processName, p);
  return p;
}

async function _getIconForProcessUncached(processName) {
  if (process.platform !== 'win32') return null;

  const _parse = (out, src) => {
    if (!out || !out.trim()) return null;
    const line = out.trim().split('\n')[0].trim();
    console.log(`[uwpIcon] ${src} output (first 120): "${line.substring(0, 120)}"`);
    const tab = line.indexOf('\t');
    if (tab < 0) {
      const b64 = line;
      const ok = b64.length > 100;
      console.log(`[uwpIcon] No tab. b64.length=${b64.length} → ${ok ? 'OK' : 'null'}`);
      return ok ? { iconDataUrl: `data:image/png;base64,${b64}`, fullExePath: null } : null;
    }
    const fullExePath = line.substring(0, tab).trim() || null;
    const b64         = line.substring(tab + 1).trim();
    const ok = b64.length > 100;
    console.log(`[uwpIcon] fullExePath="${fullExePath}" b64.length=${b64.length} → ${ok ? 'OK' : 'null'}`);
    return ok ? { iconDataUrl: `data:image/png;base64,${b64}`, fullExePath } : null;
  };

  const helperOut = await require('./uiaHelper').run('uwp-icon', [processName], { timeout: 15000, maxBuffer: 4 * 1024 * 1024, trim: false });
  if (helperOut !== null) return _parse(helperOut, 'helper');

  return null;
}

function getIconForProcessContinuous(processName, onResult, delays) {
  const d = delays || [300, 1500, 3500, 7000];
  let attempt = 0;
  let resolved = false;
  function tryOnce() {
    setTimeout(async () => {
      if (resolved) return;
      const result = await getIconForProcess(processName).catch(() => null);
      if (resolved) return;
      if (result) {
        resolved = true;
        onResult(result);
        return;
      }
      attempt++;
      if (attempt < d.length) tryOnce();
    }, d[attempt] || 0);
  }
  tryOnce();
}

module.exports = { getIconForProcess, getIconForProcessContinuous };
