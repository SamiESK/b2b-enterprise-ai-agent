'use strict';

/**
 * processingReceipt — one line saying where the time after End went, and how
 * much memory the machine had while it went:
 *
 *   processing took 368.2s: speaker poller 0.2s, transcriber drain 3.1s,
 *   diarization 352.0s (final pass: 38.0 min of audio, cpu 396.0s, peak 957 MB;
 *   7 live passes, longest 120.0s, peak 900 MB), naming 0.1s, audit 0.1s,
 *   notes 12.4s · after End: memory available 31% at lowest, swap 2.1 GB,
 *   QuickMind 850 MB, diarizer 957 MB
 *
 * It is the first thing to read when a meeting "took forever" or the machine
 * froze while it processed (docs/runbooks/meeting-diagnostics.md). Pure; every
 * part is optional — a cloud meeting has no diarizer, Windows samples no
 * helpers, an old runtime reports no peak memory.
 */

const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
const size = (mbv) => (mbv >= 1024 ? `${(mbv / 1024).toFixed(1)} GB` : `${Math.round(mbv)} MB`);
const fin = Number.isFinite;

function passCost(run) {
  const bits = [];
  if (fin(run.cpuMs)) bits.push(`cpu ${sec(run.cpuMs)}`);
  if (fin(run.maxRssMB)) bits.push(`peak ${size(run.maxRssMB)}`);
  return bits;
}

function diarizationDetail(runs) {
  if (!runs) return '';
  const parts = [];
  const f = runs.final;
  if (f) {
    const bits = [`${f.audioMin} min of audio`, ...passCost(f)];
    if (f.stats && f.stats.timedOut) bits.push('count out of time');
    if (f.killed) bits.push(`killed (${f.killed})`);
    else if (f.regions == null) bits.push('no regions');
    parts.push(`final pass: ${bits.join(', ')}`);
  }
  const l = runs.live;
  if (l && l.passes) {
    const bits = [`${l.passes} live pass${l.passes === 1 ? '' : 'es'}`];
    if (fin(l.longestMs)) bits.push(`longest ${sec(l.longestMs)}`);
    if (fin(l.maxRssMB)) bits.push(`peak ${size(l.maxRssMB)}`);
    if (l.timedOut) bits.push(`${l.timedOut} timed out`);
    parts.push(bits.join(', '));
  }
  return parts.length ? ` (${parts.join('; ')})` : '';
}

function memoryDetail(resources) {
  if (!resources) return '';
  const p = resources.processing || resources.recording;
  if (!p) return '';
  const when = resources.processing ? 'after End' : 'while recording';
  const bits = [];
  if (fin(p.minMemAvailablePct)) bits.push(`memory available ${p.minMemAvailablePct}% at lowest`);
  else if (fin(p.minAvailMB)) bits.push(`${size(p.minAvailMB)} available at lowest${fin(resources.totalMB) ? ` of ${size(resources.totalMB)}` : ''}`);
  else if (fin(p.minFreeMB)) bits.push(`${size(p.minFreeMB)} free at lowest${fin(resources.totalMB) ? ` of ${size(resources.totalMB)}` : ''}`);
  if (fin(p.maxSwapUsedMB) && p.maxSwapUsedMB > 0) bits.push(`swap ${size(p.maxSwapUsedMB)}`);
  if (fin(p.peakAppMB)) bits.push(`QuickMind ${size(p.peakAppMB)}`);
  for (const [role, v] of Object.entries(p.peakChildMB || {})) bits.push(`${role.split(':')[0]}${role.includes(':') ? ` (${role.split(':')[1]})` : ''} ${size(v)}`);
  return bits.length ? ` · ${when}: ${bits.join(', ')}` : '';
}

/**
 * @param {{ processing?: {totalMs, pollerMs, recorderMs, summaryMs, steps?}, runs?: object, resources?: object }} p
 *   processing  ipc/meeting.js's clock: the whole wait, and the recorder's own
 *               stats.timeline as `steps`
 *   runs        the recorder's stats.diarizationRuns
 *   resources   resourceMonitor's summary
 */
function describeProcessing({ processing, runs, resources } = {}) {
  if (!processing || !fin(processing.totalMs)) return null;
  const parts = [];
  if (fin(processing.pollerMs)) parts.push(`speaker poller ${sec(processing.pollerMs)}`);
  const st = processing.steps;
  if (st) {
    if (fin(st.drainMs)) {
      const forced = (st.drains || []).filter((d) => d && d.forced).map((d) => d.who);
      parts.push(`transcriber drain ${sec(st.drainMs)}${forced.length ? ` (force-stopped: ${forced.join(', ')})` : ''}`);
    }
    if (fin(st.diarizationMs)) parts.push(`diarization ${sec(st.diarizationMs)}${diarizationDetail(runs)}`);
    if (fin(st.namingMs)) parts.push(`naming ${sec(st.namingMs)}`);
    if (fin(st.voiceProfilesMs) && st.voiceProfilesMs >= 50) parts.push(`voice profiles ${sec(st.voiceProfilesMs)}`);
    if (fin(st.auditMs)) parts.push(`audit ${sec(st.auditMs)}`);
  } else if (fin(processing.recorderMs)) {
    parts.push(`recorder ${sec(processing.recorderMs)}`);
  }
  if (fin(processing.summaryMs)) parts.push(`notes ${sec(processing.summaryMs)}`);
  return `processing took ${sec(processing.totalMs)}${parts.length ? `: ${parts.join(', ')}` : ''}${memoryDetail(resources)}`;
}

module.exports = { describeProcessing };
