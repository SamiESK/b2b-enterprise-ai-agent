'use strict';

/**
 * screenEditIntent — "change this document" means change THIS document, never
 * "here is a PDF of it".
 *
 * 2026-10-11, a Google Doc open in Safari:
 *
 *   "In this document, I want you to mark everything done."
 *       → a PDF copy of the doc, "updated".
 *   "I'm talking about in this document … actually change the text over here."
 *       → "I can't directly edit the text in your Google Docs document, but I
 *          can create a new version of the document, like a PDF…" — and a PDF.
 *
 * Neither asked for a file. The second was forced by routes/ai.js's
 * file-promise detector, which read the OFFER "I can create a new version of
 * the document" as a promise it had to keep.
 *
 * So, when the user asks to change something that is open on their screen and
 * names no file, download or export, no file is made: neither the model's own
 * [FILE] block nor a forced one. Pure; tested directly.
 */

// Something open in front of them: "this document", "the doc I have open",
// "over here", "on my screen", "in this page".
const ON_SCREEN = new RegExp([
  String.raw`\b(?:this|that|the\s+current|the\s+open|my\s+open)\s+(?:google\s+)?(?:doc(?:ument)?|page|sheet|spreadsheet|file|email|draft|note|text|list|checklist|form|tab|window|slide|deck)\b`,
  String.raw`\b(?:doc(?:ument)?|page|sheet|file|tab|window)\s+(?:i(?:'m|\s+am)\s+(?:on|in|looking\s+at)|i\s+have\s+open|(?:that'?s|that\s+is)\s+open|on\s+(?:my|the)\s+screen)\b`,
  String.raw`\b(?:in|on)\s+(?:here|this)\b`,
  String.raw`\b(?:over\s+)?here\b`,
  String.raw`\bon\s+(?:my|the)\s+screen\b`,
].join('|'), 'i');

// Changing it, in place.
const EDIT_VERB = /\b(?:mark|check(?:\s+off)?|tick|cross\s+(?:off|out)|strike|change|edit|updat|fix|modif|rewrit|reword|correct|replac|delet|remov|add|insert|type|fill(?:\s+in)?|format|bold|highlight|renam|reorder|sort|clean\s+up|tidy|move)\w*/i;

// A file the user actually asked for. "doc"/"document" are deliberately not
// here: "this document" names the thing on screen, not a format. Markdown is a
// format only as a FILE ("a markdown file", "a .md", 2026-11-08): "rewrite this
// doc in markdown" is the text, in the chat.
const NAMES_FILE = /\b(?:pdf|docx|word\s+(?:doc|document|file)|excel|xlsx|csv|spreadsheet\s+file|markdown\s+(?:file|doc(?:ument)?)|md\s+file|(?<=\.)md|\.docx|\.pdf|\.xlsx|download(?:able)?|export|save\s+(?:it\s+|this\s+|that\s+)?as|(?:a|an)\s+(?:new\s+)?(?:file|copy|version)|new\s+(?:file|document|doc))\b/i;

/**
 * True when the command asks to change something open on the user's screen
 * and names no file: then no file is made for it.
 */
function editsWhatsOnScreen(command) {
  const c = String(command || '');
  if (!c.trim() || NAMES_FILE.test(c)) return false;
  return ON_SCREEN.test(c) && EDIT_VERB.test(c);
}

/** Does the command name a file, a download or an export? */
function namesFile(command) {
  return NAMES_FILE.test(String(command || ''));
}

module.exports = { editsWhatsOnScreen, namesFile };
