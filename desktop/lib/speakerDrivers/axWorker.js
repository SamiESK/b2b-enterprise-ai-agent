'use strict';

/**
 * axWorker.js — the thread the macOS Accessibility walk runs on (axCore.js),
 * started by axHost.js. A worker thread of the main process, not a process of
 * its own: the Accessibility permission is QuickMind's, and a thread of
 * QuickMind holds it with no doubt.
 *
 * One request at a time, in order: { id, op, … } → { id, ok, result | error }.
 *   op 'probe'   { pid, cfg, opts, target } → axCore.read (target is a targets.js KEY:
 *                                             its predicates are functions, which do not cross)
 *   op 'scan'    { pid, opts }              → axCore.scanBrowser
 *   op 'trusted' {}                         → axCore.trusted
 */

const { parentPort, workerData } = require('worker_threads');
const core = require('./axCore');

core.configure(workerData || {});

parentPort.on('message', (msg) => {
  if (!msg || !Number.isInteger(msg.id)) return;
  let result = null;
  try {
    if (msg.op === 'probe') result = core.read(msg.pid, msg.cfg, msg.opts, msg.target);
    else if (msg.op === 'scan') result = core.scanBrowser(msg.pid, msg.opts);
    else if (msg.op === 'trusted') result = core.trusted();
    else throw new Error(`unknown op ${msg.op}`);
  } catch (e) {
    parentPort.postMessage({ id: msg.id, ok: false, error: (e && e.message) || String(e) });
    return;
  }
  parentPort.postMessage({ id: msg.id, ok: true, result });
});
