'use strict';


const { execFile, execFileSync } = require('child_process');

const PREFIX = 'x-apple.systempreferences:com.apple.preference.security?';

const SETTINGS_PROCESSES = ['System Settings', 'System Preferences'];
let _launchedAt = 0;
const OURS_FOR_MS = 15 * 60 * 1000;
const _oursStill = () => !!_launchedAt && Date.now() - _launchedAt < OURS_FOR_MS;

function _settingsPids() {
  const pids = [];
  for (const name of SETTINGS_PROCESSES) {
    try {
      const out = execFileSync('/usr/bin/pgrep', ['-x', name], { encoding: 'utf8', timeout: 2000 });
      for (const line of out.split('\n')) { const n = parseInt(line, 10); if (n > 0) pids.push(n); }
    } catch { }
  }
  return pids;
}

function parseEtime(t) {
  const m = String(t || '').trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+m[3]) * 60 + (+m[4]);
}

function startedSince(launchedAt, ageSeconds, now = Date.now()) {
  if (!launchedAt || ageSeconds == null) return false;
  return now - ageSeconds * 1000 >= launchedAt - 3000;
}

function _ageSeconds(pid) {
  try { return parseEtime(execFileSync('/bin/ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 })); }
  catch { return null; }
}

function closeSettingsIfOurs() {
  if (process.platform !== 'darwin') return false;
  const launchedAt = _oursStill() ? _launchedAt : 0;
  _launchedAt = 0;
  if (!launchedAt) return false;
  let closed = false;
  for (const pid of _settingsPids()) {
    if (!startedSince(launchedAt, _ageSeconds(pid))) continue;
    try { process.kill(pid, 'SIGTERM'); closed = true; } catch (e) { console.warn(`[perm] closing System Settings failed: ${e && e.message}`); }
  }
  if (closed) console.log('[perm] permission on: closed the System Settings QuickMind opened');
  return closed;
}

function openPrivacyPane(anchor) {
  if (process.platform !== 'darwin') return false;
  const a = String(anchor || '').trim();
  if (!a) return false;
  const url = /^[a-z][a-z0-9.+-]*:/i.test(a) ? a : (/^[A-Za-z_]+$/.test(a) ? PREFIX + a : '');
  if (!url) { console.warn(`[perm] refusing to open a non-anchor pane: "${a}"`); return false; }
  if (!_oursStill()) _launchedAt = _settingsPids().length === 0 ? Date.now() : 0;
  try {
    const child = execFile('/usr/bin/open', [url], { timeout: 10_000 }, (err) => {
      if (err) console.warn(`[perm] open("${url}") failed: ${err.message}`);
    });
    child.unref();
    return true;
  } catch (e) {
    console.warn(`[perm] open("${url}") threw: ${e && e.message}`);
    return false;
  }
}

module.exports = { openPrivacyPane, closeSettingsIfOurs, parseEtime, startedSince };
