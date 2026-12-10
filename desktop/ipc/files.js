'use strict';

const { ipcMain, dialog, app } = require('electron');
const fs = require('fs');
const pathMod = require('path');
const state = require('../lib/appState');

const fileParseHost = require('../lib/fileParseHost');
const { pathKey, attachLogLine } = require('../lib/pickedPath');

const LOCAL_REBUILD_NOTE = 'The server could not be reached, so this copy was built on this computer without the company brand, if your company has one.';

function register(deps) {
  const _allowedPaths = new Set();

  ipcMain.handle("parse-file", async (_, { filePath }) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error("File not found.");
    }

    let resolved;
    try {
      resolved = fs.realpathSync(filePath);
    } catch {
      throw new Error("File not found.");
    }

    if (!_allowedPaths.has(pathKey(resolved))) {
      const home = require('os').homedir();
      let resolvedHome = home;
      try { resolvedHome = fs.realpathSync(home); } catch {}
      const allowed = [
        pathMod.join(resolvedHome, 'Desktop'),
        pathMod.join(resolvedHome, 'Documents'),
        pathMod.join(resolvedHome, 'Downloads'),
        pathMod.join(resolvedHome, 'Pictures'),
      ];
      const inAllowedDir = allowed.some(dir => resolved.startsWith(dir + pathMod.sep));
      if (!inAllowedDir) {
        console.warn(`[attach] refused name=${pathMod.basename(filePath)} reason=outside-allowed-folders picked=${_allowedPaths.size} path=${resolved}`);
        throw new Error("Access denied: file is outside allowed directories.");
      }
    }

    const name = pathMod.basename(filePath);
    const stat = fs.statSync(filePath);
    const { ATTACH_MAX_BYTES, megabytes } = require('../lib/attachLimits');

    if (stat.size > ATTACH_MAX_BYTES) {
      console.warn(`[attach] refused name=${name} reason=too-large size=${stat.size}`);
      throw new Error(`File too large (max ${megabytes(ATTACH_MAX_BYTES)}): ${name}`);
    }

    return fileParseHost.parse(filePath, resolved).then((parsed) => {
      console.log(`[attach] parsed name=${name} type=${parsed && parsed.type} size=${stat.size}${parsed && Array.isArray(parsed._allImages) ? ` pages=${parsed._allImages.length}` : ''}`);
      return parsed;
    }, (err) => {
      console.warn(`[attach] refused name=${name} reason=unreadable ${(err && err.message) || ''}`.trim());
      throw err;
    });
  });

  ipcMain.on("attach:log", (_, payload) => {
    const line = attachLogLine(payload && payload.event, payload && payload.detail);
    if (line) console.log(line);
  });

  ipcMain.on("strip-file-attached", (_, fileData) => {
    state.pendingFileContext = fileData;
    if (fileData && fileData.type === "image" && fileData.base64) {
      const imgs = (fileData._allImages && fileData._allImages.length ? fileData._allImages : [fileData])
        .filter((i) => i && i.base64)
        .map((i) => ({ data: i.base64, mimeType: i.mimeType || "image/jpeg" }));
      if (imgs.length) state.lastAttachedImages = { images: imgs, ts: Date.now() };
    }
    console.log("[file] Attached:", fileData?.name, "type:", fileData?.type);
  });

  ipcMain.on("strip-file-cleared", () => {
    state.pendingFileContext = null;
    console.log("[file] Cleared");
  });

  let _appActive = false;
  if (process.platform === 'darwin') {
    app.on('did-become-active', () => { _appActive = true; });
    app.on('did-resign-active', () => { _appActive = false; });
  }

  ipcMain.handle("open-file-picker", async (_, opts) => {
    const multiple = !!(opts && opts.multiple);
    if (process.platform === 'darwin' && !_appActive) {
      try { app.focus({ steal: true }); } catch {}
    }
    fileParseHost.warm();
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
      filters: [
        { name: "All Supported", extensions: ["png","jpg","jpeg","gif","webp","bmp","pdf","docx","xlsx","csv","txt","md","json","log","yaml","yml","xml","html","htm"] },
        { name: "Images", extensions: ["png","jpg","jpeg","gif","webp","bmp"] },
        { name: "Documents", extensions: ["pdf","docx","xlsx","csv","txt","md","json"] },
      ],
    });
    if (canceled || filePaths.length === 0) return null;
    for (const fp of filePaths) {
      const key = pathKey(fp);
      if (key) _allowedPaths.add(key);
    }
    console.log(`[attach] picked count=${filePaths.length} names=${filePaths.map((fp) => pathMod.basename(fp)).join(', ').slice(0, 300)}`);
    return multiple ? filePaths.slice() : filePaths[0];
  });

  const _rebuildOnServer = async (spec) => {
    try {
      const api = deps && typeof deps.api === 'function' ? deps.api() : null;
      if (!api || typeof api.rebuildFile !== 'function') return null;
      const r = await api.rebuildFile(spec);
      return r && typeof r.base64 === 'string' && r.base64 ? r : null;
    } catch {
      return null;
    }
  };

  ipcMain.handle('file:regen-from-spec', async (_, spec, opts) => {
    const fromServer = !!(opts && opts.server);
    try {
      if (fromServer) {
        const r = await _rebuildOnServer(spec);
        if (r) return { success: true, filename: r.filename, mime: r.mime, base64: r.base64, size: r.size, ...(r.note ? { note: String(r.note) } : {}) };
        console.warn('[file] server rebuild unavailable, building on this computer');
      }
      const serverDir = app.isPackaged
        ? pathMod.join(__dirname, '..', 'server')
        : pathMod.join(__dirname, '..', '..', 'server');
      const { generateFile } = require(pathMod.join(serverDir, 'fileGenerator'));
      const { buffer, mime, filename } = await generateFile(spec);
      return { success: true, filename, mime, base64: buffer.toString('base64'), size: buffer.length, ...(fromServer ? { note: LOCAL_REBUILD_NOTE } : {}) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('file:download', async (_, { filename, base64, silent, open }) => {
    const { shell, dialog } = require('electron');
    const safeName = (filename || 'file').replace(/[\/\\:*?"<>|]/g, '_').trim() || 'file';

    const _openAfter = (dest) => {
      if (!open) return;
      shell.openPath(dest).then((err) => {
        if (err) { try { shell.showItemInFolder(dest); } catch {} }
      }).catch(() => { try { shell.showItemInFolder(dest); } catch {} });
    };

    const _writeInto = (dir) => {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      let dest = pathMod.join(dir, safeName);
      if (fs.existsSync(dest)) {
        const ext = pathMod.extname(safeName);
        const base = pathMod.basename(safeName, ext);
        let n = 1;
        while (fs.existsSync(dest)) dest = pathMod.join(dir, `${base} (${n++})${ext}`);
      }
      fs.writeFileSync(dest, Buffer.from(base64, 'base64'));
      return dest;
    };

    try {
      let downloadsDir;
      try { downloadsDir = app.getPath('downloads'); }
      catch { downloadsDir = pathMod.join(require('os').homedir(), 'Downloads'); }
      const dest = _writeInto(downloadsDir);
      _openAfter(dest);
      console.log('[file] downloaded →', dest);
      return { success: true, path: dest };
    } catch (e) {
      console.error('[file] Downloads write failed:', e?.message);
    }

    if (!silent) {
      try {
        let startDir;
        try { startDir = app.getPath('documents'); } catch { startDir = require('os').homedir(); }
        const { canceled, filePath } = await dialog.showSaveDialog({ defaultPath: pathMod.join(startDir, safeName) });
        if (!canceled && filePath) {
          fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
          _openAfter(filePath);
          console.log('[file] saved via dialog →', filePath);
          return { success: true, path: filePath };
        }
        return { success: false, error: 'canceled' };
      } catch (e) {
        console.error('[file] save dialog failed:', e?.message);
      }
    }

    try {
      const tmpDir = pathMod.join(app.getPath('temp'), 'quickmind-files');
      const dest = _writeInto(tmpDir);
      if (open) _openAfter(dest);
      else { try { shell.showItemInFolder(dest); } catch {} }
      console.log('[file] saved to temp →', dest);
      return { success: true, path: dest, temp: true };
    } catch (e) {
      console.error('[file] temp write failed:', e?.message);
      return { success: false, error: e?.message || 'write failed' };
    }
  });

  ipcMain.handle('file:show-in-folder', (_, filePath) => {
    try {
      const { shell } = require('electron');
      if (filePath && fs.existsSync(filePath)) {
        shell.showItemInFolder(filePath);
      } else {
        const os = require('os');
        shell.openPath(pathMod.join(os.homedir(), 'Downloads'));
      }
    } catch {}
  });
}

module.exports = { register };
