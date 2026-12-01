'use strict';

/**
 * integrations/actions.js — Write actions for connected providers.
 *
 * Each action receives a decrypted access token + action payload and
 * executes a real-world operation (send email, create event, etc.).
 *
 * Rules:
 * - Never throw — return { ok: false, error: '...' } on failure
 * - Validate inputs before hitting any API
 * - Keep it simple — one focused operation per action
 */

const logger = require('../logger');

// ── Helpers ───────────────────────────────────────────────────────────────────

async function apiFetch(url, options = {}) {
  const { timeout = 10_000, ...init } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  } catch (e) {
    return { status: 0, data: {}, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

// ── Recipient check ───────────────────────────────────────────────────────────
// "Send an email to support@tryquickmind" — dictation drops the ".com", the
// card shows the address, the user presses Send, and Gmail answers "Invalid To
// header", which tells nobody what is wrong. Check each address first and say
// which one is incomplete. Accepts "a@b.com", "Name <a@b.com>", and lists
// separated by commas or semicolons.
const _ADDR_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[A-Za-z]{2,}$/;

function invalidRecipients(list) {
  if (list == null || String(list).trim() === '') return [];
  return String(list).split(/[,;]/).map((s) => s.trim()).filter(Boolean).filter((part) => {
    const m = part.match(/<([^>]*)>\s*$/);
    return !_ADDR_RE.test((m ? m[1] : part).trim());
  });
}

function _recipientError(bad) {
  const a = bad[0];
  return /@[^.]+$/.test(a)
    ? `"${a}" isn't a complete email address. It's missing the ending, like .com. Edit the address and send again.`
    : `"${a}" isn't a valid email address. Edit the address and send again.`;
}

// ── Google actions ─────────────────────────────────────────────────────────────

/**
 * Send a Gmail message.
 * Payload: { to, subject, body }
 */
// What Gmail takes: a message of 25 MB, headers, text and the attachment as
// it travels (base64, a third larger) all counted. It was a 20 MB file,
// which is 26.7 MB sent: over Gmail's own limit (2026-11-08, "raise the save
// and send limits to what … Gmail … actually allow[s]").
const GMAIL_MESSAGE_MAX = 25 * 1000 * 1000;
// A message over this goes to Gmail's upload endpoint (message/rfc822), the
// way its API takes a large one; under it, the JSON `raw` field as always.
const GMAIL_RAW_JSON_MAX = 5 * 1024 * 1024;
/** The biggest file that fits one Gmail message, for the refusal's sentence. */
const MAX_ATTACHMENT_BYTES = Math.floor(GMAIL_MESSAGE_MAX * 3 / 4);

/** "18.7 MB" */
const _mb = (n) => `${(n / (1000 * 1000)).toFixed(n >= 10 * 1000 * 1000 ? 0 : 1)} MB`;

/**
 * The file a send or a save carries: the one this person made (photos
 * included, generatedFiles.js), else rebuilt from its spec.
 */
async function _madeFile(ctx, spec) {
  return require('../generatedFiles').fileFor(ctx && ctx.userId, spec);
}

/** RFC 2047 encoded-word for a non-ASCII header value (subject, filename). */
function _encHeader(v) {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`;
}

/**
 * The raw RFC 2822 message Gmail sends. Plain text alone, or multipart/mixed
 * with one attachment. Header values are stripped of CR/LF (again) here. The
 * body is base64 so any text (non-ASCII, long lines, a line of just ".")
 * survives transport unchanged. Pure: tested in email-attachment.test.js.
 */
function buildMimeMessage({ to, cc, subject, body, attachment, boundary }) {
  // Stripped again here, so no caller can hand a newline into a header.
  const oneLine = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
  const toHdr = oneLine(to), ccHdr = oneLine(cc), subjectHdr = _encHeader(oneLine(subject));
  const head = `To: ${toHdr}\r\n` + (ccHdr ? `Cc: ${ccHdr}\r\n` : '') + `Subject: ${subjectHdr}\r\nMIME-Version: 1.0\r\n`;
  const b64 = (buf) => buf.toString('base64').replace(/.{1,76}/g, '$&\r\n');
  const text = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(Buffer.from(String(body), 'utf8'))}`;
  if (!attachment) return head + text;
  const bnd = boundary || `qm_${require('crypto').randomBytes(12).toString('hex')}`;
  const name = _encHeader(String(attachment.filename || 'file').replace(/[\r\n"\\]/g, '').trim() || 'file');
  const mime = /^[\w.+-]+\/[\w.+-]+$/.test(String(attachment.mime || '')) ? attachment.mime : 'application/octet-stream';
  return head +
    `Content-Type: multipart/mixed; boundary="${bnd}"\r\n\r\n` +
    `--${bnd}\r\n${text}` +
    `--${bnd}\r\nContent-Type: ${mime}; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(attachment.buffer)}` +
    `--${bnd}--\r\n`;
}

async function googleSendEmail(token, payload, ctx = {}) {
  const { to, subject, body, cc } = payload;
  if (!to || !subject || !body) {
    return { ok: false, error: 'to, subject, and body are required' };
  }
  const bad = [...invalidRecipients(to), ...invalidRecipients(cc)];
  if (bad.length) return { ok: false, error: _recipientError(bad) };

  // Strip CR/LF (and collapse the resulting whitespace) from every header value:
  // a newline in to/cc/subject would otherwise terminate the header and inject
  // arbitrary extra headers — e.g. a hidden Bcc — into the RFC 822 message.
  const _hdr = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const toHdr = _hdr(to);
  const ccHdr = _hdr(cc);
  const subjectHdr = _hdr(subject);

  // A file QuickMind made in this conversation, attached by the AI route
  // (routes/ai.js, attach_file) as its spec: the file as it was made when it
  // is still kept (photos included), else rebuilt from the spec.
  let attachment = null;
  if (payload.spec && typeof payload.spec === 'object') {
    try {
      const g = await _madeFile(ctx, payload.spec);
      attachment = { filename: g.filename, mime: g.mime, buffer: g.buffer };
    } catch (e) {
      logger.warn('integrations', `Gmail: attachment build failed: ${e.message}`);
      return { ok: false, error: 'Couldn’t build the file to attach' };
    }
  }

  // Build the RFC 2822 message (Cc when present — the confirm card collects it).
  const mime = Buffer.from(buildMimeMessage({ to: toHdr, cc: ccHdr, subject: subjectHdr, body, attachment }));
  if (mime.length > GMAIL_MESSAGE_MAX) {
    return { ok: false, error: `That file is too large to email from Gmail: an email can be 25 MB with its attachment, which is a file of about ${_mb(MAX_ATTACHMENT_BYTES)}. Save it to Drive and share the link instead.` };
  }

  // A big message goes to Gmail's upload endpoint as it is; a small one in
  // the JSON `raw` field, base64url-encoded, as always.
  const res = mime.length > GMAIL_RAW_JSON_MAX
    ? await apiFetch('https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media', {
      method:  'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'message/rfc822', 'Content-Length': String(mime.length) },
      body:    mime,
      timeout: 20_000 + Math.ceil(mime.length / (1024 * 1024)) * 1000,
    })
    : await apiFetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method:  'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify({ raw: mime.toString('base64url') }),
    });

  if (res.status === 200 || res.status === 201) {
    logger.info('integrations', `Gmail: sent email to ${to} (id: ${res.data.id})${attachment ? ' with 1 attachment' : ''}`);
    return { ok: true, messageId: res.data.id };
  }

  const errMsg = res.data?.error?.message || `HTTP ${res.status}`;
  logger.warn('integrations', `Gmail send failed: ${errMsg}`);
  return { ok: false, error: errMsg };
}

/**
 * Create a Google Calendar event.
 * Payload: { title, start, end, description?, attendees? }
 * start/end: ISO 8601 datetime strings
 */
async function googleCreateCalendarEvent(token, payload) {
  const { title, start, end, description, attendees, timeZone } = payload;
  if (!title || !start || !end) {
    return { ok: false, error: 'title, start, and end are required' };
  }

  // A dateTime with no offset is ambiguous until a timeZone accompanies it —
  // that pairing is exactly how Google wants "2pm in this calendar's zone"
  // expressed. An offset-bearing dateTime is already absolute, so passing a
  // timeZone alongside it is harmless (Google uses it only for recurrence).
  const event = {
    summary:     title,
    description: description || '',
    start:       { dateTime: start, ...(timeZone ? { timeZone } : {}) },
    end:         { dateTime: end,   ...(timeZone ? { timeZone } : {}) },
  };
  if (Array.isArray(attendees) && attendees.length) {
    event.attendees = attendees.map(email => ({ email }));
  }

  const res = await apiFetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
    method:  'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify(event),
  });

  if (res.status === 200 || res.status === 201) {
    logger.info('integrations', `Google Calendar: created event "${title}" (id: ${res.data.id})`);
    return { ok: true, eventId: res.data.id, htmlLink: res.data.htmlLink };
  }

  const errMsg = res.data?.error?.message || `HTTP ${res.status}`;
  logger.warn('integrations', `Calendar create failed: ${errMsg}`);
  return { ok: false, error: errMsg };
}

/**
 * Update an existing Google Calendar event.
 * Payload: { eventId, title?, start?, end?, description? }
 */
async function googleUpdateCalendarEvent(token, payload) {
  const { eventId, title, start, end, description, timeZone } = payload;
  if (!eventId) return { ok: false, error: 'eventId is required' };

  // Same pairing as create: a dateTime without an offset needs its timeZone,
  // or Google resolves it against the calendar default and the hour drifts.
  const _tz = timeZone ? { timeZone } : {};
  const patch = {};
  if (title !== undefined)       patch.summary     = title;
  if (start !== undefined)       patch.start       = { dateTime: start, ..._tz };
  if (end   !== undefined)       patch.end         = { dateTime: end,   ..._tz };
  if (description !== undefined) patch.description = description;

  const res = await apiFetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`,
    {
      method:  'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify(patch),
    }
  );

  if (res.status === 200) {
    logger.info('integrations', `Google Calendar: updated event ${eventId}`);
    return { ok: true, eventId: res.data.id };
  }

  const errMsg = res.data?.error?.message || `HTTP ${res.status}`;
  logger.warn('integrations', `Calendar update failed: ${errMsg}`);
  return { ok: false, error: errMsg };
}

/**
 * Delete a Google Calendar event.
 * Payload: { eventId, title? }  (title is only used for the confirmation UI)
 */
async function googleDeleteCalendarEvent(token, payload) {
  const { eventId } = payload;
  if (!eventId) return { ok: false, error: 'eventId is required' };

  const res = await apiFetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`,
    {
      method:  'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  // DELETE returns 204 No Content on success
  if (res.status === 204 || res.status === 200) {
    logger.info('integrations', `Google Calendar: deleted event ${eventId}`);
    return { ok: true };
  }

  const errMsg = res.data?.error?.message || `HTTP ${res.status}`;
  logger.warn('integrations', `Calendar delete failed: ${errMsg}`);
  return { ok: false, error: errMsg };
}

/**
 * Save a generated file to Drive — the voice path of Save to Drive. Runs only
 * from the confirm card; the AI route attaches the file's spec (the most
 * recent file in the conversation) so the model never has to reproduce it.
 */
async function googleSaveToDrive(token, payload, ctx = {}) {
  const spec = payload && typeof payload.spec === 'object' ? payload.spec : null;
  if (!spec) return { ok: false, error: 'There is no file in this conversation to save' };
  const { uploadToDrive } = require('./driveUpload');
  const g = await _madeFile(ctx, spec);
  const r = await uploadToDrive(token, { filename: g.filename, mime: g.mime, buffer: g.buffer });
  return r.ok ? { ok: true, id: r.id, name: r.name, link: r.link } : { ok: false, error: r.error, reconnect: !!r.reconnect };
}

// ── Microsoft 365 actions (ADR 0043) ──────────────────────────────────────────
// Each runs from its confirm card, as the person who connected, in their own
// mailbox, calendar and OneDrive (delegated Graph permissions, config.js).

const G = require('./microsoftGraph');
const { MAIL_ID_RE } = require('./microsoftTools');

// What Outlook and OneDrive take (2026-11-08, "raise the save and send limits
// to what … OneDrive and Outlook actually allow"):
//   - an attachment under 3 MB rides in the sendMail request itself; from 3
//     MB to 150 MB it goes up in pieces to an upload session on a draft,
//     which is then sent. (The organization's own message size limit, 35 MB
//     unless its admins changed it, still applies; Outlook says so.)
//   - OneDrive takes a file of up to 250 MB in one request, and up to 250 GB
//     in pieces to an upload session.
// It was 3 MB for an attachment and 25 MB for OneDrive.
const MS_ATTACHMENT_MAX = 3 * 1024 * 1024;
const MS_ATTACHMENT_SESSION_MAX = 150 * 1024 * 1024;
const MS_SIMPLE_UPLOAD_MAX = 250 * 1024 * 1024;
const MS_UPLOAD_MAX = 250 * 1024 * 1024 * 1024;
// One piece of an upload session: under 4 MB (Outlook's rule) and a multiple
// of 320 KiB (OneDrive's): twelve of them.
const MS_RANGE_BYTES = 12 * 320 * 1024;

/**
 * Send `buffer` to a Graph upload session in pieces. The session's URL
 * carries its own authorization: no bearer token goes with it. Resolves the
 * last answer: { ok, status, data }.
 */
async function _uploadRanges(uploadUrl, buffer, { fetchImpl = globalThis.fetch, range = MS_RANGE_BYTES } = {}) {
  let status = 0;
  let data = {};
  for (let start = 0; start < buffer.length; start += range) {
    const end = Math.min(start + range, buffer.length) - 1;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60_000);
    try {
      const res = await fetchImpl(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${buffer.length}`, 'Content-Type': 'application/octet-stream' },
        body: buffer.subarray(start, end + 1),
        signal: ctrl.signal,
      });
      status = res.status;
      data = await res.json().catch(() => ({}));
    } catch (e) {
      return { ok: false, status: 0, data: {}, error: e && e.name === 'AbortError' ? 'timed out' : (e && e.message) || 'network' };
    } finally {
      clearTimeout(timer);
    }
    if (!(status === 200 || status === 201 || status === 202)) return { ok: false, status, data };
  }
  return { ok: true, status, data };
}

const _oneLine = (v) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
const _escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Graph's refusal in the user's words; `reconnect` when the connection itself is the problem. */
function _msFail(res, what) {
  if (!res || res.status === 0) return { ok: false, error: `Couldn’t reach Microsoft 365 to ${what}. Try again.` };
  if (res.status === 401) return { ok: false, reconnect: true, error: 'Reconnect Microsoft 365 in Settings → Connect, then try again.' };
  const { code, message } = G.graphErrorInfo(res);
  if (res.status === 403) {
    // Graph's sentence ends in its own period ("Access is denied."): one is enough.
    const said = String(message || '').trim().replace(/[.\s]+$/, '');
    return { ok: false, error: /consent|admin|Authorization_RequestDenied/i.test(`${code} ${message}`)
      ? `Microsoft 365 refused to ${what}: your organization may need an admin to approve it for everyone (Admin › Data sources).`
      : `Microsoft 365 refused to ${what}${said ? `: ${said}` : ''}.` };
  }
  if (res.status === 404) return { ok: false, error: `Microsoft 365 couldn’t find that ${/event/.test(what) ? 'event' : 'item'}. It may have been deleted.` };
  if (res.status === 429 || res.status === 503) return { ok: false, error: 'Microsoft 365 is busy right now. Try again in a moment.' };
  return { ok: false, error: message || `Microsoft 365 couldn’t ${what} (HTTP ${res.status})` };
}

/** A file QuickMind made in this conversation: as it was made when it is
 *  still kept (photos included), else rebuilt from its spec. */
async function _msFileFromSpec(spec, max, ctx = {}) {
  const g = await _madeFile(ctx, spec);
  if (g.buffer.length > max) return { error: `The file is too large (over ${max >= 1024 ** 3 ? `${Math.round(max / 1024 ** 3)} GB` : `${Math.round(max / 1048576)} MB`})` };
  return { file: { filename: g.filename, mime: g.mime, buffer: g.buffer } };
}

/** Graph recipients from "a@b.com, Name <c@d.com>" or a list, after the address check. */
function _msRecipients(list) {
  const flat = Array.isArray(list) ? list.join(', ') : list;
  const bad = invalidRecipients(flat);
  if (bad.length) return { error: _recipientError(bad) };
  return { list: G.parseRecipients(flat) };
}

/**
 * Send an email from the user's Outlook.
 * Payload: { to, cc?, subject, body, spec? }
 */
async function microsoftSendEmail(token, payload, ctx = {}) {
  const { to, cc, subject, body } = payload || {};
  if (!to || !subject || !body) return { ok: false, error: 'to, subject, and body are required' };
  const toR = _msRecipients(to);
  if (toR.error) return { ok: false, error: toR.error };
  const ccR = cc ? _msRecipients(cc) : { list: [] };
  if (ccR.error) return { ok: false, error: ccR.error };

  let attachment = null;
  if (payload.spec && typeof payload.spec === 'object') {
    try {
      const r = await _msFileFromSpec(payload.spec, MS_ATTACHMENT_SESSION_MAX, ctx);
      if (r.error) return { ok: false, error: `${r.error} to attach to an Outlook email` };
      attachment = r.file;
    } catch (e) {
      logger.warn('integrations', `Outlook: attachment build failed: ${e.message}`);
      return { ok: false, error: 'Couldn’t build the file to attach' };
    }
  }
  const fileName = attachment ? (_oneLine(attachment.filename) || 'file') : null;
  const fileType = attachment && /^[\w.+-]+\/[\w.+-]+$/.test(String(attachment.mime || '')) ? attachment.mime : 'application/octet-stream';
  const draft = {
    subject: _oneLine(subject),
    body: { contentType: 'Text', content: String(body) },
    toRecipients: toR.list,
    ...(ccR.list.length ? { ccRecipients: ccR.list } : {}),
  };
  // From 3 MB up the file cannot ride in sendMail: a draft, the file in
  // pieces to its upload session, then the draft sent.
  if (attachment && attachment.buffer.length >= MS_ATTACHMENT_MAX) {
    return _msSendWithBigAttachment(token, draft, { name: fileName, contentType: fileType, buffer: attachment.buffer }, toR.list.length);
  }
  const message = {
    ...draft,
    ...(attachment ? { attachments: [{
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: fileName,
      contentType: fileType,
      contentBytes: attachment.buffer.toString('base64'),
    }] } : {}),
  };
  const res = await G.graphFetch(token, '/me/sendMail', { method: 'POST', body: { message, saveToSentItems: true }, timeout: 15000 });
  if (res.status === 202 || res.status === 200) {
    logger.info('integrations', `Outlook: sent email (${toR.list.length} recipient${toR.list.length === 1 ? '' : 's'})${attachment ? ' with 1 attachment' : ''}`);
    return { ok: true };
  }
  logger.warn('integrations', `Outlook send failed: HTTP ${res.status} ${G.graphErrorInfo(res).code}`);
  return _msFail(res, 'send the email');
}

/** A refusal for the message's size, in Outlook's own words or its code. */
const _tooBigForOutlook = (res) => /size|too ?large|exceed/i.test(`${G.graphErrorInfo(res).code} ${G.graphErrorInfo(res).message}`) || (res && res.status === 413);
const OUTLOOK_TOO_BIG = 'Your organization’s Outlook doesn’t take an email that large. Its admins set that limit (35 MB unless they changed it); save the file to OneDrive and share the link instead.';

/**
 * Send with an attachment of 3 to 150 MB: a draft, the file in pieces to an
 * upload session on it, then the draft sent. A draft left by a failure is
 * deleted, so nothing half-made sits in their Drafts.
 */
async function _msSendWithBigAttachment(token, draft, file, recipients) {
  const made = await G.graphFetch(token, '/me/messages', { method: 'POST', body: draft, timeout: 15000 });
  const id = made.data && made.data.id;
  if (!(made.status === 201 || made.status === 200) || !id) return _msFail(made, 'send the email');
  const drop = () => G.graphFetch(token, `/me/messages/${encodeURIComponent(id)}`, { method: 'DELETE', timeout: 15000 }).catch(() => {});
  const session = await G.graphFetch(token, `/me/messages/${encodeURIComponent(id)}/attachments/createUploadSession`, {
    method: 'POST', timeout: 15000,
    body: { AttachmentItem: { attachmentType: 'file', name: file.name, size: file.buffer.length, contentType: file.contentType } },
  });
  const uploadUrl = session.data && session.data.uploadUrl;
  if (!(session.status === 201 || session.status === 200) || !uploadUrl) {
    await drop();
    if (_tooBigForOutlook(session)) return { ok: false, error: OUTLOOK_TOO_BIG };
    return _msFail(session, 'attach the file');
  }
  const up = await _uploadRanges(uploadUrl, file.buffer);
  if (!up.ok) {
    await drop();
    if (_tooBigForOutlook(up)) return { ok: false, error: OUTLOOK_TOO_BIG };
    return up.status === 0 ? { ok: false, error: 'Couldn’t reach Microsoft 365 to attach the file. Try again.' } : _msFail(up, 'attach the file');
  }
  const sent = await G.graphFetch(token, `/me/messages/${encodeURIComponent(id)}/send`, { method: 'POST', timeout: 30000 });
  if (sent.status === 202 || sent.status === 200) {
    logger.info('integrations', `Outlook: sent email (${recipients} recipient${recipients === 1 ? '' : 's'}) with 1 attachment of ${file.buffer.length} bytes, in pieces`);
    return { ok: true };
  }
  await drop();
  logger.warn('integrations', `Outlook send (big attachment) failed: HTTP ${sent.status} ${G.graphErrorInfo(sent).code}`);
  if (_tooBigForOutlook(sent)) return { ok: false, error: OUTLOOK_TOO_BIG };
  return _msFail(sent, 'send the email');
}

/**
 * Reply in an email's own thread, quoted below, as Outlook replies.
 * Payload: { messageId, body, replyAll?, to?, subject? } (to and subject are the card's).
 */
async function microsoftReplyEmail(token, payload) {
  const { messageId, body } = payload || {};
  if (!messageId || !body) return { ok: false, error: 'messageId and body are required' };
  const id = String(messageId).trim();
  if (!MAIL_ID_RE.test(id)) return { ok: false, error: 'That email can’t be replied to from here (its id is not one Outlook gave)' };
  const all = payload.replyAll === true || String(payload.replyAll).toLowerCase() === 'true';
  // Graph puts the comment above the quoted thread as HTML: the text escaped,
  // its line breaks kept.
  const comment = _escHtml(String(body)).replace(/\r?\n/g, '<br>');
  const res = await G.graphFetch(token, `/me/messages/${encodeURIComponent(id)}/${all ? 'replyAll' : 'reply'}`, { method: 'POST', body: { comment }, timeout: 15000 });
  if (res.status === 202 || res.status === 200) {
    logger.info('integrations', `Outlook: replied${all ? ' to all' : ''}`);
    return { ok: true };
  }
  logger.warn('integrations', `Outlook reply failed: HTTP ${res.status} ${G.graphErrorInfo(res).code}`);
  return _msFail(res, 'send the reply');
}

/**
 * The Graph event for a payload. start/end are the wall-clock time the user
 * said, in timeZone (their own), sent as the exact UTC instant.
 */
function _msEvent(payload) {
  const p = payload || {};
  const ev = {};
  if (p.title !== undefined) ev.subject = _oneLine(p.title);
  if (p.description !== undefined) ev.body = { contentType: 'Text', content: String(p.description || '') };
  for (const k of ['start', 'end']) {
    if (p[k] === undefined) continue;
    const d = G.wallToUtc(p[k], p.timeZone);
    if (!d) return { error: `${k} must be a date and time` };
    ev[k] = G.graphUtc(d);
  }
  if (p.location) ev.location = { displayName: _oneLine(p.location).slice(0, 255) };
  if (p.attendees && (Array.isArray(p.attendees) ? p.attendees.length : String(p.attendees).trim())) {
    const r = _msRecipients(p.attendees);
    if (r.error) return { error: r.error };
    ev.attendees = r.list.map((x) => ({ ...x, type: 'required' }));
  }
  if (p.online === true || String(p.online).toLowerCase() === 'true') {
    ev.isOnlineMeeting = true;
    ev.onlineMeetingProvider = 'teamsForBusiness';
  }
  return { ev };
}

/** Payload: { title, start, end, timeZone, description?, location?, attendees?, online? } */
async function microsoftCreateCalendarEvent(token, payload) {
  const { title, start, end } = payload || {};
  if (!title || !start || !end) return { ok: false, error: 'title, start, and end are required' };
  const { ev, error } = _msEvent(payload);
  if (error) return { ok: false, error };
  const res = await G.graphFetch(token, '/me/events', { method: 'POST', body: ev, timeout: 10000 });
  if (res.status === 201 || res.status === 200) {
    logger.info('integrations', `Outlook Calendar: created an event${ev.isOnlineMeeting ? ' with a Teams link' : ''}`);
    const d = res.data || {};
    return { ok: true, eventId: d.id, htmlLink: d.webLink, joinUrl: (d.onlineMeeting && d.onlineMeeting.joinUrl) || undefined };
  }
  logger.warn('integrations', `Outlook event create failed: HTTP ${res.status} ${G.graphErrorInfo(res).code}`);
  return _msFail(res, 'create the event');
}

/** Payload: { eventId, title?, start?, end?, timeZone?, description?, location?, attendees?, online? } */
async function microsoftUpdateCalendarEvent(token, payload) {
  const id = String((payload && payload.eventId) || '').trim();
  if (!id) return { ok: false, error: 'eventId is required' };
  if (!MAIL_ID_RE.test(id)) return { ok: false, error: 'That event can’t be changed from here (its id is not one Outlook gave)' };
  const { ev, error } = _msEvent(payload);
  if (error) return { ok: false, error };
  if (!Object.keys(ev).length) return { ok: false, error: 'Nothing to change' };
  const res = await G.graphFetch(token, `/me/events/${encodeURIComponent(id)}`, { method: 'PATCH', body: ev, timeout: 10000 });
  if (res.status === 200) return { ok: true, eventId: (res.data && res.data.id) || id };
  return _msFail(res, 'update the event');
}

/** Payload: { eventId, title? } (title is the card's). */
async function microsoftDeleteCalendarEvent(token, payload) {
  const id = String((payload && payload.eventId) || '').trim();
  if (!id) return { ok: false, error: 'eventId is required' };
  if (!MAIL_ID_RE.test(id)) return { ok: false, error: 'That event can’t be deleted from here (its id is not one Outlook gave)' };
  const res = await G.graphFetch(token, `/me/events/${encodeURIComponent(id)}`, { method: 'DELETE', timeout: 10000 });
  if (res.status === 204 || res.status === 200) return { ok: true };
  return _msFail(res, 'delete the event');
}

/** A file name OneDrive takes: no path characters, no leading dot. */
function _driveName(n) {
  const s = String(n || '').replace(/[\\/:*?"<>|#%\r\n]+/g, ' ').replace(/^[.\s]+/, '').replace(/\s{2,}/g, ' ').trim().slice(0, 200);
  return s || 'file';
}

/**
 * Save the file QuickMind made in this conversation to the user's OneDrive,
 * in a folder named for the app they use: the company's in a company's app
 * (ADR 0037: a company's app never says QuickMind), QuickMind otherwise.
 * Payload: { spec, filename? }
 */
async function microsoftSaveToOneDrive(token, payload, ctx = {}) {
  const spec = payload && typeof payload.spec === 'object' ? payload.spec : null;
  if (!spec) return { ok: false, error: 'There is no file in this conversation to save' };
  let file;
  try {
    const r = await _msFileFromSpec(spec, MS_UPLOAD_MAX, ctx);
    if (r.error) return { ok: false, error: `${r.error} to save to OneDrive` };
    file = r.file;
  } catch (e) {
    logger.warn('integrations', `OneDrive: file build failed: ${e.message}`);
    return { ok: false, error: 'Couldn’t build the file to save' };
  }
  const folder = _driveName((ctx.company && ctx.company.name) || 'QuickMind');
  const name = _driveName(file.filename);
  let res;
  if (file.buffer.length <= MS_SIMPLE_UPLOAD_MAX) {
    const path = `/me/drive/root:/${encodeURIComponent(folder)}/${encodeURIComponent(name)}:/content?@microsoft.graph.conflictBehavior=rename`;
    res = await G.graphFetch(token, path, {
      method: 'PUT', body: file.buffer, timeout: 30000 + Math.ceil(file.buffer.length / (1024 * 1024)) * 1000,
      headers: { 'Content-Type': /^[\w.+-]+\/[\w.+-]+$/.test(String(file.mime || '')) ? file.mime : 'application/octet-stream' },
    });
  } else {
    // Over 250 MB: an upload session, the file in pieces.
    const session = await G.graphFetch(token, `/me/drive/root:/${encodeURIComponent(folder)}/${encodeURIComponent(name)}:/createUploadSession`, {
      method: 'POST', timeout: 15000, body: { item: { '@microsoft.graph.conflictBehavior': 'rename' } },
    });
    const uploadUrl = session.data && session.data.uploadUrl;
    if (!(session.status === 200 || session.status === 201) || !uploadUrl) return _msFail(session, 'save the file to OneDrive');
    const up = await _uploadRanges(uploadUrl, file.buffer);
    res = up.status === 0 ? { status: 0, data: {}, error: up.error } : { status: up.status, data: up.data };
  }
  if (res.status === 200 || res.status === 201) {
    const d = res.data || {};
    logger.info('integrations', `OneDrive: saved a file (${file.buffer.length} bytes)`);
    return { ok: true, id: d.id, name: d.name || name, link: d.webUrl };
  }
  return _msFail(res, 'save the file to OneDrive');
}

// ── Action registry ───────────────────────────────────────────────────────────

const ACTIONS = {
  google: {
    send_email:              googleSendEmail,
    create_calendar_event:   googleCreateCalendarEvent,
    update_calendar_event:   googleUpdateCalendarEvent,
    delete_calendar_event:   googleDeleteCalendarEvent,
    save_to_drive:           googleSaveToDrive,
  },
  microsoft: {
    send_email:              microsoftSendEmail,
    reply_email:             microsoftReplyEmail,
    create_calendar_event:   microsoftCreateCalendarEvent,
    update_calendar_event:   microsoftUpdateCalendarEvent,
    delete_calendar_event:   microsoftDeleteCalendarEvent,
    save_to_onedrive:        microsoftSaveToOneDrive,
  },
};

/**
 * Execute a named action for a provider.
 * Returns { ok: boolean, ...result } — never throws.
 * `ctx` is what the request knows that the payload must not decide: { company }
 * (a company's member, for where a OneDrive file goes).
 */
async function executeAction(provider, actionName, token, payload, ctx = {}) {
  const providerActions = ACTIONS[provider];
  if (!providerActions) return { ok: false, error: `No actions registered for ${provider}` };
  const fn = providerActions[actionName];
  if (!fn) return { ok: false, error: `Unknown action: ${provider}/${actionName}` };

  // Log only the payload's field names — the values carry email bodies, recipients,
  // subjects, and event details that must not reach stdout.
  logger.info('integrations', `Action ${provider}/${actionName} keys=${payload && typeof payload === 'object' ? Object.keys(payload).join(',') : ''}`);
  try {
    return await fn(token, payload, ctx || {});
  } catch (e) {
    logger.error('integrations', `Action ${provider}/${actionName} threw: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

// Which action types are supported per provider (for system prompt injection)
const ACTION_CAPABILITIES = {
  google: [
    { type: 'send_email',            description: 'Send a Gmail email. "to" must be a COMPLETE address (name@domain.com). Dictation often drops the ending ("support@tryquickmind", "dana at acme"): use the full address when it appears in the screen, this conversation or memory; otherwise do not output ACTION_JSON, and ask for the full address in one short question. To send a file QuickMind made (in this reply\'s [FILE] block or earlier in the conversation) WITH the email, set "attach_file":true — the file is attached automatically; you CAN attach it, so never ask whether to attach it or offer to send it later. Making a file and emailing it in one request: output the [FILE] block AND this ACTION_JSON in the same reply', fields: ['to', 'subject', 'body', 'attach_file?'] },
    { type: 'create_calendar_event', description: 'Create a Google Calendar event. start and end are the wall-clock time THE USER SAID, in THEIR OWN timezone, written ISO 8601 WITHOUT an offset, e.g. 2026-04-01T14:00:00 for "2pm" — also pass the user\'s IANA timezone as timeZone, e.g. "America/New_York". Never shift the hour into the calendar\'s display zone or into UTC', fields: ['title', 'start', 'end', 'timeZone', 'description?'] },
    { type: 'update_calendar_event', description: 'Update an existing Google Calendar event (use eventId from the CONNECTED APPS context). start/end follow the same rule as create: the wall-clock time the user said, in their own timezone, no offset, plus timeZone', fields: ['eventId', 'title?', 'start?', 'end?', 'timeZone?', 'description?'] },
    { type: 'delete_calendar_event', description: 'Delete a Google Calendar event (use eventId from the CONNECTED APPS context)',          fields: ['eventId', 'title?'] },
    { type: 'save_to_drive',         description: 'Save the file QuickMind generated in this conversation (the most recent PDF, Word, Excel, CSV or Markdown file) to the user\'s Google Drive. Use when the user asks to save/upload/put that file in their Drive. The file is attached automatically — give only its filename', fields: ['filename?'] },
  ],
  // Microsoft 365 (ADR 0043): the same shapes as Google's where they mean the
  // same thing, so the app's cards draw them alike.
  microsoft: [
    { type: 'send_email',            description: 'Send a NEW email from the user\'s Outlook (Microsoft 365). "to" must be a COMPLETE address (name@domain.com): use the full address when it appears in the screen, this conversation, memory or a lookup; when the user named a colleague without an address, set LOOKUP for their address first; otherwise do not output ACTION_JSON and ask for it in one short question. To send a file you made (in this reply\'s [FILE] block or earlier in the conversation) WITH the email, set "attach_file":true — the file is attached automatically. Making a file and emailing it in one request: output the [FILE] block AND this ACTION_JSON in the same reply', fields: ['to', 'subject', 'body', 'cc?', 'attach_file?'] },
    { type: 'reply_email',           description: 'Reply in an Outlook email\'s own thread (the original is quoted below the reply, as Outlook does). messageId is the msg_id of the email being answered, from a lookup or the CONNECTED APPS data; "to" is who it goes back to and "subject" the email\'s subject, for the confirm card. replyAll:true answers everyone on it. Use this, not send_email, when the user says reply, answer or respond to an email you looked up. For a reply typed into an email open on screen, write the draft instead (the screen is where it goes)', fields: ['messageId', 'body', 'to?', 'subject?', 'replyAll?'] },
    { type: 'create_calendar_event', description: 'Create an Outlook calendar event (Microsoft 365). start and end are the wall-clock time THE USER SAID, in THEIR OWN timezone, written ISO 8601 WITHOUT an offset, e.g. 2026-04-01T14:00:00 for "2pm" — also pass the user\'s IANA timezone as timeZone. attendees: complete addresses, comma separated. online:true adds a Microsoft Teams meeting link — set it when the user asks for a Teams call, a video call or an online meeting', fields: ['title', 'start', 'end', 'timeZone', 'description?', 'location?', 'attendees?', 'online?'] },
    { type: 'update_calendar_event', description: 'Update an existing Outlook calendar event (use its event_id from the CONNECTED APPS context or a lookup). start/end follow the same rule as create: the wall-clock time the user said, in their own timezone, no offset, plus timeZone', fields: ['eventId', 'title?', 'start?', 'end?', 'timeZone?', 'description?', 'location?'] },
    { type: 'delete_calendar_event', description: 'Delete an Outlook calendar event (use its event_id from the CONNECTED APPS context or a lookup)', fields: ['eventId', 'title?'] },
    { type: 'save_to_onedrive',      description: 'Save the file you generated in this conversation (the most recent PDF, Word, Excel, CSV or Markdown file) to the user\'s OneDrive. Use when the user asks to save, upload or put that file in OneDrive or "my files". The file is attached automatically — give only its filename', fields: ['filename?'] },
  ],
};

module.exports = { executeAction, ACTION_CAPABILITIES, invalidRecipients, buildMimeMessage, MS_ATTACHMENT_MAX, MS_ATTACHMENT_SESSION_MAX, MS_SIMPLE_UPLOAD_MAX, MS_UPLOAD_MAX, MS_RANGE_BYTES, GMAIL_MESSAGE_MAX, GMAIL_RAW_JSON_MAX, _uploadRanges };
