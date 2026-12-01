'use strict';

/**
 * uiaHelper.js — run the signed native UI Automation helper (QuickMindUIA.exe)
 * instead of spawning powershell.exe for UIA reads.
 *
 * The helper is a tiny, signed, first-party .NET exe (see native/uia/ and
 * scripts/build-uia-helper.js) that performs the exact same UI Automation calls
 * the old inline PowerShell did — but as a single trusted binary, so the EDR
 * "PowerShell Semicolon Command Chaining" detection no longer fires.
 *
 * Callers should try run(...) first and fall back to their existing PowerShell
 * path when it returns null (helper missing in dev, non-Windows, or it errored)
 * — so behaviour is unchanged when the helper isn't available, and identical
 * (same UIA API) when it is.
 */

const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

let _exePath; // cached: string path, or '' if not found

// Locate QuickMindUIA.exe. In a packaged build it's an extraResource at the
// resources root; in dev it's the compiled exe in native/uia/.
function exePath() {
  if (_exePath !== undefined) return _exePath;
  if (process.platform !== 'win32') return (_exePath = '');

  const candidates = [];
  try {
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'QuickMindUIA.exe'));
  } catch { /* not in electron */ }
  candidates.push(path.join(__dirname, '..', 'native', 'uia', 'QuickMindUIA.exe'));

  for (const c of candidates) {
    try { if (fs.existsSync(c)) return (_exePath = c); } catch { /* ignore */ }
  }
  return (_exePath = '');
}

function available() {
  return process.env.QM_NO_UIA_HELPER ? false : !!exePath();
}

/**
 * Run a helper command. Resolves to the trimmed stdout string on success
 * (possibly ''), or null if the helper is unavailable or errored — in which
 * case the caller should fall back to its PowerShell path.
 * @param {string} command e.g. 'selected-text'
 * @param {string[]} args  command arguments
 * @param {{timeout?:number, maxBuffer?:number, trim?:boolean}} [opts]
 * @returns {Promise<string|null>}
 */
function run(command, args = [], opts = {}) {
  const exe = exePath();
  if (!exe || process.env.QM_NO_UIA_HELPER) return Promise.resolve(null);
  const { timeout = 2000, maxBuffer = 64 * 1024, trim = true } = opts;
  return new Promise(resolve => {
    execFile(exe, [command, ...args], { timeout, windowsHide: true, maxBuffer }, (err, stdout, stderr) => {
      // Surface helper diagnostics (the exe writes debug info to stderr). Low
      // volume; only non-empty lines are logged.
      try {
        const e = stderr == null ? '' : String(stderr).trim();
        if (e) console.log(`[uia:${command}] ${e}`);
      } catch {}
      if (err) return resolve(null); // signal "fall back to PowerShell"
      const out = stdout == null ? '' : String(stdout);
      resolve(trim ? out.trim() : out);
    });
  });
}

/**
 * Split a byte stream into complete lines, tolerating partial chunks. Returns
 * { push(chunk), flush() }: push emits every complete line it can, flush emits
 * whatever is left (the last line of a process that exited without a newline).
 * Pure, so the watch reader's line handling is unit-testable without an exe.
 */
function createLineReader(onLine, { maxBuffered = 4 * 1024 * 1024 } = {}) {
  let buf = '';
  const emit = (line) => {
    const raw = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!raw.trim()) return;
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    try { onLine(parsed, raw); } catch {}
  };
  return {
    push(chunk) {
      buf += String(chunk);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        emit(line);
      }
      // A line that never ends is a runaway, not data — drop it rather than grow.
      if (buf.length > maxBuffered) buf = '';
    },
    flush() {
      const rest = buf;
      buf = '';
      if (rest) emit(rest);
    },
  };
}

/**
 * Spawn a LONG-RUNNING helper command that emits one JSON line per event
 * (e.g. `speakers-watch`), instead of one exec per poll. Each stdout line is
 * parsed and handed to onLine(parsedOrNull, rawLine); stderr lines are logged
 * like run() does. onExit({ code, signal, stopped }) fires exactly once.
 *
 * Returns { stop(), alive(), pid } — stop() ends stdin (the helper's watch
 * loops exit on EOF) and kills the process after `graceMs` if it is still
 * around — or null when the helper is unavailable (dev without the exe,
 * non-Windows, QM_NO_UIA_HELPER), in which case the caller falls back to run().
 * Never throws.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{onLine?: Function, onExit?: Function, graceMs?: number}} [opts]
 */
function spawnWatch(command, args = [], opts = {}) {
  const exe = exePath();
  if (!exe || process.env.QM_NO_UIA_HELPER) return null;
  const { onLine, onExit, graceMs = 1500 } = opts;
  let child;
  try {
    child = spawn(exe, [command, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    try { console.log(`[uia:${command}] spawn failed: ${e && e.message}`); } catch {}
    return null;
  }
  let stopped = false, exited = false, killTimer = null;
  const reader = createLineReader((parsed, raw) => { if (onLine) onLine(parsed, raw); });
  const finish = (code, signal) => {
    if (exited) return;
    exited = true;
    if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    reader.flush();
    try { if (onExit) onExit({ code, signal, stopped }); } catch {}
  };
  try {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => reader.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      try {
        const e = String(d).trim();
        if (e) console.log(`[uia:${command}] ${e}`);
      } catch {}
    });
    child.stdin.on('error', () => {});
    child.on('error', (err) => {
      try { console.log(`[uia:${command}] process error: ${err && err.message}`); } catch {}
      finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
  } catch {
    try { child.kill(); } catch {}
    return null;
  }
  return {
    pid: child.pid,
    alive() { return !exited; },
    stop() {
      if (stopped) return;
      stopped = true;
      try { child.stdin.end(); } catch {}
      if (!exited) {
        killTimer = setTimeout(() => { if (!exited) { try { child.kill(); } catch {} } }, graceMs);
        if (killTimer.unref) killTimer.unref();
      }
    },
  };
}

module.exports = { available, run, exePath, spawnWatch, createLineReader };
