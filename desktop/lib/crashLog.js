
const path = require("path");

let _file;
function _logFile() {
  if (_file !== undefined) return _file;
  try {
    const { app } = require("electron");
    _file = app.isPackaged ? path.join(app.getPath("userData"), "quickmind.log") : null;
  } catch {
    _file = null;
  }
  return _file;
}

function syncLog(line) {
  try {
    const f = _logFile();
    const stamped = `[${new Date().toISOString()}] ${line}\n`;
    if (f) require("fs").appendFileSync(f, stamped);
    else if (process.env.QM_BOOTLOG === "1") console.log(line);
  } catch { }
}

function breadcrumb(stage) {
  syncLog(`[boot] ${stage}`);
}

function _stampFile() {
  try {
    const { app } = require("electron");
    return path.join(app.getPath("userData"), app.isPackaged ? "session-stamp.json" : "session-stamp-dev.json");
  } catch { return null; }
}

function checkAndArmSessionStamp() {
  const f = _stampFile();
  if (!f) return { prevClean: null, dirtyStreak: 0 };
  const fs = require("fs");
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  const prevClean = prev ? prev.clean === true : null;
  const prevStreak = prev && Number.isFinite(prev.dirtyStreak) ? prev.dirtyStreak : 0;
  const dirtyStreak = prevClean === false ? prevStreak + 1 : 0;
  try { fs.writeFileSync(f, JSON.stringify({ clean: false, startedAt: new Date().toISOString(), pid: process.pid, dirtyStreak })); } catch {}
  return prev
    ? { prevClean, prevStartedAt: prev.startedAt, dirtyStreak }
    : { prevClean: null, dirtyStreak: 0 };
}

function markCleanShutdown() {
  const f = _stampFile();
  if (!f) return;
  try { require("fs").writeFileSync(f, JSON.stringify({ clean: true, endedAt: new Date().toISOString(), dirtyStreak: 0 })); } catch {}
}

module.exports = { syncLog, breadcrumb, checkAndArmSessionStamp, markCleanShutdown };
