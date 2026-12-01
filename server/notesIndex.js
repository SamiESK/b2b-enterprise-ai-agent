'use strict';

/**
 * notesIndex.js — the NOTES block in every command's context: each saved
 * note's id, title and first words, so the model can name the note to update
 * or delete, and know which notes exist.
 *
 * It is a preview, and a cut preview says so. The live scorecard (2026-11-04,
 * 4 answers a side) had "what's in my Acme note?" answered 1 run in 4 with the
 * note's first 100 characters quoted as if they were all of it («… and she
 * wants SSO before the»), and "what did I promise Priya?" from the same words,
 * with no lookup: nothing in the line said there was more. The number of
 * characters is the whole note's, so the model can tell a stub from a page.
 *
 * One function for the route (routes/ai.js) and the live scorecard
 * (scorecard/live.js), which copied the route's line before.
 */

function notesIndexContext(notes, { previewChars = 100 } = {}) {
  const rows = Array.isArray(notes) ? notes.filter(Boolean) : [];
  if (!rows.length) return '';
  const max = Math.max(1, Number(previewChars) || 100);
  const lines = rows.map((n) => {
    const body = String(n.body || '').replace(/\s+/g, ' ').trim();
    const preview = body.length > max
      ? `${body.slice(0, max)}… (first ${max} of ${body.length} characters)`
      : body;
    const d = n.updated_at ? new Date(n.updated_at) : null;
    const updated = d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '';
    return `- [id ${n.id}] "${n.title || 'Untitled'}"${updated ? ` (updated ${updated})` : ''}${preview ? `: ${preview}` : ''}`;
  });
  return `\n\nNOTES (the user's saved notes — use these ids for note updates/deletes):\n${lines.join('\n')}\n`;
}

module.exports = { notesIndexContext };
