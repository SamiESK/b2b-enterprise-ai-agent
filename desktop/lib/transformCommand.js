'use strict';
// ── ONE WAY TO TRANSFORM TEXT ─────────────────────────────────────────────────
//
// QuickDot runs a prompt on the text selected in any app (ipc/magicDot.js,
// quickdot:run-prompt). Notes runs the same prompts on the open note, or on the
// part of it that is selected (ipc/notes.js, notes:transform): its three
// built-ins and every QuickDot prompt of the user's own. 2026-11-05: "can we
// add transforms? like custom ones?" … "share them with quickdot".
//
// Both build the request here and read the answer here, so a prompt does the
// same thing in Notes as it does on a selection elsewhere. Both send it to the
// server's lean QuickDot endpoint (/api/ai/quickdot): one fast model, no
// memory, no lookups, and no actions. A transform is "rewrite this", and the
// command pipeline can also create reminders, tasks or notes, or answer with a
// [DRAFT] block. That is not something a rewrite should ever do to a note.

// No length limit (2026-11-08: "remove the character cap to stop receiving the
// api errors and ai stream errors … for both enterprise and the client consumer
// app"). The server refused a request over 20,000 characters; now it changes a
// long text piece by piece in that one request (server/transformPieces.js), so
// the whole text goes, whatever its length.

// A formatted text goes to the model as Markdown that mirrors its formatting,
// with the rule to keep that structure: the answer goes back as rich text. A
// plain one is told not to invent Markdown, since it is pasted as written.
const RICH_RULE =
  'The text is a formatted document written as Markdown: headings (#), **bold**, *italic*, bulleted and numbered lists, ☐/☑ checkboxes and tables. ' +
  'Keep that structure: the same headings and their levels, the same lists and checkboxes, and every table with the same columns and a header row. ' +
  'Keep bold and italics where they mark meaning, and use them the same way in anything you add. ' +
  'Reply in the same Markdown; it is pasted back into the document as formatted text. ';
const PLAIN_RULE =
  'Keep the original line breaks and layout. Do not add Markdown symbols (**, #, |, -) the original did not use: the result is pasted exactly as written. ';

/**
 * The request for one transform: the instruction, the text, and the output
 * rules. The CANNOT_FULFILL line lets the model decline cleanly, instead of
 * answering with a chatty refusal that would be pasted over the user's text.
 * @param {{ instruction: string, text: string, rich?: boolean }} o
 * @returns {string}
 */
function buildTransformCommand({ instruction, text, rich = false } = {}) {
  return `${instruction}\n\nText:\n${text}\n\n` +
    `[Output rules: return ONLY the resulting text, with no preamble or commentary. ${rich ? RICH_RULE : PLAIN_RULE}` +
    'If the text above is empty, gibberish, or otherwise cannot be meaningfully handled for this request, ' +
    'do NOT attempt it or ask a question — respond with exactly "CANNOT_FULFILL:" followed by one short sentence saying why.]';
}

/**
 * What came back: the text, or the reason the model declined.
 * @param {string} full  every chunk of the answer, joined
 * @returns {{ declined: false, text: string } | { declined: true, reason: string }}
 */
function readTransformResult(full) {
  const text = String(full == null ? '' : full).replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
  const declined = text.match(/^\s*CANNOT_FULFILL:\s*([\s\S]*)$/i);
  if (declined) return { declined: true, reason: declined[1].trim() || "I couldn't complete that on the selected text." };
  return { declined: false, text };
}

/** Is this stream error the "too long" refusal of a server from before
 *  2026-11-08 (a 400 over its 20,000-character cap)? Notes then runs the
 *  transform the old way; today's server never sends it. */
function isTooLongError(event) {
  if (!event) return false;
  const msg = String(event.error || event.message || '');
  return (event.status === 400 || event.status == null) && /must be under \d+ characters/i.test(msg);
}

module.exports = { buildTransformCommand, readTransformResult, isTooLongError };
