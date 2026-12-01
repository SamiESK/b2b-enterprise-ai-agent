import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * Drafts (ADR 0039): the part of a reply that is pasted or sent.
 *
 * 2026-11-04: "it should have just pasted that email … I just want to copy
 * that snippet." A reply with a corrected email and one line about the rule
 * it had just fixed was pasted nowhere, because a paste was the whole reply or
 * nothing. The model now puts the message between [DRAFT] and [/DRAFT]; the
 * apps paste and copy only that. The same functions live in the server and
 * the desktop; both run these cases and are compared by source below.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require_ = createRequire(import.meta.url);
const server = require_(path.join(ROOT, 'server/drafts.js'));
const desktop = await import(path.join(ROOT, 'desktop/src/shared/drafts.js'));
const IMPLS = { server, desktop };

const EMAIL = 'Hi ReelHunter,\n\nThis login was indeed authorized, and no further action is required.\n\nRegards,\nSami Eskirjeh';
const MIXED = `Got it. I've changed the rule so every email ends with "Regards, Sami Eskirjeh".\n\n[DRAFT]\n${EMAIL}\n[/DRAFT]`;

describe.each(Object.entries(IMPLS))('drafts (%s)', (_name, D) => {
  it('pastes only the draft, never the conversation around it (the user\'s reply)', () => {
    expect(D.pasteTextOf(MIXED)).toBe(EMAIL);
    expect(D.pasteTextOf(MIXED)).not.toMatch(/rule|DRAFT/);
  });

  it('a reply that is only the message pastes whole, as before', () => {
    expect(D.pasteTextOf(EMAIL)).toBe(EMAIL);
  });

  it('several versions to choose from paste nothing', () => {
    expect(D.pasteTextOf('Casual:\n[DRAFT]\nSure, 3 works!\n[/DRAFT]\nFormal:\n[DRAFT]\nThursday at 3 suits me.\n[/DRAFT]')).toBe(null);
    expect(D.draftsOf('[DRAFT]a[/DRAFT] and [DRAFT]b[/DRAFT]')).toEqual(['a', 'b']);
  });

  it('splits a reply into text and drafts, in order', () => {
    expect(D.splitDrafts(MIXED)).toEqual([
      { kind: 'text', text: 'Got it. I\'ve changed the rule so every email ends with "Regards, Sami Eskirjeh".\n\n' },
      { kind: 'draft', text: EMAIL, closed: true },
    ]);
    expect(D.splitDrafts('Before.\n[DRAFT]\nHello\n[/DRAFT]\nAfter.').map((p) => p.kind)).toEqual(['text', 'draft', 'text']);
  });

  it('a draft still streaming, or whose closer the model forgot, runs to the end', () => {
    const open = 'Here you go.\n[DRAFT]\nHi Sam,\n\nThursday at';
    expect(D.splitDrafts(open)[1]).toEqual({ kind: 'draft', text: 'Hi Sam,\n\nThursday at', closed: false });
    expect(D.pasteTextOf(open)).toBe('Hi Sam,\n\nThursday at');
  });

  it('a marker escaped as markdown is a marker', () => {
    const esc = 'Done.\n\\[DRAFT\\]\nHi Sam\n\\[/DRAFT\\]';
    expect(D.hasDraft(esc)).toBe(true);
    expect(D.pasteTextOf(esc)).toBe('Hi Sam');
  });

  it('a stray closer is dropped; brackets that are not markers are text', () => {
    expect(D.pasteTextOf('No draft here. [/DRAFT]')).toBe('No draft here.');
    expect(D.pasteTextOf('See [1] and arr[0].')).toBe('See [1] and arr[0].');
    expect(D.hasDraft('a [DRAFTS] folder')).toBe(false);
  });

  it('strips the markers and keeps the draft\'s text, for a preview or reading aloud', () => {
    expect(D.stripDraftMarkers(MIXED)).toBe(`Got it. I've changed the rule so every email ends with "Regards, Sami Eskirjeh".\n\n${EMAIL}`);
    expect(D.stripDraftMarkers('a [DRAFT]b[/DRAFT] c')).not.toMatch(/DRAFT/);
  });

  it('nothing in, nothing out', () => {
    expect(D.splitDrafts('')).toEqual([]);
    expect(D.hasDraft('')).toBe(false);
    expect(D.pasteTextOf('')).toBe('');
  });

  // 2026-11-04: "it should be a Send via Gmail … a compose email tab … with the
  // subject body etc." A new email's draft carries its subject on its first
  // line; the card shows it as a field and fills Gmail's Subject with it.
  const PAYROLL = 'Subject: Request to Switch to Monthly Payroll – January 2027\n\nHi Irene,\n\nI would like to switch from a biweekly to a monthly payroll schedule starting in January 2027.\n\nThank you,\nSami Eskirjeh';
  const PAYROLL_BODY = PAYROLL.slice(PAYROLL.indexOf('Hi Irene'));

  it("a new email's first line is its subject; the rest is the message", () => {
    expect(D.splitSubject(PAYROLL)).toEqual({ subject: 'Request to Switch to Monthly Payroll – January 2027', body: PAYROLL_BODY });
    expect(D.splitSubject('**Subject:** Payroll change\nHi Irene,')).toEqual({ subject: 'Payroll change', body: 'Hi Irene,' });
    expect(D.splitSubject('**Subject: Payroll change**\n\n\nHi Irene,')).toEqual({ subject: 'Payroll change', body: 'Hi Irene,' });
    expect(D.splitSubject('subject:   Thursday plans  \nHi Sam,')).toEqual({ subject: 'Thursday plans', body: 'Hi Sam,' });
  });

  it('no Subject line, no subject: a reply in a thread, a chat message', () => {
    expect(D.splitSubject(EMAIL)).toEqual({ subject: '', body: EMAIL });
    expect(D.splitSubject('Sure, 3 works!')).toEqual({ subject: '', body: 'Sure, 3 works!' });
    expect(D.splitSubject('Hi Sam,\n\nSubject: the budget is fine.')).toEqual({ subject: '', body: 'Hi Sam,\n\nSubject: the budget is fine.' });
    expect(D.splitSubject('Subject:\nHi')).toEqual({ subject: '', body: 'Subject:\nHi' });
    expect(D.splitSubject('')).toEqual({ subject: '', body: '' });
  });

  it('a subject still streaming in has no message yet', () => {
    expect(D.splitSubject('Subject: Request to Switch')).toEqual({ subject: 'Request to Switch', body: '' });
  });

  // 2026-11-04 live run: models wrote "Subject: Re: …" on replies in their
  // thread (Flash-Lite 4 of 4, Flash 1 of 4) although DRAFT_RULES says a reply
  // has none. "Re:" is mail's own mark of a reply: the line goes, and the draft
  // is a reply (no subject, never pasted).
  it('a "Re:" subject is the thread\'s own: the line goes, and the draft is a reply', () => {
    const REPLY = 'Hi Sam,\n\nThursday at 3 works for me.\n\nCheers,\nJordan';
    expect(D.splitSubject(`Subject: Re: Quick sync?\n\n${REPLY}`)).toEqual({ subject: '', body: REPLY });
    expect(D.splitSubject(`**Subject:** RE: Quick sync?\n${REPLY}`)).toEqual({ subject: '', body: REPLY });
    expect(D.splitSubject(`Subject: Re[2]: Quick sync?\n\n${REPLY}`)).toEqual({ subject: '', body: REPLY });
    expect(D.pasteTextOf(`[DRAFT]\nSubject: Re: Quick sync?\n\n${REPLY}\n[/DRAFT]`)).toBe(REPLY);
    expect(D.pasteTextOf(`Subject: Re: Quick sync?\n\n${REPLY}`)).toBe(REPLY);
    expect(D.emailWithoutBlock(`Subject: Re: Quick sync?\n\n${REPLY}`)).toBe(null);
    // Not a reply's mark: a forward is a new message, and words that start "Re".
    expect(D.splitSubject('Subject: Fwd: Q3 numbers\n\nSee below.').subject).toBe('Fwd: Q3 numbers');
    expect(D.splitSubject('Subject: Regarding the offsite\n\nHi all,').subject).toBe('Regarding the offsite');
    expect(D.splitSubject('Subject: Re-org update\n\nHi all,').subject).toBe('Re-org update');
  });

  // 2026-11-04 live run: asked for the payroll email, the model sometimes wrote
  // it with no [DRAFT] block. A reply that is ONLY a new email (Subject line,
  // a blank line, the message) is taken for its draft, so it still gets its card.
  it('a reply that is only a new email, written without its block, is that email', () => {
    expect(D.emailWithoutBlock(PAYROLL)).toBe(PAYROLL);
    expect(D.emailWithoutBlock(`\n  ${PAYROLL}\n`)).toBe(PAYROLL);
    expect(D.emailWithoutBlock('**Subject:** Payroll change\n\nHi Irene,')).toBe('**Subject:** Payroll change\n\nHi Irene,');
  });

  it('anything else is not: a block, a line before it, no blank line, no message, no subject', () => {
    expect(D.emailWithoutBlock(`[DRAFT]\n${PAYROLL}\n[/DRAFT]`)).toBe(null);
    expect(D.emailWithoutBlock(`Here it is.\n\n${PAYROLL}`)).toBe(null);
    expect(D.emailWithoutBlock('Subject: Q3 results\nFrom: Bob\nThe numbers are in.')).toBe(null);
    expect(D.emailWithoutBlock('Subject: Q3 results\n\n   ')).toBe(null);
    expect(D.emailWithoutBlock('Subject: Q3 results')).toBe(null);
    expect(D.emailWithoutBlock(EMAIL)).toBe(null);
    expect(D.emailWithoutBlock('')).toBe(null);
  });

  it('a paste goes into the message, so it never carries the subject line', () => {
    expect(D.pasteTextOf(`Here it is.\n\n[DRAFT]\n${PAYROLL}\n[/DRAFT]`)).toBe(PAYROLL_BODY);
    expect(D.pasteTextOf(`[DRAFT]\n${PAYROLL}\n[/DRAFT]`)).toBe(PAYROLL_BODY);
    expect(D.pasteTextOf(PAYROLL)).toBe(PAYROLL_BODY);   // a reply that is only the email
    expect(D.pasteTextOf(MIXED)).toBe(EMAIL);            // no subject: as before
  });
});

describe('the two copies are one function', () => {
  // Each copy's code from its first pattern on, whitespace folded (the type
  // stripping is left from the phone's TypeScript copy and is a no-op here).
  const body = (src) => src
    .slice(src.indexOf('const MARKER_RE'))
    .split('module.exports')[0]
    .replace(/^export type DraftPart[^\n]*\n/m, '')
    .replace(/^export type DraftSubject[^\n]*\n/m, '')
    .replace(/^export /gm, '')
    .replace(/\)\s*:\s*[^{=]+\{/g, ') {')
    .replace(/\((\w+): string\)/g, '($1)')
    .replace(/\(_m: string, slash: string\)/g, '(m, slash)')
    .replace(/: DraftPart\[\]/g, '')
    .replace(/ as DraftPart/g, '')
    .replace(/\/\*\*[\s\S]*?\*\/\n/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const srv = body(readFileSync(path.join(ROOT, 'server/drafts.js'), 'utf8'));

  it('desktop', () => {
    expect(body(readFileSync(path.join(ROOT, 'desktop/src/shared/drafts.js'), 'utf8'))).toBe(srv);
  });
});
