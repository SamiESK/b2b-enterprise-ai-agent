'use strict';

const { parentPort, workerData } = require('worker_threads');
const FT = require('./fileTemplates');

parentPort.postMessage({ ready: true });
parentPort.once('message', async () => {
  try {
    await FT.__fillChecked(workerData.kind, Buffer.from(workerData.bytes));
    parentPort.postMessage({ ok: true });
  } catch (e) {
    parentPort.postMessage({ ok: false, name: (e && e.name) || 'Error', code: (e && e.code) || null, reason: (e && e.reason) || null });
  }
});
