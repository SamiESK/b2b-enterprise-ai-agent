'use strict';

/**
 * meetingDiagnostics — one folder per recorded meeting, holding everything
 * needed to explain a bad transcript AFTER the fact.
 *
 * Why this exists: a two-person call was saved as twelve attendees, and by the
 * time it was reported nothing could say why. The only record was
 * quickmind.log, a rolling file that is wiped at 500 KB — every decision the
 * speaker pass made had been overwritten within a day. Every diarization bug
 * closed in ADR 0009 was found by reading the pass's own trace or replaying
 * the far-end audio; without either, a bad meeting is a guess.
 *
 * So each meeting gets `<userData>/meeting-diagnostics/<startedAt>/`:
 *
 *   meta.json          engine, app, versions, permissions, the recorder's
 *                      stats, and a per-label histogram of the saved transcript
 *                      (how many lines and seconds each "Speaker N" got — twelve
 *                      labels with nine under three seconds is a diagnosis)
 *   diag.log           every meeting / diarizer / poller line the main process
 *                      logged while the meeting ran (the clustering trace with
 *                      its merge/demote numbers, the echo gate, the clock
 *                      receipt), captured by tapping console for the duration
 *   observations.ndjson  the screen poller's samples (ADR 0012), copied in
 *   ui-dump.json       only when the meeting window named nobody: one snapshot
 *                      of its accessibility tree (speakerPoller.js
 *                      AUTO_DUMP_AFTER), which is what the name-reading rules
 *                      get fixed from. It holds what that window showed.
 *   far-end.pcm        the far-end audio, always kept (pruned after
 *                      KEEP_AUDIO_DAYS) — it is what `node transcribe.js --file`
 *                      and the diarizer replay
 *   resources.json     what the meeting cost the machine, sampled from Record
 *                      to the saved notes (resourceMonitor.js): memory headroom,
 *                      swap, QuickMind's processes and each helper's. Its
 *                      summary, and where the time after End went, are in
 *                      meta.json (`resources`, `processing`).
 *   clock.json         the anchors the meeting's clocks were joined by, so
 *                      `scripts/eval-speakers.js replay` puts the screen and the
 *                      audio back on the segment clock exactly
 *
 * Kept KEEP_DAYS; audio KEEP_AUDIO_DAYS (it is ~2 MB/min). Nothing here leaves
 * the machine on its own; "Report this meeting" zips a bundle for the user to
 * send. Every function is best-effort: diagnostics can never fail a meeting.
 */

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

// Console lines the bundle keeps while a meeting runs: the recorder, both
// engines' channels, the diarizer sidecar, the speaker poller/naming, the echo
// gate, the cloud recorder. Broad on purpose — a false positive costs a line,
// a miss costs the diagnosis.
const LINE_RE = /\[(?:meeting|localMeeting|diarize-audio|meetingRecorder|meeting-[\w-]+|speaker|deepgram-[\w-]+|lm)\b|\bdiariz|\bspeaker|echo gate|whisper|founder/i;

/** The folder name for a meeting: its start instant, filesystem-safe. */
function bundleName(startedAt) {
  const d = startedAt instanceof Date ? startedAt : new Date(startedAt);
  return d.toISOString().replace(/[:.]/g, '-');
}

/** The start instant a folder name encodes, or null. */
function startedAtOf(name) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(String(name || ''));
  if (!m) return null;
  const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return Number.isFinite(t) ? t : null;
}

/**
 * Per-label totals of a saved transcript: lines and seconds of speech. Pure.
 * This is the first thing to read for an over-counted meeting.
 */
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

/** What this machine has granted, so a one-sided transcript is explainable. */
async function permissionSnapshot() {
  const out = { platform: process.platform };
  if (process.platform !== 'darwin') return out;
  try {
    const { systemPreferences } = require('electron');
    out.microphone = systemPreferences.getMediaAccessStatus('microphone');
    out.screen = systemPreferences.getMediaAccessStatus('screen');
    out.accessibility = systemPreferences.isTrustedAccessibilityClient(false);
  } catch { /* not in electron */ }
  try {
    const auto = require('./automationPermission');
    if (auto && typeof auto.statusMap === 'function') out.automation = await auto.statusMap();
  } catch { /* optional */ }
  return out;
}

/**
 * Start a bundle for a meeting. Returns the recorder object; every method is
 * safe to call whether or not the folder could be created.
 */
function createMeetingDiagnostics({ userDataDir, startedAt = new Date(), console: con = console } = {}) {
  const root = userDataDir ? path.join(userDataDir, DIR_NAME) : null;
  const dir = root ? path.join(root, bundleName(startedAt)) : null;
  let ok = false;
  if (dir) { try { fs.mkdirSync(dir, { recursive: true }); ok = true; } catch { ok = false; } }
  const meta = { startedAt: new Date(startedAt).toISOString(), version: 1 };
  let restore = null;

  const append = (line) => {
    if (!ok) return;
    try { fs.appendFileSync(path.join(dir, LOG_FILE), `[${new Date().toISOString()}] ${line}\n`); } catch { /* best effort */ }
  };
  const fmt = (args) => args.map((a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');

  return {
    dir: ok ? dir : null,
    ok,

    /** Append one line to diag.log directly (a receipt the tap would not see). */
    log(line) { append(String(line)); },

    /** Merge fields into meta.json (written at finalize). */
    note(fields) { if (fields && typeof fields === 'object') Object.assign(meta, fields); },

    /**
     * Tap console so every meeting-related line lands in diag.log as it is
     * printed, whatever else the app does with it. Wraps whatever console
     * methods are current (main.js has already wrapped them with timestamps)
     * and restores exactly those on stopCapture.
     */
    startCapture() {
      if (!ok || restore) return;
      const prev = {};
      for (const m of ['log', 'info', 'warn', 'error', 'debug']) {
        const orig = con[m];
        if (typeof orig !== 'function') continue;
        prev[m] = orig;
        con[m] = (...args) => {
          try { const s = fmt(args); if (LINE_RE.test(s)) append(m === 'log' || m === 'info' || m === 'debug' ? s : `${m.toUpperCase()} ${s}`); } catch { /* never break logging */ }
          return orig.apply(con, args);
        };
      }
      restore = () => { for (const m of Object.keys(prev)) con[m] = prev[m]; restore = null; };
    },

    stopCapture() { if (restore) restore(); },

    /** Write JSON into the bundle under `name` (the final transcript, for the
     *  evaluation corpus — scripts/eval-speakers.js init reads it). */
    writeJson(name, obj) {
      if (!ok || !name) return false;
      try { fs.writeFileSync(path.join(dir, name), JSON.stringify(obj, null, 1)); return true; } catch { return false; }
    },

    /** Copy a file into the bundle under `name`. Returns true on success. */
    attach(name, srcPath) {
      if (!ok || !srcPath) return false;
      try { fs.copyFileSync(srcPath, path.join(dir, name)); return true; } catch { return false; }
    },

    /**
     * Take ownership of the far-end PCM the recorder would otherwise delete.
     * Returns true when the file now lives in the bundle (the caller must then
     * NOT unlink it). A rename across volumes falls back to copy+unlink.
     */
    retainAudio(pcmPath) {
      if (!ok || !pcmPath) return false;
      const dest = path.join(dir, AUDIO_FILE);
      try { fs.renameSync(pcmPath, dest); }
      catch {
        try { fs.copyFileSync(pcmPath, dest); fs.unlinkSync(pcmPath); } catch { return false; }
      }
      meta.audioRetained = true;
      try { meta.audioBytes = fs.statSync(dest).size; } catch { /* size is a nicety */ }
      return true;
    },

    /** Stop the tap and write meta.json. Idempotent. */
    finalize(fields) {
      if (restore) restore();
      if (fields && typeof fields === 'object') Object.assign(meta, fields);
      meta.finalizedAt = new Date().toISOString();
      if (!ok) return null;
      try { fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(meta, null, 2)); } catch { /* best effort */ }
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

/** The report zips beside the bundles (exportBundle writes <bundle>.zip). */
function _listZips(userDataDir) {
  const root = path.join(userDataDir, DIR_NAME);
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  return names
    .filter((name) => name.endsWith('.zip'))
    .map((name) => ({ name, file: path.join(root, name), startedAtMs: startedAtOf(name.slice(0, -4)) }))
    .filter((z) => z.startedAtMs != null);
}

/**
 * Delete bundles older than keepDays and audio older than keepAudioDays.
 * Returns what it removed, for the log line.
 */
function pruneDiagnostics(userDataDir, { now = Date.now(), keepDays = KEEP_DAYS, keepAudioDays = KEEP_AUDIO_DAYS } = {}) {
  const removed = { bundles: 0, audio: 0, zips: 0 };
  if (!userDataDir) return removed;
  // A report zip carries the audio, so it lives as long as the audio does.
  for (const z of _listZips(userDataDir)) {
    if ((now - z.startedAtMs) / 86400000 > keepAudioDays) { try { fs.unlinkSync(z.file); removed.zips++; } catch { /* next time */ } }
  }
  for (const b of _listBundles(userDataDir)) {
    const ageDays = (now - b.startedAtMs) / 86400000;
    if (ageDays > keepDays) {
      try { fs.rmSync(b.dir, { recursive: true, force: true }); removed.bundles++; } catch { /* next time */ }
      continue;
    }
    if (ageDays > keepAudioDays) {
      const audio = path.join(b.dir, AUDIO_FILE);
      if (fs.existsSync(audio)) { try { fs.unlinkSync(audio); removed.audio++; } catch { /* next time */ } }
    }
  }
  return removed;
}

/** Delete every bundle and zip — what "Wipe all data" calls. */
function wipeDiagnostics(userDataDir) {
  if (!userDataDir) return false;
  try { fs.rmSync(path.join(userDataDir, DIR_NAME), { recursive: true, force: true }); return true; } catch { return false; }
}

/**
 * The bundle for a saved meeting: by the server's meeting id when meta.json
 * carries it, else the bundle whose start is nearest the meeting's start_at
 * (within two minutes — the recorder and the server stamp it independently).
 */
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

/** Zip a folder with the OS's own tool; resolves the zip path, or null. */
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

/**
 * Package a meeting's bundle for sending: a zip next to the bundle, or the
 * folder itself when zipping fails. Returns { dir, zipPath, hasAudio, bytes }
 * or null when there is no bundle for that meeting.
 */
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
