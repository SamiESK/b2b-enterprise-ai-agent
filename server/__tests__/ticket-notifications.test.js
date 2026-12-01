import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ticketEmails, shortTicketId, SUPPORT_EMAIL, MAIL_FROM } from '../mailer.js';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

/**
 * A Help Center ticket used to be a row and a log line — nobody was told, on
 * either end. Now two mails go out. The wording and, more importantly, the
 * ROUTING (who replies to whom) are data from a pure function, pinned here.
 */
const ticket = { id: '3f9a1c2d-0000-4000-8000-000000000000', issue_type: 'bug', description: 'The strip disappears when I press the hotkey twice.\nSecond line.', created_at: '2026-09-09T20:00:00Z' };

describe('the two mails a ticket produces', () => {
  const { toSupport, toUser } = ticketEmails({ ticket, userEmail: 'sam@example.com', userName: 'Sami Eskirjeh' });

  it('the ticket goes to support@ with Reply-To the USER, so answering from the inbox reaches them', () => {
    expect(toSupport.to).toBe(SUPPORT_EMAIL);
    expect(toSupport.replyTo).toBe('sam@example.com');
    expect(toSupport.subject).toBe('[QuickMind #3f9a1c2d] bug: The strip disappears when I press the hotkey twice.');
    expect(toSupport.text).toContain('From: Sami Eskirjeh <sam@example.com>');
    expect(toSupport.text).toContain('Ticket id: 3f9a1c2d-0000-4000-8000-000000000000');
    expect(toSupport.text).toContain('Second line.');
  });

  it('the acknowledgement goes to the user with Reply-To support@, the ticket number, and their own words', () => {
    expect(toUser.to).toBe('sam@example.com');
    expect(toUser.replyTo).toBe(SUPPORT_EMAIL);
    expect(toUser.subject).toBe('We got your message (#3f9a1c2d)');
    expect(toUser.text).toMatch(/^Hi Sami,/);
    expect(toUser.text).toContain('your request has been received and we\'re looking into it');
    expect(toUser.text).toContain('> The strip disappears when I press the hotkey twice.');
    expect(toUser.text).toContain('> Second line.');
    expect(toUser.text).toContain('Reply to this email any time');
  });

  it('copes with no name and a long first line', () => {
    const long = { ...ticket, description: 'x'.repeat(120) };
    const { toSupport, toUser } = ticketEmails({ ticket: long, userEmail: 'a@b.c', userName: null });
    expect(toSupport.subject).toBe(`[QuickMind #3f9a1c2d] bug: ${'x'.repeat(70)}…`);
    expect(toSupport.text).toContain('From: a@b.c');
    expect(toUser.text).toMatch(/^Hi,/);
  });

  it('the ticket number is the same 8 characters the app shows', () => {
    expect(shortTicketId(ticket.id)).toBe('3f9a1c2d');
    expect(read('desktop/src/overlay/help.js')).toContain(".replace(/-/g, '').slice(0, 8)");
  });
});

describe('wiring', () => {
  it('sends after the 201 and can never fail the request', () => {
    const src = read('server/routes/tickets.js');
    const post = src.slice(src.indexOf("router.post('/'"), src.indexOf("router.get('/'"));
    expect(post.indexOf('res.status(201).json({ ticket })')).toBeLessThan(post.indexOf('sendMail(toSupport)'));
    expect(post).toMatch(/Promise\.all\(\[sendMail\(toSupport\), sendMail\(toUser\)\]\)[\s\S]*\.catch\(/);
    expect(post).toMatch(/if \(req\.user\.email\) \{/);
  });

  it('sendMail itself never throws on a send failure', () => {
    const src = read('server/mailer.js');
    const fn = src.slice(src.indexOf('async function sendMail'), src.indexOf('function shortTicketId'));
    expect(fn).toContain('if (error) { logger.warn(');
    expect(fn).toContain('return { ok: false, error: error.message || String(error) };');
    expect(fn).toMatch(/catch \(e\) \{\s*logger\.warn\('mail'[^\n]*\n\s*return \{ ok: false, error: e\.message \};/);
  });

  it('there is one sender address, and otp.js reads it from the mailer', () => {
    expect(MAIL_FROM).toMatch(/noreply@tryquickmind\.com/);
    expect(read('server/otp.js')).toContain("const { MAIL_FROM } = require('./mailer');");
    expect(read('server/otp.js')).not.toMatch(/const MAIL_FROM = process\.env/);
  });
});
