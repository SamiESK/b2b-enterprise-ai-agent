# b2b-enterprise-ai-agent

Last updated: 2026-12-04 08:40 UTC

The enterprise AI agent: the server, the desktop app each client's people use
(white-labelled with the client's name and logo), the client folders, the
company servers we run, and the on-prem install a client runs itself.

Forked from QuickMind on 2026-12-01 and independent of it from then on: this
repository builds, tests and deploys from its own code. A fix made in
QuickMind does not arrive here (or the other way round) unless it is copied
across.

## Layout

```
server/            the API (Node/Express): AI, memory, integrations, licenses
desktop/           the desktop app (Electron); a client's app is a build of it
admin/             the License Manager (staff page: companies, licenses, on-prem servers)
clients/
  gofsco/          client.json, logo.png            on-prem (GOFSCO's own machine)
  modhs/           client.json                      cloud (a server we run)
infra/
  host/stack/      the server stack: API, GoTrue (sign-in), Postgres, Caddy
  selfhost/        laid over it for a company server we run (adds TEI, monitoring)
  onprem/          laid over that for a client's own machine: qm-onprem, self-signed cert
docs/              ADRs, runbooks, product-notes.md (the background to the code)
product/           the business side: features, briefs, PRD, BRD, marketing, user guides
daily-work/        how the two teams work together; the log of installs and releases
scripts/clients.js the one reader of clients/
tests/             client tests (npm test runs them with the server's)
.github/workflows/
  ci.yml           lint, server + client tests, desktop tests (every push)
  release.yml      Release: on a version tag, tests, server + on-prem images, GitHub release
  promote.yml      Promote: a client's version changed → deploy (cloud) and build its app
  apps.yml         Company app: a client's Windows/Mac app (called by promote; by hand = test build)
  image.yml        On-prem test image: a dev commit as bytecode, for a retest on a server
  mac-runner-retry.yml, *-probe.yml   Mac job retries, desktop checks on real machines
```

## Branches, versions and environments

- **`dev`**: the only permanent branch; all code lands here by pull request.
  Merging into `dev` deploys nothing to any client.
- **Version tags** (`v1.9.0`, or `v1.9.0-rc.1` for a release candidate): a
  release, cut from `dev`. A tag builds the server image, the on-prem image and
  a GitHub release, once (`release.yml`). A tag never moves.
- **`release/1.8`**: only while a client on an older version needs a fix;
  deleted when no client runs it.
- **GitHub Environments**, two per client: `<client>-test` and `<client>`
  (live), each with that client's secrets and settings; the live one has an
  approval rule. GitHub's Environments page shows what each one runs.

A client runs the versions its `clients/<client>/client.json` names. Changing
one by pull request is a promotion (`promote.yml`): a cloud client's server is
deployed, and the client's app is built from that tag (published to its update
feed only for `live`). `live` only takes a final version that was that client's
`test` version first. An on-prem client's operator installs the version with
`sudo qm-onprem update <version>`.

Work on a short-lived branch (e.g. `gofsco/data-classification`), open a pull
request into `dev`. The full workflow, with hotfixes and on-prem staging, is
[docs/runbooks/release-workflow.md](docs/runbooks/release-workflow.md).

Every pull request adds an entry to [CHANGELOG.md](CHANGELOG.md): what changed,
which client asked for it, and what it needs (a server update, an app update,
a setting).

The steps from a reported problem to production, with the GitHub tool used at
each step, are in [daily-work/change-workflow.md](daily-work/change-workflow.md).
Every install and release is recorded in
[daily-work/actions-log.md](daily-work/actions-log.md). A pull request that
changes a README sets its **Last updated** line.

## A client

`clients/<slug>/client.json`:

| Field | Meaning |
|---|---|
| `name` | What the client's people see (the app's name) |
| `companyId` | The company's id on its server (License Manager → the company) |
| `edition` | `cloud` (we run its server) or `onprem` (its own machine) |
| `api` | The server its app talks to |
| `versions.test` | The version its test stage runs (a tag, `-rc` allowed; `null` = none yet) |
| `versions.live` | The version its people run (a final tag; `null` = none yet) |

Optional: `logo.png` (baked into the app; required on-prem) and
`server-cert.pem` (the on-prem server's self-signed certificate, which the app
pins; public, safe to commit).

**A change only one client asked for:** settings and branding go in its
folder. A new feature is built here behind a switch, on for that client.

**A new client:** add its folder (versions `null`), run `npm run check`, and
create its two environments (`<client>-test`, `<client>`) in Settings →
Environments. Then promote a version to its test stage.

## Setup (once)

In this repository's **Settings** unless it says otherwise. Paste values
straight into GitHub, never into a chat or a screenshot.

1. **Repository secrets:**
   - Windows signing: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
     `AZURE_CLIENT_SECRET`, `TRUSTED_SIGNING_ENDPOINT`,
     `TRUSTED_SIGNING_ACCOUNT`, `TRUSTED_SIGNING_PROFILE`
   - Mac signing: `APPLE_CSC_LINK`, `APPLE_CSC_KEY_PASSWORD`, `APPLE_ID`,
     `APPLE_APP_PASSWORD`, `APPLE_TEAM_ID`
   - The app's public settings: `CLIENT_ENV`
   - Update feeds: `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
   - Optional variables: `MAC_RUNNER`, `XCODE_VERSION`
2. **Environment `modhs-staging`** (Settings → Environments): variables
   `SERVER_HOST`, `SERVER_DOMAIN`, `SERVER_SSH_USER`, `TEI_MODEL`,
   `EMBEDDINGS_DIMS`, `R2_ENDPOINT`, `R2_BUCKET`; secrets `SERVER_SSH_KEY`,
   `SERVER_SSH_KNOWN_HOSTS`, `SERVER_SETTINGS`. docs/runbooks/company-server.md
   says what each is.
3. **Image packages** (GitHub → your profile → Packages): for
   `quickmind-api` and `quickmind-onprem`, Package settings → Manage Actions
   access → add this repository with **Write**. Make `quickmind-onprem`
   **Public** so an on-prem server can `qm-onprem update`. (The names change
   with the product's new name; GOFSCO's server pulls `quickmind-onprem` until
   then.)

Then run each workflow once from `dev`: **CI** runs by itself; then
**On-prem image**, **Deploy company server**, **Company app** (modhs).

## Checks

```
npm install && npm run lint && npm run check && npm test
cd desktop && npm install --ignore-scripts && npm test
```

## Never in this repo

Passwords, API keys, license keys, server settings: GitHub secrets only, one
environment per server. A client's certificate (public) and logo are fine.
