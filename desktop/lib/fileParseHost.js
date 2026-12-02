'use strict';


const pathMod = require('path');

const PARSE_TIMEOUT_MS = 60_000;
const IDLE_STOP_MS = 5 * 60_000;

function createFileParseHost({ fork, parseInProcess, workerPath, setTimer = setTimeout, clearTimer = clearTimeout, log = console }) {
  let child = null;
  let nextId = 1;
  const pending = new Map();
  let idleTimer = null;

  const stop = (why) => {
    if (!child) return;
    const c = child;
    child = null;
    try { c.kill(); } catch { }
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
    warm() {
      try { start().postMessage({ type: 'warm' }); armIdle(); }
      catch (e) { log.warn('[file-reader] could not start:', e?.message); }
    },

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
          stop('a file took too long');
        }, PARSE_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        c.postMessage({ id, filePath, resolved });
      });
    },

    stop,
  };
}

let _host = null;
function _appHost() {
  if (_host) return _host;
  _host = createFileParseHost({
    workerPath: pathMod.join(__dirname, 'fileParseWorker.js'),
    fork: (modulePath) => {
      const { utilityProcess } = require('electron');
      const c = utilityProcess.fork(modulePath, [], { serviceName: 'QuickMind File Reader', stdio: 'pipe' });
      const relay = (write) => (chunk) => { try { write(String(chunk)); } catch { } };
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
