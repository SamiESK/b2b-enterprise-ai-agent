# b2b-enterprise-ai-agent

Everything client-specific about QuickMind's enterprise edition: each client's
settings, the servers we run for clients, the on-prem install, and the builds
of each client's app and server image.

The **product code is not here**. It lives in
[SamiESK/QuickMind](https://github.com/SamiESK/QuickMind), and every workflow
here checks QuickMind out at the version a client runs and builds from it.

## Layout

```
clients/
  gofsco/   client.json, logo.png            on-prem (GOFSCO's own machine)
  modhs/    client.json                      cloud (a server we run)
server/
  selfhost/   a company server's stack, laid over QuickMind's infra/host/stack
  onprem/     qm-onprem: the installer a client's IT runs, self-signed cert
docs/         runbooks: company server, enterprise test run
scripts/      clients.js: the one reader of clients/
tests/        clients and stack tests (npm test)
.github/workflows/
  apps.yml     Company app: a client's Windows/Mac app
  image.yml    On-prem image: the bytecode server image
  deploy.yml   Deploy company server: servers we run (MODHS)
  ci.yml       checks on every push
```

## Branches

- **`dev`**: changes land here first. A dev build builds QuickMind's
  `staging`, deploys to test servers, and never reaches a live client: a dev
  build of a client's app stays on the run's page, and a dev on-prem image is
  tagged `dev`, not `latest`.
- **`prod`**: what clients run. Merge `dev` into `prod` to release. Builds
  QuickMind's `main`, publishes apps to the clients' update feeds, and tags
  the on-prem image `latest`.

Work on a short-lived branch (e.g. `gofsco/data-classification`), open a pull
request into `dev`, then merge `dev` into `prod`.

## A client

`clients/<slug>/client.json`:

| Field | Meaning |
|---|---|
| `name` | What the client's people see (the app's name) |
| `companyId` | The company's id on its server |
| `edition` | `cloud` (we run its server) or `onprem` (its own machine) |
| `api` | The server its app talks to |
| `core` | The QuickMind branch, tag or commit each of our branches builds: `{ "dev": "staging", "prod": "main" }`. Pin a client to a tag to hold it on a version. |
| `feed` | Branches whose app builds go to its update feed (default `["prod"]`) |
| `servers` | GitHub environment each branch deploys to (cloud clients only) |

Optional: `logo.png` (baked into the app; required on-prem) and
`server-cert.pem` (the on-prem server's self-signed certificate, which the app
pins; public, safe to commit).

**A change only one client asked for:** settings and branding go in its
folder. A new feature is built in QuickMind behind a switch, and turned on for
that client.

**A new client:** add its folder, add its slug to the `client` dropdown in
`apps.yml` (and `deploy.yml` if we run its server), run `npm run check`.

## Setup (once)

All of these are in this repository's **Settings**, except step 1's key.

1. **Read access to QuickMind.** Make a key pair
   (`ssh-keygen -t ed25519 -f quickmind-deploy -N ""`). In **QuickMind** →
   Settings → Deploy keys, add `quickmind-deploy.pub`, read-only. Here, add the
   private key as the repository secret `QUICKMIND_DEPLOY_KEY`.
2. **Repository secrets**, the same values as QuickMind's:
   - Windows signing: `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
     `AZURE_CLIENT_SECRET`, `TRUSTED_SIGNING_ENDPOINT`,
     `TRUSTED_SIGNING_ACCOUNT`, `TRUSTED_SIGNING_PROFILE`
   - Mac signing: `APPLE_CSC_LINK`, `APPLE_CSC_KEY_PASSWORD`, `APPLE_ID`,
     `APPLE_APP_PASSWORD`, `APPLE_TEAM_ID`
   - The app's settings: `CLIENT_ENV`
   - Update feeds: `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
   - Optional variables: `MAC_RUNNER`, `XCODE_VERSION`
3. **Environment `modhs-staging`** (Settings → Environments), copied from
   QuickMind's: variables `SERVER_HOST`, `SERVER_DOMAIN`, `SERVER_SSH_USER`,
   `TEI_MODEL`, `EMBEDDINGS_DIMS`, `R2_ENDPOINT`, `R2_BUCKET`; secrets
   `SERVER_SSH_KEY`, `SERVER_SSH_KNOWN_HOSTS`, `SERVER_SETTINGS`.
4. **Image packages.** On GitHub → your profile → Packages, for both
   `quickmind-api` and `quickmind-onprem`: Package settings → Manage Actions
   access → add this repository with **Write**. Make `quickmind-onprem`
   **Public** so an on-prem server can `qm-onprem update`.
5. **Default branch:** `dev` (Settings → General).

Then run each workflow once from `dev`: **CI**, **On-prem image**,
**Deploy company server**, **Company app** (modhs).

## Never in this repo

Passwords, API keys, license keys, server settings: GitHub secrets only, one
environment per server. A client's certificate (public) and logo are fine.
