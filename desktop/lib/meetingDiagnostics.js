'use strict';


const fs = require('fs');
const path = require('path');

const DIR_NAME = 'meeting-diagnostics';
const KEEP_DAYS = 30;
const KEEP_AUDIO_DAYS = 7;
const AUDIO_FILE = 'far-end.pcm';
const LOG_FILE = 'diag.log';
const META_FILE = 'meta.json';
const OBS_FILE = 'observations.ndjson';
const UI_DUMP_FILE = 'ui-dump.json';
const SEGMENTS_FILE = 'segments.json';
const RESOURCES_FILE = 'resources.json';
const CLOCK_FILE = 'clock.json';

const LINE_RE = /\[(?:meeting|localMeeting|diarize-audio|meetingRecorder|meeting-[\w-]+|speaker|deepgram-[\w-]+|lm)\b|\bdiariz|\bspeaker|echo gate|whisper|founder/i;

function bundleName(startedAt) {
  const d = startedAt instanceof Date ? startedAt : new Date(startedAt);
  return d.toISOString().replace(/[:.]/g, '-');
}

function startedAtOf(name) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(String(name || ''));
  if (!m) return null;
  const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return Number.isFinite(t) ? t : null;
}

function labelHistogram(segments) {
  const out = {};
  for (const s of Array.isArray(segments) ? segments : []) {
    if (!s || !s.speaker) continue;
    const h = out[s.speaker] || (out[s.speaker] = { lines: 0, seconds: 0 });
    h.lines++;
    const dur = Number(s.end) - Number(s.start);
    if (Number.isFinite(dur) && dur > 0) h.seconds = Math.round((h.seconds + dur) * 10) / 10;
  }
  return out;
}

async function permissionSnapshot() {
  const out = { platform: process.platform };
  if (process.platform !== 'darwin') return out;
  try {
    const { systemPreferences } = require('electron');
    out.microphone = systemPreferences.getMediaAccessStatus('microphone');
    out.screen = systemPreferences.getMediaAccessStatus('screen');
    out.accessibility = systemPreferences.isTrustedAccessibilityClient(false);
  } catch { }
  try {
    const auto = require('./automationPermission');
    if (auto && typeof auto.statusMap === 'function') out.automation = await auto.statusMap();
  } catch { }
  return out;
}

function createMeetingDiagnostics({ userDataDir, startedAt = new Date(), console: con = console } = {}) {
  const root = userDataDir ? path.join(userDataDir, DIR_NAME) : null;
  const dir = root ? path.join(root, bundleName(startedAt)) : null;
  let ok = false;
  if (dir) { try { fs.mkdirSync(dir, { recursive: true }); ok = true; } catch { ok = false; } }
  const meta = { startedAt: new Date(startedAt).toISOString(), version: 1 };
  let restore = null;

  const append = (line) => {
    if (!ok) return;
    try { fs.appendFileSync(path.join(dir, LOG_FILE), `[${new Date().toISOString()}] ${line}\n`); } catch { }
  };
  const fmt = (args) => args.map((a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');

  return {
    dir: ok ? dir : null,
    ok,

    log(line) { append(String(line)); },

    note(fields) { if (fields && typeof fields === 'object') Object.assign(meta, fields); },

    startCapture() {
      if (!ok || restore) return;
      const prev = {};
      for (const m of ['log', 'info', 'warn', 'error', 'debug']) {
        const orig = con[m];
        if (typeof orig !== 'function') continue;
        prev[m] = orig;
        con[m] = (...args) => {
          try { const s = fmt(args); if (LINE_RE.test(s)) append(m === 'log' || m === 'info' || m === 'debug' ? s : `${m.toUpperCase()} ${s}`); } catch { }
          return orig.apply(con, args);
        };
      }
      restore = () => { for (const m of Object.keys(prev)) con[m] = prev[m]; restore = null; };
    },

    stopCapture() { if (restore) restore(); },

    writeJson(name, obj) {
      if (!ok || !name) return false;
      try { fs.writeFileSync(path.join(dir, name), JSON.stringify(obj, null, 1)); return true; } catch { return false; }
    },

    attach(name, srcPath) {
      if (!ok || !srcPath) return false;
      try { fs.copyFileSync(srcPath, path.join(dir, name)); return true; } catch { return false; }
    },

    retainAudio(pcmPath) {
      if (!ok || !pcmPath) return false;
      const dest = path.join(dir, AUDIO_FILE);
      try { fs.renameSync(pcmPath, dest); }
      catch {
        try { fs.copyFileSync(pcmPath, dest); fs.unlinkSync(pcmPath); } catch { return false; }
      }
      meta.audioRetained = true;
      try { meta.audioBytes = fs.statSync(dest).size; } catch { }
      return true;
    },

    finalize(fields) {
      if (restore) restore();
      if (fields && typeof fields === 'object') Object.assign(meta, fields);
      meta.finalizedAt = new Date().toISOString();
      if (!ok) return null;
      try { fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(meta, null, 2)); } catch { }
      return dir;
    },

    get meta() { return meta; },
  };
}

function _readMeta(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, META_FILE), 'utf8')); } catch { return null; }
}

function _listBundles(userDataDir) {
  const root = path.join(userDataDir, DIR_NAME);
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  return names
    .filter((name) => !name.endsWith('.zip'))
    .map((name) => ({ name, dir: path.join(root, name), startedAtMs: startedAtOf(name) }))
    .filter((b) => b.startedAtMs != null);
}

function _listZips(userDataDir) {
  const root = path.join(userDataDir, DIR_NAME);
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  return names
    .filter((name) => name.endsWith('.zip'))
    .map((name) => ({ name, file: path.join(root, name), startedAtMs: startedAtOf(name.slice(0, -4)) }))
    .filter((z) => z.startedAtMs != null);
}

function pruneDiagnostics(userDataDir, { now = Date.now(), keepDays = KEEP_DAYS, keepAudioDays = KEEP_AUDIO_DAYS } = {}) {
  const removed = { bundles: 0, audio: 0, zips: 0 };
  if (!userDataDir) return removed;
  for (const z of _listZips(userDataDir)) {
    if ((now - z.startedAtMs) / 86400000 > keepAudioDays) { try { fs.unlinkSync(z.file); removed.zips++; } catch { } }
  }
  for (const b of _listBundles(userDataDir)) {
    const ageDays = (now - b.startedAtMs) / 86400000;
    if (ageDays > keepDays) {
      try { fs.rmSync(b.dir, { recursive: true, force: true }); removed.bundles++; } catch { }
      continue;
    }
    if (ageDays > keepAudioDays) {
      const audio = path.join(b.dir, AUDIO_FILE);
      if (fs.existsSync(audio)) { try { fs.unlinkSync(audio); removed.audio++; } catch { } }
    }
  }
  return removed;
}

function wipeDiagnostics(userDataDir) {
  if (!userDataDir) return false;
  try { fs.rmSync(path.join(userDataDir, DIR_NAME), { recursive: true, force: true }); return true; } catch { return false; }
}

function findBundle(userDataDir, { meetingId, startedAt } = {}) {
  if (!userDataDir) return null;
  const bundles = _listBundles(userDataDir);
  if (meetingId) {
    for (const b of bundles) {
      const m = _readMeta(b.dir);
      if (m && m.meetingId === meetingId) return b.dir;
    }
  }
  const t = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(t)) return null;
  let best = null, bestD = 120000;
  for (const b of bundles) {
    const d = Math.abs(b.startedAtMs - t);
    if (d < bestD) { bestD = d; best = b.dir; }
  }
  return best;
}

function zipDir(dir, zipPath) {
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    let child;
    try {
      if (process.platform === 'darwin') child = spawn('ditto', ['-c', '-k', '--sequesterRsrc', dir, zipPath]);
      else if (process.platform === 'win32') child = spawn('powershell', ['-NoProfile', '-Command', `Compress-Archive -Force -Path "${dir}\\*" -DestinationPath "${zipPath}"`]);
      else child = spawn('zip', ['-r', '-q', zipPath, path.basename(dir)], { cwd: path.dirname(dir) });
    } catch { return resolve(null); }
    const t = setTimeout(() => { try { child.kill(); } catch {} resolve(null); }, 120000);
    child.on('error', () => { clearTimeout(t); resolve(null); });
    child.on('exit', (code) => { clearTimeout(t); resolve(code === 0 && fs.existsSync(zipPath) ? zipPath : null); });
  });
}

async function exportBundle(userDataDir, { meetingId, startedAt } = {}, { zip = zipDir } = {}) {
  const dir = findBundle(userDataDir, { meetingId, startedAt });
  if (!dir) return null;
  const hasAudio = fs.existsSync(path.join(dir, AUDIO_FILE));
  let bytes = 0;
  try { for (const f of fs.readdirSync(dir)) { try { bytes += fs.statSync(path.join(dir, f)).size; } catch {} } } catch {}
  const zipPath = await zip(dir, `${dir}.zip`);
  return { dir, zipPath, hasAudio, bytes };
}

module.exports = {
  createMeetingDiagnostics, pruneDiagnostics, wipeDiagnostics, findBundle, exportBundle, zipDir,
  labelHistogram, permissionSnapshot, bundleName, startedAtOf,
  DIR_NAME, KEEP_DAYS, KEEP_AUDIO_DAYS, AUDIO_FILE, LOG_FILE, META_FILE, OBS_FILE, SEGMENTS_FILE, UI_DUMP_FILE, RESOURCES_FILE, CLOCK_FILE, LINE_RE,
};
