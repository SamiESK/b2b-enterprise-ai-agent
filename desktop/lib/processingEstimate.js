'use strict';

const SAMPLE_MAX = 10;
const FIXED_MIN = 5;
const DEFAULT_BASE_MS = 20_000;
const DEFAULT_PER_MIN_MS = 1_500;
const MIN_MS = 10_000;
const MAX_MS = 10 * 60_000;

const _clamp = (ms) => Math.round(Math.min(MAX_MS, Math.max(MIN_MS, ms)));
const _valid = (s) => s && Number(s.meetingMs) >= 0 && Number(s.ms) > 0 && Number(s.ms) < 60 * 60_000;

function estimateProcessingMs(meetingMs, samples) {
  const mins = Math.max(0, Number(meetingMs) || 0) / 60_000;
  const past = (Array.isArray(samples) ? samples : []).filter(_valid);
  if (!past.length) return _clamp(DEFAULT_BASE_MS + DEFAULT_PER_MIN_MS * mins);
  const rates = past
    .map((s) => Number(s.ms) / (FIXED_MIN + Number(s.meetingMs) / 60_000))
    .sort((a, b) => a - b);
  const mid = rates.length >> 1;
  const rate = rates.length % 2 ? rates[mid] : (rates[mid - 1] + rates[mid]) / 2;
  return _clamp(rate * (FIXED_MIN + mins));
}

function addProcessingSample(samples, meetingMs, ms) {
  const next = { meetingMs: Math.max(0, Math.round(Number(meetingMs) || 0)), ms: Math.round(Number(ms) || 0) };
  const list = (Array.isArray(samples) ? samples : []).filter(_valid);
  if (!_valid(next)) return list.slice(-SAMPLE_MAX);
  return [...list, next].slice(-SAMPLE_MAX);
}

module.exports = { estimateProcessingMs, addProcessingSample, SAMPLE_MAX, MIN_MS, MAX_MS };
