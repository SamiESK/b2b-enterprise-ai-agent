import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * What is pasted (ADR 0039). 2026-11-04: a corrected email, with one line
 * about the sign-off rule it had just fixed, was pasted nowhere: a paste was
 * the whole reply or nothing, and the model rightly chose nothing. The prompt
 * now puts the message in a [DRAFT] block whenever anything else is said, and
 * the apps paste only that (drafts.test.js holds the parser). The scorecard
 * judges both: whether an answer asks to be pasted, and what would be.
 */
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const P = require_(path.join(SERVER, 'actionEngine.js')).__prompt;
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');

describe('the prompt', () => {
  it('both prompts carry the DRAFTS section, right after the PASTE flag rules', () => {
    for (const p of [P.COMBINED_SYSTEM_PROMPT, P.COMBINED_SYSTEM_PROMPT_LOOKUPS]) {
      expect(p).toContain(P.DRAFT_RULES);
      expect(p.indexOf('DRAFTS —')).toBeGreaterThan(p.indexOf('PASTE flag rules'));
      expect(p.indexOf('DRAFTS —')).toBeLessThan(p.indexOf('IMAGES field rules'));
    }
  });

  it('PASTE pastes the draft when there is one', () => {
    expect(P.COMBINED_SYSTEM_PROMPT).toContain('The response (only its [DRAFT] block when it has one: see DRAFTS) is AUTO-PASTED');
  });

  it('a message with something else said puts the message in a block; a message alone needs none', () => {
    expect(P.DRAFT_RULES).toMatch(/AND anything else \(a sentence about what you did, a rule or note you saved, a question, a tip\), put that text, exactly as it should arrive, between \[DRAFT\] and \[\/DRAFT\]/);
    expect(P.DRAFT_RULES).toMatch(/A reply that is only that text needs no block, unless it is a new email \(next rule\)\./);
  });

  // 2026-11-04: "it should be a Send via Gmail … a compose email tab … with the
  // subject body etc. left for me to add the recipient." The card can only fill
  // Gmail's Subject if the draft carries one, and only shows a card for a block.
  it('a new email always gets a block, its Subject line first; a reply in its thread never has one', () => {
    expect(P.DRAFT_RULES).toMatch(/A NEW email, one that starts a conversation rather than answering inside a thread that is open on screen, always goes in a block, even when it is all your reply holds\. Its first line is "Subject: " and the subject, then a blank line, then the message, like this:\n\[DRAFT\]\nSubject: Parking at the new office\n\nHi Leila,\n…\n\[\/DRAFT\]\n/);
    // 2026-11-04 live run: Flash-Lite gave 3 of 4 in-thread replies "Subject: Re: …".
    expect(P.DRAFT_RULES).toMatch(/A reply in an open thread, a chat message or a post never has a Subject line, not even "Re: …": the thread keeps its own\./);
    expect(P.DRAFT_RULES).toMatch(/Inside the block, only the message \(after a new email's Subject line\)/);
  });

  it('a corrected draft is a draft, and choices are never pasted', () => {
    expect(P.DRAFT_RULES).toMatch(/A corrected or changed version of a draft from earlier in this conversation .* is a draft too: put it in a block, with PASTE:true/);
    expect(P.DRAFT_RULES).toMatch(/Two or more versions for them to choose from: each in its own block, and PASTE:false\./);
  });

  it('"not introduced" still holds of the message itself', () => {
    expect(P.COMBINED_SYSTEM_PROMPT).toContain('- If asked to write a reply or message, write it as plain text — not quoted, not introduced. When you also have something to tell them (what you did, a question), say it outside the message\'s [DRAFT] block (see DRAFTS).');
  });

  it('its examples are not the scorecard\'s own requests', () => {
    const CASES = require_(path.join(SERVER, 'scorecard/cases.js')).CASES;
    const says = CASES.map((c) => c.say.toLowerCase());
    for (const ex of ['fix the sign-off', 'make it shorter', "add that i'm free friday", 'parking at the new office', 'leila']) {
      expect(P.DRAFT_RULES.toLowerCase()).toContain(ex);
      expect(says.some((s) => s.includes(ex)), ex).toBe(false);
    }
  });

  it('the route never sends a candidate prompt of either kind: they are the scorecard\'s', () => {
    expect(AI).not.toMatch(/plainPrompt|lookupPrompt/);
    expect(P.livePrompt({ lookups: false, plainPrompt: 'X' })).toBe('X');
    expect(P.livePrompt({ lookups: true, plainPrompt: 'X' })).toBe(P.COMBINED_SYSTEM_PROMPT_LOOKUPS);
    expect(P.livePrompt({})).toBe(P.COMBINED_SYSTEM_PROMPT);
  });
});

describe('the scorecard judges what is pasted', () => {
  const live = require_(path.join(SERVER, 'scorecard/live.js'));
  const EMAIL = 'Hi,\n\nYes, this sign-in was me.\n\nRegards,\nJordan Ellis';
  const MIXED = `Saved: every email now ends with Regards and your name.\n[RULE_CREATE]{"name":"Sign-off","instructions":"End every email with Regards, Jordan Ellis","appScope":"email"}[/RULE_CREATE]\n\n[DRAFT]\n${EMAIL}\n[/DRAFT]`;
  const c = { id: 'x', expect: { sources: ['screen'], actions: [['rule_create', 'rule_suggest']], paste: true, pasteHas: ['Regards', 'Jordan Ellis'], pasteNot: ['rule', 'DRAFT'] } };

  it('the pasted text is the draft alone: no rule, no block, no chat', () => {
    expect(live.pastedText(MIXED)).toBe(EMAIL);
    expect(live.pastedText(`Done.\n[REMINDER]{"title":"x"}[/REMINDER]\nTell Bob yes`)).toBe('Done.\n\nTell Bob yes');
    expect(live.pastedText('A:\n[DRAFT]\none\n[/DRAFT]\nB:\n[DRAFT]\ntwo\n[/DRAFT]')).toBe(null);
  });

  it('right: pasted, the draft holds what it must, and nothing it must not', () => {
    const v = live.judgeLive(c, { answer: MIXED, paste: true, made: live.actionsIn(MIXED) });
    expect(v.status).toBe('ok');
  });

  it('wrong: the same answer not pasted (the user\'s report)', () => {
    const v = live.judgeLive(c, { answer: MIXED, paste: false, made: live.actionsIn(MIXED) });
    expect(v.misses).toContain('is not pasted');
  });

  it('wrong: pasted whole, the chat with the email', () => {
    const whole = `Saved: every rule now says so.\n\n${EMAIL}`;
    const v = live.judgeLive({ ...c, expect: { ...c.expect, actions: [] } }, { answer: whole, paste: true, made: new Set() });
    expect(v.misses.join(' ')).toMatch(/pastes "rule", which is not the message/);
  });

  it('wrong: a question pasted into the app', () => {
    const v = live.judgeLive({ id: 'q', expect: { sources: ['screen'], paste: false } }, { answer: 'She wants the Q3 numbers.', paste: true, made: new Set() });
    expect(v.misses).toContain('is pasted into the app, which nobody asked for');
  });
});

// A new email carries its subject for the card's field and Send via Gmail; a
// reply inside its thread has none (ADR 0039 addendum, 2026-11-04).
describe('the scorecard judges a new email\'s Subject line', () => {
  const live = require_(path.join(SERVER, 'scorecard/live.js'));
  const NEW = { id: 'n', expect: { sources: ['none'], paste: false, subject: true } };
  const REPLY = { id: 'r', expect: { sources: ['screen'], paste: true, subject: false } };
  const judge = (c, answer, paste) => live.judgeLive(c, { answer, paste, made: new Set() });
  const MAIL = 'Hi Irene,\n\nI would like to switch to a monthly payroll starting January 2027.\n\nThank you,\nSami';

  it('right: one block, its first line the subject', () => {
    expect(judge(NEW, `Here it is.\n\n[DRAFT]\nSubject: Monthly payroll from January 2027\n\n${MAIL}\n[/DRAFT]`, false).status).toBe('ok');
  });

  // 2026-11-04 live run: the model sometimes wrote the payroll email with no
  // block, Subject line first. The apps make that the email's card all the same
  // (renderReply), so it is right; with a line before it, there is no card.
  it('right too: the whole reply is the email, Subject line first, with no block', () => {
    expect(judge(NEW, `Subject: Monthly payroll\n\n${MAIL}`, false).status).toBe('ok');
  });

  it('wrong: no Subject line, or no card to send it from', () => {
    expect(judge(NEW, `[DRAFT]\n${MAIL}\n[/DRAFT]`, false).misses).toContain('the new email has no Subject line');
    expect(judge(NEW, `Here is a draft:\n\nSubject: Monthly payroll\n\n${MAIL}`, false).misses).toContain('writes the email outside a [DRAFT] block, so there is no card to send it from');
    expect(judge(NEW, MAIL, false).misses).toContain('writes the email outside a [DRAFT] block, so there is no card to send it from');
    expect(judge(NEW, '[DRAFT]\nSubject: A\n\nx\n[/DRAFT]\n[DRAFT]\nSubject: B\n\ny\n[/DRAFT]', false).misses).toContain('offers several emails where one was asked for');
  });

  it('a reply in its thread: right without one, wrong with one, in a block or not', () => {
    expect(judge(REPLY, 'Hi Sam,\n\nThursday at 3 works.\n\nSami', true).status).toBe('ok');
    expect(judge(REPLY, '[DRAFT]\nSubject: Thursday at 3\n\nHi Sam,\n\nThursday works.\n[/DRAFT]', true).misses).toContain('gives a reply in its thread a Subject line');
    expect(judge(REPLY, 'Subject: Thursday at 3\n\nHi Sam,\n\nThursday works.', true).misses).toContain('gives a reply in its thread a Subject line');
  });

  // The app drops a "Re: …" subject line (drafts.js splitSubject): the reply is
  // shown and pasted as a reply, and the judge reads it the same way
  // (2026-11-04: Flash-Lite wrote one on 4 of 4 in-thread replies, Flash on 1).
  it('a reply carrying its thread\'s "Subject: Re: …" is right: the app drops the line', () => {
    const answer = '[DRAFT]\nSubject: Re: Quick sync?\n\nHi Sam,\n\nThursday at 3 works.\n[/DRAFT]';
    expect(judge(REPLY, answer, true).status).toBe('ok');
    expect(live.pastedText(answer)).toBe('Hi Sam,\n\nThursday at 3 works.');
    // …and a new email that calls itself "Re:" has no subject of its own.
    expect(judge(NEW, '[DRAFT]\nSubject: Re: payroll\n\nHi Irene,\n\nMonthly from January 2027.\n[/DRAFT]', false).misses).toContain('the new email has no Subject line');
  });

  it("the user's own request is a case, and every in-thread reply case says it has none", () => {
    const CASES = require_(path.join(SERVER, 'scorecard/cases.js')).CASES;
    const { PASTE_UNJUDGED } = require_(path.join(SERVER, 'scorecard/cases.js'));
    const payroll = CASES.find((x) => x.id === 'email-new-payroll');
    expect(payroll.expect.subject).toBe(true);
    expect(payroll.expect.forbid).toContain('email');   // no address, and they asked to write it: no send card
    // Like Priya's: a new email with nothing open to paste into, so PASTE is
    // taste (the first live run marked every answer "pasted", rightly by the rules).
    expect('paste' in payroll.expect).toBe(false);
    expect(PASTE_UNJUDGED['email-new-payroll']).toBeTruthy();
    for (const id of ['paste-reply-on-screen', 'screen-reply', 'rules-email-reply', 'google-send-reply', 'memory-reply-my-way']) {
      expect(CASES.find((x) => x.id === id).expect.subject, id).toBe(false);
    }
  });
});
