'use strict';


const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

let _exePath;

function exePath() {
  if (_exePath !== undefined) return _exePath;
  if (process.platform !== 'win32') return (_exePath = '');

  const candidates = [];
  try {
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'QuickMindUIA.exe'));
  } catch { }
  candidates.push(path.join(__dirname, '..', 'native', 'uia', 'QuickMindUIA.exe'));

  for (const c of candidates) {
    try { if (fs.existsSync(c)) return (_exePath = c); } catch { }
  }
  return (_exePath = '');
}

function available() {
  return process.env.QM_NO_UIA_HELPER ? false : !!exePath();
}

function run(command, args = [], opts = {}) {
  const exe = exePath();
  if (!exe || process.env.QM_NO_UIA_HELPER) return Promise.resolve(null);
  const { timeout = 2000, maxBuffer = 64 * 1024, trim = true } = opts;
  return new Promise(resolve => {
    execFile(exe, [command, ...args], { timeout, windowsHide: true, maxBuffer }, (err, stdout, stderr) => {
      try {
        const e = stderr == null ? '' : String(stderr).trim();
        if (e) console.log(`[uia:${command}] ${e}`);
      } catch {}
      if (err) return resolve(null);
      const out = stdout == null ? '' : String(stdout);
      resolve(trim ? out.trim() : out);
    });
  });
}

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
      if (buf.length > maxBuffered) buf = '';
    },
    flush() {
      const rest = buf;
      buf = '';
      if (rest) emit(rest);
    },
  };
}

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
