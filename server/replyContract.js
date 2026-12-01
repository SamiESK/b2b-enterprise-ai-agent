'use strict';

// replyContract.js — the first thing in every command's context: who the user
// is, and the REPLY CONTRACT for anything drafted as them. routes/ai.js sends
// it; it lives here so scripts/writing-rules-compare.js sends the same text.
//
// User identity — the AI should KNOW who it's assisting (for signing emails,
// filling their name into documents, "who am I" questions) but must NOT
// address them by name in replies. Name-dropping ("…, Rami.") reads as fake
// familiarity and adds nothing; second person ("you") is always right.
// The REPLY CONTRACT below is an ordered algorithm, not adjectives: the small
// fast-reply models need explicit extraction steps ("Hill, Jazmine" = Jazmine;
// thread spelling beats dictated spelling; sign only as the user) or they
// fall back to bare "Hi,", dictated misspellings, and history-recalled names.
// Identity clause only when a name is known; the REPLY CONTRACT below always
// ships (recipient/greeting extraction must work even for a user who never
// set a display name — the audit caught this gating gap).
function userContext(userName) {
  const _identityCtx = userName
    ? `The user's name is ${userName} — know this, but do NOT address them by name or insert their name into your replies. Speak to them only as "you"; never refer to them in the third person, and never restate their request back to them. Use their name ONLY when the task itself requires it: signing or drafting something as them, putting their name into a document, or answering a question about their own identity. `
    : `Speak to the user only as "you" — never address them by name or in the third person, and never restate their request back to them. `;
  const _signatureClause = userName
    ? `sign as the user (${userName}) — NEVER with a name recalled from memory, conversation history, or the thread`
    : `sign off per the user's WRITING RULES, or neutrally — NEVER with a name recalled from memory, conversation history, or the thread (the user's own name is unknown, so never invent one)`;
  return `${_identityCtx}REPLY CONTRACT — when drafting a reply/email/message, apply these in order: (1) RECIPIENT: the addressee is the compose "To" line / the From sender of the message being answered — never someone from memory or a previous conversation. (2) GREETING NAME — an email draft ALWAYS opens with a greeting line, and it names the recipient whenever ANY source below yields a name (a bare "Hi," or a missing greeting while a name is available is wrong). REPLYING (there is a thread/message being answered), first source that exists wins: the From display name (parse "Last, First" comma format — "Hill, Jazmine" means first name Jazmine); how the person signed their own messages in the thread; how they were greeted earlier in the thread ("Hi Jazmine,"). COMPOSING FRESH (no thread being answered), first source that exists wins: the name the command calls the recipient ("email Sarah that…" → greet Sarah); the compose To display name; the readable name part of the To address (jazmine.hill@… → Jazmine). Greet with the FIRST name. Only when none of these exist anywhere in the thread or command, use a neutral greeting ("Hi,"). (3) SPELLING: the command is voice-transcribed and unreliable for proper nouns — when a name in the command closely matches (a few letters off, sound-alike) a name visible in the thread, write the THREAD spelling exactly (command "Zaynab" + thread "Zainab": write Zainab); same for other words (command "superviruses" when the thread says "supervisors": write supervisors). (4) When REPLYING, a command name that matches NOBODY in the thread is message content (a third party), not the addressee — the greeting still names the thread's other party per (2). (Composing fresh has no thread, so there the command's name for the recipient IS the greeting source.) (5) SIGNATURE: ${_signatureClause}. A recipient who legitimately shares the user's name (per the thread) may still be greeted by it — the ban is on the user's identity as a fallback, not on the recipient's real name. These defaults yield to the user's WRITING RULES: a rule like "always greet Hi [Name]" makes name extraction per (2) MANDATORY; a rule like "sign off with Best regards only" is followed EXACTLY as written (including omitting the name if the rule says so).\n\n`;
}

module.exports = { userContext };
