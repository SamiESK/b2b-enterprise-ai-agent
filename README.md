# b2b-enterprise-ai-agent

Last updated: 2026-12-03 06:15 UTC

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
daily-work/        how the two teams work together; the log of installs and releases
scripts/clients.js the one reader of clients/
tests/             client tests (npm test runs them with the server's)
.github/workflows/
  ci.yml           lint, server + client tests, desktop tests (every push)
  apps.yml         Company app: a client's Windows/Mac app
  image.yml        On-prem image: the server as bytecode, for a client's machine
  deploy.yml       Deploy company server: servers we run (MODHS)
  mac-runner-retry.yml, *-probe.yml   Mac job retries, desktop checks on real machines
```

## Branches

- **`dev`**: changes land here first. Deploys to the test servers. Never
  reaches a live client: a dev build of a client's app stays on the run's page,
  and a dev on-prem image is tagged `dev`, not `latest`.
- **`prod`**: what clients run. Merge `dev` into `prod` to release. Publishes
  apps to the clients' update feeds, and tags the on-prem image `latest`.

Work on a short-lived branch (e.g. `gofsco/data-classification`), open a pull
request into `dev`, then merge `dev` into `prod`.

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
| `feed` | Branches whose app builds go to its update feed (default `["prod"]`) |
| `servers` | GitHub environment each branch deploys to (cloud clients only) |

Optional: `logo.png` (baked into the app; required on-prem) and
`server-cert.pem` (the on-prem server's self-signed certificate, which the app
pins; public, safe to commit).

**A change only one client asked for:** settings and branding go in its
folder. A new feature is built here behind a switch, on for that client.

**A new client:** add its folder, add its slug to the `client` dropdown in
`apps.yml` (and `deploy.yml` if we run its server), run `npm run check`.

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
