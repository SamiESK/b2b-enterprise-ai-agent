'use strict';


const MAX_MEMORY_TEXT = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanMemoryText(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'The memory must be text.' };
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, error: 'The memory is empty.' };
  if (text.length > MAX_MEMORY_TEXT) return { ok: false, error: `The memory is longer than ${MAX_MEMORY_TEXT} characters.` };
  return { ok: true, text };
}

function isMemoryId(id) {
  return typeof id === 'string' && UUID_RE.test(id);
}

function toVector(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const a = JSON.parse(v); return Array.isArray(a) ? a : null; } catch { return null; } }
  return null;
}

function cosineDistance(a, b) {
  const x = toVector(a), y = toVector(b);
  if (!x || !y || x.length !== y.length || !x.length) return null;
  let dot = 0, nx = 0, ny = 0;
  for (let i = 0; i < x.length; i++) { dot += x[i] * y[i]; nx += x[i] * x[i]; ny += y[i] * y[i]; }
  if (!nx || !ny) return null;
  return 1 - dot / (Math.sqrt(nx) * Math.sqrt(ny));
}

function isCorrection(oldEmbedding, newEmbedding, radius) {
  const d = cosineDistance(oldEmbedding, newEmbedding);
  return d === null ? true : d >= radius;
}

module.exports = { cleanMemoryText, isMemoryId, cosineDistance, isCorrection, MAX_MEMORY_TEXT };
