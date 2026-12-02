'use strict';


const path = require('path');

const STOP_WAIT_MS = 1000;

function createFnKey({
  isAvailable = () => process.platform === 'darwin' && process.env.QM_FN !== '0',
  spawn = (file, data) => new (require('worker_threads').Worker)(file, { workerData: data }),
  workerPath = path.join(__dirname, 'fnKeyWorker.js'),
  tapLevel = () => (process.env.QM_FN_TAP === 'session' ? 'session' : 'hid'),
  traceOn = () => process.env.QM_FN_TRACE === '1',
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = console,
} = {}) {
  const wants = new Set();
  const listeners = new Set();
  let worker = null;
  let flag = null;
  let state = 'off';
  let lastError = '';
  let globeLogs = 3;

  const keep = () => { if (flag) Atomics.store(flag, 0, wants.size > 0 ? 1 : 0); };

  function start() {
    flag = new Int32Array(new SharedArrayBuffer(4));
    keep();
    state = 'starting';
    let w;
    try {
      w = spawn(workerPath, { flag, tap: tapLevel(), trace: traceOn() });
    } catch (e) {
      state = 'failed';
      lastError = (e && e.message) || String(e);
      log.warn(`[fn-key] could not start: ${lastError}`);
      return;
    }
    worker = w;
    w.on('message', (m) => {
      if (!m || w !== worker) return;
      if (m.type === 'ready') { state = 'on'; log.log(`[fn-key] watching Fn (${m.tap} tap${m.trace ? ', tracing the next 10 presses' : ''}), keeping the 🌐 key's own press from macOS while QuickMind uses it`); return; }
      if (m.type === 'globe-kept') {
        if (globeLogs > 0) { globeLogs--; log.log('[fn-key] kept the 🌐 key\'s own press (key 179) from macOS: no emoji picker'); }
        return;
      }
      if (m.type === 'trace') {
        const name = { 10: 'keyDown', 11: 'keyUp', 12: 'flagsChanged', 13: 'kitDefined', 14: 'systemDefined', 15: 'appDefined' }[m.et] || `type ${m.et}`;
        log.log(`[fn-key] trace +${m.dt}ms ${name}${m.kc >= 0 ? ` kc=${m.kc}` : ''} flags=0x${m.flags}${m.kept ? ' KEPT' : ''}${m.bytes ? ` bytes=${m.bytes}` : ''}`);
        return;
      }
      if (m.type === 'trace-note') { log.log(`[fn-key] trace: ${m.note}`); return; }
      if (m.type === 'error') { state = 'failed'; lastError = m.message; log.warn(`[fn-key] ${m.message}`); return; }
      if (m.type === 'fn') {
        for (const fn of listeners) { try { fn({ down: !!m.down, t: m.t || Date.now() }); } catch (e) { log.warn(`[fn-key] listener: ${e && e.message}`); } }
      }
    });
    w.on('error', (e) => {
      if (w !== worker) return;
      state = 'failed';
      lastError = (e && e.message) || String(e);
      log.warn(`[fn-key] thread failed: ${lastError}`);
    });
    w.on('exit', () => {
      if (w !== worker) return;
      worker = null;
      if (state !== 'failed') state = 'off';
    });
  }

  function stop() {
    const w = worker;
    worker = null;
    state = 'off';
    if (!w) return;
    const kill = setTimer(() => { try { w.terminate(); } catch { } }, STOP_WAIT_MS);
    if (kill && kill.unref) kill.unref();
    w.on('exit', () => clearTimer(kill));
    try { w.postMessage('stop'); } catch { try { w.terminate(); } catch { } }
    log.log('[fn-key] stopped: Fn is the system’s again');
  }

  return {
    available: () => isAvailable(),

    want(reason, on) {
      if (on) wants.add(reason); else wants.delete(reason);
      keep();
      if (!isAvailable()) return;
      if (wants.size > 0 && !worker) start();
      else if (wants.size === 0 && worker) stop();
    },

    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    status() {
      return { available: isAvailable(), state, wants: [...wants], error: lastError, keeping: !!(flag && Atomics.load(flag, 0) === 1) };
    },
  };
}

module.exports = { ...createFnKey(), createFnKey, STOP_WAIT_MS };
