# A company's test run (enterprise, stage 1)

Why it is built this way: ADR 0037. This page takes one company from nothing to
people using its own app: QuickMind sets the company up, builds its app, puts
the app in Google Drive, and invites the company's admin. The admin invites the
rest of the team from inside the app.

## Once, before the first company

1. **Deploy.** The server side is on `qm-b2b`. It reaches production through
   `main` like everything else (CI, then `deploy-api.yml`). The migrations add
   three tables (`companies`, `company_members`, `company_invites`) and change
   nothing for anyone outside a company.
2. **Settings on the API** (the host's environment / Secrets Manager):
   - `ADMIN_API_TOKEN`: the admin dashboard's token. The License Manager asks
     for the same one. It must be at least 32 characters
     (`openssl rand -hex 32`).
   - `AUTH_SERVICE_KEY`: the auth server's admin key. Production did NOT have
     one (it was left out after Supabase, `infra/terraform/variables.tf`), and
     sign-in by code needs it to create the person's account and session:
     without it the code checks out and the app says "Sign-in is not available
     right now". It is a `service_role` token signed with the GoTrue secret;
     this makes one and stores it without printing either (then run Deploy
     API so the host re-reads its settings):

     ```
     node -e "const {execFileSync:x}=require('child_process'),c=require('crypto');const r=['--region','us-east-1'];const s=x('aws',['ssm','get-parameter',...r,'--name','/quickmind/production/gotrue/GOTRUE_JWT_SECRET','--with-decryption','--query','Parameter.Value','--output','text']).toString().trim();const b=o=>Buffer.from(JSON.stringify(o)).toString('base64url');const n=Math.floor(Date.now()/1e3);const h=b({alg:'HS256',typ:'JWT'})+'.'+b({role:'service_role',iss:'quickmind',iat:n,exp:n+315360000});const k=h+'.'+c.createHmac('sha256',s).update(h).digest('base64url');x('aws',['ssm','put-parameter',...r,'--name','/quickmind/production/api/AUTH_SERVICE_KEY','--type','SecureString','--overwrite','--value',k],{stdio:'ignore'});console.log('Stored AUTH_SERVICE_KEY (role service_role, 10 years).')"
     ```

     Without it the app now refuses at the email step instead of sending a
     code that cannot work.
   - `ENTERPRISE_MAIL_FROM` (optional): an address on a domain verified in
     Resend that does not say QuickMind, for example
     `noreply@workspace-mail.com`. Without it, invitation and sign-in emails
     carry the company's name but come from `noreply@tryquickmind.com`.
3. **GitHub:** the workflow uses the release secrets `auto-update.yml` already
   has: `APPLE_*` for the Mac and `AZURE_*` / `TRUSTED_SIGNING_*` for Windows,
   `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` for the update feed, plus
   `CLIENT_ENV` and the `CLIENT_AUTH_URL` variable. Nothing new.

## For each company

1. **A Google Drive folder.** Make one for the company and share it as "Anyone
   with the link can view". Copy its link.
2. **License Manager:** `https://tryquickmind.com/qm-lic-z5grvycd36mj7y.html`.
   Paste the admin token, then click **New company**:
   - *Name shown in the app*: the one name the company's people will see
     everywhere ("Acme"). Letters, numbers, spaces and `& ' . , - ( )` are
     fine; `\ / : * ? " < > |`, a backtick and `$` are not (an app's name
     cannot carry them).
   - *Logo*: a square PNG, 512 × 512 or larger. It becomes the app icon, the
     installer's pictures and the mark in the app.
   - *Email domains*, *Seats*, *License ends on*.
   - *Admin emails*: the company's admin.
   - *Download link*: the Drive folder.
   - Untick **Email the admins their invitations now**. The folder is still
     empty.

   Create it. Copy the license key it shows (shown once; a per-company app does
   not ask for it, but keep it). Open the company and copy its **id**.
3. **Put it in the build's dropdown, once.** In `desktop/`:
   `npm run company:add -- <id>`. It reads the company's name from the API and
   adds it to `.github/enterprise-companies.json` and to the workflow's company
   dropdown (GitHub's dropdowns list only what the workflow file says). Commit
   both files and push to main. Until then a build can still be run by typing
   the id in the workflow's second box.
4. **Build the app.** GitHub → Actions → **Company app (enterprise build)** →
   Run workflow → pick the company (or **All companies**: a pair of jobs per
   company), **both**. The Mac half takes the longest (notarization). If the
   company has no logo, its build stops at the first step and says so.
   The run publishes the build to the company's own update feed,
   `companies/<id>/` in the update bucket, and its summary prints two links
   that never change: `…/companies/<id>/download/windows.exe` and
   `…/download/mac.dmg`, always the newest build.

   **When the Mac job never starts** (it waits for a GitHub Mac runner and is
   cancelled after 15 minutes; GOFSCO's run #7, 2026-11-04), build the Mac
   half on a Mac, signed and notarized, and publish it to the same folder:
   `npm run release:mac -- --company <id>`, then
   `npm run publish:mac -- --company <id>` (in `desktop/`; the one-time setup
   and what each checks: `docs/MACOS-RELEASE.md`, "A company's own app"). It
   takes the Windows half's number, so both halves carry one version.
5. **Into Drive.** On the finished run's page, under Artifacts, download
   "Acme (Mac)" and "Acme (Windows)" (each is a zip holding the installer).
   Put `Acme-<version>.dmg` and `Acme-Setup-<version>.exe` in the folder. The
   run keeps them only as long as the repo's artifact retention (3 days now:
   Settings → Actions → General → Artifact and log retention). Or skip Drive
   and use the two links from the summary as the company's *Download link*:
   they never go stale.
6. **Invite the admin.** License Manager → the company → the admin's
   invitation → **Send again**. That sends it for the first time. The email is
   in the company's name, with a "Download the app" button that opens the
   folder. With no *Download link* set, it offers "Download for Mac" and
   "Download for Windows" instead, the fixed links above, each once a build
   has put it there (ADR 0037 addendum, 2026-11-05).

## What the admin sees

Install, open "Acme". The first screen is **Sign in to Acme**: the work email,
then a 6-digit code from an email in the company's name. No password. Then the
permissions, a short tour of the pill and MagicDot, and, for admins only,
**Invite your team** (emails, one per line). After that it is the app, with the
company's name and logo. Settings → **Organization** has the people,
invitations, roles, "anyone with an @acme.com email can join", the AI key and
the organization's **Data sources** (`organization-data-source.md`). Settings
→ **Connect** has Google and, under "From Acme", those data sources.

The team gets the same email, downloads from the same folder, and signs in the
same way. Nobody sees plans, prices or credits.

## Checking it

- `GET https://api.tryquickmind.com/api/enterprise/companies/<id>/brand` shows
  the name the build will use.
- In the app's log: `[brand] company app: Acme`, `[protocol] a company's app
  leaves quickmind:// to QuickMind` and `[updater] feed of the company:
  …/companies/<id>/` (a build from before company feeds says `[updater]
  auto-update disabled: this build has no update feed`).
- A seat is taken when someone joins, and an open invitation holds one too.
  The License Manager shows both.

## Changing things later

- **Seats, end date, pause:** License Manager. They take effect within 30
  seconds, with no new build.
- **The organization's own AI keys and models:** its admins set them in their
  app, Admin › AI models & keys (a company build from 2026-11-06 or later;
  earlier builds have Settings › Organization › AI key, one key). Add key on
  a provider's row (Anthropic, OpenAI or OpenRouter), paste it, tick the
  training confirmation for Anthropic or OpenAI, Check and save. The provider
  checks it first; then every member's next request whose model that key
  serves runs on it. If a key stops working (refused, out of credit), the
  requests that run on it stop until an admin replaces it or tops the account
  up and presses Check again; they never fall back to QuickMind's or to
  another key. Under Models, Automatic or a model per task; under Monthly
  budget, a limit that only emails the admins. Remove puts its requests on
  the other keys, or the included AI when it was the last. The License
  Manager shows the first key read-only (who set it, whether it works, the
  month's spend) and how many there are.
- **Seeing how it is used:** the organization's admins open Admin › Activity
  (a company build with it, and a server from 2026-11-06 or later). Overview
  has totals, requests per day, features, spend by model, the most active
  people and what needs attention. By person shows each member's numbers and
  whether their app can update. Request log has every request, how it ended
  and why, and the key it ran on. Admin changes shows who changed what.
  Export CSV saves the log or the people. It shows details only: what anyone
  asked, dictated or recorded is not kept, and no admin, nor QuickMind, can
  open it. To check it works, have a member run one command, then open the
  Request log: the row appears within seconds. A person's app version shows
  once their app runs a build that sends it.
- **Logo:** License Manager. The app's windows follow at their next start;
  the app icon and the installer change only with a new build.
- **Name:** avoid it once people are using the app. The windows follow, but the
  Dock, the menu bar and the installer need a new build, and the new build
  keeps its data under the new name, so everyone signs in again and starts
  with default settings. Permissions carry over: the app's identity comes from
  the company's id, not its name.
- **A new version of the app:** run the workflow again. Installed apps find
  it within the hour (at start, then hourly), download it in the background
  and install it the next time they start, when nobody has used them for 10
  minutes, or at "Restart now". Their people keep their sign-in and settings.
  Replace the Drive files too if Drive is the download link. The newest run
  always wins: the version is the run number, so building an older branch
  later still reaches everyone.
- **Apps built before company feeds** (GOFSCO's first builds, before
  2026-11-02) have no feed and never update. Install one new build over each
  of them by hand, once; every build after that arrives by itself.
