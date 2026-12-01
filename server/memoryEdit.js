'use strict';

/**
 * Editing a memory by hand (ADR 0028): what the new text may be, and whether
 * the change corrects the memory or only rewords it. Pure, so the rules are
 * tested on their own; memory.updateMemory does the saving.
 */

const MAX_MEMORY_TEXT = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The new text as one trimmed paragraph: { ok: true, text } or { ok: false, error }. */
function cleanMemoryText(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'The memory must be text.' };
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, error: 'The memory is empty.' };
  if (text.length > MAX_MEMORY_TEXT) return { ok: false, error: `The memory is longer than ${MAX_MEMORY_TEXT} characters.` };
  return { ok: true, text };
}

/** A user_memory id is a UUID; anything else names no memory. */
function isMemoryId(id) {
  return typeof id === 'string' && UUID_RE.test(id);
}

/** An embedding as numbers: pgvector hands them back as text ("[0.1,…]"). */
function toVector(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') { try { const a = JSON.parse(v); return Array.isArray(a) ? a : null; } catch { return null; } }
  return null;
}

/** Cosine distance, as pgvector's <=> measures it; null when either is missing. */
function cosineDistance(a, b) {
  const x = toVector(a), y = toVector(b);
  if (!x || !y || x.length !== y.length || !x.length) return null;
  let dot = 0, nx = 0, ny = 0;
  for (let i = 0; i < x.length; i++) { dot += x[i] * y[i]; nx += x[i] * x[i]; ny += y[i] * y[i]; }
  if (!nx || !ny) return null;
  return 1 - dot / (Math.sqrt(nx) * Math.sqrt(ny));
}

/**
 * A correction changes what the memory says; a rewording does not. Only a
 * correction quiets the old claim in the conversations it came from: the new
 * text embeds at least `radius` away from the old (the same tight radius
 * stale-context suppression uses), or the distance cannot be told.
 */
function isCorrection(oldEmbedding, newEmbedding, radius) {
  const d = cosineDistance(oldEmbedding, newEmbedding);
  return d === null ? true : d >= radius;
}

module.exports = { cleanMemoryText, isMemoryId, cosineDistance, isCorrection, MAX_MEMORY_TEXT };
