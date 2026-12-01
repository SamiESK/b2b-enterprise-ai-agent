'use strict';

const { ipcMain, dialog, app } = require('electron');
const fs = require('fs');
const pathMod = require('path');
const state = require('../lib/appState');

// Reading the files themselves (PDF, images, DOCX, XLSX, text) lives in
// lib/fileParse.js and runs in the file reader's own process, never on this
// thread (lib/fileParseHost.js says why).
const fileParseHost = require('../lib/fileParseHost');

function register(deps) {
  /**
   * Parse a file from disk and return its content for AI use.
   * Supports: images (vision), PDFs, DOCX, XLSX, CSV, TXT, MD, JSON.
   * (Legacy binary .xls is not supported — exceljs reads .xlsx only.)
   */
  // Track files chosen by the user via native dialog — only these paths are allowed.
  const _allowedPaths = new Set();

  ipcMain.handle("parse-file", async (_, { filePath }) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error("File not found.");
    }

    // Use realpath to resolve symlinks before the allowlist check.
    // Without this, a symlink inside ~/Downloads pointing to ~/.ssh/id_rsa
    // would pass the startsWith check but read the symlink target.
    let resolved;
    try {
      resolved = fs.realpathSync(filePath);
    } catch {
      throw new Error("File not found.");
    }

    if (!_allowedPaths.has(resolved)) {
      // Also allow common user directories as a fallback
      const home = require('os').homedir();
      // Resolve the home dir itself to guard against symlinked home directories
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
        throw new Error("Access denied: file is outside allowed directories.");
      }
    }

    const name = pathMod.basename(filePath);
    const stat = fs.statSync(filePath);
    // 100 MB (lib/attachLimits.js, 2026-11-08; it was 20 MB, and 5 MB for
    // Word and Excel). The reader sends the file's text, not the file.
    const { ATTACH_MAX_BYTES, megabytes } = require('../lib/attachLimits');

    if (stat.size > ATTACH_MAX_BYTES) {
      throw new Error(`File too large (max ${megabytes(ATTACH_MAX_BYTES)}): ${name}`);
    }

    // Read in the file reader's own process, not here: the first PDF alone
    // held this thread for seconds, and every window and the global input hook
    // wait on it (the beachball, and a stalled cursor, the first time a file
    // was attached from the strip).
    return fileParseHost.parse(filePath, resolved);
  });

  /**
   * Strip notifies main that a file has been attached (parsed result stored for next command).
   */
  ipcMain.on("strip-file-attached", (_, fileData) => {
    state.pendingFileContext = fileData; // { type, name, content | base64, mimeType? }
    // Main-side image latch. The renderer keeps losing pasted images to a
    // clear-race (a background handler clears the badge ~0.4s after paste,
    // before the command reads it). The MAIN process, however, already has the
    // bytes right here — and strip-file-cleared does NOT touch this latch — so a
    // pasted image survives no matter what the renderer does to its own state.
    // Consumed when a command actually dispatches (see strip-text-command).
    if (fileData && fileData.type === "image" && fileData.base64) {
      const imgs = (fileData._allImages && fileData._allImages.length ? fileData._allImages : [fileData])
        .filter((i) => i && i.base64)
        .map((i) => ({ data: i.base64, mimeType: i.mimeType || "image/jpeg" }));
      if (imgs.length) state.lastAttachedImages = { images: imgs, ts: Date.now() };
    }
    console.log("[file] Attached:", fileData?.name, "type:", fileData?.type);
  });

  /**
   * Strip notifies main that the attached file was removed.
   */
  ipcMain.on("strip-file-cleared", () => {
    state.pendingFileContext = null;
    console.log("[file] Cleared");
  });

  // IS QUICKMIND THE ACTIVE APP? Asked of AppKit, not of our windows; the
  // open-file-picker handler below says why those differ. Unknown until the
  // first notification, and unknown counts as "no", since activating an app
  // that is already active does nothing.
  let _appActive = false;
  if (process.platform === 'darwin') {
    app.on('did-become-active', () => { _appActive = true; });
    app.on('did-resign-active', () => { _appActive = false; });
  }

  /**
   * Open a native file picker and return selected paths.
   */
  ipcMain.handle("open-file-picker", async () => {
    // NO PARENT WINDOW, DELIBERATELY — not the strip, and not the main window
    // either.
    //
    // On macOS a dialog given a parent is a SHEET: it attaches to that window's
    // frame, is laid out by it, and follows it to whatever Space it lives on.
    // Both available parents are wrong for different reasons.
    //
    //   THE STRIP is a 300x300 always-on-top panel docked to a screen edge, and
    //   setFocusable(false) whenever it is collapsed. A sheet on that came out
    //   pinned into whichever corner the pill was in — clamped and half
    //   off-screen at the bottom anchors, impossible to drive.
    //
    //   THE MAIN WINDOW drags the picker onto the main app, which is the whole
    //   thing the strip exists to avoid. Attaching a file picker there says: to
    //   pick a file from the always-available overlay, first go and find the app
    //   it was meant to save you opening.
    //
    // Parentless, the picker is a free-floating panel that opens on whichever
    // Space the user is already on — which is the only behaviour that matches a
    // strip designed to be used from anywhere. The other showOpenDialog calls in
    // this app parent to mainWindow correctly, because they are all invoked FROM
    // the main window. This one is not.
    //
    // ── AND THE APP HAS TO BE ACTIVE, OR THE PANEL OPENS BEHIND EVERYTHING ──
    // The strip is a NON-ACTIVATING NSPanel: clicking Upload File on it does
    // not make QuickMind the frontmost app. macOS puts a background app's
    // parentless open panel BEHIND the frontmost app's windows, so it existed
    // but nobody saw it — "the file picker doesn't pop up until I open the
    // overlay": opening the overlay activated the app, and the panel that had
    // been sitting behind Finder came forward. Same cure as the JS-from-Apple-
    // Events prompt in lib/macCapture.js: take activation for the one dialog.
    //
    // ONLY WHEN THE APP IS NOT ALREADY ACTIVE, and that is AppKit's answer
    // (_appActive, above), not BrowserWindow.getFocusedWindow()'s, which is
    // what this asked first. The open strip is focusable, so a click on it (on
    // its "+", say, to reach Upload File) makes it the KEY window, and being a
    // non-activating panel it does that WITHOUT making QuickMind active.
    // getFocusedWindow() returned the strip, the activation was skipped as
    // unneeded, and the panel opened behind the front app just as before:
    // reported a second time, in the same words. An app that really is active
    // still skips it. Activating it again would do nothing, and activation is
    // what can switch Spaces.
    if (process.platform === 'darwin' && !_appActive) {
      try { app.focus({ steal: true }); } catch {}
    }
    // Start the file reader while the user picks, so pdf.js has loaded (in
    // its own process) by the time a file is chosen.
    fileParseHost.warm();
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: ["openFile"],
      filters: [
        { name: "All Supported", extensions: ["png","jpg","jpeg","gif","webp","bmp","pdf","docx","xlsx","csv","txt","md","json","log","yaml","yml","xml","html","htm"] },
        { name: "Images", extensions: ["png","jpg","jpeg","gif","webp","bmp"] },
        { name: "Documents", extensions: ["pdf","docx","xlsx","csv","txt","md","json"] },
      ],
    });
    if (canceled || filePaths.length === 0) return null;
    // Register the user-selected path as allowed for parse-file
    _allowedPaths.add(pathMod.resolve(filePaths[0]));
    return filePaths[0];
  });

  // Re-generate a file from its spec (used by history view download).
  // Resolve fileGenerator the same way main.js resolves the server bundle:
  // packaged → app.asar/server (staged), dev → repo/server. The old
  // '__dirname/../../server' path pointed OUTSIDE the asar when packaged, so the
  // require threw MODULE_NOT_FOUND and downloads silently failed.
  ipcMain.handle('file:regen-from-spec', async (_, spec) => {
    try {
      const serverDir = app.isPackaged
        ? pathMod.join(__dirname, '..', 'server')        // app.asar/ipc → app.asar/server
        : pathMod.join(__dirname, '..', '..', 'server'); // desktop/ipc → repo/server
      const { generateFile } = require(pathMod.join(serverDir, 'fileGenerator'));
      const { buffer, mime, filename } = await generateFile(spec);
      return { success: true, filename, mime, base64: buffer.toString('base64'), size: buffer.length };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // Save an AI-generated file (base64) to the user's Downloads folder.
  // opts.silent (auto-open path): skip the interactive Save-dialog fallback so a
  // background auto-save never pops an unexpected dialog. An explicit Download
  // click passes silent:false so a permission failure still lets the user save.
  ipcMain.handle('file:download', async (_, { filename, base64, silent }) => {
    const { shell, dialog } = require('electron');
    // Sanitise the model-supplied filename — stray path/separator chars would
    // otherwise make writeFileSync throw (which looked like "nothing happened").
    const safeName = (filename || 'file').replace(/[\/\\:*?"<>|]/g, '_').trim() || 'file';

    const _openAfter = (dest) => {
      // OPEN the freshly-saved file in the default app. shell.openPath resolves
      // to an error STRING (not a throw) when it can't open — reveal it then.
      shell.openPath(dest).then((err) => {
        if (err) { try { shell.showItemInFolder(dest); } catch {} }
      }).catch(() => { try { shell.showItemInFolder(dest); } catch {} });
    };

    // Write the bytes into `dir`, de-duping the name; returns the final path.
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

    // 1. Try the real Downloads folder.
    try {
      let downloadsDir;
      try { downloadsDir = app.getPath('downloads'); }
      catch { downloadsDir = pathMod.join(require('os').homedir(), 'Downloads'); }
      const dest = _writeInto(downloadsDir);
      _openAfter(dest);
      console.log('[file] downloaded →', dest);
      return { success: true, path: dest };
    } catch (e) {
      // Most commonly macOS blocking write access to ~/Downloads (TCC).
      console.error('[file] Downloads write failed:', e?.message);
    }

    // 2. Explicit Download click → offer a native Save dialog (the user-picked
    //    location is always writable). No parent window: an app-modal dialog is
    //    more reliable than parenting to the panel-type strip window on macOS.
    if (!silent) {
      try {
        // A bare filename makes the dialog open in its default folder, which
        // from Electron 43 is Downloads: the folder that just failed. Start in
        // Documents instead.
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

    // 3. Last resort (auto-open, or dialog unavailable): a temp dir is ALWAYS
    //    writable — write there and open it so the user at least sees the file.
    try {
      const tmpDir = pathMod.join(app.getPath('temp'), 'quickmind-files');
      const dest = _writeInto(tmpDir);
      _openAfter(dest);
      console.log('[file] saved to temp →', dest);
      return { success: true, path: dest, temp: true };
    } catch (e) {
      console.error('[file] temp write failed:', e?.message);
      return { success: false, error: e?.message || 'write failed' };
    }
  });

  // Reveal a previously-saved file in Explorer/Finder
  ipcMain.handle('file:show-in-folder', (_, filePath) => {
    try {
      const { shell } = require('electron');
      if (filePath && fs.existsSync(filePath)) {
        shell.showItemInFolder(filePath);
      } else {
        // Fallback: open Downloads folder
        const os = require('os');
        shell.openPath(pathMod.join(os.homedir(), 'Downloads'));
      }
    } catch {}
  });
}

module.exports = { register };
