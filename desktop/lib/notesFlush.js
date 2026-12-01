'use strict';

/**
 * notesFlush.js — ask the renderers to save what they have before the process
 * goes away.
 *
 * Nothing flushed a note on quit or sign-out. `before-quit` set a flag;
 * `_teardownToOnboarding` cleared the auth token FIRST and destroyed the
 * windows after, so a save that was in the debounce window went out without a
 * bearer (401, dropped) or died with the renderer. The strip loses up to 700 ms
 * of typing that way; the overlay used to lose everything since the last blur.
 *
 * The renderers own the editors, so main cannot save for them. It can ask:
 * send `notes:flush` with a token, and wait for `notes:flushed` with the same
 * token — CAPPED, because quitting must never hang on a slow network. A window
 * with nothing dirty answers in under a millisecond; the cap is only reached
 * when a save is genuinely on the wire, and then waiting is the point.
 */

const { ipcMain } = require('electron');

const _pending = new Map(); // token → resolve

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

/**
 * @param {Array} windows  BrowserWindows (nulls / destroyed ones are skipped)
 * @param {object} [o]
 * @param {number} [o.timeoutMs=1500]
 * @returns {Promise<void>} resolves when every window has answered or the cap passed
 */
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
