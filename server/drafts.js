'use strict';

/**
 * drafts.js — the part of a reply that is pasted or sent (ADR 0039).
 *
 * A reply that holds a message for the user to send AND something else ("I've
 * updated your rule", a question) puts the message between [DRAFT] and
 * [/DRAFT]. Only that block is pasted, and it carries a Copy of its own; the
 * rest is for the person to read. Before, a paste was the whole reply or
 * nothing, so a corrected email with one line of chat around it was pasted
 * nowhere (2026-11-04: "it should have just pasted that email … I just want to
 * copy that snippet").
 *
 * Not a control block: its body is the message itself, shown as a card, never
 * removed from the display. The same functions live in
 * desktop/src/shared/drafts.js and mobile/src/lib/drafts.ts;
 * server/__tests__/drafts.test.js runs one set of cases against all three.
 */

// A marker the model escaped as markdown (\[DRAFT\], \[/DRAFT\]) is a marker.
const MARKER_RE = /\\?\[\\?(\/?)DRAFT\\?\]/g;

function normalizeDraftMarkers(text) {
  if (!text) return text;
  const t = String(text);
  return t.indexOf('DRAFT') === -1 ? t : t.replace(MARKER_RE, (m, slash) => `[${slash}DRAFT]`);
}

/**
 * The reply in order: plain text and drafts. A draft not closed yet (still
 * streaming, or a closer the model forgot) runs to the end of the reply. A
 * closer with no opener is dropped.
 * @returns {{kind:'text'|'draft', text:string, closed?:boolean}[]}
 */
function splitDrafts(text) {
  const t = normalizeDraftMarkers(String(text || ''));
  const parts = [];
  let i = 0;
  while (i < t.length) {
    const open = t.indexOf('[DRAFT]', i);
    if (open === -1) { parts.push({ kind: 'text', text: t.slice(i) }); break; }
    if (open > i) parts.push({ kind: 'text', text: t.slice(i, open) });
    const from = open + '[DRAFT]'.length;
    const close = t.indexOf('[/DRAFT]', from);
    if (close === -1) { parts.push({ kind: 'draft', text: t.slice(from).trim(), closed: false }); break; }
    parts.push({ kind: 'draft', text: t.slice(from, close).trim(), closed: true });
    i = close + '[/DRAFT]'.length;
  }
  return parts
    .map((p) => (p.kind === 'text' ? { kind: 'text', text: p.text.split('[/DRAFT]').join('') } : p))
    .filter((p) => (p.kind === 'draft' ? p.text.length > 0 : p.text.trim().length > 0));
}

function hasDraft(text) {
  return !!text && normalizeDraftMarkers(String(text)).indexOf('[DRAFT]') !== -1;
}

/** The drafts' texts, in order. */
function draftsOf(text) {
  return splitDrafts(text).filter((p) => p.kind === 'draft').map((p) => p.text);
}

/** The reply with the markers gone and the drafts' text kept, for anywhere that
 * shows or reads it as plain text (a preview, read aloud, the whole-reply copy). */
function stripDraftMarkers(text) {
  if (!text) return text;
  return normalizeDraftMarkers(String(text))
    .replace(/[ \t]*\[\/?DRAFT\][ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// A NEW email's draft begins with its subject: "Subject: …" on the first line,
// then the message (2026-11-04, ADR 0039 addendum). The card shows it as a
// field and Send via Gmail fills it in; a paste goes into the message, so it
// leaves the subject out. A reply inside a thread, or a chat message, has
// none. Bold or underscores around it are the model's markdown, not the subject.
const SUBJECT_RE = /^[ \t]*(?:\*\*|__)?subject(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?[ \t]*(.*?)[ \t]*(?:\*\*|__)?[ \t]*$/i;

// A subject that starts "Re:" is its thread's own, and the draft a reply: mail
// itself marks a reply that way. The model writes one now and then although
// DRAFT_RULES says a reply has none (2026-11-04 live run: Flash-Lite on 4 of 4
// in-thread replies, Flash on 1 of 4). The line goes, and the draft is a reply:
// no subject, no Send via Gmail, never pasted. A forward's "Fwd:" is a new
// message and keeps its subject.
const REPLY_SUBJECT_RE = /^re[ \t]*(?:\[\d+\])?[ \t]*:/i;

/**
 * A draft's subject and its message. A draft whose first line is not
 * "Subject: …" has no subject, and its message is the whole draft. A "Re: …"
 * subject is the thread's: no subject, and the message without the line.
 * @returns {{subject:string, body:string}}
 */
function splitSubject(text) {
  const t = String(text || '');
  const nl = t.indexOf('\n');
  const m = (nl === -1 ? t : t.slice(0, nl)).match(SUBJECT_RE);
  if (!m || !m[1]) return { subject: '', body: t };
  const body = nl === -1 ? '' : t.slice(nl + 1).replace(/^(?:[ \t]*\r?\n)+/, '');
  return { subject: REPLY_SUBJECT_RE.test(m[1]) ? '' : m[1], body };
}

/**
 * A new email the model wrote without its [DRAFT] block: a reply whose first
 * line is its subject, then a blank line, then the message. The apps take it
 * for that email's draft all the same (its card, Send via Gmail). The blank
 * line keeps an answer that only quotes a subject ("Subject: Q3 results" over
 * "From: Bob") from being taken for one.
 * @returns {string|null} the email, or null
 */
function emailWithoutBlock(text) {
  const t = String(text || '').trim();
  if (!t || hasDraft(t) || !/^[^\n]*\n[ \t]*\r?\n[\s\S]*\S/.test(t)) return null;
  return splitSubject(t).subject ? t : null;
}

/**
 * What a paste of this reply sends: its one draft; the whole reply when it has
 * none (a reply that is only the message, as before); nothing when it offers
 * several to choose from. Never a new email's subject line.
 * @returns {string|null}
 */
function pasteTextOf(text) {
  const ds = draftsOf(text);
  if (ds.length === 1) return splitSubject(ds[0]).body;
  if (ds.length > 1) return null;
  return splitSubject(stripDraftMarkers(text || '')).body;
}

module.exports = { normalizeDraftMarkers, splitDrafts, hasDraft, draftsOf, stripDraftMarkers, splitSubject, emailWithoutBlock, pasteTextOf };
