'use strict';

// Get UWP app icons (SnippingTool, Photos, Spotify, etc.)
//
// Key facts discovered via debugging:
//   - The watcher CAN get the full WindowsApps path via MainModule.FileName
//   - app.getFileIcon(windowsAppsPath) returns a generic Windows icon
//   - UWP processes have MainWindowHandle = 0 (window is in ApplicationFrameHost)
//   - The encoded command approach hits Windows' 8191-char CLI limit when script is large
//
// Strategy: write PS script to a temp .ps1 file, execute with -File (no CLI length limit).
//   1. Find process by name (no MainWindowHandle filter)
//   2. QueryFullProcessImageName → full exe path
//   3. Primary: Get-AppxPackage → AppxManifest.xml → read PNG asset directly
//   4. Fallback: UIAutomation → actual HWND → WM_GETICON

const fs   = require('fs');
const path = require('path');
const os   = require('os');

// Spawn budget per process name. UWP icon extraction loads UIAutomation
// assemblies — a ~100-300ms CPU spike per PowerShell spawn. Some processes
// (e.g. the pseudo "Idle" process, or apps with no resolvable icon) always
// return null, and the caller re-requests on every focus event. Without a cap
// that re-spawned PowerShell every few seconds, starving the global input hook
// and freezing the whole machine periodically. Allow a few attempts (some UWP
// icons only resolve shortly after launch) then give up permanently.
const MAX_ICON_ATTEMPTS = 4;
const _iconMemo     = new Map(); // processName → successful result (permanent)
const _iconAttempts = new Map(); // processName → attempt count
const _iconInFlight = new Map(); // processName → in-flight Promise (dedupe)

function getIconForProcess(processName) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  if (_iconMemo.has(processName)) return Promise.resolve(_iconMemo.get(processName));
  if (_iconInFlight.has(processName)) return _iconInFlight.get(processName);
  if ((_iconAttempts.get(processName) || 0) >= MAX_ICON_ATTEMPTS) return Promise.resolve(null);

  _iconAttempts.set(processName, (_iconAttempts.get(processName) || 0) + 1);
  const p = _getIconForProcessUncached(processName).then(result => {
    if (result) _iconMemo.set(processName, result); // cache success permanently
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

  // Signed native helper only (no powershell.exe → not flagged by EDR). The
  // helper does the same Appx-manifest + WM_GETICON work, so a null result is
  // authoritative.
  const helperOut = await require('./uiaHelper').run('uwp-icon', [processName], { timeout: 15000, maxBuffer: 4 * 1024 * 1024, trim: false });
  if (helperOut !== null) return _parse(helperOut, 'helper');

  // No PowerShell fallback — helper-only (EDR safety).
  return null;
}

// Fire multiple attempts at the given delays, calling onResult on first success and stopping.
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
