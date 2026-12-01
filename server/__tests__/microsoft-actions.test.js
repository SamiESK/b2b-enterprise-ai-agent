import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const A = require('../integrations/actions');
const { routeAction } = require('../integrations/actionProvider');
const MS = require('../integrations/microsoftTools');
const DF = require('../integrations/dataFetchers');
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');
const INT = readFileSync(path.join(SERVER, 'routes/integrations.js'), 'utf8');

// Microsoft 365 writes (ADR 0043): each runs from its confirm card, as the
// person who connected, in their own mailbox, calendar and OneDrive. A
// stand-in Graph records every request.

let calls, answer;
const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  answer = () => [202, undefined];
  globalThis.fetch = async (url, opts = {}) => {
    const body = Buffer.isBuffer(opts.body) ? opts.body : (opts.body ? JSON.parse(opts.body) : undefined);
    calls.push({ method: opts.method || 'GET', url: decodeURIComponent(url), headers: opts.headers || {}, body });
    const [status, out] = answer(url, opts);
    // A 204 carries no body at all: Response throws on even '' for one.
    const empty = out === undefined || status === 204 || status === 205 || status === 304;
    return new Response(empty ? null : JSON.stringify(out), { status });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

describe('send an email from Outlook', () => {
  it('sendMail with real recipients, plain text, saved to Sent', async () => {
    const r = await A.executeAction('microsoft', 'send_email', 'tok', { to: 'Dana Lee <dana@acme.com>, sam@acme.com', cc: 'lee@x.io', subject: 'Q3\nplan', body: 'Hi Dana,\n\nAttached.' });
    expect(r).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://graph.microsoft.com/v1.0/me/sendMail' });
    expect(calls[0].headers.Authorization).toBe('Bearer tok');
    expect(calls[0].body).toEqual({
      message: {
        subject: 'Q3 plan',
        body: { contentType: 'Text', content: 'Hi Dana,\n\nAttached.' },
        toRecipients: [{ emailAddress: { address: 'dana@acme.com', name: 'Dana Lee' } }, { emailAddress: { address: 'sam@acme.com' } }],
        ccRecipients: [{ emailAddress: { address: 'lee@x.io' } }],
      },
      saveToSentItems: true,
    });
  });

  it('a file made in the conversation goes with it, rebuilt from its spec', async () => {
    const r = await A.executeAction('microsoft', 'send_email', 't', { to: 'a@b.com', subject: 's', body: 'b', spec: { type: 'txt', filename: 'notes.txt', content: 'hello there' } });
    expect(r.ok).toBe(true);
    const att = calls[0].body.message.attachments[0];
    expect(att['@odata.type']).toBe('#microsoft.graph.fileAttachment');
    expect(Buffer.from(att.contentBytes, 'base64').toString()).toBe('hello there');
  });

  it('an incomplete address is said before anything is sent', async () => {
    const r = await A.executeAction('microsoft', 'send_email', 't', { to: 'support@tryquickmind', subject: 's', body: 'b' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/missing the ending, like \.com/);
    expect(calls).toHaveLength(0);
  });

  it('a refusal is said in the user’s words', async () => {
    answer = () => [401, { error: { code: 'InvalidAuthenticationToken' } }];
    expect(await A.executeAction('microsoft', 'send_email', 't', { to: 'a@b.com', subject: 's', body: 'b' }))
      .toEqual({ ok: false, reconnect: true, error: 'Reconnect Microsoft 365 in Settings → Connect, then try again.' });
    answer = () => [403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied. Check credentials and try again. Admin consent required.' } }];
    expect((await A.executeAction('microsoft', 'send_email', 't', { to: 'a@b.com', subject: 's', body: 'b' })).error)
      .toBe('Microsoft 365 refused to send the email: your organization may need an admin to approve it for everyone (Admin › Data sources).');
    // Graph's own sentence keeps one period, not "denied..".
    answer = () => [403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied. ' } }];
    expect((await A.executeAction('microsoft', 'send_email', 't', { to: 'a@b.com', subject: 's', body: 'b' })).error)
      .toBe('Microsoft 365 refused to send the email: Access is denied.');
  });
});

describe('reply in an email’s own thread', () => {
  it('the reply goes above the quoted thread, as escaped HTML with its line breaks', async () => {
    const r = await A.executeAction('microsoft', 'reply_email', 't', { messageId: 'AAMk+x/y==', body: 'Thursday works.\n<b>Thanks</b> & bye' });
    expect(r).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://graph.microsoft.com/v1.0/me/messages/AAMk+x/y==/reply' });
    expect(calls[0].body).toEqual({ comment: 'Thursday works.<br>&lt;b&gt;Thanks&lt;/b&gt; &amp; bye' });
  });

  it('reply all when asked; an id Outlook never gave is refused without a request', async () => {
    await A.executeAction('microsoft', 'reply_email', 't', { messageId: 'm1', body: 'ok', replyAll: 'true' });
    expect(calls[0].url).toMatch(/\/m1\/replyAll$/);
    calls.length = 0;
    expect((await A.executeAction('microsoft', 'reply_email', 't', { messageId: '../sendMail', body: 'x' })).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('the card’s recipient comes from Outlook: who the reply really reaches', async () => {
    answer = () => [200, { subject: 'SOW v2', from: { emailAddress: { name: 'Dana Lee', address: 'dana@acme.com' } }, replyTo: [],
      toRecipients: [{ emailAddress: { address: 'me@acme.com' } }], ccRecipients: [{ emailAddress: { name: 'Sam', address: 'sam@acme.com' } }] }];
    expect(await MS.describeReply('t', 'm1')).toEqual({ to: 'Dana Lee <dana@acme.com>', subject: 'Re: SOW v2' });
    expect(await MS.describeReply('t', 'm1', { replyAll: true })).toEqual({ to: 'Dana Lee <dana@acme.com>, me@acme.com, Sam <sam@acme.com>', subject: 'Re: SOW v2' });
    answer = () => [200, { subject: 'Re: hi', from: { emailAddress: { address: 'list@x.io' } }, replyTo: [{ emailAddress: { address: 'owner@x.io' } }] }];
    expect(await MS.describeReply('t', 'm1')).toEqual({ to: 'owner@x.io', subject: 'Re: hi' });
    answer = () => [404, {}];
    expect(await MS.describeReply('t', 'm1')).toBe(null);
    expect(await MS.describeReply('t', '..')).toBe(null);
  });

  it('the trail says a reply is being drafted, then whom it goes to', () => {
    const SL = require('../agent/stepLabels');
    expect(SL.pendingStep('reply')).toEqual({ state: 'queued', label: 'Drafting the reply' });
    expect(SL.writeStep('reply', { to: 'Dana Lee <dana@acme.com>' })).toEqual({ state: 'wait', label: 'Reply to Dana Lee <dana@acme.com>', result: 'waiting for you' });
    expect(SL.writeFailed('reply')).toEqual({ state: 'fail', label: 'Drafting the reply', result: 'couldn’t draft' });
    expect(AI).toContain("else if (_actT === 'reply_email') _wsSend('email', _SL.pendingStep('reply'));");
  });

  it('the route puts Outlook’s answer on the card, and warns when it has none', () => {
    expect(AI).toContain("if (action && action.type === 'reply_email') {");
    expect(AI).toContain('if (_who) { action.to = _who.to; action.subject = _who.subject; }');
    expect(AI).toContain('Couldn’t confirm who this reply goes to');
    expect(AI).toContain("else if (action.type === 'reply_email') _wsSend('email', _SL.writeStep('reply', action, _wctx));");
  });
});

describe('the Outlook calendar', () => {
  it('an event at the time the user said, in their zone, sent as its UTC instant; attendees; a Teams link', async () => {
    answer = () => [201, { id: 'e1', webLink: 'https://outlook.office.com/e1', onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/x' } }];
    const r = await A.executeAction('microsoft', 'create_calendar_event', 't', {
      title: 'Budget review', start: '2026-11-09T14:00:00', end: '2026-11-09T14:30:00', timeZone: 'America/New_York',
      attendees: 'dana@acme.com, Sam <sam@acme.com>', location: 'Room 4', online: true, description: 'Q3',
    });
    expect(r).toEqual({ ok: true, eventId: 'e1', htmlLink: 'https://outlook.office.com/e1', joinUrl: 'https://teams.microsoft.com/l/x' });
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://graph.microsoft.com/v1.0/me/events' });
    expect(calls[0].body).toEqual({
      subject: 'Budget review',
      body: { contentType: 'Text', content: 'Q3' },
      start: { dateTime: '2026-11-09T19:00:00', timeZone: 'UTC' },
      end: { dateTime: '2026-11-09T19:30:00', timeZone: 'UTC' },
      location: { displayName: 'Room 4' },
      attendees: [{ emailAddress: { address: 'dana@acme.com' }, type: 'required' }, { emailAddress: { address: 'sam@acme.com', name: 'Sam' }, type: 'required' }],
      isOnlineMeeting: true,
      onlineMeetingProvider: 'teamsForBusiness',
    });
  });

  it('needs its title and times; a time that is not one is refused before Graph', async () => {
    expect((await A.executeAction('microsoft', 'create_calendar_event', 't', { title: 'x', start: '2pm' , end: '3pm' })).error).toMatch(/start must be a date and time/);
    expect((await A.executeAction('microsoft', 'create_calendar_event', 't', { title: 'x' })).error).toMatch(/required/);
    expect(calls).toHaveLength(0);
  });

  it('an update changes only what was given; a delete is a DELETE; a gone event says so', async () => {
    answer = () => [200, { id: 'e1' }];
    expect(await A.executeAction('microsoft', 'update_calendar_event', 't', { eventId: 'e1', start: '2026-11-09T15:00:00', end: '2026-11-09T16:00:00', timeZone: 'America/New_York' }))
      .toEqual({ ok: true, eventId: 'e1' });
    expect(calls[0]).toMatchObject({ method: 'PATCH', url: 'https://graph.microsoft.com/v1.0/me/events/e1' });
    expect(Object.keys(calls[0].body)).toEqual(['start', 'end']);
    expect((await A.executeAction('microsoft', 'update_calendar_event', 't', { eventId: 'e1' })).error).toBe('Nothing to change');
    answer = () => [204, undefined];
    expect(await A.executeAction('microsoft', 'delete_calendar_event', 't', { eventId: 'e1', title: 'x' })).toEqual({ ok: true });
    expect(calls[calls.length - 1].method).toBe('DELETE');
    answer = () => [404, { error: { code: 'ErrorItemNotFound' } }];
    expect((await A.executeAction('microsoft', 'delete_calendar_event', 't', { eventId: 'e1' })).error).toMatch(/couldn’t find that event/);
  });
});

describe('save a file made in the conversation to OneDrive', () => {
  const spec = { type: 'txt', filename: '../Q3: plan?.txt', content: 'numbers' };
  it('into a folder named for the company’s app, never QuickMind, in a company’s app', async () => {
    answer = () => [201, { id: 'i1', name: 'Q3 plan .txt', webUrl: 'https://modhs-my.sharepoint.com/i1' }];
    const r = await A.executeAction('microsoft', 'save_to_onedrive', 't', { spec }, { company: { id: 'c1', name: 'MODHS AI Agent' } });
    expect(r).toEqual({ ok: true, id: 'i1', name: 'Q3 plan .txt', link: 'https://modhs-my.sharepoint.com/i1' });
    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url).toMatch(/^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/drive\/root:\/MODHS AI Agent\/[^/]+:\/content\?@microsoft\.graph\.conflictBehavior=rename$/);
    expect(calls[0].url).not.toMatch(/\.\.|QuickMind/);
    expect(calls[0].body.toString()).toBe('numbers');
  });

  it('into a QuickMind folder in QuickMind’s own app; no file in the conversation, nothing saved', async () => {
    answer = () => [201, { id: 'i2' }];
    await A.executeAction('microsoft', 'save_to_onedrive', 't', { spec });
    expect(calls[0].url).toContain('/me/drive/root:/QuickMind/');
    expect((await A.executeAction('microsoft', 'save_to_onedrive', 't', {})).error).toMatch(/no file in this conversation/);
  });

  it('the route attaches the file and keeps the company out of the payload', () => {
    expect(AI).toContain("if (action && action.type === 'save_to_onedrive') {");
    // and the user, so the file saved is the one they made (generatedFiles.js)
    expect(INT).toContain("executeAction(provider, action, token, req.body || {}, { company: req.company || null, userId })");
  });
});

describe('which account runs a proposed action', () => {
  it('a type only Microsoft 365 has is Microsoft’s; Save to Drive is Google’s', () => {
    expect(routeAction({ type: 'reply_email', provider: 'google' }, ['google']).provider).toBe('microsoft');
    expect(routeAction({ type: 'save_to_onedrive' }, ['microsoft']).provider).toBe('microsoft');
    expect(routeAction({ type: 'save_to_drive', provider: 'microsoft' }, ['microsoft']).provider).toBe('google');
  });
  it('an account the user has not connected gives way to the one they have', () => {
    expect(routeAction({ type: 'send_email', provider: 'google' }, ['microsoft']).provider).toBe('microsoft');
    expect(routeAction({ type: 'create_calendar_event', provider: 'microsoft' }, ['google']).provider).toBe('google');
    expect(routeAction({ type: 'send_email' }, ['microsoft']).provider).toBe('microsoft');
    expect(routeAction({ type: 'send_email' }, ['google', 'microsoft']).provider).toBe('google');
  });
  it('both connected: the model’s choice stands; neither: it stays what it said', () => {
    expect(routeAction({ type: 'send_email', provider: 'microsoft' }, ['google', 'microsoft']).provider).toBe('microsoft');
    expect(routeAction({ type: 'send_email', provider: 'google' }, ['google', 'microsoft']).provider).toBe('google');
    expect(routeAction({ type: 'send_email', provider: 'google' }, []).provider).toBe('google');
    expect(routeAction({ type: 'mcp_tool_call', mcpServerId: 'x' }, ['microsoft'])).toEqual({ type: 'mcp_tool_call', mcpServerId: 'x' });
  });
  it('a type only Microsoft 365 has gets no card for someone who has not connected it', () => {
    const { needsMicrosoft } = require('../integrations/actionProvider');
    expect(needsMicrosoft({ type: 'reply_email' }, ['google'])).toBe(true);
    expect(needsMicrosoft({ type: 'save_to_onedrive' }, [])).toBe(true);
    expect(needsMicrosoft({ type: 'reply_email' }, ['microsoft'])).toBe(false);
    // Google's own types keep their old way (a card that says "not connected").
    expect(needsMicrosoft({ type: 'save_to_drive' }, [])).toBe(false);
    expect(needsMicrosoft({ type: 'send_email' }, [])).toBe(false);
    // Only when the route READ the connected list: a failed read drops nothing.
    expect(AI).toContain('if (integResult.known && _AP.needsMicrosoft(action, connectedProviders)) {');
  });

  it('the route routes every action before its card, and the email retry uses the mail the user has', () => {
    expect(AI).toContain('action = _AP.routeAction(action, connectedProviders);');
    expect(AI).toContain("const _mailProvider = (Array.isArray(connectedProviders) && connectedProviders.includes('microsoft')) ? 'microsoft' : 'google';");
    expect(AI).toContain('_mailAction.provider = _mailProvider;');
    expect(AI).not.toContain("_mailAction.provider = 'google';");
  });
});

describe('what the model is told it can do', () => {
  it('Microsoft 365’s actions, each naming the provider that runs it', () => {
    const ctx = DF.formatIntegrationContext([], ['microsoft'], [], 'America/New_York');
    for (const t of ['send_email', 'reply_email', 'create_calendar_event', 'update_calendar_event', 'delete_calendar_event', 'save_to_onedrive']) {
      expect(ctx).toContain(`ACTION_JSON:{"type":"${t}","provider":"microsoft"`);
    }
    expect(ctx).toContain('"online":"..."');
    expect(ctx).not.toContain('"provider":"google"');
    expect(Object.keys(A.ACTION_CAPABILITIES.microsoft.reduce((o, c) => ({ ...o, [c.type]: 1 }), {}))).toEqual(
      ['send_email', 'reply_email', 'create_calendar_event', 'update_calendar_event', 'delete_calendar_event', 'save_to_onedrive']);
  });
  it('every action it is told about is one it can run', async () => {
    for (const c of A.ACTION_CAPABILITIES.microsoft) {
      const r = await A.executeAction('microsoft', c.type, 't', {});
      expect(r.error).not.toMatch(/Unknown action/);
    }
  });
  // Only a company's app offers Microsoft 365 (ADR 0037, 0043), and its model
  // reads these as they are: companyPrompt rewrites the system prompt alone,
  // and a pasted draft is never rewritten.
  it('names no product: the context, the tools, a file it cannot read, a refusal', async () => {
    expect(DF.formatIntegrationContext([], ['microsoft'], [], 'America/New_York')).not.toMatch(/quick\s?mind/i);
    expect(JSON.stringify(MS.TOOL_SCHEMAS) + JSON.stringify(MS.LINES)).not.toMatch(/quick\s?mind/i);
    const OT = require('../integrations/officeText');
    for (const f of [{ name: 'a.pdf', buffer: Buffer.from('%PDF-1.7') }, { name: 'a.key', buffer: Buffer.from('x') }, { name: 'a.docx', buffer: Buffer.alloc(OT.MAX_FILE_BYTES + 1) }]) {
      expect((await OT.extractText(f)).note).not.toMatch(/quick\s?mind/i);
    }
    answer = () => [403, { error: { code: 'ErrorAccessDenied', message: 'Admin consent required.' } }];
    expect((await A.executeAction('microsoft', 'create_calendar_event', 't', { title: 'x', start: '2026-11-09T14:00:00', end: '2026-11-09T15:00:00', timeZone: 'UTC' })).error).not.toMatch(/quick\s?mind/i);
    expect(require('../integrations/microsoftGraph').graphError({ status: 403, data: { error: { message: 'consent' } } }, 'Outlook search').message).not.toMatch(/quick\s?mind/i);
  });
});
