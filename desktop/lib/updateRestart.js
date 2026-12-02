'use strict';

const fs = require('fs');
const path = require('path');

const IDLE_RESTART_S = 10 * 60;
const ASKED_IDLE_S = 60;
const CHECK_EVERY_MS = 60 * 1000;
const STALE_BUSY_MS = 15 * 60 * 1000;
const MARKER_FILE = 'idle-restart.json';
const MARKER_FRESH_MS = 10 * 60 * 1000;

const _busy = new Map();
let _seq = 0;

function beginBusy(what, now = Date.now()) {
  const id = ++_seq;
  _busy.set(id, { what: String(what || 'work'), at: now });
  return () => { _busy.delete(id); };
}

function busyNow(now = Date.now()) {
  for (const [id, b] of _busy) if (now - b.at > STALE_BUSY_MS) _busy.delete(id);
  return [..._busy.values()].map((b) => b.what);
}

function trackGenerator(what, fn) {
  return async function* tracked(...args) {
    const end = beginBusy(what);
    try { yield* fn.apply(this, args); } finally { end(); }
  };
}

function trackAsync(what, fn) {
  return async function tracked(...args) {
    const end = beginBusy(what);
    try { return await fn.apply(this, args); } finally { end(); }
  };
}

function restartBlocker(s = {}) {
  if (s.signedOut) return 'QuickMind is not signed in yet';
  if (s.meetingBusy) return 'a meeting is recording or its notes are being written';
  if (s.dictating) return 'dictation is running';
  if (s.commandTurn) return 'a command is running';
  if (Array.isArray(s.aiInFlight) && s.aiInFlight.length) return `${s.aiInFlight[0]} is running`;
  if (s.callActive) return 'a call is in progress';
  if (s.asked === 'now') return null;
  if (s.asked) {
    const idle = Number(s.idleSec);
    return s.locked || (Number.isFinite(idle) && idle >= ASKED_IDLE_S) ? null : 'the user is active';
  }
  if (s.locked) return null;
  if (s.mainInFront) return 'QuickMind is in front';
  const idle = Number(s.idleSec);
  if (!Number.isFinite(idle) || idle < IDLE_RESTART_S) return 'the user is active';
  return null;
}

function writeMarker(userDataDir, { mainVisible }, now = Date.now()) {
  try {
    fs.writeFileSync(path.join(userDataDir, MARKER_FILE), JSON.stringify({ at: now, mainVisible: !!mainVisible }));
    return true;
  } catch { return false; }
}

function consumeMarker(userDataDir, now = Date.now()) {
  const file = path.join(userDataDir, MARKER_FILE);
  let m = null;
  try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  try { fs.unlinkSync(file); } catch { }
  if (!m || typeof m !== 'object' || !Number.isFinite(m.at) || now - m.at > MARKER_FRESH_MS || now < m.at) return null;
  return { mainVisible: m.mainVisible === true };
}

const PENDING_FILE = 'update-pending.json';
const LAUNCH_ATTEMPTS = 2;

function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function readPending(userDataDir) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(userDataDir, PENDING_FILE), 'utf8'));
    if (p && typeof p.version === 'string' && p.version) return { version: p.version, attempts: Number(p.attempts) || 0 };
  } catch { }
  return null;
}

function writePending(userDataDir, version, attempts) {
  try {
    const prev = readPending(userDataDir);
    const n = Number.isFinite(attempts) ? attempts : (prev && prev.version === version ? prev.attempts : 0);
    fs.writeFileSync(path.join(userDataDir, PENDING_FILE), JSON.stringify({ version, attempts: n }));
    return true;
  } catch { return false; }
}

function clearPending(userDataDir) {
  try { fs.unlinkSync(path.join(userDataDir, PENDING_FILE)); } catch { }
}

function installOnLaunch(userDataDir, currentVersion) {
  const p = readPending(userDataDir);
  if (!p) return null;
  if (compareVersions(p.version, currentVersion) <= 0) { clearPending(userDataDir); return null; }
  if (p.attempts >= LAUNCH_ATTEMPTS) return null;
  return p;
}

module.exports = {
  IDLE_RESTART_S, ASKED_IDLE_S, CHECK_EVERY_MS, STALE_BUSY_MS, MARKER_FILE, MARKER_FRESH_MS,
  PENDING_FILE, LAUNCH_ATTEMPTS,
  beginBusy, busyNow, trackGenerator, trackAsync,
  restartBlocker, writeMarker, consumeMarker,
  compareVersions, readPending, writePending, clearPending, installOnLaunch,
};
