'use strict';
/**
 * start-all.js — starts the QuickMind server then Electron in one command.
 *
 * 1. Spawns `node server/index.js` from the repo root
 * 2. Waits up to 5s for the server to print "listening" before launching Electron
 * 3. When Electron exits, kills the server and exits cleanly
 */
const { spawn } = require('child_process');
const path = require('path');

// `npm start -- --devtools` → enable renderer DevTools + console forwarding.
// The spawned Electron inherits process.env, so setting it here is enough
// (see QM_DEVTOOLS handling in desktop/main.js).
if (process.argv.includes('--devtools')) {
  process.env.QM_DEVTOOLS = '1';
  console.log('[start-all] QM_DEVTOOLS enabled — renderer DevTools + console forwarding on');
}

const ROOT = path.resolve(__dirname, '..', '..');
const DESKTOP = path.resolve(__dirname, '..');
const SERVER_READY_TIMEOUT_MS = 5000;

// ── macOS: make sure the dev Electron bundle says "QuickMind", every start ──
// patch-electron-icon.js is wired to postinstall, but that only fires on
// `npm install` — a node_modules that predates the script (or a re-downloaded
// Electron) stays branded "Electron" in the Dock until the next full install.
// The patch is byte-idempotent (it never rewrites an already-patched bundle,
// preserving its TCC identity), so running it on every start is free.
if (process.platform === 'darwin') {
  // Child process, not require(): the patch script process.exit()s on its
  // skip paths, which would take start-all down with it.
  try {
    require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'patch-electron-icon.js')], { stdio: 'inherit' });
  } catch (e) { console.warn('[start-all] electron icon patch failed:', e.message); }
}

// ── Dev-only: load local code-signing credentials so `npm start` signs the UIA ──
// helper too (CI signs via repo secrets; dev has no env, so the helper ships
// UNSIGNED and CrowdStrike's ML can quarantine it). Put your Azure Trusted
// Signing values in desktop/.env.signing (gitignored) as KEY=VALUE lines:
//   AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET,
//   TRUSTED_SIGNING_ENDPOINT, TRUSTED_SIGNING_ACCOUNT, TRUSTED_SIGNING_PROFILE,
//   TRUSTED_SIGNING_DLIB (path to Azure.CodeSigning.Dlib.dll)
// Existing real env vars / CI always win — this only fills in what's unset.
// After creating the file, delete native/uia/QuickMindUIA.exe once so the next
// start rebuilds AND signs it (the stale check below skips an up-to-date exe).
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

// ── Best-effort: build the native UIA helper so dev uses it instead of PowerShell ──
// Reading app/browser-tab text via the signed first-party helper is what keeps EDR
// from flagging us (spawning powershell.exe trips its detections). `npm start`
// normally skips this (only packaged builds run build:uia), which silently falls
// back to PowerShell in dev — so build it here when missing or when the source
// changed. No-ops on non-Windows; never blocks startup if compilation fails.
(function buildUiaHelperIfStale() {
  if (process.platform !== 'win32') return;
  try {
    const fs = require('fs');
    const crypto = require('crypto');
    const src  = path.join(DESKTOP, 'native', 'uia', 'QuickMindUIA.cs');
    const exe  = path.join(DESKTOP, 'native', 'uia', 'QuickMindUIA.exe');
    const hashFile = exe + '.srchash';
    // CONTENT-based staleness, not mtime: OneDrive/Dropbox sync rewrites file
    // timestamps, which made the old `src.mtime > exe.mtime` check skip rebuilds
    // (the .exe looked "newer" than the .cs) and silently ship a stale helper.
    // Hash the source and rebuild whenever it differs from what produced the exe.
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

// ── WHO HAS THE PORT ──────────────────────────────────────────────────────────
//
// `EADDRINUSE 0.0.0.0:5000`, over and over, with a stack trace arriving ~13
// seconds in (migrations run before listen, so a doomed server still does all
// the DB work first). Two things cause it and they need opposite fixes, so the
// launcher identifies the holder instead of guessing:
//
//   · OUR OWN ORPHAN. The exit path below used to `server.kill()` and then
//     `process.exit(0)` in the same tick. SIGTERM starts the server's graceful
//     drain — which is allowed to take up to 15 seconds (server/index.js) —
//     while the launcher that was supposed to wait for it has already gone. The
//     server keeps the port for the rest of that drain with no parent left, and
//     a dev loop restarts well inside 15s. That is the "why do I KEEP getting
//     this": it is not random, it is every quick restart. Reclaimed
//     automatically here, because it is unambiguously ours.
//
//   · SOMETHING ELSE, and on macOS it is usually AirPlay Receiver — Control
//     Center listens on 5000 by default. Never killed: reported, with the two
//     real fixes (turn the receiver off, or run on another port).
//
// The port has to be resolved the same way the SERVER resolves it, or the
// preflight reports on a port nothing was going to bind. The server reads the
// repo .env through dotenv; this launcher does not load it, so it parses the
// same file. Getting this wrong is not harmless — it warned "the server will
// fail to bind" about AirPlay on 5000 while the server bound 5050 and ran fine.
const PORT = (() => {
  if (process.env.PORT) return parseInt(process.env.PORT, 10);
  try {
    const env = require('fs').readFileSync(path.join(__dirname, '..', '..', '.env'), 'utf8');
    const m = env.match(/^[ \t]*PORT[ \t]*=[ \t]*(\d+)/m);
    if (m) return parseInt(m[1], 10);
  } catch { /* no .env, or unreadable — the default below is the same one config.js uses */ }
  return 5050;   // keep in step with server/config.js
})();

function listenerPids(port) {
  const { execFileSync } = require('child_process');
  const run = (cmd, args) => {
    try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return ''; }   // lsof exits 1 when nothing matches — that is "free", not an error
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
    // OURS: a node running this repo's server entry point. Nothing else can
    // match that, so taking it back needs no confirmation.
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
  // A SIGKILLed listener releases the socket almost immediately, but "almost"
  // is not "before the next syscall" — give the kernel a beat rather than
  // racing it into a second EADDRINUSE. Atomics.wait rather than `sleep`(1):
  // this has to work on Windows too, and everything above already does.
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); } catch {}
})();

// ── The local server's background jobs only when the app uses it ──────────────
// Electron talks to API_BASE_URL (the repo .env, which both read). When that
// is the real API, this local server serves nothing, yet its scheduled-task
// runner still woke every minute against the .env's database: either one a
// laptop cannot reach ("Scheduled task tick failed" every minute, 2026-10-22)
// or a real one, where it would run people's tasks with whatever code is
// checked out. So it runs only when the app talks to this server. An explicit
// SCHEDULED_TASKS_DISABLED in the environment still wins.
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
  try { host = new URL(API_BASE).host; } catch { /* print it as written */ }
  console.log(`[start-all] the app talks to ${host}, not this local server: its scheduled tasks are off`);
}

// ── Start server ──────────────────────────────────────────────────────────────
const server = spawn('node', ['server/index.js'], {
  cwd: ROOT,
  env: serverEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});

// Forward server output and watch for "listening" signal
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

// ── Wait for server ready, then launch Electron ───────────────────────────────
let electronStarted = false;

function launchElectron() {
  if (electronStarted) return;
  electronStarted = true;

  // ── QM_TCC_DETACHED=1 — launch via `open` so mac-native can get Speech ──────
  // macOS attributes a spawned process's TCC (Speech, mic) to the RESPONSIBLE
  // process, and for anything started from a terminal that is the terminal's
  // owning app (VS Code / Terminal.app) — which has no Speech usage string. So
  // `npm run start:fresh` from a terminal makes the mac-native transcriber
  // SIGABRT on Speech and every meeting falls back to the windowed whisper
  // engine. Launching the SAME dev build through LaunchServices (`open`) makes
  // the Electron.app its OWN responsible process — it carries the usage strings
  // (patch-electron-icon.js) and a valid signature — so mac-native runs, which
  // is Apple's streaming recogniser (word-by-word live text, far better on
  // compressed audio). Trade-off: the app's stdout no longer lands in this
  // terminal (use Console.app or the app's own log). `-nW`: new instance, and
  // WAIT for it to exit so the server still shuts down cleanly below.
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

/**
 * Take the server down and WAIT for it, then exit.
 *
 * THE ORPHAN FACTORY, and the whole reason port 5000 kept coming back: this
 * used to be `server.kill(); process.exit(0)` on one line. SIGTERM does not
 * stop the server, it starts a graceful drain that server/index.js allows up
 * to 15 seconds to finish — and `process.exit` then removed the only parent
 * that was going to wait for it. The server held the port for the rest of that
 * drain with nobody left watching, and a dev restart lands well inside 15s.
 *
 * Dev has no reason to wait out a production drain (that guarantee exists for
 * ECS deploys), so: ask nicely, escalate fast, and only leave once the socket
 * is actually gone.
 */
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

// ── Cleanup on parent exit ────────────────────────────────────────────────────
// Ctrl+C came through here and had the same exit-before-the-child race, which
// is the path most dev restarts actually take.
process.on('SIGINT',  () => stopServerThenExit(0));
process.on('SIGTERM', () => stopServerThenExit(0));
