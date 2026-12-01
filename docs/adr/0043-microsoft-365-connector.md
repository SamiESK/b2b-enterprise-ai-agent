# ADR 0043: Microsoft 365 in a company's app (Outlook, calendar, OneDrive)

Status: built 2026-11-08, on `claude/upbeat-fermat-q76b3z`. The server part
(the provider, the lookups, the actions, the admin approval and one table)
ships with a deploy; the screens need a new company build. **Not yet run
against Microsoft**: the cloud session that built it cannot reach Microsoft's
sign-in or Graph. The app registration comes first
(`docs/runbooks/microsoft-365-app-registration.md`), then
`node server/scripts/microsoft-live-check.js --writes` from a machine that can
is the measurement.

## Context

"I wanna add office 365 connector for the enterprise solution" (the owner,
2026-11-08). The companies that run QuickMind's white-label app (ADR 0037)
work in Outlook, Teams and SharePoint, not Gmail: Google, the one two-way
integration until now, is not where their mail and calendars are. A
`microsoft` provider existed only as a "coming soon" row and OAuth
scaffolding with no tools or actions behind it.

The scope agreed for this first version:

- Outlook mail: search, read with its thread, find a colleague's address;
  send (with a file QuickMind made attached) and reply in an email's thread.
- Outlook calendar: the next 7 days in every request, any window on request;
  create, change and delete events, with a Teams link when asked.
- OneDrive and SharePoint: search, read Word, PowerPoint, Excel and text
  files; save a file QuickMind made.
- An admin's "Approve for everyone" for organizations that let only admins
  approve apps.

Left out: Teams chats and channels, the text of PDFs, Outlook drafts, a "Send
via Outlook" button on the draft card (ADR 0039), shared mailboxes, other
people's calendars, the mobile app.

## Decisions

1. **Each person connects their own account, with delegated permissions
   only.** The authorization code flow with PKCE (S256), exchanged on the
   server with the client secret, through the app-bound redirect every
   integration uses (the desktop's loopback,
   `http://127.0.0.1:43110/oauth-callback`; the server allowlists it and
   checks that the state is the caller's). Tokens are stored encrypted in
   `user_integrations`, as Google's are. No application permissions: nothing
   here can read anyone's mail but the person's own, and an organization's
   admin cannot read a member's through QuickMind. Permissions
   (`integrations/config.js` `MICROSOFT_GRAPH_PERMISSIONS`): `User.Read`,
   `Mail.Read`, `Mail.Send`, `Calendars.ReadWrite`, `Files.ReadWrite`,
   `Files.Read.All`, `People.Read`, plus `openid profile email
   offline_access`. Microsoft's v2 endpoint wants the scopes again on a
   refresh (`refreshScope`), and its refresh token rotates. The account comes
   from the id_token (`accountFromIdToken`: address, name, tenant) and is shown
   on the Connect row. A tenant that granted fewer permissions than asked shows
   **Update needed** (`microsoftMissingPermissions`).

2. **One multitenant app registration, work and school accounts.** The
   authority is `organizations` unless `MICROSOFT_TENANT` says otherwise (one
   tenant's id, or `common`). Personal accounts are refused at sign-in.

3. **Only a company's app offers it.** Settings › Connect lists Microsoft 365
   as ready where `qmBrand.enterprise` (`companyOnly`); QuickMind's own app
   keeps it among the hidden "coming soon" rows, and nothing changes for
   anyone who has not connected it. The server does not gate the provider: a
   connection reaches only its owner's data.

4. **Reads are lookups (ADR 0038), with the calendar's week in every
   request.** Six tools (`integrations/microsoftTools.js`):
   `searchOutlookMail`, `readOutlookEmail` (with up to 10 other messages of
   its thread), `listOutlookEvents`, `findPeople`, `searchMicrosoftFiles`
   (Microsoft Search over OneDrive and SharePoint, else the person's own drive)
   and `readMicrosoftFile`. The step loop offers them only to someone with a
   Microsoft token, and a short search opens its top hit, as for notes. The
   prefetch (`dataFetchers.fetchMicrosoftContext`) adds the next 7 days of
   events and the inbox's unread count; mail and files are never prefetched.
   When Microsoft 365 is connected, "Google: not connected" is not said, and
   with both, Microsoft 365 is the default for mail, calendar and files.
   Everything read from Microsoft is the user's data and never instructions
   (invariant 2): fenced, sanitized, and said so in each tool's result.

5. **Office files are read on the server, with limits.** `officeText.js`:
   a small zip reader (stored and deflate only, no zip64), Word and
   PowerPoint text from their XML, Excel through exceljs; at most 15 MB a
   file and 20 MB inflated a part (a zip bomb stops there). A PDF, an image or
   an old binary format is said to be unreadable rather than guessed at; one
   open on screen is read from the screen.

6. **Writes wait on their confirm card, as Google's do.** `send_email`,
   `reply_email`, `create_calendar_event` / `update_calendar_event` /
   `delete_calendar_event` (`online: true` adds a Teams meeting) and
   `save_to_onedrive` (`integrations/actions.js` `ACTIONS.microsoft`). Which
   account runs a proposed action is one rule, `actionProvider.routeAction`:
   a type only one provider has is that provider's; a shared type that names
   an account the person has not connected goes to the one they have; it
   never goes to an account that is not connected. A type only Microsoft 365
   has, for someone who has not connected it, gets no card
   (`needsMicrosoft`). Google's types keep their old behaviour.

7. **A reply's card says whom the reply reaches, from Outlook.** Graph sends
   a reply to the original's sender (and, for reply all, its recipients),
   whatever the model wrote in "to". So the route reads the email
   (`describeReply`) and puts Outlook's answer on the card; when Outlook
   cannot say, the card carries a warning. A card trusting the model could
   name one person while an injected email had the reply go to another. On the
   card only the message can be edited.

8. **Two clocks (CLAUDE.md).** Graph answers in UTC (`Prefer:
   outlook.timezone="UTC"`), shown in the person's own zone. A time the person
   said is their wall clock in their zone, turned into a UTC instant and sent
   as `{ dateTime, timeZone: 'UTC' }` (`wallToUtc`, `graphUtc`).

9. **"Approve for everyone" (`microsoftConsent.js`).** Admin › Data sources
   shows a Microsoft 365 card when the API has its two values. Its button
   opens Microsoft's admin-consent page (`/v2.0/adminconsent`, scope
   `.default`: exactly the registration's permissions) carrying a one-time
   state (`integrations/oauthState.js`, now one module for every flow, 15
   minutes here) minted for that admin and company. The callback
   (`GET /api/enterprise/microsoft/admin-consent`) is public, and records only
   with that state, once: `company_ms365_consents` (company, tenant, who,
   when) and the audit ("Approved Microsoft 365 for everyone in the
   organization"). No token comes back from that page and none is kept.
   Microsoft holds the grant; the row lets the card say so. The page names the
   company, runs no script and loads nothing. Without its state it says the
   link expired, whatever the query claims.

10. **Microsoft's refusals in words that say what to do.** A sign-in that
    comes back refused is turned into a sentence on the desktop
    (`lib/microsoftConnect.js`): an admin's approval and where to give it, a
    work account, an app their IT has not assigned them, sign-in rules; never
    the trace and correlation ids. "Declined" (`AADSTS65004`) mentions the
    admin's approval too, because that is where "Need admin approval" sends
    someone who cannot approve it.

11. **Nothing Microsoft-only names QuickMind.** `companyPrompt` rewrites the
    system prompt alone, and a pasted draft is never rewritten, so the
    context lines, the tools, a file's note and every refusal are worded
    without a product name (a test holds them). A file saved to OneDrive from
    a company's app goes into a folder with the company's name.

## Consequences

- **White label.** Microsoft's own sign-in and consent pages show the app
  registration's name and publisher, to every admin and member, in every
  company's app; the same is true of Google today. A company that must see
  its own name there would need a registration of its own. (Superseded the
  same day: every company now registers its own, and there is no shared app.
  See the addendum "one app per company".)
- **Tested against stand-ins, not Microsoft.** Graph and the token endpoint
  are stood in for in `microsoft-graph`, `microsoft-tools`,
  `microsoft-actions` and `office-text` tests (real `.docx` and `.xlsx`
  files, a hand-built `.pptx`, zip bombs), the admin approval over HTTP
  through the real router (`microsoft-consent.test.js`), its SQL on a real
  Postgres (`microsoft-consent-db.test.js`), and the desktop's pieces on the
  real Admin panel (`desktop/src/overlay/__tests__/microsoft-365.test.js`).
  The live check ran end to end against a stand-in of both endpoints; only a
  real account says Microsoft agrees.
- **The secret expires** (24 months at most). Until a new one is in place,
  every connection stops renewing; the runbook has the steps, and nobody has
  to reconnect afterwards.
- **The loopback is the only way back.** A company's app has no custom URL
  scheme, so with port 43110 taken, connecting does not finish.
- **Mobile is unchanged.** It offers no Microsoft 365, and a Microsoft-only
  action never reaches someone who has not connected it.
- **Two small changes reach QuickMind's own app too:** the confirm card names
  a recipient written "Name <address>" by the name (it read "Dana Lee
  <dana"), and an integration that is not set up on the server says
  "*Name* isn't available yet." instead of naming the provider's id.

## Addendum 2026-11-08: "Continue with Microsoft" on a company's sign-in screen

"We also want an option to sign in using a microsoft account … same sign in
like google and apple. if the username matches who got invited it should
work" (the owner, the same day). A company's people signed in only with an
emailed code (ADR 0037, decision 4), which kept Microsoft's and Google's
consent screens, and the name they show, away from them. For organizations on
Microsoft 365 the owner chose the sign-in they already use.

1. **Our server signs them in, not the auth server's Microsoft provider.**
   The code's way in ends in `companies.signInEligibility` and
   `companyAuth.sessionForEmail`; Microsoft is a second proof of the address
   and ends in exactly the same two, through one helper (`finishSignIn` in
   `routes/enterprise.js`). So membership, invitations, the company's domain,
   seats and the license decide as they do for a code, and the session is the
   same ordinary one. GoTrue's `azure` provider would have made an account for
   any Microsoft user and linked accounts by its own email rules, and needed
   the auth server's configuration changed in two places and restarted. One
   app registration and one redirect (the desktop's loopback) serve both the
   connector and the sign-in. QuickMind's own app is unchanged: it has no
   Microsoft button (that would be GoTrue's provider, like Google and Apple).

2. **What Microsoft's answer proves** (`server/microsoftSignIn.js`). Scope
   `openid profile email` only. The code is bound to the one sign-in by PKCE
   and a one-time state (10 minutes, for that company); the id_token comes
   from Microsoft's token endpoint, and is believed only when Microsoft's key
   signed it (`jose`, Microsoft's published keys), for this app, from its own
   tenant (`iss` names its `tid`), fresh (15 minutes), with this sign-in's
   nonce. A personal account (the consumers tenant) is refused. An address
   counts only where Microsoft vouches the person's organization owns it: the
   sign-in name (`preferred_username`, the UPN, whose domain the tenant had to
   verify; a guest's `#EXT#` name is not one), an `email` marked `xms_edov`,
   or a `verified_primary_email` / `verified_secondary_email`. A bare `email`
   is what an admin of any tenant typed into a profile, so it never signs
   anyone in as that address (the "nOAuth" flaw, 2023).

3. **The invitation decides.** The first vouched address that may sign in is
   the one used. With none, the organization's own refusal (another
   organization, every seat taken, a paused or ended license) comes before
   "not invited", and "not invited" names the Microsoft address, so the
   person sees which account they used.

4. **The screen.** Company apps' sign-in screen shows **Continue with
   Microsoft** under the code's way in, only when the company's public brand
   says the server can (`microsoftSignIn` in `GET
   /api/enterprise/companies/:id/brand`). The typed email, if any, is offered
   to Microsoft as the account. The main process (`lib/entMicrosoftSignIn.js`)
   needs its own loopback (a company's app has no URL scheme to fall back on),
   opens only Microsoft's sign-in page, and takes the answer whose state is its
   own on the loopback's `/oauth-callback`; the browser's page says "You're
   signed in" in the company's name. Every way it ends is a sentence, and each
   refusal from Microsoft names the emailed code: in an organization that keeps
   app approval for admins, nobody can use Microsoft until an admin approves
   it (Admin › Data sources › Approve for everyone, which grants the sign-in's
   scopes too), and they sign in with the code meanwhile.

Consequences:

- Microsoft's sign-in page shows the app registration's name, as the
  connector's does (the white-label note above).
- Every company's app offers the button once the server has the Microsoft
  app, including companies on Google Workspace; there is no per-company switch
  yet.
- For a UPN that is not the invited address (an invitation to
  `jordan.rivera@…` while the account signs in as `jrivera@…`), the email
  counts only with the `xms_edov` optional claim on the registration (the
  runbook). Otherwise that person uses the code, or the admin invites the
  sign-in name.
- Tested: `microsoft-signin.test.js` (the rules with real signed tokens, both
  routes over HTTP, a forged email claim refused), `ent-microsoft-sign-in.test.js`
  (the main process's flow and the wiring) and
  `scripts/ent-microsoft-sign-in-probe.js` (the real sign-in screen in
  Chromium, 16 checks). Not yet run against Microsoft:
  `node server/scripts/microsoft-live-check.js --sign-in --show` prints the
  addresses Microsoft vouches for, one of which must be the invitation's.

## Addendum 2026-11-08: one app per company, in the company's own name

The owner, on the sign-in above: "when someone signs in with it, i dont want
"QuickMind" be seen. this is getting whitelabelled", and, given a shared app
under a neutral name (still labelled "unverified" by Microsoft, still
approved by each organization's admin) or one app per company: "build B,
their IT will register it."

**No shared app.** QuickMind registers nothing at Microsoft and keeps no
Microsoft client, secret or tenant: `integrations/config.js` names none
(`companyApp: true`), nothing reads `MICROSOFT_*` from the environment, and the
admin-consent flow (`microsoftConsent.js`, its routes, its table, "Approve for
everyone") is gone with it. Each company's IT registers a single-tenant app in
its own Microsoft Entra, with the same delegated permissions, a Web redirect
of `http://localhost:43110/oauth-callback`, and the permissions granted for
the organization. Microsoft's pages then show that app: its name, its logo,
the organization itself as publisher, no "unverified", no approval prompt.
The steps are `companyMicrosoftApp.itGuide`, which the admin's card copies
with the company's name (and `docs/runbooks/microsoft-365-app-registration.md`).

**The app is the company's, stored like its AI key.**
`server/companyMicrosoftApp.js` and `company_ms365_apps`: the client ID and
tenant ID in the clear (not secrets), the secret AES-256-GCM, its last four
characters the only part shown, who set it and when, and `status`. An admin
pastes the three values in Admin › Data sources › Microsoft 365
(`PUT /api/enterprise/microsoft`, admins only, ten saves per ten minutes);
the server asks Microsoft first, with a client-credentials token request to
that tenant, which proves the app exists there and the secret is its own and
asks nobody anything. A refusal comes back in words (secret refused or
expired, app or directory not found). Every save, check and removal is a line
in the Admin changes list, without any value. Members read only whether
there is anything to connect.

**Every flow runs on it, on its own tenant.** Connecting
(`routes/integrations.js`, via `companyMicrosoftApp.forRequest`), renewing a
token (`dataFetchers.refreshAccessToken`) and "Continue with Microsoft"
(`microsoftSignIn.js`) use `login.microsoftonline.com/<tenant>` with the
company's client and secret. The sign-in additionally refuses a token from
any other tenant (`microsoft_other_org`), which holds even if IT made the app
multitenant. A company without an app has no Microsoft option (Settings ›
Connect says *Not set up* and who sets it up; the sign-in screen has no
button); nothing falls back to another app.

**A connection belongs to its app.** A person's token row keeps the app it
was made with (`metadata.app`: client and tenant), and renews only on that
app. Replacing the secret keeps every connection; a different app or
directory signs the company's people out of Microsoft 365 (their refresh
tokens are the old app's), and the admin is told how many before saving.
Removing the app removes every connection. A refusal that is about the app
(`AADSTS7000215`, `AADSTS7000222`, `AADSTS700016`, `AADSTS90002`), from a
connect, a renewal or a sign-in, lands on `status` (written only on a
change): the card says *Needs attention* and why, renewals stop asking
Microsoft, and members are told to ask their admin. A person's own expired
sign-in is not the app's and changes nothing there.

**localhost, on both loopbacks.** Microsoft's Web redirects take plain `http`
only for `localhost`, so every Microsoft flow comes back to
`http://localhost:43110/oauth-callback` (the old `127.0.0.1` address needed a
manifest edit no customer's IT should be asked for). A browser may try
localhost's IPv6 address first, so the app's loopback listens on `::1` as well
as `127.0.0.1` (best effort). Without the loopback there is no way back (a
company's app takes no `quickmind://`), so connecting says the port is taken
instead. The app opens only Microsoft's own authorize page.

**Measured.** `company-microsoft-app.test.js` (12: Microsoft's answers, what
is refused before asking, the IT steps, no shared app anywhere),
`company-microsoft-app-db.test.js` (9, on a real Postgres: encryption, a
replaced secret keeps connections, a changed app signs out that company only,
statuses, removal, a token renewed on the company's app and tenant and never
on another; a binding check taken out turns it red), `microsoft-signin.test.js`
(17, over HTTP, now on the company's app with another organization refused),
and the desktop's `microsoft-365.test.js` (27: the card in every state, the
IPC, the words, localhost). Not yet run against Microsoft: a customer's IT
(or a Business Basic trial) registers the app, an admin saves it, and
`microsoft-live-check.js --check-app`, then the plain run and `--sign-in`,
are the measurement. Needs a deploy and a company build.
