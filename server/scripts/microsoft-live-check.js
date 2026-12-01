#!/usr/bin/env node
'use strict';

/**
 * server/scripts/microsoft-live-check.js — Microsoft 365 against a real
 * account, end to end, through the server's own code (ADR 0043).
 *
 * The session that built the connector could not reach Microsoft, so this is
 * the measurement. Each company's app runs on the company's OWN Microsoft app
 * (server/companyMicrosoftApp.js, ADR 0043 addendum 2026-11-08), so this runs
 * on one: a customer's, with their IT, or one registered in a Microsoft 365
 * trial by the same steps (companyMicrosoftApp.itGuide). Run it on a machine
 * with open egress, with the app's three values in the environment, never on
 * the command line (the secret is read without echoing it):
 *
 *   export MICROSOFT_CLIENT_ID=<Application (client) ID>
 *   export MICROSOFT_TENANT_ID=<Directory (tenant) ID>
 *   read -rs -p 'Client secret value: ' MICROSOFT_CLIENT_SECRET; echo; export MICROSOFT_CLIENT_SECRET
 *   node server/scripts/microsoft-live-check.js --check-app      the three values, as the admin's Save checks them
 *   node server/scripts/microsoft-live-check.js                  sign in, then every read and a refresh
 *   node server/scripts/microsoft-live-check.js --writes         …and every write, on yourself, undone where it can be
 *   node server/scripts/microsoft-live-check.js --sign-in --show "Continue with Microsoft": which addresses Microsoft
 *                                                               vouches for (one must be the invitation's)
 *
 * Options:
 *   --tz <IANA zone>         the clock to read and write in (default: this machine's)
 *   --mail-query <words>     what to search Outlook for (default: the newest in the inbox)
 *   --file-query <words>     what to search OneDrive and SharePoint for (default: "report")
 *   --person <name>          whom to look up (default: the first word of your own name)
 *   --company <name>         the OneDrive folder a company's app saves into (default: Live check)
 *   --login-hint <address>   the account Microsoft's page offers first (--sign-in)
 *   --show                   print subjects, names and file names (off: the output is often shared)
 *   --dry-run                print the sign-in address and stop (no network)
 *
 * It signs in through the loopback the app uses (http://localhost:43110), so
 * the app must be closed while it runs. It never prints a token or the
 * secret, and nothing it writes names the vendor.
 * Exit code 0 when every step passed, 1 when any failed, 2 for a setup problem.
 */

const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');

const C = require('../integrations/config');
const G = require('../integrations/microsoftGraph');
const T = require('../integrations/microsoftTools');
const DF = require('../integrations/dataFetchers');
const A = require('../integrations/actions');
const MA = require('../companyMicrosoftApp');

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

if (flag('--help') || flag('-h')) {
  const src = require('fs').readFileSync(__filename, 'utf8');
  console.log(src.slice(src.indexOf('/**') + 3, src.indexOf('*/')).split('\n').map((l) => l.replace(/^ \* ?/, '')).join('\n').trim());
  process.exit(0);
}

// The company's own app, as the server runs it (companyMicrosoftApp.providerFor).
const APP = {
  clientId: String(process.env.MICROSOFT_CLIENT_ID || '').trim().toLowerCase(),
  tenantId: String(process.env.MICROSOFT_TENANT_ID || '').trim().toLowerCase(),
  secret: String(process.env.MICROSOFT_CLIENT_SECRET || '').trim(),
};
const cfg = MA.providerFor(APP);
const PORT = C.APP_LOOPBACK_PORT;
const REDIRECT = MA.REDIRECT_URI;
const TZ = opt('--tz', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
const SHOW = flag('--show');
const MARK = `live-check ${crypto.randomBytes(3).toString('hex')}`;

const clip = (s, n = 60) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const shown = (s) => (SHOW ? `“${clip(s)}”` : `(${String(s || '').length} chars)`);

let failures = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const said = await fn();
    console.log(`  ✓ ${name} — ${Date.now() - t0} ms${said ? ` · ${said}` : ''}`);
    return true;
  } catch (e) {
    failures++;
    console.log(`  ✗ ${name} — ${Date.now() - t0} ms · ${clip(e && e.message, 300)}`);
    return false;
  }
}

/**
 * The one redirect, once: its query, or why it never came. On 127.0.0.1 and
 * ::1 both, as the app listens (ipc/auth.js): a browser may try either
 * address for localhost.
 */
function waitForRedirect(state) {
  return new Promise((resolve, reject) => {
    const servers = [];
    const closeAll = () => { for (const s of servers) { try { s.close(); } catch { /* closed */ } } };
    const handler = (req, res) => {
      const u = new URL(req.url, `http://localhost:${PORT}`);
      if (u.pathname !== '/oauth-callback') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Done. Go back to the terminal; you can close this tab.');
      closeAll();
      const q = Object.fromEntries(u.searchParams);
      if (q.state !== state) reject(new Error('the state that came back is not the one sent'));
      else resolve(q);
    };
    const v4 = http.createServer(handler);
    servers.push(v4);
    v4.on('error', (e) => { closeAll(); reject(e && e.code === 'EADDRINUSE'
      ? new Error(`port ${PORT} is taken: quit the app (it listens there while connecting) and run this again`)
      : e); });
    v4.listen(PORT, '127.0.0.1', () => {
      const v6 = http.createServer(handler);
      v6.on('error', () => { /* no IPv6 loopback: 127.0.0.1 answers */ });
      v6.listen(PORT, '::1');
      servers.push(v6);
    });
    setTimeout(() => { closeAll(); reject(new Error('no answer from the browser within 5 minutes')); }, 5 * 60 * 1000).unref();
  });
}

function openBrowser(url) {
  if (process.platform === 'darwin') execFile('open', [url], () => {});
  else if (process.platform === 'win32') execFile('rundll32', ['url.dll,FileProtocolHandler', url], () => {});
  else execFile('xdg-open', [url], () => {});
}

/** Microsoft's token endpoint, as the server calls it (routes/integrations.js, dataFetchers.js). */
async function tokenRequest(fields) {
  const body = new URLSearchParams({ ...fields, client_id: cfg.clientId(), client_secret: cfg.clientSecret() });
  const res = await fetch(cfg.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(15000) });
  const json = await res.json().catch(() => ({}));
  if (!json.access_token) throw new Error(`the token endpoint answered ${res.status}: ${json.error || ''} ${clip(json.error_description, 400)}`);
  return json;
}

function signInUrl(state, verifier) {
  const q = new URLSearchParams({
    response_type: 'code', client_id: cfg.clientId() || 'MICROSOFT_CLIENT_ID', redirect_uri: REDIRECT, scope: cfg.scopes.join(' '), state,
    ...cfg.extras,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  return `${cfg.authUrl}?${q}`;
}

async function signIn() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  const url = signInUrl(state, verifier);
  console.log(`\nSign in with a work or school account in the browser (or open this):\n${url}\n`);
  const back = waitForRedirect(state);
  openBrowser(url);
  const q = await back;
  if (q.error) {
    const why = /AADSTS50011/.test(q.error_description || '')
      ? ` (${REDIRECT} is not a Web redirect URI of the app: step 1 of the IT steps)`
      : /AADSTS65001|AADSTS90094|AADSTS900941/.test(q.error_description || '')
        ? ' (the permissions were not granted for the organization: step 3 of the IT steps, Grant admin consent)'
        : '';
    throw new Error(`Microsoft refused the sign-in: ${q.error}: ${clip(q.error_description, 300)}${why}`);
  }
  return tokenRequest({ grant_type: 'authorization_code', code: q.code, redirect_uri: REDIRECT, code_verifier: verifier });
}

/** The three values, as an admin's Save checks them (companyMicrosoftApp.checkWithMicrosoft). */
async function checkApp() {
  await step('the app, its directory and its secret, checked with Microsoft (client credentials)', async () => {
    const r = await MA.checkWithMicrosoft(APP);
    if (!r.ok) {
      const m = MA.MESSAGES[r.code];
      throw new Error(`${r.code}${r.aadsts ? ` (${r.aadsts})` : ''}: ${typeof m === 'function' ? m(r.aadsts) : m}`);
    }
    return 'Microsoft accepted it: an admin can save these values';
  });
}

/**
 * "Continue with Microsoft" in a company's app, through the server's own code
 * (microsoftSignIn.js): the page, the code for an id_token, its signature and
 * claims, and the addresses Microsoft vouches for. The server lets a person in
 * when one of those is an address that may sign in (an invitation, a member,
 * the company's domain); this shows them before anyone tries.
 */
async function signInCheck() {
  const S = require('../microsoftSignIn');
  const secrets = S.newSecrets();
  const state = crypto.randomBytes(16).toString('hex');
  const url = S.authorizeUrl({ app: APP, state, nonce: secrets.nonce, codeChallenge: secrets.codeChallenge, redirectUri: REDIRECT, loginHint: opt('--login-hint') });
  console.log(`\nSign in as the person who was invited (or open this):\n${url}\n`);
  const back = waitForRedirect(state);
  openBrowser(url);
  const q = await back;
  if (q.error) throw new Error(`Microsoft refused the sign-in: ${q.error}: ${clip(q.error_description, 300)}`);
  let who = null;
  await step('the code for an id_token, signed by Microsoft, for this app and this sign-in (microsoftSignIn.js)', async () => {
    const ex = await S.exchangeCode({ app: APP, code: q.code, codeVerifier: secrets.codeVerifier, redirectUri: REDIRECT });
    if (!ex.ok) throw new Error(ex.detail || ex.reason);
    who = await S.readIdToken(ex.idToken, { clientId: APP.clientId, tenantId: APP.tenantId, nonce: secrets.nonce });
    if (!who.ok) throw new Error(`${who.reason}${who.detail ? `: ${who.detail}` : ''}`);
    return `tenant ${who.tenantId}`;
  });
  if (who && who.ok) {
    await step('the addresses Microsoft vouches for (the invitation must be one of them)', async () => {
      if (!who.addresses.length) throw new Error('none: the sign-in name is not an address, and no email is marked as its domain owner’s (the runbook’s optional claim, xms_edov)');
      return SHOW ? who.addresses.join(', ') : `${who.addresses.length}, at ${who.addresses.map((a) => a.split('@')[1]).join(', ')} (--show prints them)`;
    });
  }
}

async function reads(token, account) {
  console.log('\nReads (what the assistant can look up):');
  const ctx = { token, timeZone: TZ };
  await step('the week ahead and the unread count, as every request gets them (fetchMicrosoftContext)', async () => {
    const lines = await DF.fetchMicrosoftContext(token, null, '', { timeZone: TZ });
    const bad = lines.filter((l) => /could NOT be read/.test(l));
    if (bad.length) throw new Error(bad.map((l) => clip(l, 100)).join(' | '));
    return `${lines.length} lines, ${lines.filter((l) => /\[event_id:/.test(l)).length} events`;
  });

  let mailId = null;
  await step(`searchOutlookMail (${opt('--mail-query') ? 'a search' : 'the newest in the inbox'})`, async () => {
    const r = await T.runTool('searchOutlookMail', opt('--mail-query') ? { query: opt('--mail-query') } : {}, ctx);
    const rows = r.data.emails || [];
    mailId = rows[0] ? rows[0].id : null;
    return `${rows.length} emails${rows[0] ? `, the first ${shown(rows[0].subject)}` : ''}`;
  });
  await step('searchOutlookMail, unread only', async () => `${(await T.runTool('searchOutlookMail', { unreadOnly: true }, ctx)).data.emails.length} unread`);
  if (mailId) {
    await step('readOutlookEmail, with its thread', async () => {
      const d = (await T.runTool('readOutlookEmail', { id: mailId }, ctx)).data;
      return `${shown(d.subject)}, ${d.body.split(/\s+/).filter(Boolean).length} words, ${d.thread.length} earlier messages`;
    });
    await step('describeReply: who a reply would reach (the reply card’s To)', async () => {
      const w = await T.describeReply(token, mailId);
      if (!w) throw new Error('Outlook could not say');
      return `${String(w.to).split(',').length} recipient(s), ${shown(w.subject)}`;
    });
  }

  const now = new Date();
  await step('listOutlookEvents, the next 14 days', async () => {
    const r = await T.runTool('listOutlookEvents', { timeMin: G.zonedIso(now, TZ), timeMax: G.zonedIso(new Date(now.getTime() + 14 * 86400000), TZ) }, ctx);
    const rows = r.data.events || [];
    return `${rows.length} events${rows[0] ? `, the first at ${rows[0].start}` : ''}`;
  });

  const person = opt('--person', String((account && account.name) || '').split(/\s+/)[0] || 'a');
  await step(`findPeople ${SHOW ? `“${person}”` : ''}`.trim(), async () => {
    const rows = (await T.runTool('findPeople', { query: person }, ctx)).data.people || [];
    return `${rows.length} found`;
  });

  let fileId = null;
  await step(`searchMicrosoftFiles ${SHOW ? `“${opt('--file-query', 'report')}”` : ''}`.trim(), async () => {
    const rows = (await T.runTool('searchMicrosoftFiles', { query: opt('--file-query', 'report') }, ctx)).data.files || [];
    const readable = rows.find((f) => /\.(docx|pptx|xlsx|txt|csv|md)$/i.test(String(f.name || '')));
    fileId = (readable || rows[0] || {}).id || null;
    return `${rows.length} files${readable ? `, reading ${shown(readable.name)}` : ''}`;
  });
  if (fileId) {
    await step('readMicrosoftFile', async () => {
      const d = (await T.runTool('readMicrosoftFile', { id: fileId }, ctx)).data;
      return d.text ? `${d.kind}, ${d.text.split(/\s+/).filter(Boolean).length} words${d.truncated ? ' (cut)' : ''}` : `${d.kind}: ${d.note}`;
    });
  }
}

async function writes(token, account) {
  console.log(`\nWrites (each runs as its confirm card would; everything is marked "${MARK}"):`);
  const start = new Date(Date.now() + 2 * 3600000);
  start.setMinutes(0, 0, 0);
  let eventId = null;
  await step('create_calendar_event in two hours, with a Teams link', async () => {
    const r = await A.executeAction('microsoft', 'create_calendar_event', token, {
      title: `Live check ${MARK} (delete me)`, start: G.zonedIso(start, TZ), end: G.zonedIso(new Date(start.getTime() + 30 * 60000), TZ),
      timeZone: TZ, online: true, description: 'Made by the Microsoft 365 live check. It deletes itself.',
    });
    if (!r.ok) throw new Error(r.error);
    eventId = r.eventId;
    return r.joinUrl ? 'with a Teams link' : 'no Teams link (the account may have no Teams)';
  });
  if (eventId) {
    await step('the event reads back at the time it was made for', async () => {
      const rows = (await T.runTool('listOutlookEvents', { timeMin: G.zonedIso(new Date(start.getTime() - 60000), TZ), timeMax: G.zonedIso(new Date(start.getTime() + 3600000), TZ) }, { token, timeZone: TZ })).data.events || [];
      const ev = rows.find((e) => e.id === eventId);
      if (!ev) throw new Error(`not in the calendar between ${G.whenLabel(start, TZ)} and an hour later`);
      // The two clocks (ADR 0043): asked for in the user's zone, sent as a UTC instant.
      if (new Date(ev.start).getTime() !== start.getTime()) throw new Error(`it starts at ${ev.start}, not ${G.zonedIso(start, TZ)}`);
      return `at ${ev.start}, as asked (${TZ})`;
    });
    await step('update_calendar_event: fifteen minutes longer', async () => {
      const r = await A.executeAction('microsoft', 'update_calendar_event', token, { eventId, end: G.zonedIso(new Date(start.getTime() + 45 * 60000), TZ), timeZone: TZ });
      if (!r.ok) throw new Error(r.error);
    });
    await step('delete_calendar_event', async () => {
      const r = await A.executeAction('microsoft', 'delete_calendar_event', token, { eventId });
      if (!r.ok) throw new Error(r.error);
    });
  }

  const me = account && account.email;
  if (!me) { console.log('  · no address for this account in its sign-in: mail steps skipped'); }
  else {
    const subject = `Live check ${MARK}`;
    const sentOk = await step('send_email to yourself, with a file attached', async () => {
      const r = await A.executeAction('microsoft', 'send_email', token, { to: me, subject, body: 'Sent by the Microsoft 365 live check.', spec: { type: 'txt', filename: 'live-check.txt', content: `Attached by ${MARK}.` } });
      if (!r.ok) throw new Error(r.error);
    });
    let sentId = null;
    if (sentOk) await step('it arrives (searched for, up to 60 s)', async () => {
      for (let i = 0; i < 12 && !sentId; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        const rows = (await T.runTool('searchOutlookMail', { query: MARK }, { token, timeZone: TZ })).data.emails || [];
        sentId = (rows[0] || {}).id || null;
      }
      if (!sentId) throw new Error('not found by search after 60 s (search indexing can lag; the send itself passed)');
    });
    if (sentId) {
      await step('reply_email in its thread', async () => {
        const r = await A.executeAction('microsoft', 'reply_email', token, { messageId: sentId, body: `Replied by ${MARK}.` });
        if (!r.ok) throw new Error(r.error);
      });
    }
  }

  await step(`save_to_onedrive into “${opt('--company', 'Live check')}/”`, async () => {
    const company = { name: opt('--company', 'Live check') };
    const r = await A.executeAction('microsoft', 'save_to_onedrive', token, { spec: { type: 'txt', filename: `${MARK}.txt`, content: 'Saved by the Microsoft 365 live check. Delete it whenever.' } }, { company });
    if (!r.ok) throw new Error(r.error);
    return SHOW ? r.link : 'saved (delete it from OneDrive when done)';
  });
}

async function main() {
  if (flag('--dry-run')) {
    console.log(signInUrl('dry-run-state', 'dry-run-verifier-dry-run-verifier-0123456789'));
    console.log(`\nredirect ${REDIRECT} · tenant ${APP.tenantId || 'NOT set'} · ${cfg.scopes.length} scopes · client id ${APP.clientId ? 'set' : 'NOT set'} · secret ${APP.secret ? 'set' : 'NOT set'}`);
    process.exit(0);
  }
  if (!MA.GUID_RE.test(APP.clientId) || !MA.GUID_RE.test(APP.tenantId) || !APP.secret) {
    console.error('Set MICROSOFT_CLIENT_ID, MICROSOFT_TENANT_ID and MICROSOFT_CLIENT_SECRET in the environment: the company app’s three values (docs/runbooks/microsoft-365-app-registration.md).');
    process.exit(2);
  }
  console.log(`Microsoft 365 live check · tenant ${APP.tenantId} · clock ${TZ}`);
  if (flag('--check-app')) { await checkApp(); return; }
  if (flag('--sign-in')) { await signInCheck(); return; }

  let tokens;
  if (!(await step('sign in (authorization code with PKCE, exchanged with the client secret)', async () => {
    tokens = await signIn();
    return `expires in ${tokens.expires_in} s, ${tokens.refresh_token ? 'with' : 'WITHOUT'} a refresh token`;
  }))) return;

  const account = G.accountFromIdToken(tokens.id_token);
  await step('who signed in (from the id_token, as the server stores it)', async () => {
    if (!account || !account.email) throw new Error('no account in the id_token: is "openid profile email" granted?');
    return `${SHOW ? account.email : `an address at ${account.email.split('@')[1] || '?'}`}, tenant ${account.tenantId || '?'}`;
  });
  await step('every permission the connector asks for was granted', async () => {
    const missing = C.microsoftMissingPermissions(tokens.scope);
    if (missing.length) throw new Error(`missing ${missing.join(', ')}: the app would show Reconnect (granted: ${tokens.scope})`);
    return C.MICROSOFT_GRAPH_PERMISSIONS.join(', ');
  });

  await reads(tokens.access_token, account);
  if (flag('--writes')) await writes(tokens.access_token, account);

  console.log('\nRenewal:');
  await step('refresh, as the server renews (the scopes sent again)', async () => {
    if (!tokens.refresh_token) throw new Error('no refresh token: is offline_access granted?');
    const fields = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
    if (cfg.refreshScope) fields.scope = cfg.scopes.join(' ');
    const next = await tokenRequest(fields);
    const r = await T.runTool('searchOutlookMail', {}, { token: next.access_token, timeZone: TZ });
    return `a new access token that reads mail (${r.data.emails.length} emails); the refresh token ${next.refresh_token && next.refresh_token !== tokens.refresh_token ? 'rotated' : 'stayed the same'}`;
  });
}

main()
  .then(() => {
    console.log(failures ? `\n${failures} step(s) failed.` : '\nEvery step passed.');
    process.exit(failures ? 1 : 0);
  })
  .catch((e) => { console.error(`\nStopped: ${e && e.message}`); process.exit(1); });
