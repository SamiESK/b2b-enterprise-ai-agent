'use strict';


const { anonIndex, ME_LABEL, OTHERS_LABEL } = require('./meetingSpeakers');

const MAX_CHANGES = 200;
const MAX_NAME = 80;
const isReserved = (s) => anonIndex(s) !== null || [ME_LABEL, OTHERS_LABEL].some((r) => r.toLowerCase() === String(s).trim().toLowerCase());

class FixError extends Error { constructor(msg) { super(msg); this.name = 'FixError'; this.status = 400; } }

function cleanName(v) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (!s || s.length > MAX_NAME) throw new FixError(`speaker name must be 1–${MAX_NAME} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new FixError('speaker name has control characters');
  if (isReserved(s)) throw new FixError(`"${s}" is a reserved label, not a name`);
  return s;
}

function applySegmentFixes(segments, speakerNames, changes) {
  if (!Array.isArray(segments)) throw new FixError('transcript is not a list');
  if (!Array.isArray(changes) || !changes.length) throw new FixError('changes must be a non-empty list');
  if (changes.length > MAX_CHANGES) throw new FixError(`at most ${MAX_CHANGES} changes per request`);
  const out = segments.map((s) => (s && typeof s === 'object' ? { ...s } : s));
  const names = { ...(speakerNames && typeof speakerNames === 'object' ? speakerNames : {}) };
  let applied = 0;
  for (const c of changes) {
    if (!c || typeof c !== 'object') throw new FixError('each change is an object');
    const index = Number(c.index);
    if (!Number.isInteger(index) || index < 0 || index >= out.length) throw new FixError(`index ${c.index} is outside the transcript`);
    const to = cleanName(c.speaker);
    const cur = out[index];
    if (!cur || typeof cur !== 'object') throw new FixError(`line ${index} is not a segment`);
    const from = cur.speaker;
    if (c.all === true) {
      for (const s of out) if (s && typeof s === 'object' && s.speaker === from) { s.speaker = to; s.confidence = 0.99; s.fixedBy = 'user'; delete s.flags; applied++; }
    } else {
      cur.speaker = to; cur.confidence = 0.99; cur.fixedBy = 'user'; delete cur.flags; applied++;
    }
    names[to] = to;
  }
  const inUse = new Set(out.filter((s) => s && typeof s === 'object' && s.speaker).map((s) => s.speaker));
  for (const k of Object.keys(names)) if (!inUse.has(k)) delete names[k];
  return { segments: out, speakerNames: names, applied };
}

module.exports = { applySegmentFixes, FixError, MAX_CHANGES, MAX_NAME };
