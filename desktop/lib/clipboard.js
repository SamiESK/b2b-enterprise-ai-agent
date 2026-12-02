'use strict';

const { clipboard } = require('electron');
const { exec, execFile } = require('child_process');
const appState = require('./appState');

function _lockClipboard()   { appState.clipboardBusy = true; }
function _unlockClipboard() { appState.clipboardBusy = false; }

function notifyPasteFailed(appName, reason) {
  const key = process.platform === 'darwin' ? 'Cmd+V' : 'Ctrl+V';
  console.warn(`[paste] FAILED into "${appName || 'unknown app'}" — ${reason} (text kept on clipboard)`);
  try { require('./analytics').track('paste_failed', { reason }); } catch {}
  try {
    const { Notification } = require('electron');
    new Notification({
      title: `Couldn't type into ${appName || 'this app'}`,
      body: `${reason} Your text is on the clipboard — press ${key} to paste it.`,
      silent: true,
    }).show();
  } catch { }
}

function _safeRestore(saved, expectedCurrent) {
  try {
    const now = clipboard.readText();
    if (!expectedCurrent || now === expectedCurrent || !now) {
      restoreClipboard(saved);
    } else {
      console.log('[clipboard] safe-restore skipped — clipboard was modified externally');
    }
  } catch {
    restoreClipboard(saved);
  }
}

function saveClipboard() {
  try {
    return {
      text:  clipboard.readText(),
      html:  clipboard.readHTML(),
      rtf:   clipboard.readRTF(),
      image: clipboard.readImage(),
    };
  } catch { return null; }
}

function restoreClipboard(saved) {
  try {
    if (!saved) { console.log('[clipboard] restoreClipboard: clearing (no saved)'); clipboard.clear(); return; }
    const obj = {};
    if (saved.text)                            obj.text  = saved.text;
    if (saved.html)                            obj.html  = saved.html;
    if (saved.rtf)                             obj.rtf   = saved.rtf;
    if (saved.image && !saved.image.isEmpty()) obj.image = saved.image;
    if (Object.keys(obj).length) { console.log(`[clipboard] restoreClipboard: restoring (${Object.keys(obj).join(',')})`); clipboard.write(obj); }
    else { console.log('[clipboard] restoreClipboard: clearing (empty)'); clipboard.clear(); }
  } catch {}
}

function _doGetSelectedText() {
  if (process.platform === "darwin") {
    return new Promise((resolve) => {
      const saved = saveClipboard();
      let settled = false;
      let pollTimer = null;

      const hardTO = setTimeout(() => {
        if (settled) return; settled = true;
        if (pollTimer) clearInterval(pollTimer);
        restoreClipboard(saved); resolve("");
      }, 2000);

      const finish = (val) => {
        if (settled) return; settled = true;
        clearTimeout(hardTO);
        if (pollTimer) clearInterval(pollTimer);
        restoreClipboard(saved); resolve(val);
      };

      try { clipboard.clear(); } catch { finish(""); return; }

      exec(
        `osascript -e 'tell application "System Events" to keystroke "c" using command down'`,
        { timeout: 1500 },
        (err) => {
          if (err) { finish(""); return; }
          let waited = 0;
          pollTimer = setInterval(() => {
            if (settled) { clearInterval(pollTimer); return; }
            waited += 50;
            let sel = '';
            try { sel = clipboard.readText().trim(); } catch {}
            if (sel) { finish(sel); return; }
            if (waited >= 900) finish("");
          }, 50);
        }
      );
    });
  }

  if (process.platform === "win32") {
    return new Promise((resolve) => {
      const saved = saveClipboard();
      let settled = false;
      let pollTimer = null;

      const hardTO = setTimeout(() => {
        if (settled) return; settled = true;
        if (pollTimer) clearInterval(pollTimer);
        restoreClipboard(saved); resolve("");
      }, 1500);

      const finish = (val) => {
        if (settled) return; settled = true;
        clearTimeout(hardTO);
        if (pollTimer) clearInterval(pollTimer);
        restoreClipboard(saved); resolve(val);
      };

      try { clipboard.clear(); } catch { finish(""); return; }

      try {
        const { sendCtrlC } = require('./winFocus');
        sendCtrlC();
      } catch { finish(""); return; }

      let waited = 0;
      pollTimer = setInterval(() => {
        waited += 30;
        try { const sel = clipboard.readText(); if (sel) { finish(sel.trim()); return; } } catch {}
        if (waited >= 800) finish("");
      }, 30);
    });
  }

  if (process.platform === "linux") {
    return new Promise((resolve) => {
      const hardTO = setTimeout(() => resolve(""), 600);
      exec(
        "xclip -selection primary -o 2>/dev/null || xsel --primary 2>/dev/null",
        { timeout: 500 },
        (err, stdout) => { clearTimeout(hardTO); resolve(err ? "" : (stdout || "").trim()); }
      );
    });
  }

  return Promise.resolve("");
}

async function getSelectedText() {
  if (appState._selectionLock) { console.log('[clipboard] getSelectedText skipped — _selectionLock held'); return ""; }
  if (appState.userClipboardActive) { console.log('[clipboard] getSelectedText skipped — user clipboard active'); return ""; }
  appState._selectionLock = true;
  _lockClipboard();
  try {
    const t = await _doGetSelectedText();
    console.log(`[clipboard] getSelectedText → "${(t || '').slice(0, 40)}" (${(t || '').length} chars)`);
    return t;
  } catch (e) {
    console.log('[clipboard] getSelectedText error:', e?.message);
    return "";
  } finally {
    appState._selectionLock = false;
    _unlockClipboard();
  }
}

function pasteIntoLastApp(text, savedClipboard, afterPaste) {
  _lockClipboard();
  console.log(`[clipboard] pasteIntoLastApp: writing "${text.slice(0, 40)}..." to clipboard`);
  clipboard.writeText(text);

  const done = (delay = 500) => {
    setTimeout(() => {
      console.log(`[clipboard] pasteIntoLastApp: restoring saved clipboard after ${delay}ms`);
      clipboard.writeText(savedClipboard);
      _unlockClipboard();
      if (afterPaste) afterPaste();
    }, delay);
  };

  if (process.platform === "win32") {
    const hwnd = appState.lastFocusedApp?.hwnd;
    let pasted = false;
    if (hwnd) {
      try {
        const { focusAndPaste } = require('./winFocus');
        pasted = focusAndPaste(hwnd, appState.lastFocusedApp?.focusedControl);
        console.log(`[paste] focusAndPaste hwnd=${hwnd} result=${pasted}`);
      } catch (e) {
        console.error(`[paste] focusAndPaste failed:`, e.message);
      }
    } else {
      console.log('[paste] no hwnd — cannot paste');
    }
    done(pasted ? 500 : 150);
  } else if (process.platform === "darwin") {
    const targetApp = appState.lastFocusedApp?.app;
    const activateCmd = targetApp
      ? `tell application "${targetApp.replace(/[\\"/]/g, '')}" to activate`
      : `tell application "System Events" to set frontmost of (first application process whose frontmost is true) to true`;
    execFile('osascript',
      ['-e', activateCmd, '-e', 'delay 0.03', '-e', 'tell application "System Events" to keystroke "v" using command down'],
      { timeout: 3000 },
      done
    );
  } else {
    exec("xdotool key ctrl+v", { timeout: 3000 }, done);
  }
}

function pasteTextAndRestoreClipboard(text, savedClipboard, opts) {
  _lockClipboard();
  console.log(`[paste] pasteTextAndRestoreClipboard: text="${text.slice(0, 40)}..." hwnd=${opts?.hwnd || 'none'}`);

  if (process.platform === "win32") {
    console.log(`[clipboard] pasteTextAndRestore(win32): writing text to clipboard`);
    clipboard.writeText(text);

    const doSend = () => {
      console.log(`[clipboard] pasteTextAndRestore(win32): sendCtrlV`);
      let sent = false;
      try { sent = require('./winFocus').sendCtrlV(); } catch (e) { console.error(`[paste] sendCtrlV error: ${e.message}`); }
      if (!sent) {
        notifyPasteFailed(appState.lastFocusedApp?.app, 'Windows blocked the keystroke (admin window?).');
        _unlockClipboard();
        return;
      }
      setTimeout(() => { console.log(`[clipboard] pasteTextAndRestore(win32): restoring saved clipboard after 400ms`); clipboard.writeText(savedClipboard); _unlockClipboard(); }, 400);
    };

    if (opts?.hwnd) {
      console.log(`[clipboard] pasteTextAndRestore(win32): focusing hwnd=${opts.hwnd}`);
      try { require('./winFocus').focusWindow(opts.hwnd, opts.focusedControl); } catch {}
      setTimeout(doSend, 250);
    } else {
      doSend();
    }
  } else if (process.platform === "darwin") {
    const targetApp = appState.lastFocusedApp?.app;
    const activateCmd = targetApp
      ? `tell application "${targetApp.replace(/[\\"/]/g, '')}" to activate`
      : `tell application "System Events" to set frontmost of (first application process whose frontmost is true) to true`;

    console.log(`[clipboard] pasteTextAndRestore(darwin): writing text, activating ${targetApp || 'frontmost'}`);
    clipboard.writeText(text);
    execFile('osascript',
      ['-e', activateCmd, '-e', 'delay 0.03', '-e', 'tell application "System Events" to keystroke "v" using command down'],
      { timeout: 3000 },
      (err) => {
        if (err) {
          const msg = String((err && err.message) || '');
          if (/-1743|Not authorized|not allowed assistive/i.test(msg)) {
            try { require('./permissionGuard').explain('automation'); } catch {}
            notifyPasteFailed(targetApp, 'macOS blocked app control — enable it in Settings → Permissions (Automation).');
          } else {
            notifyPasteFailed(targetApp, 'The paste keystroke was blocked (check Accessibility permission).');
          }
          _unlockClipboard();
          return;
        }
        console.log(`[clipboard] pasteTextAndRestore(darwin): restoring saved clipboard after 300ms`);
        setTimeout(() => { clipboard.writeText(savedClipboard); _unlockClipboard(); }, 300);
      }
    );
  } else {
    console.log(`[clipboard] pasteTextAndRestore(linux): xdotool ctrl+v`);
    exec("xdotool key ctrl+v", { timeout: 2000, windowsHide: true }, () => {
      setTimeout(() => { console.log(`[clipboard] pasteTextAndRestore(linux): restoring saved clipboard`); clipboard.writeText(savedClipboard); _unlockClipboard(); }, 150);
    });
  }
}

async function readFieldText(hwnd) {
  if (process.platform !== 'win32' || !hwnd) return '';
  if (appState.userClipboardActive) { console.log('[clipboard] readFieldText skipped — user clipboard active'); return ''; }
  _lockClipboard();
  return new Promise((resolve) => {
    const saved = saveClipboard();
    let settled = false;
    let pollTimer = null;

    const finish = (val) => {
      if (settled) return; settled = true;
      if (pollTimer) clearInterval(pollTimer);
      restoreClipboard(saved);
      _unlockClipboard();
      resolve(val);
    };

    const hardTO = setTimeout(() => finish(''), 2000);

    try { clipboard.clear(); } catch { finish(''); clearTimeout(hardTO); return; }

    try {
      const { focusAndSelectAll } = require('./winFocus');
      if (!focusAndSelectAll(hwnd)) { finish(''); clearTimeout(hardTO); return; }
    } catch { finish(''); clearTimeout(hardTO); return; }

    let waited = 0;
    pollTimer = setInterval(() => {
      waited += 30;
      try {
        const text = clipboard.readText();
        if (text) { clearTimeout(hardTO); finish(text.trim()); return; }
      } catch {}
      if (waited >= 1000) { clearTimeout(hardTO); finish(''); }
    }, 30);
  });
}

module.exports = { saveClipboard, restoreClipboard, _doGetSelectedText, getSelectedText, pasteIntoLastApp, pasteTextAndRestoreClipboard, readFieldText, notifyPasteFailed };
