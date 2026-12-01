'use strict';

// Insights → Share (src/overlay/insights-share.js): the page draws a card of
// your year and hands it over here as PNG bytes, to put on the clipboard, save
// where you choose, or pass to the Mac's share menu (AirDrop, Messages, Mail…).
// Only a PNG is taken, and only so big: this is a picture, nothing else.

const { ipcMain, clipboard, nativeImage, dialog, app, BrowserWindow, ShareMenu } = require('electron');
const fs = require('fs');
const pathMod = require('path');

const MAX_BYTES = 15 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The bytes as a Buffer when they are a PNG of a sane size, else null. */
function pngBuffer(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length <= PNG_SIGNATURE.length || bytes.length > MAX_BYTES) return null;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  return buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ? buf : null;
}

/** A file name from the page's title for the card: no path, no odd characters. */
function cardFileName(name) {
  const base = String(name || '').replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${base || 'QuickMind'}.png`;
}

function register() {
  ipcMain.handle('share:copy-image', (_e, bytes) => {
    const buf = pngBuffer(bytes);
    if (!buf) return { ok: false, error: 'That is not an image QuickMind can copy.' };
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return { ok: false, error: 'That is not an image QuickMind can copy.' };
    clipboard.writeImage(img);
    return { ok: true };
  });

  ipcMain.handle('share:save-image', async (e, bytes, name) => {
    const buf = pngBuffer(bytes);
    if (!buf) return { ok: false, error: 'That is not an image QuickMind can save.' };
    let dir;
    try { dir = app.getPath('downloads'); } catch { dir = app.getPath('home'); }
    const win = BrowserWindow.fromWebContents(e.sender);
    const opts = {
      title: 'Save image',
      defaultPath: pathMod.join(dir, cardFileName(name)),
      filters: [{ name: 'PNG image', extensions: ['png'] }],
    };
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    const dest = /\.png$/i.test(r.filePath) ? r.filePath : `${r.filePath}.png`;
    try {
      await fs.promises.writeFile(dest, buf);
    } catch (err) {
      console.warn('[share] save failed:', err.message);
      return { ok: false, error: 'Could not save the image there.' };
    }
    return { ok: true, name: pathMod.basename(dest) };
  });

  // The Mac's share menu takes files, so the card is written to a folder of
  // its own under the temp directory first. It holds only the latest card:
  // the one before is gone by then (AirDrop and Mail read it after the menu
  // closes, so it cannot be removed as soon as the menu does).
  ipcMain.handle('share:menu', async (e, bytes, name, at) => {
    if (process.platform !== 'darwin' || typeof ShareMenu !== 'function') return { ok: false, error: 'Sharing is on the Mac only.' };
    const buf = pngBuffer(bytes);
    if (!buf) return { ok: false, error: 'That is not an image QuickMind can share.' };
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return { ok: false, error: 'Could not open sharing.' };
    const dir = pathMod.join(app.getPath('temp'), 'QuickMind Share');
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      await fs.promises.mkdir(dir, { recursive: true });
      const file = pathMod.join(dir, cardFileName(name));
      await fs.promises.writeFile(file, buf);
      const pos = at && Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: Math.round(at.x), y: Math.round(at.y) } : {};
      new ShareMenu({ filePaths: [file] }).popup({ window: win, ...pos });
      return { ok: true };
    } catch (err) {
      console.warn('[share] menu failed:', err.message);
      return { ok: false, error: 'Could not open sharing.' };
    }
  });
}

module.exports = { register, pngBuffer, cardFileName };
