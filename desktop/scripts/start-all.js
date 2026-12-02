'use strict';
const { spawn } = require('child_process');
const path = require('path');

if (process.argv.includes('--devtools')) {
  process.env.QM_DEVTOOLS = '1';
  console.log('[start-all] QM_DEVTOOLS enabled — renderer DevTools + console forwarding on');
}

const ROOT = path.resolve(__dirname, '..', '..');
const DESKTOP = path.resolve(__dirname, '..');
const SERVER_READY_TIMEOUT_MS = 5000;

if (process.platform === 'darwin') {
  try {
    require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'patch-electron-icon.js')], { stdio: 'inherit' });
  } catch (e) { console.warn('[start-all] electron icon patch failed:', e.message); }
}

(function loadSigningEnv() {
  try {
    const fs = require('fs');
    const file = path.join(DESKTOP, '.env.signing');
    if (!fs.existsSync(file)) return;
    let loaded = 0;
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) { process.env[key] = val; loaded++; }
    }
    if (loaded) console.log(`[start-all] loaded ${loaded} signing var(s) from .env.signing`);
  } catch (e) {
    console.warn('[start-all] could not read .env.signing:', e.message);
  }
})();

// changed. No-ops on non-Windows; never blocks startup if compilation fails.
(function buildUiaHelperIfStale() {
  if (process.platform !== 'win32') return;
  try {
    const fs = require('fs');
    const crypto = require('crypto');
    const src  = path.join(DESKTOP, 'native', 'uia', 'QuickMindUIA.cs');
    const exe  = path.join(DESKTOP, 'native', 'uia', 'QuickMindUIA.exe');
    const hashFile = exe + '.srchash';
    const srcHash = fs.existsSync(src)
      ? crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex') : '';
    let builtHash = '';
    try { builtHash = fs.readFileSync(hashFile, 'utf8').trim(); } catch {}
    const stale = !fs.existsSync(exe) || (srcHash && srcHash !== builtHash);
    if (!stale) return;
    console.log('[start-all] building native UIA helper (source changed)…');
    require('child_process').execFileSync(
      'node', [path.join(DESKTOP, 'scripts', 'build-uia-helper.js')], { stdio: 'inherit' });
    try { if (srcHash) fs.writeFileSync(hashFile, srcHash); } catch {}
  } catch (e) {
    console.warn('[start-all] UIA helper build failed — will fall back to PowerShell:', e.message);
  }
})();

const PORT = (() => {
  if (process.env.PORT) return parseInt(process.env.PORT, 10);
  try {
    const env = require('fs').readFileSync(path.join(__dirname, '..', '..', '.env'), 'utf8');
    const m = env.match(/^[ \t]*PORT[ \t]*=[ \t]*(\d+)/m);
    if (m) return parseInt(m[1], 10);
  } catch { }
  return 5050;
})();

function listenerPids(port) {
  const { execFileSync } = require('child_process');
  const run = (cmd, args) => {
    try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return ''; }
  };
  if (process.platform === 'win32') {
    return [...new Set(run('netstat', ['-ano'])
      .split(/\r?\n/)
      .filter(l => /LISTENING/.test(l) && new RegExp(`[:.]${port}\\s`).test(l))
      .map(l => l.trim().split(/\s+/).pop())
      .filter(p => /^\d+$/.test(p) && p !== '0'))];
  }
  return [...new Set(run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])
    .split(/\s+/).filter(Boolean))];
}

function describePid(pid) {
  const { execFileSync } = require('child_process');
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return (out.split('","')[0] || '').replace(/"/g, '').trim();
    }
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

(function reclaimPort() {
  const pids = listenerPids(PORT);
  if (!pids.length) return;
  for (const pid of pids) {
    const desc = describePid(pid);
    const mine = /server[/\\]index\.js/.test(desc);
    if (mine) {
      console.log(`[start-all] port ${PORT} held by an orphaned dev server (pid ${pid}) — reclaiming it`);
      try { process.kill(Number(pid), 'SIGKILL'); } catch (e) {
        console.warn(`[start-all] could not kill pid ${pid}: ${e.message}`);
      }
      continue;
    }
    console.warn(`[start-all] port ${PORT} is held by something that is NOT QuickMind (pid ${pid}):`);
    console.warn(`[start-all]   ${desc || '(could not read the command line)'}`);
    if (process.platform === 'darwin' && /ControlCe|AirPlay/i.test(desc)) {
      console.warn('[start-all]   That is macOS AirPlay Receiver, which has owned 5000 since');
      console.warn('[start-all]   Monterey. The project default moved to 5050 for exactly this —');
      console.warn('[start-all]   something is pinning PORT=5000 (check .env).');
    } else {
      console.warn(`[start-all]   Free it, or start on another port:  PORT=5050 npm start`);
    }
    console.warn('[start-all] The server will fail to bind. Electron still runs — it talks to');
    console.warn('[start-all] API_BASE_URL, not to this local server.');
  }
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); } catch {}
})();

function envFileValue(name) {
  try {
    const env = require('fs').readFileSync(path.join(ROOT, '.env'), 'utf8');
    const m = env.match(new RegExp(`^[ \\t]*${name}[ \\t]*=[ \\t]*([^\\s#]+)`, 'm'));
    return m ? m[1].replace(/^["']|["']$/g, '') : null;
  } catch { return null; }
}
const API_BASE = process.env.API_BASE_URL || envFileValue('API_BASE_URL') || `http://localhost:${PORT}`;
const APP_USES_LOCAL_SERVER = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(API_BASE);
const serverEnv = { ...process.env };
if (!APP_USES_LOCAL_SERVER && serverEnv.SCHEDULED_TASKS_DISABLED === undefined) {
  serverEnv.SCHEDULED_TASKS_DISABLED = '1';
  let host = API_BASE;
  try { host = new URL(API_BASE).host; } catch { }
  console.log(`[start-all] the app talks to ${host}, not this local server: its scheduled tasks are off`);
}

const server = spawn('node', ['server/index.js'], {
  cwd: ROOT,
  env: serverEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});

server.stdout.on('data', chunk => {
  process.stdout.write(chunk);
  if (!electronStarted && /listen/i.test(chunk.toString())) {
    launchElectron();
  }
});
server.stderr.on('data', chunk => process.stderr.write(chunk));

server.on('error', err => {
  console.error('[start-all] Failed to start server:', err.message);
  process.exit(1);
});

server.on('close', code => {
  if (code !== 0 && code !== null) {
    console.error(`[start-all] Server exited with code ${code}`);
  }
});

let electronStarted = false;

function launchElectron() {
  if (electronStarted) return;
  electronStarted = true;

  if (process.env.QM_TCC_DETACHED === '1') {
    const appPath = path.join(DESKTOP, 'node_modules', 'electron', 'dist', 'Electron.app');
    console.log('[start-all] launching detached via `open` (QM_TCC_DETACHED) so mac-native can access Speech; logs go to Console.app');
    const electron = spawn('open', ['-nW', appPath, '--args', DESKTOP], { stdio: 'inherit' });
    electron.on('error', err => { console.error('[start-all] Failed to open Electron:', err.message); stopServerThenExit(1); });
    electron.on('close', () => stopServerThenExit(0));
    return;
  }

  const electron = spawn('electron', ['.'], {
    cwd: DESKTOP,
    stdio: 'inherit',
    shell: true,
  });

  electron.on('error', err => {
    console.error('[start-all] Failed to start Electron:', err.message);
    stopServerThenExit(1);
  });

  electron.on('close', () => stopServerThenExit(0));
}

let stopping = false;
function stopServerThenExit(code) {
  if (stopping) return;
  stopping = true;
  if (server.exitCode !== null || server.signalCode !== null) process.exit(code);

  const done = () => { clearTimeout(hard); process.exit(code); };
  server.once('exit', done);
  try { server.kill('SIGTERM'); } catch {}
  const hard = setTimeout(() => {
    console.warn('[start-all] server still draining — killing it so the port is free for the next start');
    try { server.kill('SIGKILL'); } catch {}
    setTimeout(() => process.exit(code), 250);
  }, 2000);
}

// Fallback: launch Electron after timeout even if "listening" wasn't detected
const fallback = setTimeout(() => {
  if (!electronStarted) {
    console.log('[start-all] Server ready timeout — launching Electron anyway');
    launchElectron();
  }
}, SERVER_READY_TIMEOUT_MS);
fallback.unref();

process.on('SIGINT',  () => stopServerThenExit(0));
process.on('SIGTERM', () => stopServerThenExit(0));
