'use strict';

/**
 * Main side of the file reader. Attached files are read in their own utility
 * process (fileParseWorker.js), so nothing about a file can block the main
 * process's thread. That thread runs every window and the global input hook:
 * reading a PDF on it (pdf.js's first load alone held it about 1.7 s) brought
 * up the beachball the first time a file was attached from the strip, and the
 * cursor stalled with it (2026-10-22).
 *
 * One process, started on first use or by warm() (the file picker calls that
 * as it opens, so pdf.js has loaded by the time a file is chosen), stopped
 * after IDLE_STOP_MS without work. A file that takes longer than
 * PARSE_TIMEOUT_MS is given up on and the process restarted. Only when the
 * process cannot be started at all is a file read in this process, the old
 * way, so attaching still works.
 */

const pathMod = require('path');

const PARSE_TIMEOUT_MS = 60_000;
const IDLE_STOP_MS = 5 * 60_000;

function createFileParseHost({ fork, parseInProcess, workerPath, setTimer = setTimeout, clearTimer = clearTimeout, log = console }) {
  let child = null;
  let nextId = 1;
  const pending = new Map();   // id → { resolve, reject, timer }
  let idleTimer = null;

  const stop = (why) => {
    if (!child) return;
    const c = child;
    child = null;
    try { c.kill(); } catch { /* already gone */ }
    log.log(`[file-reader] stopped (${why})`);
  };

  const armIdle = () => {
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = setTimer(() => { if (!pending.size) stop('idle'); }, IDLE_STOP_MS);
    if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
  };

  const start = () => {
    if (child) return child;
    const c = fork(workerPath);
    child = c;
    c.on('message', (msg) => {
      const p = msg && pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimer(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || "Couldn't read this file."));
      armIdle();
    });
    c.on('exit', (code) => {
      if (child === c) child = null;
      // Whatever was still being read went with it.
      for (const p of pending.values()) {
        clearTimer(p.timer);
        p.reject(new Error("Couldn't read this file: the file reader stopped. Try attaching it again."));
      }
      pending.clear();
      log.log(`[file-reader] exited (code ${code})`);
    });
    log.log('[file-reader] started');
    return c;
  };

  return {
    /** Start the process and load pdf.js now, ahead of a file being chosen. */
    warm() {
      try { start().postMessage({ type: 'warm' }); armIdle(); }
      catch (e) { log.warn('[file-reader] could not start:', e?.message); }
    },

    /** The parse-file result for a checked path, read in the file reader. */
    parse(filePath, resolved) {
      let c;
      try { c = start(); }
      catch (e) {
        log.warn('[file-reader] could not start; reading in the main process:', e?.message);
        return parseInProcess(filePath, resolved);
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimer(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(new Error('This file took too long to read. Try a smaller file.'));
          stop('a file took too long');   // and any other reads with it (on exit)
        }, PARSE_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        c.postMessage({ id, filePath, resolved });
      });
    },

    stop,
  };
}

// The app's one file reader, an Electron utility process. Its console output
// goes to the main process's log (quickmind.log), where file reading always
// logged.
let _host = null;
function _appHost() {
  if (_host) return _host;
  _host = createFileParseHost({
    workerPath: pathMod.join(__dirname, 'fileParseWorker.js'),
    fork: (modulePath) => {
      const { utilityProcess } = require('electron');
      const c = utilityProcess.fork(modulePath, [], { serviceName: 'QuickMind File Reader', stdio: 'pipe' });
      const relay = (write) => (chunk) => { try { write(String(chunk)); } catch { /* log closed */ } };
      if (c.stdout) c.stdout.on('data', relay((s) => process.stdout.write(s)));
      if (c.stderr) c.stderr.on('data', relay((s) => process.stderr.write(s)));
      return c;
    },
    parseInProcess: (filePath, resolved) => require('./fileParse').parseFileAt(filePath, resolved),
  });
  return _host;
}

module.exports = {
  createFileParseHost,
  PARSE_TIMEOUT_MS,
  IDLE_STOP_MS,
  warm: () => _appHost().warm(),
  parse: (filePath, resolved) => _appHost().parse(filePath, resolved),
};
