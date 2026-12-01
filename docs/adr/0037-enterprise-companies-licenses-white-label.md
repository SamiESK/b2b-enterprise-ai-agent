# 0037. Enterprise: companies, licenses and white-label

Date: 2026-10-31
Status: Accepted (stage 1 built on `qm-b2b`; not deployed)

## Context

QuickMind is to be sold to companies under the company's own name. The first
stage is a test run: QuickMind staff set a client up, the client's app is sent
to them through a Google Drive link, an admin gets in, invites the team by
email, and everyone uses the app with the company's name and logo. The owner's
rules for it:

- Nothing a company's people see says QuickMind. No "Powered by" line either.
- One name per company. QuickMind configures it, as the company's IT would.
- No billing in the enterprise app: no plans, subscriptions, credits or
  upgrade prompts. The license is invoiced outside the app.
- QuickDot is called MagicDot there.
- A license manager on QuickMind's side: a client gets a license key, seats
  and an end date.

## Decisions

1. **One codebase.** The enterprise app is the same desktop app and the same
   API. A company's own app is the desktop build with its name, icon and
   company id baked in (a per-company build), so the Dock, the menu bar, Finder
   and macOS's permission prompts carry the company's name too. A shared build
   cannot change those; only the inside of its windows.

2. **Licensing lives in the API and its database**, not in a separate service:
   one more server to host would buy nothing for a test run. A company row
   (`companies`) holds the brand (name, PNG logo, email domains, whether the
   admin lets those domains join, the download link) and the license (seats,
   start, end, active or paused, the key's hash and last group). `ends_at` is
   the first moment the license no longer works; the License Manager stores the
   end of the chosen day.

3. **A license key identifies, it never admits.** It names the company to an
   app that was not built for one (`POST /api/enterprise/activate`); a
   per-company build has the company inside and nobody types the key. Keys are
   20 characters of Crockford base 32 (about 100 bits), stored as SHA-256 with
   the last group as a hint, and shown once, when made.

4. **Membership is the only way in, and it is proved by an emailed code.** An
   invitation (it holds a seat while it waits), or the company's email domain
   when its admin allows it. No passwords and no "Continue with Google /
   Microsoft": those consent screens show the name QuickMind is registered
   under. The code (6 digits, 10 minutes, 5 tries, kept hashed) goes out in
   the company's name; when it checks out, GoTrue's admin `generate_link` mints
   a one-time magic-link token without sending mail and `/verify` exchanges it
   for an ordinary session. One company per person (`company_members.user_id`
   is unique). Seat checks and joins lock the company's row, so the last seat
   goes once. (2026-11-08: Microsoft became a second way to prove the address,
   by the owner's choice, for organizations on Microsoft 365; its consent
   screen shows the app registration's name. Membership is still the only way
   in, by the same rule. ADR 0043, addendum.)

5. **The license is checked on every request, fail closed.** `companyGate`,
   run by `authenticate` after the token: a member of a company whose license
   is not active gets `403 license_inactive` (except `GET /api/enterprise/me`,
   which explains it), and a request carrying `x-company-id` (a company's app)
   from anyone who is not its member gets `403 not_a_member`, so a removed
   person cannot keep using the company's app as a plain account. A read that
   fails refuses a company's app (`503 license_unverified`); a request from
   QuickMind's own apps goes on as it did before companies existed, since
   everything billable behind it (quota, plan) still refuses what it cannot
   read. One read per person per 30 s.

6. **No billing for a company's people.** Members are on a plan that is not in
   `PLANS` (`config.ENTERPRISE_PLAN`, `getPlan('enterprise')`), so it is never
   listed, sold or chosen: Max's allowances and ceilings, with the connector in
   other AI apps off (it appears there under QuickMind's name) and a person's
   own AI key off (company data would leave on a personal key).
   **The app is the company's AI and names no model** (a GOFSCO admin,
   2026-11-02: "nothing related to other models should show"). The plan runs
   on Auto, enforced as Free's is (`modelSelection: false`), so a pick stored
   before cannot route anyone; `/command` and `/quickdot` record the model
   for metering and do not send its name (`model_used`), and the "premium
   credits used up" card, which names the model picked, has none to name on
   Auto. The app has no AI Model page (the model list with speed, quality and
   cost, and the own-key plan offer), no model picker in the strip, no model
   in its working label and no provider's logo; a button that asks for a plans
   page lands on Profile (`views.js`), never on the empty one an admin found.
   `planGate.getUserPlan` answers `enterprise` for an active member, and every
   reader goes through it (`llmKeys` and the task runner did not). The task
   runner uses `getUserPlanStrict`: a read that fails is an error (no run),
   never Free, because Free PAUSES a task.
   `/api/billing/*` refuses a member with `enterprise_no_billing`. A member's
   own `users.plan` is left alone, so leaving the company restores it.

7. **The assistant speaks in the company's name.** `companyPrompt` rewrites the
   one system prompt (ADR 0033) and the product guide for a member: QuickMind
   becomes the company, QuickDot becomes MagicDot, and the parts about plans,
   prices, buying and the connector go. `/api/ai/chat` does the same to the
   desktop's own prompts.

8. **Who manages what.** QuickMind staff, in the License Manager (an unlisted
   page on the website, behind `ADMIN_API_TOKEN` like the admin dashboard):
   companies, the brand, seats, dates, pause, a new key, invitations. A
   company's admins, in the app: invitations, roles, removing people, domain
   joining. Nothing lets an admin read what a person asks, dictates or records.
   The last admin cannot be removed or made a member.

9. **A company's own app is built from QuickMind's, not beside it.**
   `desktop/scripts/company-build.js` reads the company's name and logo from
   the API (the public `brand` and `logo` routes) and writes `build/company/`:
   the company file and logo for the app's Resources (`lib/edition.js` reads
   them there), the Mac icon (Apple's 824 tile on 1024), the Windows icon, the
   installer's two pictures, and package.json's build config rewritten for the
   company. `.github/workflows/enterprise-build.yml` (manual) runs QuickMind's
   own `build:mac` / `build:win` with `--config` appended, so the build steps
   cannot drift apart. It signs and notarizes as QuickMind's releases do, and
   leaves the installers on the run (the repo's artifact retention), to be
   shared by hand.
   The company's app is its own app to the OS. Its bundle id and Windows
   AppUserModelID are `edition.appIdFor(company id)` (`ent.c…`): stable
   across rebuilds and renames, and neutral. Its executable, install folder and
   Windows publisher carry the company's name, and it has no copyright line.
   It leaves QuickMind's things alone: no `quickmind://` links (on a computer
   with both apps, those are QuickMind's), never QuickMind's update feed (it
   has its own since 2026-11-02, see the addendum), no "Ask QuickMind" Service
   and no browser-extension host. A logo drawn
   on transparency sits on a white tile, or near black when the logo itself is
   light. A square logo with its own background fills the tile.

## Consequences

- The tables are additive (`companies`, `company_members`, `company_invites`)
  and nothing changes for anyone in no company: no membership means the gate
  passes and the plan is `users.plan` as before.
- `__tests__/enterprise-db.test.js` runs the SQL against a real Postgres when
  `QM_TEST_DATABASE_URL` names one (it drops that database's schema). It is the
  first live-database test in the repo; CI skips it.
- Mail to a company's people shows the API's sending address unless
  `ENTERPRISE_MAIL_FROM` names an address on a neutral domain verified in
  Resend. Until then the address is the one place a member can see QuickMind.
- Mobile is not part of the test run. An enterprise member signing into the
  consumer phone app would see QuickMind's name; the API is unchanged for it.
- QuickMind's own pictures, found on a tester's Windows PC (2026-11-02): the
  pill's command button kept QuickMind's mark because its markup lists it as
  the `srcset` 2x copy too, and Chromium draws the 2x copy at any screen scale
  above 100% (Text size included); the preload now swaps a logo named anywhere
  in a srcset and drops the srcset, and a company with no logo shows its
  initial. The main process drew QuickMind's files on Windows (the tray, the
  windows' taskbar icon over the exe's own, a toast's icon, QuickMind's row in
  Insights; the Dock and the permission coach on macOS). They go through
  `brand.appImage()` now: the company's app icon, which its build ships as
  Resources/company-icon.png (each platform's own tile), else its logo, else
  nothing. `enterprise-logo.test.js` reads every page, stylesheet and
  main-process file for a QuickMind picture that would get past it.
- What a company's app still shows of QuickMind, or does not do:
  - Helper processes keep their names in Activity Monitor and Task Manager
    (`QuickMindTranscriber`, `QuickMindUIA.exe`).
  - The signing certificate is QuickMind's developer account.
  - The two-step code screen's support address is QuickMind's (two-step is not
    switched on).
  - Google Connect, the browser extension and "Ask" in other apps' right-click
    menu are not offered.
  - Apple silicon Macs only, as QuickMind.
  - A removed member gets `403 not_a_member` until they sign out; nothing signs
    them out yet.
- The test run's steps: `docs/runbooks/enterprise-test-run.md`.
- Later: a company's own server (on-premises) takes the same company record as
  a signed license file it can check offline; a local model plugs in where a
  user's own key does today (ADR 0022).

## Addendum (2026-11-02): each company has its own update feed

"yeah build the update feed for company app." Decision 9 said a company's app
has no update feed and a new build replaces it, which meant every fix reached
a company's people only when someone sent them a new installer. Now:

- **One folder per company on QuickMind's update host:** `companies/<company
  id>/` in the same bucket as QuickMind's feed, which is the bucket's root
  (`lib/companyFeed.js`). `scripts/company-build.js` bakes that folder into the
  build as its publish feed (and keeps the Mac zip, which is what macOS's
  updater downloads); `.github/workflows/enterprise-build.yml` uploads each
  build there, manifest last, and keeps the newest installers under fixed names
  (`download/windows.exe`, `download/mac.dmg`) as a first-install link that
  never goes stale. Every write and delete the workflow makes is under that
  folder; a test reads each `aws s3` line to hold it.
- **A company's app follows its own folder and nothing else.** The one way
  this could go wrong is a company's app reading QuickMind's feed, which would
  replace it with QuickMind (or another company's, which would replace it with
  that company). So main.js turns updates on for a company's app only when the
  feed baked into it (`Resources/app-update.yml`) is exactly its own folder
  (`updatesFor`, `isOwnFeed`); `ipc/updater.js` then points the updater at
  that feed and ignores `UPDATE_FEED_URL`, which the client env ships to every
  build and names QuickMind's; and nothing in a company's app sends its people
  to QuickMind's download page (the updater's website fallback, the Settings
  button). QuickMind's installer activated with a company key keeps no updates:
  its feed is QuickMind's.
- **Versions** are `1.0.<run number of the company build>`, so each run is
  newer than the last for every company.
- **From a Mac too** (2026-11-04, when GitHub had no Mac runner for GOFSCO's
  run #7): `npm run release:mac -- --company <id>` builds the company's Mac
  app on a Mac (company-build.js, the release gates, the number from the
  company's own folder: catch up to its Windows, else one past its Mac), and
  `npm run publish:mac -- --company <id>` uploads it the workflow's way, every
  key under `companies/<id>/`. The script that publishes QuickMind's Mac app
  now also publishes companies', so it holds the rule both ways: it publishes
  an app only to the feed baked into it (`Resources/app-update.yml`), and a
  company's only with that company's `company.json`. A test runs it against a
  stand-in bucket (`publish-mac-run.test.js`).
- **What it changes for people:** the same silent updates as QuickMind's (found
  at start and hourly, downloaded in the background, installed at the next
  start, after 10 idle minutes, or at Restart now). The Settings footer and the
  top bar show the update controls in a company's app now (`brand.updates`);
  a build without its own feed still hides them.
- **Builds from before** (GOFSCO's first, 2026-11-01/02) have no feed and the
  updater turned off in code. They need one new build installed by hand; after
  that, builds arrive by themselves.
- **Windows** installs only an update signed by `win.publisherName`; a company
  build signs with QuickMind's certificate like QuickMind's own, and the
  workflow now checks the signer as `auto-update.yml` does.

Not yet run end to end: the first company build to the feed, and an installed
company app updating from it. The log lines are `[company-build] update feed …`
(the build), `Done: companies/<id> updated to <version>` (the upload) and
`[updater] feed of the company: …` then `[updater] update available: …` (the
app).


## Addendum (2026-11-02): an organization's own AI key, set by its admins

"These api keys will need to be included in the app for admins only to add
for organization users to use ... instead of the license manager." Decision 6
keeps a PERSON's own key off for a company's people (company data must not
leave on a personal account). An organization that wants its people's AI on
its own provider account now has its own key, which its admins manage:

- **Set by the organization's admins, in their app** (Settings ›
  Organization, the "AI key" section, `src/overlay/org-ai-key.js`; since the
  2026-11-06 phase 2 addendum, one key per provider on Admin › AI models &
  keys, `src/overlay/admin-ai.js`):
  OpenRouter, Anthropic or OpenAI. Routes, admins only (`requireAdmin`) and
  always the caller's own organization (their membership, never an id in the
  request): `GET`, `PUT`, `POST …/check` and `DELETE` on
  `/api/enterprise/ai-key`. A key is checked with its provider before it is
  saved (`llmKeyCheck.checkKey`, as a person's key is), checks are capped per
  organization, and Anthropic and OpenAI need the admin to confirm their
  account does not use API data for training (ADR 0022 asks a person the
  same; OpenRouter is told on every request, `providerPrivacy.js`).
- **The one place in a company's app that names an AI provider.** Decision 6
  ("nothing related to other models should show") still holds for its
  members: they never see the section, a provider, or a model. An admin is
  choosing a provider, so the admin's screen names them.
- **QuickMind staff see it, read-only**, in the License Manager: provider,
  last four characters, status, who set it and the month's spend, which is
  what a support question needs. Nobody at QuickMind handles the key. The
  first version of this addendum had staff set it there; it moved the same
  day, before it was deployed.
- **Stored like a person's key** (`company_ai_keys`, `companyAiKey.js`):
  AES-256-GCM with the same key as the Google tokens, one row per
  organization, gone with it, `set_by` the admin who saved it (cleared, not
  the key, when that person's account goes), only the last four characters
  ever shown or logged. Row-level security on with no policy, so a database
  role other than the API's (which owns the table) reads nothing; checked on
  Postgres 16.
- **Every member's AI runs on it**, with ADR 0022's scope and rules:
  `llmKeys.activeKeyForSubject` (the one lookup per request) reads the
  organization's key and the member's role, and never reads a member's
  personal key at all; `llmAuth` binds it as a key context with
  `owner: 'company'`. It is source `'user'` on purpose, so everything that
  holds for "not QuickMind's key" holds without knowing organizations exist:
  it **fails closed** (a key that cannot be used stops the request with its
  `byok_*` code and never moves to QuickMind's key), no model switch on it,
  nothing of QuickMind's spent, and QuickMind's cost ceilings lift
  (`checkQuota`, `allowPremium`); command counts and fair use do not.
  Dictation, voice, embeddings and the daily brief stay on QuickMind's
  accounts, as they do for a person's key.
- **Its failures say who can fix them.** The codes are a person's key's codes
  with the organization's sentences: a member reads "Let your admin know"
  (`COMPANY_BYOK_MESSAGES`), an admin "Replace it in Settings › Organization"
  (`COMPANY_ADMIN_BYOK_MESSAGES`; "Admin › AI models & keys" since that page
  moved, 2026-11-06); neither names a provider or QuickMind. The
  card in the app offers Retry, no "Fix in Settings" (`own-key-card.js`,
  `tasks.js`). A provider refusing the key (401/402) is written on the
  organization's row (`companyAiKey.markStatus`), logged, and shown to its
  admins and to staff; Check again clears it once it works.
- **Metered as the company's.** `usage_events.paid_by` takes `'company'`
  (its CHECK widened in a guarded migration); `est_cost_usd`, `credits` and
  `is_premium` stay zero, as for a person's key, and `user_cost_usd` holds what
  the key spent. The admin's screen and the License Manager show the month's
  total for the organization's members, an estimate at list prices.
- **Removing it** puts the organization's people back on the AI included with
  the license at once.

Known edge: a member signed into QuickMind's own app with the same account
runs on the organization's key there too (the plan follows the account,
decision 6). A failure there reads in the organization's words but still
offers "Fix in Settings", which opens an AI Model page with nothing to fix.

Not yet run against a real provider here: the key checks need a machine with
a real key and open egress. `AI key set by an admin: <provider> …abcd (ok)` is
the log line, and a member's first command logs `company key $=` on its cost
line. The desktop section needs a new company build to appear in an
installed app.

## Addendum (2026-11-05): the build picks its company from a list

"I don't wanna keep putting in the company ID … there should be a drop down
menu … I just select … make a build for MODHS or GOFSCO."

GitHub's Run workflow dropdown can list only options written in the workflow
file; it cannot ask the License Manager when the form opens. So the companies a
build can pick live in the repo: `.github/enterprise-companies.json` (a name and
an id each) and the same names as the `company` input's options, followed by
"All companies". `npm run company:add -- <id>` (desktop/,
`scripts/enterprise-companies.js`) reads the name from the public brand endpoint
and writes both, in name order; `company-picker.test.js` holds them equal. The
workflow's first job turns the pick into a list, and the Windows and Mac jobs
run once per company from it (a matrix, `fail-fast: false`, so one company's
failure does not stop another's). A typed id, for a company not in the list
yet, wins over the dropdown. The ids are not secrets: each one already names
the company's public brand endpoint and update folder.

## Addendum (2026-11-05): an invitation carries the download

An enterprise tester: "how does the invite member work … does it send a link
for download to the person who is invited?" Only when QuickMind staff had
typed a link into the License Manager; otherwise it said "Install the app your
organization gave you". Every company build already publishes its newest
installers under fixed names in the company's own folder of the update host
(`companies/<id>/download/mac.dmg`, `…/windows.exe`), so without a link from
staff the invitation now offers those: "Download for Mac" and "Download for
Windows", each only when the host answers for it (a HEAD, remembered ten
minutes, so a batch of invitations asks once; `server/companyDownloads.js`,
`UPDATE_HOST_URL` overrides the host). A link to an installer that does not
exist yet is worse than none, so a company with no build yet still gets the
old sentence. A link from staff still wins. Both senders use it: an admin's
invitations (`routes/enterprise.js`) and the License Manager's
(`routes/admin.js`). Needs a deploy.

Settings › Connect is on screen in a company's app again (it had been hidden
with the "use it in your AI apps" connector), and an organization's own data
sources are ADR 0040.

## Addendum (2026-11-06): what admins decide for everyone, and the Admin group

The owner, for company apps only ("the consumer side of quickmind will remain
as it"): screen context and MagicDot off by default, "for people who already
use it, and new installs"; "admins should be able to lock these three settings
for everyone" (screen context, MagicDot, the running apps in the + menu); and
the admin pages as their own section of the sidebar.

**The policy.** One row per company (`company_policies`): each of the three
switches is `on-locked`, `on`, `off` or `off-locked`. No row is the defaults:
screen context and MagicDot `off`, running apps `on`, none locked
(`server/companyPolicies.js`, held equal to the app's copy by tests). Every
member reads it (`GET /api/enterprise/policies`, and `/me`); only admins change
it (`PUT`, rate-limited, always their own company). Each switch also keeps
when an admin last CHANGED it (`*_at`; saving the same choice moves nothing).

**What a person gets** is decided by the app every time, never written
(`desktop/lib/companyPolicy.js`): a locked choice always; otherwise the
admin's choice from the moment it changed, until the person flips the switch
themselves, and theirs until the admin changes that choice again. A flip is
stamped on the server's clock (the policy answer carries `now`), never at or
before the admin's change, and kept in `settingChosenAt`, which syncs with the
person's settings. So nothing has to run "once": people who had screen context
and MagicDot on find them off on every computer, a new install agrees, a
late cloud pull cannot undo it, and anyone may turn them back on. The app keeps
the last policy on disk (`companyPolicyCache`), so a lock holds from the first
moment of the next launch, before the server answers; it asks at startup, at
sign-in, on window focus (at most every 2 minutes) and every 10 minutes.

Every reader goes through it: screen context's one switch
(`state.screenContextEnabled`, set only by `ipc/contextPicker.js` and the
settings pull/reset), MagicDot (the dot, preset hotkeys and the right-click
presets: off in a company's app means none of them, and no preset hotkey is
taken from other apps), and the + menu's open apps, tabs and displays (its
lists, and the background tab readers on Windows and the Mac warm-up, which
stop asking browsers while it is off). The main composer's screen-context
chip keeps its icon (the recent-apps list is not gated). In QuickMind's own
app `isOn` reads the stored switches exactly as before and nothing is written.

**The screens.** The screen-context chip, in the strip and the main window,
says "Screen Context · Off" and opens a menu: what it does in the company's
name, Turn on / Turn off, or "Set by your admin" with nothing to press
(`src/shared/screen-context-menu.js`). (Since 2026-11-07 there is no chip
while it is off: see that addendum.) Settings › Assistant gains Screen
context and Open apps and tabs rows, and a locked switch is disabled with
"Set by your admin" (also the strip's MagicDot switch and the menu bar item).
The + menu shows one row in place of its list ("turned off by your admin", or
Turn on). Settings › Organization is gone: its sections are the sidebar's
Admin group, one page each (AI models & keys, Data sources, People & invites,
Policies), shown to admins only (`src/overlay/organization.js`). The Policies
page has the four choices per switch, the defaults marked, who changed it last.
Activity joins the group with the activity console.

**Not enforced by the server yet.** A request from a company's app carries
screen content only when the app sent it; the server does not strip it when
an admin locked screen context off. The app is the company's own signed
build, so this holds for anyone using it as shipped. Measured on the real
pages (`scripts/company-policy-probe.js`, `scripts/enterprise-brand-probe.js`)
and against a real Postgres (`company-policies-db.test.js`); NOT yet in a
company build: `[company-policy] starting with …` and `[company-policy]
<reason>: screenContext → off (locked)` are the log lines.

## Addendum (2026-11-06, phase 2): AI models & keys

The owner's plan for company apps, second part: "admin model selection plus
API keys", that is one key per provider, Automatic or a model per task, and a
monthly budget that only warns ("should warn"). Members still never see a
model's or a provider's name (decision 6), and fail closed stays.

**A key per provider.** `company_ai_keys` is keyed by company AND provider now
(a guarded migration moves the primary key; the row a company had keeps its
place). Admins add, check, replace and remove each on Admin › AI models &
keys (`src/overlay/admin-ai.js`, which replaced `org-ai-key.js`):
`PUT`, `POST …/check` and `DELETE` on `/api/enterprise/ai-keys/:provider`, and
`GET /api/enterprise/ai` draws the whole page; every change answers with the
whole page. The single-key `/ai-key` routes stay for installed apps' old page
and act on the first key in `companyAiKey.ORDER` (OpenRouter, Anthropic,
OpenAI). The License Manager still shows that one key, with a count.

**Which key a call runs on: one rule.** `companyModels.pickProvider`, applied
per call by `llmAuth.routeFor` (the gateway, the OpenRouter client, the tool
loop): a Claude model on the Anthropic key, a GPT model on the OpenAI key,
anything else on OpenRouter; with no OpenRouter key, the first direct key, the
model mapped to its tier there (ADR 0022's `directModel`). A key's status
plays no part: a call routed to a refused key fails with that key's code and
never moves to another key or model, and only every key refused stops a
request before it starts. A provider's verdict lands on that key's row. The
per-provider contexts sit on the company's context out of sight (`_keys`, not
enumerable), so no key reaches JSON or a spread.

**Models.** `company_ai_settings.models_mode` is `auto` (QuickMind's routing,
on the keys present) or `per_task`: a model for commands and chat, quick
actions (MagicDot and note transforms), long documents and meetings, and web
answers, from six choices (Claude Opus, Sonnet and Haiku, GPT and GPT mini,
Gemini; an id names a choice, never a version). A choice must run AS ITSELF on
the keys present, checked when it is saved ("Gemini 3.8 Flash needs an
OpenRouter key."), and a key a chosen model runs only on cannot be removed
until the choice changes (409 `key_in_use`, in words). A request's task: the
caller's (QuickDot `quick`, a meeting's notes `long`), else a web answer
`web`, a context over the big-context line `long`, the rest `commands`
(`aiServices._companyTask`). It is applied AFTER the plan clamp: the clamp
guards QuickMind's spend, and this runs only on the company's own key, so a
premium choice for quick actions is never swapped for a cheaper model
(QuickDot asks for no premium model of its own; `company-ai-routing.test.js`
was red on the first order, Gemini Flash for Opus). With no key of its own a
company's setting is not read: the AI included with the license runs, on
Auto. Dictation's clean-up, voice, embeddings and the daily brief stay on
QuickMind's accounts (ADR 0022).

**The budget only warns.** `budget_usd` (none, or a line in dollars) and
`budget_warn_pct` 50, 80 or 100 (only at the limit). An hourly sweep
(`jobs.js`, under the job lock, so two servers never send the same email)
emails each admin once at the warning line and once at the limit each month,
in the company's name (`companyEmails.budgetEmail`), and records it
(`budget_notified_month` / `_pct`); a mail outage that refused every email
tries again the next hour, and a new line starts the month afresh. Nothing in
the request path reads the budget. The spend is the month's `user_cost_usd` on
the company's members' `paid_by = 'company'` rows, an estimate at list prices;
the provider's bill is the real figure.

**Known edges.** The spend counts the company's current members only
(`usage_events` carries no company); the activity console's request log is
stamped with the company when it is written. A model chosen while another
admin removes its key in the same moment can leave a task on a model no key
reaches as itself; its calls then run mapped to a key's tier. One total is
shown, no spend per key.

**Measured** on the real page (`scripts/admin-ai-probe.js`, 22 checks, at
1320, 980 and 860 px), through the real gateway, adapters and aiServices
against a stand-in network (`company-ai-routing.test.js`), over HTTP
(`company-ai-admin-routes.test.js`), and against a real Postgres
(`company-ai-settings-db.test.js`: the primary-key move from a database as
production has it, the settings row, the sweep over real spend). NOT yet with
real provider keys. Needs a deploy (migration, routes, sweep) and a company
build (the page). `[route] company <id>: quick → <model> (chosen by its
admins)` and `[company-budget] company <id>: 80% of the limit (…); N of M
admin(s) emailed` are the log lines.

## Addendum (2026-11-06, phase 3): the activity console

The owner's plan for company apps, third part: "activity monitoring like Claude
Console". Admin › Activity, first in the Admin group, shows what the
organization's people did with its AI: details of requests, never what anyone
asked, dictated or recorded. The server does not keep the words, so no admin
can open them.

**What is recorded.** `company_requests`: one row per request of a company's
member. A row holds:
- the feature, and the model that did most of the work;
- the key it ran on (`paid_by`, the provider), tokens in and out, and the
  company's spend at list price;
- how long it took, and when the first words came;
- how it ended: `ok`, `warn`, `error` or `stopped`, with our server's code and
  sentence (at most 200 characters);
- the app's version and platform;
- the organization's data sources it asked (name, tool, time, ok, error).

Each row is stamped with the company when it is written, and kept 120 days (a
daily prune, under the job lock).

`companyActivity.track(feature)` goes in front of `/api/ai/command`,
`/quickdot` and `/chat`, before `withLlmAuth`, so refusals are recorded too.
It also fronts `/transcribe` (dictation clean-up), `/log-dictation`
(dictation), and a meeting's `/summarize` and `/:id/resummarize`.
`usageMeter.meterLLM` and the data-source tools add to the row through the
request's context. How a request ended is read from what the route sent, so
no error path has to remember it:
- an HTTP status of 400 or more, or an SSE `error` event before any text, is an
  error;
- an `error` after the answer began, a data source that failed, or a meeting
  saved without its notes, is a warning;
- a request closed before its end is "stopped".

Nothing is recorded for anyone outside a company.

**The app tells its version.** A company's app sends `x-qm-app` ("1.0.15
darwin") and `x-qm-update` (`none`, `downloading`, `downloaded` or
`failed`, with the version) on every request: `main.js` and
`ipc/updater.js`, through `apiClient.setClientInfo`. QuickMind's own app sends
neither. `companyGate` keeps both on `company_members` with when the person was
last seen, at most every 5 minutes each. The page reads them as:
- "Can't update": the last update failed to install;
- "Update ready": the update is downloaded;
- "Not the newest": an older version than the one in the company's feed
  (`companyDownloads.latestVersion`, from `latest.yml`).

**Admin changes.** `company_audit`: every change an admin makes through
`routes/enterprise.js`, written by whom, when, and in a sentence of our own
("Added the Anthropic key …7f2c", "Screen context: Off for everyone (was …)").
That covers keys, models, the budget, policies, data sources, invitations,
roles, removals, joining by domain, and exports. A key or a secret is never in
it, and recording never stops the change it describes.

**Reading**, for admins only and always for their own organization:
- `GET /api/enterprise/activity`: the Overview.
- `/activity/people`: each member's numbers and app, and the open invitations.
- `/activity/requests`: the log, 50 at a time. It filters by result (all,
  errors, warnings and errors), feature, model and person. The search matches
  a name, an email, or a request's id or its first characters. The cursor keeps
  microseconds, so two rows in one millisecond are never skipped between pages.
- `/activity/changes`: admin changes.
- `/activity/export`: CSV of the log (with its filters) or of the people. Cells
  a spreadsheet would read as a formula are written as text, the file starts
  with a byte-order mark, there are at most 60 exports an hour, and each
  export is itself an admin change.

A range is today, 7 days, this month or 90 days, on the admin's clock (its
IANA zone; one Postgres does not know is UTC). It applies on every tab, Admin
changes included. A range is compared with the same stretch one step back:
yesterday by this time, last month so far, the 7 or 90 days before. Today's
chart is by the hour.

**The page** is `src/overlay/admin-activity.js`, with its view as pure
functions and the controller beside them. It has four tabs:
- **Overview**: six totals, requests per day (or per hour) with a tip on each
  bar and Show as table, requests by feature, spend by model (requests by
  model when nothing was spent on the organization's keys), the most active
  people, and what needs attention, each item leading where it is fixed. What
  needs attention: a data source failing today, apps that can't update, a key
  rejected or out of credit, and the budget's pace.
- **By person**: search, role and app status filters. Each person's details
  show requests, spend, response time, errors, features, the app and what to
  do about it, and "See … 's requests".
- **Request log**: one row per request. Its details give when, who, the app,
  the model, the key it ran on, tokens, spend at list price, the time and the
  first words, data sources, what happened, and the privacy line. "Live ·
  today" refreshes it every 15 seconds while it shows today and the page is
  open and in sight.
- **Admin changes**.

Export CSV saves through a save dialog in main
(`ipc/enterprise.js` `enterprise:activity-export`): the server's file, byte for
byte, under the name it gave, cleaned. The page's column is 1180 px, not the
app's 960 (`--content-col`, for that view only). Below 760 px, a table drops
the columns the details panel also shows, so how a request ended is never
scrolled off the side. The feature id `command` reads "Commands".

**Known edges.**
- Not tracked yet: live meeting notes, Keep and memory import.
- Work done after the answer (memory extraction) is not in the row.
- A person's own settings (screen context and the rest) are not reported.
- Spend is an estimate at list prices, and requests on the AI included with
  the license show no spend.
- The app's version is known only from its next request on a build that sends
  it. Older builds show "Not reported yet".

**Measured.** No AI or provider calls were needed:
- `company-activity.test.js`: the tracker, its reading of SSE and JSON, the
  CSV.
- `company-activity-db.test.js`, on a real Postgres: rows, the Overview, the
  comparison window, hours, people, pages to the microsecond, the request-id
  search, CSV, admin changes in a range, the prune.
- `company-activity-routes.test.js`: admins only, their own organization, the
  filters cleaned, the CSV a download and an admin change, the range on admin
  changes.
- `client-info-headers.test.js`, `client-activity-export.test.js` (a character
  split between two pieces of the CSV stays whole: red on the old decoding)
  and `update-report.test.js`.
- `admin-activity.test.js` (23) and `activity-export-ipc.test.js` (6).
- `scripts/admin-activity-probe.js`: the real page, 29 checks at 1440, 900 and
  720 px. Its sample (`scripts/fixtures/activity-sample.js`) is also what
  `npm run preview:activity` (desktop/) serves: the real page in a browser,
  opened at Admin › Activity, answering from the sample as the server would,
  to look at and click through with no server, account or company build.

NOT yet on a deployed server or a company build. It needs a deploy
(migrations, the tracker, the routes) and a company build (the page, the
headers). The check is that a member's command shows in the Request log within
seconds. `[activity] request not recorded for company …` and
`[audit] company …: "…" not recorded` are the failure lines.

## Addendum (2026-11-07): with screen context off, nothing offers it

The owner, on a company build with screen context off: the chip "should not be
visible on the strip and on the overlay main chip"; the pill's middle button
"shouldn't be changing the middle icon that shows which app I'm focusing on …
It should just be the open-to-strip option"; the command button "shouldn't
have any blue button behind the icon"; and the chip's menu "I can't scroll. I
can't do anything. It's, like, frozen."

**No chip while it is off.** A company's app shows the Screen Context chip, in
the strip and in the main window's composer, only while screen context is on
for that person (`screen-context-menu.js` `showsScreenChip`, read by
`src/strip/app-context.js` and `src/overlay/context-picker.js`), locked or not.
The app in front is then no chip of its own; an app the person pinned still
shows, as a pin. Someone the admins left free turns it on in Settings ›
Assistant, and the chip comes back with it. The menu therefore opens on "on":
Turn off, or "Set by your admin". This replaces "Screen Context · Off" from the
addendum above. QuickMind's own app keeps its one-click chip, dimmed when off.

**The pill's middle button** wears the app in front by the same rule, restated
in `floating-btn.js` (`_pillShowsFocusedApp`, a page script, held equal by
`enterprise-screen-off.test.js`): off in a company's app, it shows its own
"open the strip" glyph, the one it shows when it knows no app.

**The command button** is the company's logo with nothing behind it: the
company stylesheet in `brand-preload.js` clears the blue and its glow
(`.pill:not(.mtg-controls) .btn-ai`), and a meeting's Stop keeps its look.
QuickMind's own app keeps its blue button.

**The frozen menu.** The open strip's window is click-through wherever the
page says the mouse is not over the strip (`strip-init.js` asks main on every
move), and "over the strip" was a list of selectors. The menu is added to
`<body>`, outside `.strip`, and was not on it, so every click and scroll over
it went to the app behind. The list is one module now
(`src/strip/takes-mouse.js`), with the menu and the draft card's ▾ (the same
fault, earlier); the menu is also `no-drag`, since the strip's header drag
region swallows the mouse under anything painted over it. Anything the strip
adds to `<body>` must be listed there.

**Measured.** `scripts/company-policy-probe.js` on the real pages with the real
mouse (36 checks): each of the four red on the old code (the chip present, the
app icon in the pill, the blue button, `setIgnoreMouse(true, true)` over the
menu), QuickMind's own app the same on both. `enterprise-screen-off.test.js`
(14) pins the rules and the wiring. Needs a company build.

**The + menu froze too, for another reason.** Then, on the + menu: "when i
open this menu, the whole app just freezes. i cant scroll, can do anything",
on a Mac and on Windows (where it stayed half drawn, listing only the
displays), and only in a company's app.

The first fix went after the wrong cause. The settings store
(electron-store 8, i.e. conf 10) does read and parse its whole file on every
`get`, and `lib/companyPolicy.js` asked it three times per question in a
company's app, on every MagicDot wheel event and click anywhere on the
computer (`ipc/magicDot.js`) and every list the + menu loads (`ipc/strip.js`):
20 ms a question at 5 MB, measured with the real store. The switches' inputs
now come from one parse, kept until the file changes (one `stat`: size, time
and inode; conf writes a new file into place) or anything writes through the
store; `company-policy-store-reads.test.js` counts 1,140 file reads for one
scroll's worth of questions before and at most 1 now. That stays (never put a
`store.get` on a per-event path), but the tester's settings file was 0.0 MB
(the startup line now gives its size), and the menu froze the same after it.
An earlier check of the real page with the company's preload had passed
because its list held no tab that says QuickMind.

The cause was `brand-preload.js`. It rewrites QuickMind in attributes
(title, aria-label and the rest), and it wrote an attribute back whenever the
value matched `/quick\s?(mind|dot)/i`, whether `rewrite()` changed it or not.
Writing an attribute, even to the value it has, is a mutation, and the
preload's own observer hears it. A value that matches and that `rewrite()`
leaves alone, "tryquickmind.com" (lowercase, inside a word), was written back
forever: the page's thread never came out of the observer, so it ran no code,
drew no frame and took no click until the app quit. The + menu met one in the
tester's own Chrome tabs: "QuickMind Admin" is short enough that the menu
adds its site, and the row's title read "QuickMind Admin — tryquickmind.com".
Their log shows it as every open after the first saying "revealed (timeout)"
and none loading the app list again. A button's `value` looped the same way
(setting it sets its attribute). Any window of a company's app could freeze
like this on such a value (a source link's title, a note's name); the + menu
is where the tester met it.

Now only a change is written, and each run of the observer drops the records
its own writes queued (`mo.takeRecords()`); either one ends the loop alone.
Anything the brand script writes must be idempotent.
`brand-preload-settles.test.js` runs the real preload on every value of that
kind in every attribute it watches: red on the old preload (the observer at
its 200-run cap every time), green now. `scripts/context-picker-reopen-probe.js`
opens the real menu in real Electron, in the window the app makes
(`lib/contextPickerWindow.js`), with the brand script loaded as `main.js` loads
it and the tester's apps and tabs: with the old brand script the page never
answers again after the first open; with the new one every open answers,
draws, loads the list and takes a click, and QuickMind's own app is the same
as before. `.github/workflows/context-picker-reopen-probe.yml` runs all three
on Windows and a Mac.

## Addendum (2026-11-08): no meetings and no MagicDot in a company's app

The owner: "company apps only will have the quickdot and meetings removed.
including the whisper.cpp models from the package and libraries. so for
enterprise, remove that. remove the need of it, and remove the libraries that
come with it. quickdot and meetings. keep notes and transforms. for
transforms, just remove the quickdot options. keep the custom transforms."
QuickMind's own app is unchanged.

**One list.** `desktop/lib/companyFeatures.js`: `has('meetings')` and
`has('quickDot')` are false in a company's app (`brand.isEnterprise()`, so a
generic enterprise build too). The brand carries the list to every page as
`off` (`lib/brand.js`), `brand-preload.js` hides every element marked
`data-qm-feature="<name>"`, and `src/shared/company-features.js`
(`featureOff`, `viewOff`) is for what a page decides in code. A new way into
either feature needs only the mark.

**Meetings: no recorder at all.** `main.js` takes its meetings module from
`companyFeatures.meetingsIpc()`: the recorder (`ipc/meeting.js`) in
QuickMind's app, `ipc/meetingOff.js` in a company's. That one answers every
channel the pages ask the recorder ("no meetings": an empty list, a count of
0, Record refused) so no page meets "No handler registered", and exports the
recorder's calls, which the tray, the updater, sign-out and Wipe all data now
take through `meetingsIpc()` too. Nothing listens for a call starting, reads
audio, or loads the engine. Thirty seconds after start it removes what
meetings left in the app's own data folder from builds before this one: the
speech models the engine downloaded (`whisper-models`, hundreds of MB), the
voiceprints (biometric, ADR 0016; their Settings row is gone, so nobody could
delete them any more) and the diagnostic bundles (the far end's audio and the
transcripts). A meeting whose notes were never saved (`pending-meetings`) is
the person's own words and stays; its count is logged. Recorded meetings on
the server are untouched and no longer shown.

**MagicDot: no dot, the prompt list kept.** A custom Notes transform is a
QuickDot prompt (ADR 0041), so `ipc/magicDot.js` registers the list
(`registerPromptList`: get, save, save-checked, delete, reset) in every app,
then returns before the dot in a company's app: no selection watch on every
mouse-up and key (uiohook is never loaded for it), no window, no preset
hotkeys taken from other apps, no right-click presets
(`state.listQuickDotPresets` is never set). The company-app branches the dot
had for the admins' MagicDot switch are gone with it, and the switch leaves
Admin › Policies (the server keeps its column). Notes' transforms work as
before; every word about QuickDot in their menu and dialog is marked and
hidden ("Make your own."), and their save and delete messages leave it out.
On the admin pages the quick task is "Note transforms" and the long one "Long
documents"; the activity console calls the `/quickdot` feature "Note
transforms".

**The pages.** Hidden: the Meetings and QuickDot pages (a request for either
lands on Home), Home's meetings card (three numbers, not four), the Quick Dot
and Voice profiles rows, the strip's record button, meeting pill, notes view
and QuickDot switch, the three + menus' Meeting Notes, the strip history's
meetings, Insights' meetings card, the Help guides and release notes about
them, the shortcuts sheet's QuickDot hotkeys, the onboarding slide
"Meetings, remembered." and the tour's meetings step and record button, and
the tray's and Dock's meeting items, calendar and countdown (nothing is
fetched for them). Sentences that mention meetings in passing (permissions,
Help answers, the daily brief, Chats' delete) say what is there instead.

**The package: no engine.** `scripts/company-build.js` leaves out every
`extraResources` entry that lands in `whisper-transcriber`, `whisper-models`
or `mac-transcriber` (`MEETING_ENGINE_RESOURCES`: the whisper.cpp helper with
onnxruntime, sherpa-onnx and transformers.js, its models, the Mac
transcriber), and the Info.plist asks for no Speech Recognition or call audio.
`build:mac:company` / `build:win:company` are QuickMind's build scripts
without staging the engine (`company-build.test.js` holds them so), and
`enterprise-build.yml` and `release-mac.js --company` use them, without the
engine's caches or its two gates (`COMPANY_RELEASE_GATES`). Each job fails if
any of it is in the package. QuickMind's own build still stages and requires
all of it.

**The assistant.** A member's request gets no meeting records, no meetings
index and no meeting lookups (`routes/ai.js` `_meetingsHere`,
`runSteps({ meetings: false })`, which neither offers nor runs
`searchMeetings` / `readMeeting`), and `companyPrompt` drops the guide's
QUICKDOT and MEETINGS blocks and the overview's lines, and rewords the rest
(`FEATURE_PHRASES`, each held to the sentence it rewrites).

**Measured.** `company-no-meetings.test.js` (24) drives the real
`ipc/magicDot.js` against a stand-in Electron in both apps, the real
`meetingOff` against the preloads' channels and a data folder, the pages'
marks, Help, the transforms menu and the tray; three of its checks turned red
with the fix taken out. `scripts/enterprise-brand-probe.js` on the real pages:
no Meetings or MagicDot in the sidebar, three numbers on Home, a request for
the Meetings page lands on Home, Policies with two switches. Needs a deploy
and a company build; the first company build's "Verify the meeting engine is
not in the package" step is the measurement for the package.

## Addendum (2026-11-09): the Admin group keeps up; the Windows icon is the logo

**The Admin group without a restart.** A tester, an admin: "he was not able to
see the admin section on the navbar. Only after he killed the app and restarted
it did it begin to show up." The main window asked who is an admin once, when
its page loaded (`src/overlay/organization.js` `revealAdminNav`), and an ask
that failed counted as "not an admin". The window outlives that answer: a
launch at sign-in to the computer opens it before the network is up, a sign-in
reuses the open window (`createOverlayWindow` shows the one there is, and the
page is not reloaded), and an admin can be made one while it is open. Now a
failed ask is asked again in 5, 15 and 45 s, then every 2 minutes, and leaves
what is shown as it was; the window coming to the front asks again (at most
every 20 s); a sign-in (`clear-user-data`) hides the group until the person
signing in is asked about. Made a member while it is open, the group goes, and
an Admin page on screen gives way to Home. `admin-nav-recheck.test.js` runs the
real module through each of these (every check red without the change).

The same day, "as they go back to the app, the admin section disappeared … only
appeared again when they quit and reopened": the same one ask, made when nobody
was there. Once an update is down, the updater restarts the app silently while
the person is idle or the screen is locked (`lib/updateRestart.js`), and it
comes back looking as it was; company builds went out several times a day that
week. An ask made then, with the machine locked or the network back a moment
later, failed, and the old page hid the group for good. Now coming to the front
after an ask that failed asks again at once (3 s apart at most), instead of at
the next retry, up to 2 minutes off.

**The Windows icon is the logo itself.** "The app icon has a black border
around it … i do not want to see a black border around the app icon when on the
bottom of the apps running like on windows, and on the running apps as a tray."
Both companies' builds had logged `icon on #16181d, inset 16%`: their logos are
light and drawn on transparency, so `artPlan` put them on a near-black tile
with 16% of it all round, the Mac's kind of icon, and Windows showed that tile
on the taskbar and in the tray. macOS draws every app icon on its tile (and
macOS 26 puts one that is not on a grey one), so the Mac's art is unchanged.
Windows draws an icon as it is, so there (`scripts/company-build.js`,
"Windows: the logo itself"):

- a logo on transparency is the icon: no tile, its empty margin trimmed, about
  88% of the frame where it had 46 to 64%;
- a logo with its own background keeps the tile, which is that background;
- a logo that would all but vanish on one of the taskbar's two colours (60% of
  it under 1.5:1 against Windows 11's light `#f3f3f3` or dark `#202020`; a
  white logo on a light taskbar is what the tile was there for) gets a thin
  edge that follows its shape, in the OTHER taskbar's own colour at 60%: a
  grey outline on the taskbar that needs it, that taskbar's exact colour on
  the other, so nothing to see there. A black edge, tried first, left a faint
  dark ring on the dark taskbar (40 pixels at 16 px, now a check);
- every size Windows asks for at 100 to 200% (16 to 256, fifteen of them) is
  drawn at its size into `icon-win.ico`, which electron-builder takes as it is
  for the exe, its shortcuts and the installer. It made a one-picture .ico from
  the PNG before, and Windows shrank that for the small slots itself. The
  invisible pixels carry the logo's colour (a canvas stores them black), so a
  shrink that ignores transparency puts no grey ring back;
- the app ships the .ico as `company-icon.ico`, and the tray takes it as it is
  (`brand.appIco`, `windowManager.createTray`), as QuickMind's own tray does,
  so Windows picks the size drawn for the screen's scaling. A build from before
  has only the PNG and keeps the old way.

The installer's pages are white, so the logo keeps its tile there.
`scripts/ico.js` is the one .ico writer (QuickMind's own
`generate-win-icons.js` uses it, byte for byte the same files).
`company-icon-windows.test.js` runs the real art and electron-builder's own
converter: red on the old build (212,148 solid dark pixels around the logo, the
logo at 46% of the width), and each rule red with it taken out (a white logo
alone measures 1.11:1 on the light taskbar; without the colour in the invisible
pixels, 49 grey pixels ring the logo at 30 px). The build logs which way it
went (`Windows icon: the logo alone, no tile, with a thin #202020 edge (it would vanish on a light taskbar)`). Not yet
seen with the two companies' real logos (the cloud session cannot reach the
API): a company build is the measurement. Needs a company build.

**The first Mac builds after it** (company build #23, the same day). Both
Windows installers built and published; both Macs failed. GOFSCO's app was
signed and notarized, then "Verify the meeting engine is not in the package"
found `NSAudioCaptureUsageDescription` in its Info.plist: `companyConfig` had
left it out of `extendInfo`, but since Electron 43 Electron's OWN Info.plist
carries that key, and electron-builder starts from it. The afterPack hook now
takes the meeting-only keys out of a company app's Info.plist
(`company-build.js` `stripMeetingInfo`, only when `Resources/company.json` is
there), before its real-signing return, so the signature covers the plist as it
ships; nothing in a company's app captures system audio (its meetings answer
"no meetings"), so nothing asks without the sentence. MODHS's failed in signing:
`codesign --timestamp` on one `locale.pak`, "A timestamp was expected but was
not found". electron-builder signs file by file, each call asking Apple's
timestamp server, so one unanswered request failed the build. `build:mac` and
`build:mac:company` now put `scripts/codesign-retry/` first on PATH: its
`codesign` passes every call through and runs one again (5, 10, 15, 20 s apart,
5 tries) only when the error is a timestamp miss; QuickMind's own Mac builds get
it too. `company-mac-build.test.js` drives the real hook and the real shim
against stand-ins (red without each fix).

## Addendum 2026-11-12: deleting a company, with its people's accounts

"Delete the other companies and their licenses … delete those accounts." The
License Manager could pause a license, never delete a company. Now a company's
page has **Delete company**: staff type its name, see every member listed with a
box (all ticked), and untick anyone to keep as an ordinary account.
`DELETE /api/admin/companies/:id` (`companies.deleteCompany`) first deletes the
ticked accounts, each through `server/accountDeletion.js`, then the company row,
which takes its license, members, invitations, keys, data sources and their
tokens, policies, AI settings, Microsoft app and activity (every table
references it `ON DELETE CASCADE`). Nothing happens on a wrong name, and only
the company's own people can be deleted with it.

`accountDeletion.js` is now the ONE path an account is deleted by: "Delete my
account" (`DELETE /api/auth/account`) uses it too. Its order is the old route's:
billing first and fail closed (an account whose subscription cannot be ended is
not deleted, and the company delete reports it as kept), then every row of the
person's (cascade), then what Redis holds, then the sign-in identity in GoTrue.
`account-deletion.test.js` runs it against stand-ins;
`company-delete-db.test.js` deletes companies on a real Postgres built by the
boot migrations.
