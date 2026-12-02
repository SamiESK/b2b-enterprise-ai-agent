'use strict';


const { Resend } = require('resend');
const logger = require('./logger');

const MAIL_FROM = process.env.MAIL_FROM || 'QuickMind <noreply@tryquickmind.com>';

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

function fromWithName(name) {
  const base = process.env.ENTERPRISE_MAIL_FROM || MAIL_FROM;
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(base);
  const address = m ? m[1] : String(base).trim();
  const clean = String(name == null ? '' : name).replace(/[\r\n"<>\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return clean ? `"${clean}" <${address}>` : base;
}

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


function shortTicketId(id) { return String(id || '').replace(/-/g, '').slice(0, 8); }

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
