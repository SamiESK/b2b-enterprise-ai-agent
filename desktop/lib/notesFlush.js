'use strict';


const { ipcMain } = require('electron');

const _pending = new Map();

let _listening = false;
function _listen() {
  if (_listening) return;
  _listening = true;
  ipcMain.on('notes:flushed', (_e, token) => {
    const done = _pending.get(token);
    if (done) { _pending.delete(token); done(); }
  });
}

let _seq = 0;

function flushNotesInWindows(windows, { timeoutMs = 1500 } = {}) {
  _listen();
  const live = (windows || []).filter((w) => w && !w.isDestroyed() && w.webContents && !w.webContents.isDestroyed());
  if (!live.length) return Promise.resolve();
  return Promise.all(live.map((win) => new Promise((resolve) => {
    const token = `f${++_seq}`;
    let settled = false;
    const finish = () => { if (!settled) { settled = true; _pending.delete(token); resolve(); } };
    _pending.set(token, finish);
    try { win.webContents.send('notes:flush', { token }); } catch { return finish(); }
    setTimeout(finish, timeoutMs);
  }))).then(() => undefined);
}

module.exports = { flushNotesInWindows };
