'use strict';

/**
 * axHost.js — main side of the macOS Accessibility walk. The walk itself
 * (axCore.js) runs on a worker thread of its own (axWorker.js).
 *
 * WHY A THREAD. Every attribute the walk reads is a message to the meeting
 * app, answered on that app's main thread, and a meeting window is hundreds of
 * elements — a browser's call page thousands. On the main process's thread,
 * which runs every window and the global input hook, a walk froze QuickMind for
 * its length once a second for the whole meeting, and a browser busy painting a
 * call made each message slower still. On its own thread a walk costs the app
 * nothing it can feel.
 *
 * WHY A THREAD AND NOT A PROCESS. macOS grants Accessibility to QuickMind; a
 * thread of QuickMind holds that grant with no doubt, where a helper process's
 * standing would depend on how macOS attributes it.
 *
 * One thread for the app, started on first use and stopped after IDLE_STOP_MS
 * without a request. A request with no answer after REQUEST_TIMEOUT_MS is
 * answered null and the thread replaced: it is inside a native call that the
 * per-request messaging timeout (axCore.js) should have ended. Only when a
 * thread cannot be started at all is the walk run here, the old way, so the
 * names still come.
 *
 * Every method answers a Promise that NEVER rejects: null is "nothing read".
 */

const pathMod = require('path');

const REQUEST_TIMEOUT_MS = 8000;
const IDLE_STOP_MS = 2 * 60_000;
const TAG = '[mac-ax]';

function createAxHost({ spawn, runInProcess, workerPath, workerData = {}, setTimer = setTimeout, clearTimer = clearTimeout, log = console }) {
  let worker = null;
  let nextId = 1;
  const pending = new Map();   // id → { resolve, timer, op }
  let idleTimer = null;
  let inProcess = false;       // no thread could be started: walk here from now on

  const answerAll = () => {
    for (const p of pending.values()) { clearTimer(p.timer); p.resolve(null); }
    pending.clear();
  };

  const stop = (why) => {
    if (!worker) return;
    const w = worker;
    worker = null;
    answerAll();
    try { w.terminate(); } catch { /* already gone */ }
    log.log(`${TAG} thread stopped (${why})`);
  };

  const armIdle = () => {
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = setTimer(() => { if (!pending.size) stop('idle'); }, IDLE_STOP_MS);
    if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
  };

  const start = () => {
    if (worker) return worker;
    const w = spawn(workerPath, workerData);
    worker = w;
    w.on('message', (msg) => {
      const p = msg && pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimer(p.timer);
      if (!msg.ok) log.warn(`${TAG} ${p.op} failed: ${msg.error}`);
      p.resolve(msg.ok && msg.result !== undefined ? msg.result : null);
      armIdle();
    });
    w.on('error', (e) => { log.warn(`${TAG} thread error: ${e && e.message}`); });
    w.on('exit', (code) => {
      if (worker === w) worker = null;
      answerAll();
      log.log(`${TAG} thread exited (code ${code})`);
    });
    // Never what keeps the app running.
    if (typeof w.unref === 'function') w.unref();
    log.log(`${TAG} thread started`);
    return w;
  };

  function _here(op, args) {
    try { return Promise.resolve(runInProcess(op, args)).catch(() => null); }
    catch { return Promise.resolve(null); }
  }

  function request(op, args = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (inProcess) return _here(op, args);
    let w;
    try { w = start(); }
    catch (e) {
      inProcess = true;
      log.warn(`${TAG} could not start its thread; walking on the main thread: ${e && e.message}`);
      return _here(op, args);
    }
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        resolve(null);
        stop(`${op} had no answer in ${timeoutMs} ms`);
      }, timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      pending.set(id, { resolve, timer, op });
      try { w.postMessage({ id, op, ...args }); }
      catch (e) {
        pending.delete(id);
        clearTimer(timer);
        log.warn(`${TAG} ${op} could not be sent: ${e && e.message}`);
        resolve(null);
      }
    });
  }

  return {
    /** axCore.read on the thread. `target` is a targets.js KEY. */
    probe: (pid, cfg, opts, target) => request('probe', { pid, cfg, opts, target }),
    /** axCore.scanBrowser on the thread. */
    scan: (pid, opts) => request('scan', { pid, opts }),
    stop,
    _state: () => ({ running: !!worker, pending: pending.size, inProcess }),
  };
}

/** What the thread cannot ask Electron for: the fuse's file, the version, packaged or not. */
function electronCoreConfig() {
  try {
    const { app } = require('electron');
    return { userDataDir: app.getPath('userData'), version: app.getVersion(), packaged: !!app.isPackaged };
  } catch { return {}; }
}

// The app's one walker thread.
let _host = null;
function appHost() {
  if (_host) return _host;
  const config = electronCoreConfig();
  _host = createAxHost({
    workerPath: pathMod.join(__dirname, 'axWorker.js'),
    workerData: config,
    spawn: (file, data) => {
      const { Worker } = require('worker_threads');
      return new Worker(file, { workerData: data });
    },
    runInProcess: (op, args) => {
      const core = require('./axCore');
      core.configure(config);
      if (op === 'probe') return core.read(args.pid, args.cfg, args.opts, args.target);
      if (op === 'scan') return core.scanBrowser(args.pid, args.opts);
      return null;
    },
  });
  return _host;
}

module.exports = { createAxHost, appHost, electronCoreConfig, REQUEST_TIMEOUT_MS, IDLE_STOP_MS };
