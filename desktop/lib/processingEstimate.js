'use strict';
// ── HOW LONG UNTIL THE NOTES ARE READY ──────────────────────────────────────
// After Stop, a meeting's notes take a while: the engine finishes the
// transcript, then the server writes the notes. The Meetings item and the
// record pill show an estimate of that wait (src/overlay/meeting-live-nav.js,
// src/overlay/meetings.js).
//
// The estimate learns on this machine. Each finished write-up stores how long
// the meeting ran and how long its notes took (`meetingProcessingSamples`, the
// last SAMPLE_MAX). The next estimate scales the typical past wait by meeting
// length. Engine speed, network and server load all differ by machine, so the
// local history is a better guide than any constant.
//
// Until there is any history, DEFAULT_BASE_MS + DEFAULT_PER_MIN_MS is a
// starting guess, not a measurement. The first finished meeting replaces it.
//
// Pure: no Electron, no clock. Tested in __tests__/processing-estimate.test.js.

const SAMPLE_MAX = 10;
// Work that does not grow with the meeting (finishing the stream, one model
// call), counted as this many minutes of meeting. It keeps a 2-minute meeting
// from predicting a near-zero wait.
const FIXED_MIN = 5;
const DEFAULT_BASE_MS = 20_000;
const DEFAULT_PER_MIN_MS = 1_500;
const MIN_MS = 10_000;
const MAX_MS = 10 * 60_000;

const _clamp = (ms) => Math.round(Math.min(MAX_MS, Math.max(MIN_MS, ms)));
const _valid = (s) => s && Number(s.meetingMs) >= 0 && Number(s.ms) > 0 && Number(s.ms) < 60 * 60_000;

/** Estimated wait (ms) for a meeting that ran `meetingMs`, given past samples. */
function estimateProcessingMs(meetingMs, samples) {
  const mins = Math.max(0, Number(meetingMs) || 0) / 60_000;
  const past = (Array.isArray(samples) ? samples : []).filter(_valid);
  if (!past.length) return _clamp(DEFAULT_BASE_MS + DEFAULT_PER_MIN_MS * mins);
  // Each sample says "this many ms per weighted minute"; take the median, so
  // one stalled network retry does not skew every estimate after it.
  const rates = past
    .map((s) => Number(s.ms) / (FIXED_MIN + Number(s.meetingMs) / 60_000))
    .sort((a, b) => a - b);
  const mid = rates.length >> 1;
  const rate = rates.length % 2 ? rates[mid] : (rates[mid - 1] + rates[mid]) / 2;
  return _clamp(rate * (FIXED_MIN + mins));
}

/** The sample list with one more finished write-up, newest last, capped. */
function addProcessingSample(samples, meetingMs, ms) {
  const next = { meetingMs: Math.max(0, Math.round(Number(meetingMs) || 0)), ms: Math.round(Number(ms) || 0) };
  const list = (Array.isArray(samples) ? samples : []).filter(_valid);
  if (!_valid(next)) return list.slice(-SAMPLE_MAX);
  return [...list, next].slice(-SAMPLE_MAX);
}

module.exports = { estimateProcessingMs, addProcessingSample, SAMPLE_MAX, MIN_MS, MAX_MS };
