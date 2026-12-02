'use strict';


const { parseFileAt, warm } = require('./fileParse');

process.parentPort.on('message', async ({ data } = {}) => {
  if (!data) return;
  if (data.type === 'warm') { warm().catch(() => {}); return; }
  const { id, filePath, resolved } = data;
  try {
    const result = await parseFileAt(filePath, resolved);
    process.parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    process.parentPort.postMessage({ id, ok: false, error: (e && e.message) || String(e) });
  }
});
