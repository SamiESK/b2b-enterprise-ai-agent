'use strict';

/**
 * noteIntent — "put that into my notes" must end in a NOTE, never a file.
 *
 * Two failures, one conversation (2026-09-23):
 *
 *   "…can you draft an outline for the scoping doc? Put that into the notes
 *    section for me."  → the model drafted the outline and ended "once
 *    finalized, you can add this outline to your notes" — no [NOTE_CREATE].
 *
 *   "Okay, that's good. Now put it into notes."  → "I've added the scoping
 *    document outline to your notes." — again no [NOTE_CREATE]; and the
 *    file-promise detector in routes/ai.js read "I've added … document" as a
 *    promised FILE, forced one, and built it from the screen — a DOCX named
 *    after the Claude submission form the user happened to be looking at.
 *
 * So: a note request (the user's words) or a note claim (the model's) turns
 * OFF forced file generation unless the user named a file format, and turns
 * ON a forced note when the model emitted no note block. Pure; tested directly.
 */

const NOTE_WORD = String.raw`notes?(?:\s+(?:section|tab|app|page))?`;

// "<make-something verb> … in(to)/to/as (my/the/a) (new) note(s)". The verb list
// is every way people ask to PRODUCE something there — "put it in my notes",
// "create me an outline in my notes", "draft this into a note". It missed
// "create … in my notes" when it listed only put/add/save-style verbs.
const MAKE_VERB = String.raw`put|add|save|store|write|jot|stick|keep|place|drop|pop|throw|copy|move|turn|make|create|draft|build|generate|outline|type|record|log|capture|compile|start|set\s+up|dump|paste`;
const ASK_INTO_NOTES = new RegExp(
  String.raw`\b(?:${MAKE_VERB})\b[^.?!\n]{0,80}?\b(?:in|into|to|onto|as|under)\s+(?:a\s+|an\s+|my\s+|the\s+|your\s+)?(?:new\s+)?${NOTE_WORD}\b`,
  'i'
);
// Reads that mention notes as a PLACE to look, not to write: "what's in my
// notes", "search my notes", "anything in my notes about…", "from my notes".
const READS_NOTES = /\b(?:what(?:'s|\s+is|\s+do\s+i\s+have)|anything|something|everything|search|find|look(?:\s+up)?|check|read|show|open|pull\s+up)\b[^.?!\n]{0,40}?\b(?:in|from|through|at)\s+(?:my|the)\s+notes?\b|\bfrom\s+my\s+notes?\b/i;
// "make/create/write/take/start a note", "new note", "note this down"
const ASK_A_NOTE = /\b(?:make|create|write|take|start|open|add)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:new\s+|quick\s+)?note\b|\bnew note\b|\bnote (?:this|that|it) down\b/i;

// The model saying it saved (or telling the user to save) something as a note.
const CLAIMS_NOTE = new RegExp(
  String.raw`\b(?:added|saved|put|created|stored|made|placed|written|wrote|copied|moved|add|save|put)\b[^.?!\n]{0,80}?\b(?:in|into|to|as|under)\s+(?:a\s+|an\s+|my\s+|the\s+|your\s+)?(?:new\s+)?${NOTE_WORD}\b`,
  'i'
);

// A file FORMAT the user actually asked for. "doc" / "document" are left out
// on purpose: "the scoping doc" names the subject, not a file type. Markdown
// only as a file ("a markdown file", "a .md"): "my notes in markdown" is not one.
const NAMES_FILE_FORMAT = /\b(?:pdf|docx|word\s+(?:doc|document|file)|spreadsheet|excel|xlsx|csv|markdown\s+(?:file|doc(?:ument)?)|md\s+file|(?<=\.)md|\.docx|\.pdf|download(?:able)?|export)\b/i;

const NOTE_BLOCK = /\[NOTE_(?:CREATE|UPDATE|DELETE)\]/;

// The model saying it UPDATED a note, or handing back "the updated notes",
// with nothing saved behind it (2026-10-04: "just add test1, 2 and 3" →
// "Here are the updated notes for your father-in-law's project: test1…").
const CLAIMS_NOTE_UPDATE = /\bhere (?:are|is) (?:the |your )?updated note|\b(?:i'?ve|i have) updated (?:the|your)\b[^.?!\n]{0,60}\bnote|\bupdated (?:the|your) [^.?!\n]{0,60}\bnote\b/i;

// The assistant's last reply asked the user WHAT to put in a note ("Please
// provide the additional notes you'd like to add"). The user's next message is
// that content, whatever words it uses — "just add test1, 2 and 3" never says
// "note", which is why nothing caught it.
const ASKS_NOTE_CONTENT = /\b(?:provide|share|tell me|let me know|send me|what (?:would|do) you (?:like|want)|what should i (?:add|put|include)|which (?:items|details|points))\b/i;
function pendingNoteRequest(history) {
  if (!Array.isArray(history)) return false;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m || typeof m.content !== 'string') continue;
    if (m.role !== 'assistant') continue;
    const t = m.content;
    if (NOTE_BLOCK.test(t)) return false;              // it already acted
    return /\bnotes?\b/i.test(t) && ASKS_NOTE_CONTENT.test(t) && /\?|please|let me know/i.test(t);
  }
  return false;
}

function asksForNote(command) {
  const c = String(command || '');
  if (ASK_A_NOTE.test(c)) return true;
  return ASK_INTO_NOTES.test(c) && !READS_NOTES.test(c);
}

function claimsNote(reply) {
  const r = String(reply || '');
  return CLAIMS_NOTE.test(r) || CLAIMS_NOTE_UPDATE.test(r);
}

// Changing a note: "update the note", "add milk to my shopping note".
const EDIT_VERB = String.raw`update|edit|change|add|append|insert|include|put|remove|delete|rename|fix|rewrite|revise|expand|extend|tweak|correct|replace`;
const EDITS_A_NOTE = new RegExp(String.raw`\b(?:${EDIT_VERB})\b[^.?!\n]{0,80}?\b${NOTE_WORD}\b`, 'i');
// The same said of the note the last reply wrote, without naming it: "update
// it with today's date", "also add the hotel". It opens with the verb.
// "Don't forget to add the super upcharges as well" and "remember to include
// the deposit" ask the same thing (2026-10-29).
const EDITS_IT = new RegExp(
  String.raw`^\s*(?:(?:ok(?:ay)?|great|perfect|thanks?|now|also|and|then)[\s,]+)*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:(?:don['’]?t\s+forget|do\s+not\s+forget|remember|make\s+sure)\s+(?:to\s+)?)?(?:also\s+)?(?:${EDIT_VERB})\b`,
  'i'
);

function lastReplyWroteNote(history) {
  if (!Array.isArray(history)) return false;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m && m.role === 'assistant' && typeof m.content === 'string') return NOTE_BLOCK.test(m.content);
  }
  return false;
}

/**
 * True when the message WRITES a note: makes one, changes one, or changes the
 * one the last reply wrote. routes/ai.js keeps these off the web path, which
 * strips the notes list and the ids an update needs: there the model said
 * "updated" with no block behind it, and the web model cited whatever it had
 * searched (2026-10-22: a time-zone site on a note update).
 */
function writesNote(command, history = null) {
  const c = String(command || '').slice(0, 1000);
  if (asksForNote(c)) return true;
  if (READS_NOTES.test(c)) return false;
  if (EDITS_A_NOTE.test(c)) return true;
  if (pendingNoteRequest(history)) return true;
  return EDITS_IT.test(c) && lastReplyWroteNote(history);
}

/** True when a forced FILE would be wrong: the exchange is about notes and the
 *  user never named a file format. */
function suppressForcedFile(command, reply) {
  if (NAMES_FILE_FORMAT.test(String(command || ''))) return false;
  return asksForNote(command) || claimsNote(reply);
}

/**
 * Is there a note block the executor can carry out? Its JSON must parse, after
 * the same repair the route gives the reply before executing it (an escaped
 * marker, a forgotten closer: controlMarkers.js). A block that cannot be read
 * saves nothing and draws no card, so to the user it is the same as none: the
 * reply says "updated" and the note is unchanged.
 */
function hasUsableNoteBlock(reply) {
  const text = require('./controlMarkers').normalizeControlMarkers(String(reply || ''));
  const re = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    try { if (JSON.parse(m[2])) return true; } catch { /* not readable: keep looking */ }
  }
  return false;
}

/** True when the server should create the note the model forgot: the user
 *  asked for one (or the model says it made one) and no usable note block
 *  exists. */
function needsForcedNote(command, reply, { isQuestion = false, history = null } = {}) {
  if (hasUsableNoteBlock(reply)) return false;
  // An explicit ask wins even when it is phrased as a question — "can you
  // create me an outline in my notes" is a request, and the route's question
  // test (anything starting "can", "could", "would"…) used to veto it.
  if (asksForNote(command)) return true;
  // The answer to our own "what should I add to the note?".
  if (!isQuestion && pendingNoteRequest(history)) return true;
  if (isQuestion) return false;
  if (NAMES_FILE_FORMAT.test(String(command || ''))) return false;
  return claimsNote(reply);
}

const FORCED_NOTE_SYSTEM = `You output ONLY a single note block and NOTHING else — no prose before or after. Valid JSON; escape quotes and newlines inside strings.
If the conversation is about an EXISTING note listed under NOTES (the user named it, or the assistant was asked to update it), ADD to that note:
[NOTE_UPDATE]{"id":"<the quoted UUID from NOTES, copied exactly>","mode":"append","body":"only the content to add"}[/NOTE_UPDATE]
Otherwise create one:
[NOTE_CREATE]{"title":"short descriptive title","body":"the note content"}[/NOTE_CREATE]
NEVER invent an id: use NOTE_UPDATE only with an id that appears under NOTES.
The body is the content the user asked to save — usually what the assistant just wrote in this conversation (an outline, a draft, a list), reproduced in full and well organised, or what the user dictated, in their words, tidied. Markdown is allowed. Never include anything the user did not ask to save.`;

/** The user message for that forced retry: the ask, this turn's reply, and the
 *  conversation — deliberately NOT the screen, which is what turned a note
 *  into a document about whatever page happened to be open. */
function forcedNoteUserMessage(command, reply, history, notesCtx = '') {
  const hist = Array.isArray(history)
    ? history.filter((m) => m && typeof m.content === 'string' && m.content.trim())
      .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content.trim()}`).join('\n\n')
    : '';
  return [
    `The user asked: "${String(command || '').slice(0, 1500)}"`,
    reply && reply.trim() ? `\nThe assistant's reply this turn:\n${reply.trim().slice(0, 8000)}` : '',
    hist ? `\nConversation so far (most recent last):\n${hist.slice(-9000)}` : '',
    notesCtx && String(notesCtx).trim() ? `\n${String(notesCtx).trim().slice(0, 6000)}` : '',
  ].filter(Boolean).join('\n');
}

module.exports = {
  asksForNote, claimsNote, suppressForcedFile, needsForcedNote, pendingNoteRequest,
  writesNote, hasUsableNoteBlock, FORCED_NOTE_SYSTEM, forcedNoteUserMessage,
};
