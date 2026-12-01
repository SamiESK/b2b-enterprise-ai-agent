import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const G = require('../integrations/microsoftGraph');
const CFG = require('../integrations/config');

// The Microsoft 365 connector's plumbing (ADR 0043): the user's clock, who
// connected, recipients, and what a failed Graph request is called.

describe('the user’s clock, never the server’s', () => {
  it('a wall-clock time the user said is created at that time in their zone, as its UTC instant', () => {
    expect(G.wallToUtc('2026-11-09T14:00:00', 'America/New_York').toISOString()).toBe('2026-11-09T19:00:00.000Z');   // EST
    expect(G.wallToUtc('2026-07-09T14:00:00', 'America/New_York').toISOString()).toBe('2026-07-09T18:00:00.000Z');   // EDT
    expect(G.wallToUtc('2026-11-09T09:30', 'Asia/Kolkata').toISOString()).toBe('2026-11-09T04:00:00.000Z');
    expect(G.wallToUtc('2026-11-09T14:00:00', 'Europe/London').toISOString()).toBe('2026-11-09T14:00:00.000Z');
  });

  it('across a DST change the right side of it is used', () => {
    // New York: 2026-03-08 02:00 EST → 03:00 EDT; 2026-11-01 02:00 EDT → 01:00 EST.
    expect(G.wallToUtc('2026-03-08T09:00:00', 'America/New_York').toISOString()).toBe('2026-03-08T13:00:00.000Z');
    expect(G.wallToUtc('2026-03-07T09:00:00', 'America/New_York').toISOString()).toBe('2026-03-07T14:00:00.000Z');
    expect(G.wallToUtc('2026-11-01T09:00:00', 'America/New_York').toISOString()).toBe('2026-11-01T14:00:00.000Z');
  });

  it('a time that carries its own offset is taken as written; no zone means UTC', () => {
    expect(G.wallToUtc('2026-11-09T14:00:00-08:00', 'America/New_York').toISOString()).toBe('2026-11-09T22:00:00.000Z');
    expect(G.wallToUtc('2026-11-09T14:00:00Z', 'Asia/Tokyo').toISOString()).toBe('2026-11-09T14:00:00.000Z');
    expect(G.wallToUtc('2026-11-09T14:00:00', '').toISOString()).toBe('2026-11-09T14:00:00.000Z');
    expect(G.wallToUtc('2026-11-09T14:00:00', 'Not/AZone').toISOString()).toBe('2026-11-09T14:00:00.000Z');
    expect(G.wallToUtc('tomorrow', 'America/New_York')).toBe(null);
  });

  it('Graph’s UTC answers read back in the user’s zone, with the offset', () => {
    const d = G.dateFromGraph({ dateTime: '2026-11-09T19:00:00.0000000', timeZone: 'UTC' });
    expect(d.toISOString()).toBe('2026-11-09T19:00:00.000Z');
    expect(G.zonedIso(d, 'America/New_York')).toBe('2026-11-09T14:00:00-05:00');
    expect(G.zonedIso(d, 'Asia/Kolkata')).toBe('2026-11-10T00:30:00+05:30');
    expect(G.whenLabel(d, 'America/New_York')).toBe('Mon Nov 9 2:00 PM');
    expect(G.whenLabel(d, 'Asia/Kolkata', { dateOnly: true })).toBe('Tue Nov 10');
    expect(G.dateFromGraph({ dateTime: '2026-11-09T09:00:00', timeZone: 'America/New_York' }).toISOString()).toBe('2026-11-09T14:00:00.000Z');
    expect(G.dateFromGraph('2026-11-09T19:00:00Z').toISOString()).toBe('2026-11-09T19:00:00.000Z');
  });

  it('what a write sends is the instant in UTC', () => {
    expect(G.graphUtc(new Date('2026-11-09T19:00:00Z'))).toEqual({ dateTime: '2026-11-09T19:00:00', timeZone: 'UTC' });
  });
});

describe('who connected', () => {
  const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
  it('the address, name and organization come from the id_token', () => {
    expect(G.accountFromIdToken(jwt({ preferred_username: 'dana@modhs.org', name: 'Dana Lee', tid: 'tenant-1' })))
      .toEqual({ email: 'dana@modhs.org', name: 'Dana Lee', tenantId: 'tenant-1' });
    expect(G.accountFromIdToken(jwt({ email: 'sam@x.io' }))).toEqual({ email: 'sam@x.io', name: '', tenantId: '' });
  });
  it('nothing, or a broken token, is no account', () => {
    expect(G.accountFromIdToken(undefined)).toBe(null);
    expect(G.accountFromIdToken('not-a-jwt')).toBe(null);
    expect(G.accountFromIdToken('a.%%%.c')).toBe(null);
  });
});

describe('recipients', () => {
  it('names and addresses, separated by commas or semicolons', () => {
    expect(G.parseRecipients('Dana Lee <dana@acme.com>, sam@acme.com; "Jo Lee" <jo@x.io>')).toEqual([
      { emailAddress: { address: 'dana@acme.com', name: 'Dana Lee' } },
      { emailAddress: { address: 'sam@acme.com' } },
      { emailAddress: { address: 'jo@x.io', name: 'Jo Lee' } },
    ]);
    expect(G.parseRecipients(['a@b.com', ' ', 'c@d.com'])).toEqual([{ emailAddress: { address: 'a@b.com' } }, { emailAddress: { address: 'c@d.com' } }]);
    expect(G.parseRecipients('')).toEqual([]);
    expect(G.parseRecipients(null)).toEqual([]);
  });
  it('a newline cannot reach a header', () => {
    expect(G.parseRecipients('Eve\r\nBcc: x <eve@x.io>')).toEqual([{ emailAddress: { address: 'eve@x.io', name: 'Eve Bcc: x' } }]);
  });
});

describe('a failed Graph request, in words', () => {
  const r = (status, error) => ({ status, data: error ? { error } : {} });
  it('says what kind of failure it was', () => {
    expect(G.graphError(r(401), 'Outlook search')).toMatchObject({ status: 401, code: 'microsoft_reconnect' });
    expect(G.graphError(r(401), 'Outlook search').message).toMatch(/reconnect it in Settings → Connect/);
    expect(G.graphError(r(403, { code: 'Authorization_RequestDenied', message: 'Need admin approval' }), 'File search').message)
      .toMatch(/an admin of the organization may need to approve it for everyone/);
    expect(G.graphError(r(404), 'Reading the email').code).toBe('microsoft_not_found');
    expect(G.graphError(r(429), 'Outlook search').code).toBe('microsoft_busy');
    expect(G.graphError({ status: 0, data: {}, error: 'timed out' }, 'Outlook search').message).toMatch(/timed out/);
    expect(G.graphError(r(500, { code: 'InternalServerError' }), 'x').message).toBe('x failed (HTTP 500 InternalServerError)');
  });

  it('graphFetch never throws: a network failure is status 0', async () => {
    const res = await G.graphFetch('t', '/me', { fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    expect(res).toMatchObject({ status: 0, error: 'ECONNRESET' });
  });

  it('graphFetch sends the token and JSON, and reads JSON back', async () => {
    let seen;
    const res = await G.graphFetch('tok', '/me/sendMail', {
      method: 'POST', body: { a: 1 },
      fetchImpl: async (url, opts) => { seen = { url, opts }; return new Response('', { status: 202 }); },
    });
    expect(seen.url).toBe('https://graph.microsoft.com/v1.0/me/sendMail');
    expect(seen.opts.headers).toMatchObject({ Authorization: 'Bearer tok', 'Content-Type': 'application/json' });
    expect(seen.opts.body).toBe('{"a":1}');
    expect(res.status).toBe(202);
  });
});

describe('the provider', () => {
  const ms = CFG.PROVIDERS.microsoft;
  // ADR 0043 addendum 2026-11-08: no shared app. The endpoints, client and
  // secret are each company's own (companyMicrosoftApp.providerFor), so this
  // entry names none, and nothing can run on it as it is.
  it('names no app of its own: each company’s, on its own tenant, with PKCE and the account picker', () => {
    expect(ms.companyApp).toBe(true);
    expect(ms.authUrl).toBe(null);
    expect(ms.tokenUrl).toBe(null);
    expect(ms.clientId()).toBe(null);
    expect(ms.clientSecret()).toBe(null);
    expect(CFG.MICROSOFT_TENANT).toBeUndefined();
    const own = require('../companyMicrosoftApp').providerFor({ clientId: 'c', tenantId: '72f988bf-86f1-41af-91ab-2d7cd011db47', secret: 's' });
    expect(own.authUrl).toBe('https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/oauth2/v2.0/authorize');
    expect(own.tokenUrl).toBe('https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/oauth2/v2.0/token');
    expect([own.clientId(), own.clientSecret()]).toEqual(['c', 's']);
    expect(own.pkce).toBe(true);
    expect(own.extras).toEqual({ prompt: 'select_account' });
    expect(own.refreshScope).toBe(true);
    expect(own.scopes).toEqual(ms.scopes);
  });

  it('asks for exactly the delegated permissions the connector uses, and a refresh token', () => {
    expect(ms.scopes).toEqual([
      'openid', 'profile', 'email', 'offline_access',
      ...['User.Read', 'Mail.Read', 'Mail.Send', 'Calendars.ReadWrite', 'Files.ReadWrite', 'Files.Read.All', 'People.Read']
        .map((p) => `https://graph.microsoft.com/${p}`),
    ]);
    // Nothing that reads or acts across the organization: the one ".All" is
    // reading the files this person can already open.
    expect(ms.scopes.filter((s) => /\.All$/.test(s))).toEqual(['https://graph.microsoft.com/Files.Read.All']);
    expect(ms.scopes.join(' ')).not.toMatch(/Mail\.ReadWrite|Directory\.|Sites\.ReadWrite|\.Shared/);
  });

  it('a grant missing a permission is told apart, in either way Microsoft writes scopes', () => {
    const full = CFG.MICROSOFT_GRAPH_SCOPES.join(' ') + ' openid profile email';
    expect(CFG.microsoftMissingPermissions(full)).toEqual([]);
    expect(CFG.microsoftMissingPermissions('User.Read Mail.Read Mail.Send Calendars.ReadWrite Files.ReadWrite Files.Read.All People.Read')).toEqual([]);
    expect(CFG.microsoftMissingPermissions('User.Read Mail.Read')).toEqual(['Mail.Send', 'Calendars.ReadWrite', 'Files.ReadWrite', 'Files.Read.All', 'People.Read']);
  });

  it('no admin approval comes back to the API: the company’s IT grants it in its own Entra', () => {
    expect(CFG.MICROSOFT_ADMIN_CONSENT_REDIRECT).toBeUndefined();
  });
});
