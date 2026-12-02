'use strict';


const RICH_RULE =
  'The text is a formatted document written as Markdown: headings (#), **bold**, *italic*, bulleted and numbered lists, ☐/☑ checkboxes and tables. ' +
  'Keep that structure: the same headings and their levels, the same lists and checkboxes, and every table with the same columns and a header row. ' +
  'Keep bold and italics where they mark meaning, and use them the same way in anything you add. ' +
  'Reply in the same Markdown; it is pasted back into the document as formatted text. ';
const PLAIN_RULE =
  'Keep the original line breaks and layout. Do not add Markdown symbols (**, #, |, -) the original did not use: the result is pasted exactly as written. ';

function buildTransformCommand({ instruction, text, rich = false } = {}) {
  return `${instruction}\n\nText:\n${text}\n\n` +
    `[Output rules: return ONLY the resulting text, with no preamble or commentary. ${rich ? RICH_RULE : PLAIN_RULE}` +
    'If the text above is empty, gibberish, or otherwise cannot be meaningfully handled for this request, ' +
    'do NOT attempt it or ask a question — respond with exactly "CANNOT_FULFILL:" followed by one short sentence saying why.]';
}

function readTransformResult(full) {
  const text = String(full == null ? '' : full).replace(/\n?ACTION_JSON:\{[\s\S]*?\}\s*$/m, '').trimEnd();
  const declined = text.match(/^\s*CANNOT_FULFILL:\s*([\s\S]*)$/i);
  if (declined) return { declined: true, reason: declined[1].trim() || "I couldn't complete that on the selected text." };
  return { declined: false, text };
}

function isTooLongError(event) {
  if (!event) return false;
  const msg = String(event.error || event.message || '');
  return (event.status === 400 || event.status == null) && /must be under \d+ characters/i.test(msg);
}

module.exports = { buildTransformCommand, readTransformResult, isTooLongError };
