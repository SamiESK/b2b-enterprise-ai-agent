# Google OAuth verification — the submission package

Everything needed to get the "Google hasn't verified this app" screen to
**disappear**, written to be pasted into the console and the website rather
than summarised. Console steps are yours; the prose below is ready to use.

> **The one thing that cannot be shortcut.** Leaving Testing and removing the
> warning are two DIFFERENT things. Publishing takes two minutes and ends the
> 100-test-user list and the 7-day refresh-token expiry — but an app that
> requests sensitive or restricted scopes and has not been verified still shows
> the warning, now to everyone instead of to invitees. Only Google removes it,
> only after review, and for RESTRICTED scopes (`gmail.readonly`,
> `drive.readonly`) that review includes a paid, yearly security assessment —
> which is why those two are switched off (Part 0). There is no configuration change, no flag and no billing
> tier that skips it. Anyone who tells you otherwise is describing an app that
> asks for less than this one does.
>
> So the order is: **publish today** (stops the bleeding), **submit today**
> (starts the clock), and the warning clears when the review lands.

---

## Part 0 — the scope decision, made (revised 2026-09-28)

**The restricted scopes are switched off.** `gmail.readonly` and
`drive.readonly` are RESTRICTED, and restricted scopes cost a paid CASA
assessment every year (Google's email of 2026-09 set a Dec 27, 2026 deadline;
the cheapest lab quote was $540/year). Everything else QuickMind uses is
sensitive or non-sensitive, which Google reviews for free. So the two reads
are turned off, not deleted: one switch, `server/integrations/googleScopes.js`.

What that costs: QuickMind no longer searches the inbox ("did Dana email me?")
or searches and reads Drive ("what's in the Q3 deck?"). Replying to an email
still works: the user opens it on screen and QuickMind reads it from the
screen, the same fallback the desktop already used for a thread in another
Google account. The model is told plainly that it cannot read the inbox, so it
never claims to have checked.

To turn the reads back on later: flip the switch, re-add the two scopes in the
console, pass CASA (Part 5), and have users reconnect.

| Scope | Class | Requested? |
|---|---|---|
| `openid`, `userinfo.email`, `userinfo.profile` | none | yes (also identifies the connected account) |
| `calendar.readonly`, `calendar.events` | sensitive | yes |
| `gmail.send` | sensitive | yes |
| `drive.file` | non-sensitive (recommended) | yes — Save to Drive: create files QuickMind generated; sees only those |
| `gmail.readonly` | **restricted** | **no — switched off** |
| `drive.readonly` | **restricted** | **no — switched off** |

---

## Part 1 — publish, today (≈2 minutes)

Google Cloud Console → the **QuickMind** project (the one holding the
"Google Services" client, NOT "QuickMind Sign-in") → **Google Auth Platform**:

1. **Audience** → **Publish app** → confirm.
   - Ends the 100-test-user cap and the weekly token expiry.
   - The warning remains until Part 4 completes; users reach the app via
     **Advanced → Go to QuickMind (unsafe)**. Unverified apps with restricted
     scopes also carry a new-user cap, so this is a beta posture, not a launch.
2. **Branding** → confirm every field is filled: app name `QuickMind`, logo,
   home page `https://www.tryquickmind.com`, privacy policy and terms URLs on
   that domain, authorized domain `tryquickmind.com`, developer contact.
3. Verify `tryquickmind.com` in **Google Search Console** with the same account
   if you have not. Branding will not save without it.

---

## Part 2 — the Limited Use paragraph (paste on the privacy policy)

Google checks for this specific statement. Put it on
`https://www.tryquickmind.com/privacy`, and make sure that URL is the one in
the consent screen.

> **Google user data.** QuickMind's use and transfer to any other app of
> information received from Google APIs will adhere to the
> [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy#additional_requirements_for_specific_api_scopes),
> including the Limited Use requirements.
>
> **What we access, and why.** With your permission QuickMind reads your Google
> Calendar events so it can answer questions about your schedule and create
> events you ask for; sends email from your Gmail account only after you have
> approved the message (it does not read your inbox); and creates files in your
> Google Drive only when you choose to save a document QuickMind made, seeing
> only the files it created itself.
>
> **What we do with it.** Google data is used only to fulfil the request you
> made. Short excerpts may be saved to your personal memory so the assistant can
> recall context in later conversations; you can view and delete any of it at
> any time in Settings. Google data is never used to train models, never used
> for advertising, and never sold or transferred to third parties except the
> subprocessors that operate the service on our behalf.
>
> **Who can see it.** No QuickMind employee reads your Google data except with
> your explicit consent for a support request you have opened, or where required
> by law. Access tokens are encrypted at rest and are scoped to your account
> alone.
>
> **Meetings.** QuickMind's meeting transcription records audio on your own
> device. It does not read meeting recordings, meeting content, or participant
> data through any Google API.

---

## Part 3 — scope justifications (paste one per scope in the form)

Each answers the question the form actually asks: *why would a narrower scope
not work?*

**`https://www.googleapis.com/auth/calendar.readonly`**
> QuickMind answers natural-language questions about the user's schedule, such
> as "what's on my calendar today" or "when am I free on Thursday". Doing so
> requires reading existing events across the user's calendars. No narrower
> scope exists that returns event times and titles for arbitrary date ranges;
> the events scope alone would not grant read access to calendars the user has
> not created events in.

**`https://www.googleapis.com/auth/calendar.events`**
> QuickMind creates and edits calendar events on the user's explicit request,
> for example "block off my afternoon" or "move my 3pm to Thursday". Writing an
> event is the feature; there is no read-only alternative that can perform it.
> Every write is shown to the user as a confirmation card with the exact event
> details and is only executed after they approve it.

*Switched off (Part 0) — not requested, do not paste. Kept for when the reads
come back.*

**`https://www.googleapis.com/auth/gmail.readonly`** (off)
> When a user asks QuickMind to reply to an email, the assistant must read that
> thread to draft a reply that is in context: the recipient, the subject, the
> prior messages and the correct spelling of the participants' names. Narrower
> Gmail scopes (`gmail.metadata`) return headers only and cannot provide the
> message body the draft depends on. QuickMind reads only the threads relevant
> to the user's request; it does not bulk-download or index the mailbox.

**`https://www.googleapis.com/auth/gmail.send`**
> QuickMind sends an email the user has explicitly asked for and approved, such
> as "email Dana that the contract is signed", or a reply to an email the user
> has open on their screen. The assistant never sends autonomously: it drafts,
> presents the full message in a confirmation card, and sends only when the
> user presses Send. QuickMind does not read the user's mailbox. `gmail.send` is
> the narrowest scope that can send a message; `gmail.compose` would additionally
> grant draft management the product does not use.

**`https://www.googleapis.com/auth/drive.readonly`** (off)
> Users ask QuickMind about documents by name, such as "what's in the Q3 deck"
> or "summarise the onboarding doc". Answering requires searching the user's
> Drive for the file they named and reading its contents (Google Docs, Sheets
> and Slides as text, and plain-text files). `drive.file` cannot
> serve this: it only grants access to files created by or explicitly opened
> through the app, so a file the user already owns is invisible to it, and the
> feature is asking about files the user already owns. QuickMind reads only the
> files matching the user's request and does not modify Drive content.

**`https://www.googleapis.com/auth/drive.file`**
> QuickMind creates documents for the user on request (a PDF report, a Word
> document, a spreadsheet). The user can save such a file to their Google Drive
> with a "Save to Drive" button on the file, or by asking QuickMind to save it
> and confirming a card that names the file. `drive.file` is the narrowest
> scope that can create a file, and it grants access only to files QuickMind
> itself created — nothing else in the user's Drive becomes writable.

---

## Part 4 — the demo video

Unlisted YouTube is fine. Under three minutes. No music, no cuts that hide the
consent screen. Google rejects videos that skip the OAuth flow.

Shot list, in order:

1. The URL bar showing `https://www.tryquickmind.com` — establishes the app
   matches the registered domain.
2. The app's sign-in, then Settings → Connect → Google → **Connect**.
3. The Google consent screen, **scrolled slowly so every requested scope is
   legible on camera**. Do not cut here. This is the shot reviewers look for.
4. Back in QuickMind, one clip per scope, spoken or typed:
   - "What's on my calendar today?" → answer appears (`calendar.readonly`)
   - "Block off 2 to 4pm tomorrow for deep work" → confirmation card → approve →
     show the event in Google Calendar (`calendar.events`)
   - With an email open in the browser: "reply to this, tell her Thursday
     works" → the draft in a confirmation card → press Send → show it in Gmail
     Sent (`gmail.send`). Say on camera that QuickMind read the email from the
     screen, not from the inbox.
   - "Make a one-page PDF summary of that" → the file card → **Save to Drive** →
     show the file in Google Drive (`drive.file`)
5. Settings → the connected account → **Disconnect**, showing revocation is
   available to the user.

---

## Part 5 — CASA, for the restricted scopes

**Not needed while the restricted scopes are off (Part 0).** Kept for the day
they come back.

Triggered by `gmail.*` and `drive.readonly`. Google's verification email links
to the assessment step once the scope review is accepted; it renews yearly.

1. Pick an authorized assessor from Google's list. Get **two quotes** — prices
   vary widely and some offer a low-cost Tier 2 self-scan.
2. Scope of the assessment is the API (`api.tryquickmind.com`) and how Google
   tokens are stored and used. Have ready:
   - `docs/DATA-HANDLING.md` and `docs/SECURITY-PRACTICES.md`
   - encryption at rest for OAuth tokens — `server/integrations/crypto.js`
     (AES-256-GCM), key in AWS Secrets Manager
   - row-level security on user tables (`server/migrations.js`)
   - the app-bound OAuth ownership gate — `docs/oauth-verification.md`
   - `npm audit` output and the deployment description (ADR 0007)
   - transport: TLS only, behind an ALB; no Google data in logs
3. Fix whatever they flag, upload the letter into the verification thread.

---

## Where this stands

| Step | Owner | Status |
|---|---|---|
| Sign-in split into its own published project | you | **done** (2026-09-21) |
| Scope decision: restricted scopes switched off (`googleScopes.js`) | code | **done** (2026-09-28) — Part 0 |
| Drive search + read built (`integrations/googleTools.js` searchDrive/readDriveFile) | code | built 2026-09-23, **switched off** 2026-09-28 |
| Website updated to the reduced scopes (`/google`, `/privacy`, FAQ, home) | code | **done** (2026-09-28) — deploy the site |
| Restricted scopes removed from the console, reply sent to Google | you | Part 6 |
| Publish the integrations project | you | Part 1 |
| Search Console domain verification | you | Part 1 |
| Limited Use paragraph live on the privacy policy | you | text ready — Part 2 |
| Scope justifications submitted | you | text ready — Part 3 |
| Demo video recorded and linked | you | shot list ready — Part 4 |
| CASA assessment | — | not needed while the restricted scopes are off |

---

## Part 6 — resubmitting with the reduced scopes

Google's CASA email for project `quickmind-491706` says to reply once the
issues are addressed. Removing the restricted scopes addresses it. In order:

1. **Deploy** the API (push to `main`) and the website
   (`cd website && npx wrangler deploy`), so the live `/google` and `/privacy`
   pages match what the app requests before anyone at Google looks.
2. Google Cloud Console → the integrations project → **Google Auth Platform →
   Data Access**. Remove `.../auth/gmail.readonly` and `.../auth/drive.readonly`.
   Leave `calendar.readonly`, `calendar.events`, `gmail.send`, `drive.file`
   and `openid` / `email` / `profile`. Save.
3. **Verification Center**: if it offers to resubmit, update the scope
   justifications from Part 3 (only the ones not marked "off") and the demo
   video link (Part 4's revised shot list: no inbox read, no Drive read).
4. **Reply to the CASA email** (do not choose "cancel the verification
   request" — that ends verification entirely). Suggested text:

   > Hello,
   >
   > We have removed both restricted scopes from project quickmind-491706
   > (gmail.readonly and drive.readonly) from our OAuth configuration and from
   > the app. The app now requests only calendar.readonly, calendar.events,
   > gmail.send and drive.file, plus openid/email/profile. Our privacy policy
   > (https://www.tryquickmind.com/privacy) and Google data page
   > (https://www.tryquickmind.com/google) have been updated to match.
   >
   > As the app no longer requests restricted scopes, we understand a CASA
   > assessment is no longer required. Please continue the verification for the
   > remaining sensitive scopes.
   >
   > Thank you.

5. Existing connected users keep working: their old tokens simply carry scopes
   the app no longer uses. New connections ask only for the reduced set.

