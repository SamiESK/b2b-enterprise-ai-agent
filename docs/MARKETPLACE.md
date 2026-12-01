# Marketplace approval — Google OAuth verification

One place to tick things off. Code items are done in the repo; everything
else is a console, a form, or a page on the website. Owner column: **code**
is in this repo, **you** is a person with the account.

Google is the long one, because Gmail and Drive are *restricted* scopes and
restricted scopes need an independent security assessment. (The Zoom App
Marketplace track that used to be Part A was dropped with the Zoom OAuth
integration — ADR 0013.)

---

## What QuickMind asks for

| Provider | Scopes (server/integrations/config.js) | Google class |
|---|---|---|
| Google integrations | `calendar.readonly`, `calendar.events`, `gmail.send` | sensitive |
| | `drive.file` | non-sensitive |
| | `gmail.readonly`, `drive.readonly` | **restricted — switched off** (2026-09-28, `server/integrations/googleScopes.js`; see `docs/google-verification.md` Part 0) |
| Google sign-in (GoTrue) | `openid email profile` | none |

QuickMind's meeting transcription records **system audio on the user's Mac**.
It never touches meeting recordings, the meeting app's SDK, or meeting content
through any provider API. Say that in every form that asks about data; it
answers most of the questions.

---

## Part B — Google OAuth verification

### B1. Split sign-in from the integrations (code + you)

Sign-in only needs `openid email profile`, which needs no verification. It
shares the integrations client today, so it inherits that project's
unverified-app screen. Fix: a sign-in-only client in its **own** Google Cloud
project, published to production.

1. Google Cloud → new project (e.g. "QuickMind Sign-in") → OAuth consent
   screen: External, app name, support email, homepage, privacy policy,
   terms; scopes: only `openid`, `email`, `profile`. **Publish** (no
   verification needed for these scopes).
2. Credentials → OAuth client, Web application, authorized redirect URI
   `https://api.tryquickmind.com/auth/v1/callback`.
3. Set `gotrue_google_client_id` in `infra/terraform/environments/production.tfvars`
   to the new client id and put its secret in
   `quickmind/production/GOTRUE_EXTERNAL_GOOGLE_SECRET`, then apply. Both in
   one apply — the id and secret must match.
4. Existing accounts that signed in with Google keep working: GoTrue keys
   the identity by Google's `sub`, which is the same for a user in every
   project.

### B2. Brand verification (you) — all scopes

- Verify tryquickmind.com in Search Console with the same Google account
  that owns the integrations project.
- OAuth consent screen: app name "QuickMind", logo (120×120, on-brand),
  homepage `https://www.tryquickmind.com`, privacy policy and terms URLs on
  that domain, support email and developer contact.
- Authorized domains: `tryquickmind.com`.

### B3. Privacy policy — Limited Use paragraph (you)

Google requires this statement, verbatim in substance, on the privacy
policy page. Suggested text:

> QuickMind's use and transfer to any other app of information received from
> Google APIs will adhere to the
> [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy#additional_requirements_for_specific_api_scopes),
> including the Limited Use requirements.

Alongside it, in plain words: what QuickMind reads (calendar events, email
threads you ask about, Drive file names and contents you search for), what
it does with it (answers your question; excerpts may be stored as memory
you can delete), that Google data is never used for advertising or sold,
and that humans read it only with your consent for support or as required
by law. `docs/DATA-HANDLING.md` has the internal version.

### B4. Scope justification and demo video (you) — sensitive and restricted

For each scope, one paragraph on why a narrower scope would not do:

| Scope | Justification (starting point) |
|---|---|
| `calendar.readonly` | answers "what's on my calendar", meeting detection context |
| `calendar.events` | creates events the user asks for by voice or text |
| `gmail.readonly` | reads the thread the user asks about to draft a reply in context |
| `gmail.send` | sends the reply the user approved (a confirmation step in the UI) |
| `drive.readonly` | finds and reads the file the user asks about |

The video (unlisted YouTube is fine) must show: the app name and URL, the
consent screen with each scope, then each scope in use inside QuickMind.
Under two or three minutes, no music, no cuts that hide the consent screen.

Superseded 2026-09-28: both restricted scopes are switched off, so the two
rows above marked restricted are not submitted. The original note:
`drive.readonly` → `drive.file` would drop Drive out
of the restricted tier, but `drive.file` only sees files the user opened
through QuickMind, so "find my Q3 deck" stops working. Gmail has no
non-restricted alternative for reading a thread.

### B5. CASA security assessment (you) — restricted scopes

Not needed while the restricted scopes are switched off.

Required for `gmail.*` and `drive.*` in production, renewed yearly. After
the scope review is accepted, Google's verification email links to the
assessment step:

1. Choose an authorized assessor from Google's list (some offer a low-cost
   Tier 2 self-scan; prices vary by lab — get two quotes).
2. The assessment covers the API server (`api.tryquickmind.com`) and how
   tokens are stored and used. Have ready: `docs/DATA-HANDLING.md`, the
   encryption-at-rest description (`server/integrations/crypto.js`), the
   row-level-security migration, dependency scanning output (`npm audit`),
   and the deployment description (ADR 0007).
3. Fix whatever they flag, get the letter, upload it in the verification
   thread.

### B6. While waiting (you)

The integrations project stays in **Testing** until verification passes.
In Testing: at most 100 test users, each must be added by email on the
consent screen, and **refresh tokens expire after 7 days** — testers'
Gmail/Calendar/Drive connections drop weekly and must be reconnected.
Publishing the project to production before verification removes the
7-day expiry but shows the "Google hasn't verified this app" warning and
caps new users; it is a judgement call for the beta.

---

## Progress

**The submission package now lives in `docs/google-verification.md`** — the
scope decision, the paste-ready Limited Use paragraph, one justification per
scope, the demo video shot list and the CASA prep checklist. This file stays as
the background on why the split mattered; that one is what you work through.

| Item | Owner | Status |
|---|---|---|
| Google sign-in project split | you (config), code (docs) | **done 2026-09-21** — its own published project, `12137136258-…`, three basic scopes, no warning |
| Scope decision: `drive.readonly` kept | code | **done** — Gmail forces CASA anyway, so dropping Drive would cost a feature and save no assessment |
| Publish the integrations project | you | ends Testing; the warning stays until verified |
| Search Console domain verification | you | |
| Consent screen branding | you | |
| Limited Use paragraph on the privacy policy | you | text written |
| Scope justifications + demo video | you | text + shot list written |
| CASA assessment | you | |
