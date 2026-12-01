'use strict';

/**
 * mailer.js — the one place the API sends email from.
 *
 * Resend, on the verified tryquickmind.com domain. `MAIL_FROM` used to live in
 * otp.js alone; the Help Center needed to send too, and a second copy of the
 * sender address is how the two drift. otp.js reads it from here now.
 *
 * Sending is best-effort by design at every call site: a ticket that is saved
 * but whose acknowledgement bounced is still a ticket, so callers log a failed
 * send and never fail the request over it.
 */

const { Resend } = require('resend');
const logger = require('./logger');

/**
 * Who mail comes FROM.
 *
 * NOT onboarding@resend.dev, which is what this was. That is Resend's shared
 * sandbox sender, and it delivers ONLY to the address that owns the Resend
 * account — every other recipient is accepted by the API and quietly dropped.
 * With one developer testing against their own inbox that looks exactly like a
 * working email system, and it fails for the first real user who is not them.
 *
 * tryquickmind.com is a verified domain on the account, so this can be a real
 * address on it. GoTrue's own mail (password reset) must match — see
 * gotrue_smtp_admin_email in infra/terraform/environments/production.tfvars;
 * the two are set separately and both have to be a verified sender.
 */
const MAIL_FROM = process.env.MAIL_FROM || 'QuickMind <noreply@tryquickmind.com>';

/** Where support mail lands — a Cloudflare Email Routing address (2026-09-09)
 *  forwarding to the founder's inbox. Replies from users and Help Center
 *  tickets both arrive here. */
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'support@tryquickmind.com';

let _client = null;
function _resend() {
  if (_client) return _client;
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY is not set.');
  _client = new Resend(apiKey);
  return _client;
}

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * A company's mail (ADR 0037) goes out under the company's name: the display
 * name is theirs, the address is ENTERPRISE_MAIL_FROM's when it is set (a
 * neutral domain, so nothing in the message names QuickMind), else this API's
 * own sender. The name loses quotes, angle brackets, backslashes and line
 * breaks, so it cannot break out of the header.
 */
function fromWithName(name) {
  const base = process.env.ENTERPRISE_MAIL_FROM || MAIL_FROM;
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(base);
  const address = m ? m[1] : String(base).trim();
  const clean = String(name == null ? '' : name).replace(/[\r\n"<>\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean ? `"${clean}" <${address}>` : base;
}

/**
 * Send one message. Resolves { ok, id?, error? }; never throws on a send
 * failure — the caller decides what a failed mail means for its request.
 * `fromName` sends it in a company's name (fromWithName).
 *
 * @param {{ to: string, subject: string, text: string, html?: string, replyTo?: string, fromName?: string }} m
 */
async function sendMail({ to, subject, text, html, replyTo, fromName }) {
  try {
    const { data, error } = await _resend().emails.send({
      from: fromName ? fromWithName(fromName) : MAIL_FROM,
      to,
      subject,
      text,
      html: html || `<pre style="font-family:-apple-system,Segoe UI,sans-serif;white-space:pre-wrap;font-size:14px;line-height:1.5">${esc(text)}</pre>`,
      ...(replyTo ? { replyTo } : {}),
    });
    if (error) { logger.warn('mail', `send to ${to} failed: ${error.message || JSON.stringify(error)}`); return { ok: false, error: error.message || String(error) }; }
    return { ok: true, id: data && data.id };
  } catch (e) {
    logger.warn('mail', `send to ${to} threw: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

// ── Help Center tickets ──────────────────────────────────────────────────────

/** The first 8 characters of the UUID — enough to say "#3f9a1c2d" in a subject
 *  line and in the app, without printing a full id at a person. */
function shortTicketId(id) { return String(id || '').replace(/-/g, '').slice(0, 8); }

/**
 * The two messages a new ticket produces, as data — pure, so the wording and
 * the routing (who replies to whom) are unit-tested without sending anything.
 *
 * - toSupport: the ticket, to support@, Reply-To the USER — so replying from
 *   the inbox goes straight to them.
 * - toUser: the acknowledgement, to the user, Reply-To support@ — so "reply
 *   to add details" lands on the ticket's thread in the support inbox.
 *
 * @param {{ ticket: {id, issue_type, description, created_at}, userEmail: string, userName?: string|null }} p
 */
function ticketEmails({ ticket, userEmail, userName }) {
  const short = shortTicketId(ticket.id);
  const type = String(ticket.issue_type || 'support');
  const desc = String(ticket.description || '').trim();
  const firstLine = desc.split('\n')[0].slice(0, 70) + (desc.length > 70 ? '…' : '');
  const who = userName ? `${userName} <${userEmail}>` : userEmail;
  return {
    toSupport: {
      to: SUPPORT_EMAIL,
      replyTo: userEmail,
      subject: `[QuickMind #${short}] ${type}: ${firstLine}`,
      text: [
        `New Help Center ticket #${short}`,
        `From: ${who}`,
        `Type: ${type}`,
        `Ticket id: ${ticket.id}`,
        '',
        desc,
        '',
        '— Reply to this email to answer them directly.',
      ].join('\n'),
    },
    toUser: {
      to: userEmail,
      replyTo: SUPPORT_EMAIL,
      subject: `We got your message (#${short})`,
      text: [
        `Hi${userName ? ` ${String(userName).split(' ')[0]}` : ''},`,
        '',
        `Thanks for writing in — your request has been received and we're looking into it. Your ticket number is #${short}.`,
        '',
        'What you sent:',
        desc.split('\n').map((l) => `> ${l}`).join('\n'),
        '',
        'Reply to this email any time to add details or screenshots. You will usually hear back within 24 hours.',
        '',
        '— QuickMind support',
        SUPPORT_EMAIL,
      ].join('\n'),
    },
  };
}

module.exports = { sendMail, fromWithName, ticketEmails, shortTicketId, MAIL_FROM, SUPPORT_EMAIL };
