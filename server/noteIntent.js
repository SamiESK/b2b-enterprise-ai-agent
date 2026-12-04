'use strict';

const { NAMES_DECK } = require('./screenEditIntent');


const NOTE_WORD = String.raw`notes?(?:\s+(?:section|tab|app|page))?`;

const MAKE_VERB = String.raw`put|add|save|store|write|jot|stick|keep|place|drop|pop|throw|copy|move|turn|make|create|draft|build|generate|outline|type|record|log|capture|compile|start|set\s+up|dump|paste`;
const ASK_INTO_NOTES = new RegExp(
  String.raw`\b(?:${MAKE_VERB})\b[^.?!\n]{0,80}?\b(?:in|into|to|onto|as|under)\s+(?:a\s+|an\s+|my\s+|the\s+|your\s+)?(?:new\s+)?${NOTE_WORD}\b`,
  'i'
);
const READS_NOTES = /\b(?:what(?:'s|\s+is|\s+do\s+i\s+have)|anything|something|everything|search|find|look(?:\s+up)?|check|read|show|open|pull\s+up)\b[^.?!\n]{0,40}?\b(?:in|from|through|at)\s+(?:my|the)\s+notes?\b|\bfrom\s+my\s+notes?\b/i;
const ASK_A_NOTE = /\b(?:make|create|write|take|start|open|add)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:new\s+|quick\s+)?note\b|\bnew note\b|\bnote (?:this|that|it) down\b/i;

const CLAIMS_NOTE = new RegExp(
  String.raw`\b(?:added|saved|put|created|stored|made|placed|written|wrote|copied|moved|add|save|put)\b[^.?!\n]{0,80}?\b(?:in|into|to|as|under)\s+(?:a\s+|an\s+|my\s+|the\s+|your\s+)?(?:new\s+)?${NOTE_WORD}\b`,
  'i'
);

const NAMES_FILE_FORMAT = new RegExp(String.raw`\b(?:pdf|docx|word\s+(?:doc|document|file)|spreadsheet|excel|xlsx|csv|markdown\s+(?:file|doc(?:ument)?)|md\s+file|(?<=\.)md|\.docx|\.pdf|download(?:able)?|export|${NAMES_DECK})\b`, 'i');

const NOTE_BLOCK = /\[NOTE_(?:CREATE|UPDATE|DELETE)\]/;

const CLAIMS_NOTE_UPDATE = /\bhere (?:are|is) (?:the |your )?updated note|\b(?:i'?ve|i have) updated (?:the|your)\b[^.?!\n]{0,60}\bnote|\bupdated (?:the|your) [^.?!\n]{0,60}\bnote\b/i;

const ASKS_NOTE_CONTENT = /\b(?:provide|share|tell me|let me know|send me|what (?:would|do) you (?:like|want)|what should i (?:add|put|include)|which (?:items|details|points))\b/i;
function pendingNoteRequest(history) {
  if (!Array.isArray(history)) return false;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m || typeof m.content !== 'string') continue;
    if (m.role !== 'assistant') continue;
    const t = m.content;
    if (NOTE_BLOCK.test(t)) return false;
    return /\bnotes?\b/i.test(t) && ASKS_NOTE_CONTENT.test(t) && /\?|please|let me know/i.test(t);
  }
  return false;
}

const NOTES_APP = /\b(?:in|into|to|under)\s+(?:a\s+|my\s+|the\s+|your\s+)?(?:new\s+)?notes\b|\bnotes?\s+(?:section|tab|app|page)\b|\b(?:save|keep|store)\s+(?:it|this|that|them)?\s*(?:as|in)\s+(?:a\s+)?(?:new\s+)?note\b/i;

function noteMeansInFile(command) {
  const c = String(command || '');
  return NAMES_FILE_FORMAT.test(c) && !NOTES_APP.test(c);
}

function asksForNote(command) {
  const c = String(command || '');
  if (noteMeansInFile(c)) return false;
  if (ASK_A_NOTE.test(c)) return true;
  return ASK_INTO_NOTES.test(c) && !READS_NOTES.test(c);
}

function claimsNote(reply) {
  const r = String(reply || '');
  return CLAIMS_NOTE.test(r) || CLAIMS_NOTE_UPDATE.test(r);
}

const EDIT_VERB = String.raw`update|edit|change|add|append|insert|include|put|remove|delete|rename|fix|rewrite|revise|expand|extend|tweak|correct|replace`;
const EDITS_A_NOTE = new RegExp(String.raw`\b(?:${EDIT_VERB})\b[^.?!\n]{0,80}?\b${NOTE_WORD}\b`, 'i');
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

function writesNote(command, history = null) {
  const c = String(command || '').slice(0, 1000);
  if (noteMeansInFile(c)) return false;
  if (asksForNote(c)) return true;
  if (READS_NOTES.test(c)) return false;
  if (EDITS_A_NOTE.test(c)) return true;
  if (pendingNoteRequest(history)) return true;
  return EDITS_IT.test(c) && lastReplyWroteNote(history);
}

function suppressForcedFile(command, reply) {
  if (NAMES_FILE_FORMAT.test(String(command || ''))) return false;
  return asksForNote(command) || claimsNote(reply);
}

function hasUsableNoteBlock(reply) {
  const text = require('./controlMarkers').normalizeControlMarkers(String(reply || ''));
  const re = /\[NOTE_(CREATE|UPDATE|DELETE)\]([\s\S]*?)\[\/NOTE_\1\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    try { if (JSON.parse(m[2])) return true; } catch { }
  }
  return false;
}

function needsForcedNote(command, reply, { isQuestion = false, history = null } = {}) {
  if (hasUsableNoteBlock(reply)) return false;
  if (asksForNote(command)) return true;
  if (!isQuestion && pendingNoteRequest(history)) return true;
  if (isQuestion) return false;
  if (NAMES_FILE_FORMAT.test(String(command || ''))) return false;
  return claimsNote(reply) && writesNote(command, history);
}

function claimsUnaskedNote(command, reply, { isQuestion = false, history = null } = {}) {
  if (hasUsableNoteBlock(reply) || !claimsNote(reply)) return false;
  return !needsForcedNote(command, reply, { isQuestion, history });
}

const UNASKED_NOTE_TEXT = 'Nothing was saved to your Notes. Ask me if you want this saved as a note.';

const FORCED_NOTE_SYSTEM = `You output ONLY a single note block and NOTHING else — no prose before or after. Valid JSON; escape quotes and newlines inside strings.
If the conversation is about an EXISTING note listed under NOTES (the user named it, or the assistant was asked to update it), ADD to that note:
[NOTE_UPDATE]{"id":"<the quoted UUID from NOTES, copied exactly>","mode":"append","body":"only the content to add"}[/NOTE_UPDATE]
Otherwise create one:
[NOTE_CREATE]{"title":"short descriptive title","body":"the note content"}[/NOTE_CREATE]
NEVER invent an id: use NOTE_UPDATE only with an id that appears under NOTES.
The body is the content the user asked to save — usually what the assistant just wrote in this conversation (an outline, a draft, a list), reproduced in full and well organised, or what the user dictated, in their words, tidied. Markdown is allowed. Never include anything the user did not ask to save.`;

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
  claimsUnaskedNote, UNASKED_NOTE_TEXT, noteMeansInFile,
};
