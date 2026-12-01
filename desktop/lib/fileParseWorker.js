'use strict';

// The file reader's own process: an Electron utility process that
// fileParseHost.js starts. One message in, one out:
//   { id, filePath, resolved }  →  { id, ok: true, result } | { id, ok: false, error }
//   { type: 'warm' }            →  (nothing: loads pdf.js ahead of the first PDF)
// Whatever a file costs to read, it costs here and not on the main process's
// thread, which every window and the global input hook wait on.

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
