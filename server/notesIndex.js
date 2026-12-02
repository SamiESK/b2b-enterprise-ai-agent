'use strict';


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
