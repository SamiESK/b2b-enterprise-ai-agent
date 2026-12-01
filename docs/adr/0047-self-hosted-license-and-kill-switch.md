# ADR 0047: A self-hosted server answers to QuickMind's license, and QuickMind can stop it

Date: 2026-11-25 · Status: accepted (built; not yet on a customer's server)

## Context

GOFSCO asked to run the server on their own premises: a VMware VM in their data
centre, no external IP, outbound internet allowed, SSH for us over their VPN,
root for them. Their data sources (MCP servers) live inside that network, which
is the reason to put the server there. ADR 0046 made a company's own server
possible; it left the license where every company's license lives, in the
server's own database.

On a customer's machine that is no control at all: whoever has root edits the
row. The owner's requirement, word for word: **"Remember we need to keep the
licensing control under our control and the kill switch for all on prem
servers."** Then the three rules: **"7 days grace, suspend blocks everything,
enforce seats"**, and **"scramble the bytecode"** for the server's code.

## Decision

### 1. The license is signed by QuickMind, and checked on the server

- **The authority is QuickMind's own API** (`server/licenseAuthority.js`,
  table `onprem_licenses`). Staff make an on-prem license in the License
  Manager (*On-prem servers*: name, seats); its key is shown once and goes into
  the customer server's settings as `QM_ONPREM_LICENSE_KEY`.
- **Check-in** (`POST /api/license/checkin`, no sign-in, the key is the
  credential, rate-limited): the server reports its member count, version and
  host name, and gets back a token **signed with Ed25519** by
  `LICENSE_SIGNING_KEY`: `{ lic, keyHash, status, seats, issuedAt,
  validUntil }` (`server/licenseToken.js`). The token is bound to that server's
  key (`keyHash`), so one customer's token is worthless on another's server.
- **The customer's server** (`server/onpremLicense.js`, on only when
  `QM_ONPREM_LICENSE_KEY` is set) checks in at boot, before it listens, and
  every hour (every 5 minutes after a failure). It keeps the last token in
  memory and in `onprem_license_state`, so a restart without the network keeps
  serving. It never goes back to an older token than one it holds (a replayed
  "active" after a pause does nothing).
- **The public key is in the code** (`licenseToken.js` `PUBLIC_KEYS`), never a
  setting: changing what a server trusts means changing QuickMind's code. With
  the list empty nothing verifies, and an on-prem server refuses everything.

### 2. The three rules

| Rule | How |
|---|---|
| **7 days grace** | `validUntil = issuedAt + 7 days` (`GRACE_DAYS`). A server that cannot reach QuickMind keeps serving on its last token until then, and then stops (`license_offline`). |
| **Suspend blocks everything** | Pausing the license in the License Manager is the **kill switch**: the next check-in (within the hour) returns a signed `paused`, and `companyGate` refuses **every** signed-in request (403 `license_inactive`), not only a company's members; sign-in, invites and joins refuse through `enterpriseLicense.licenseState`. A server that stops checking in at all stops at the end of its grace. |
| **Enforce seats** | The token's seat count caps invites and joins (`canInvite` / `canJoin` take the lower of the company's own seats and the license's). The member count is reported at every check-in, shown in the License Manager. |

Also refused: no token, a token that does not verify, another server's token,
and a clock set back more than an hour behind a time the server already saw, or
before the token was issued (`license_clock`). `/health` on such a server
reports `license: { ok, reason, status, seats, validUntil, lastError }`, never
the key or token. QuickMind's own servers set no key: `current()` is null and
nothing changes for them.

### 3. The server's own network

`safeFetch` refuses private addresses (SSRF, ADR 0040), which would refuse the
customer's own data sources. `QM_PRIVATE_HOSTS` (set on that server only:
exact host names and IPv4 ranges, e.g. `compass.gofsco.local,10.20.0.0/16`)
lists what may be reached anyway, plain http allowed for listed hosts. The
machine itself (127/8), link-local (169.254/16, cloud metadata) and 0/8 are
never allowed, listed or not, and an unlisted name resolving into the network is
still refused (DNS rebinding). Unset on QuickMind's servers.

### 4. The code ships as bytecode

`Dockerfile` `PROTECT_CODE=1` (self-hosted images only;
`deploy-selfhost.yml` passes it) runs `server/scripts/protect-image.js` in the
image's own Node: every server file scrambled (esbuild) and compiled to V8
bytecode, each `.js` a one-line stub run by `qm-bytecode.js` (the desktop's
loader, the same file), `__tests__` removed. QuickMind's production image is
built with 0 and keeps readable stack traces.

## What this does not do (said plainly to the owner)

- **Root on the machine can still patch the code.** Bytecode makes that slow
  and leaves no comments or names; it does not make it impossible, and strings
  (prompts) remain readable in V8's format. What cannot be done with root is
  **forge or extend a license**: that needs QuickMind's private key. The
  contract (no reverse engineering, check-ins required) is the other half.
- A server that is patched to skip the check **stops reporting in**: the
  License Manager shows its last check-in going stale.

## To switch it on (owner's steps)

1. On your own computer: `node server/scripts/license-keygen.js ~/qm-license-signing.pem`.
   It writes the private key to that file and prints only the public key.
2. Store the private key as `LICENSE_SIGNING_KEY` on QuickMind's production API
   (SSM `/quickmind/production/api/LICENSE_SIGNING_KEY`, one line via
   `base64 < file`), keep the file offline, and deploy.
3. Put the printed public key in `server/licenseToken.js` `PUBLIC_KEYS` and
   commit (a session can do this from the public key; never paste the private).
4. License Manager → *On-prem servers* → New on-prem license (GOFSCO, seats).
5. On the customer's server: `QM_ONPREM_LICENSE_KEY=<key>`,
   `QM_PRIVATE_HOSTS=<their data sources>`, and the image built with
   `PROTECT_CODE=1`.

## Tests

`onprem-license.test.js` (signature, forgery, grace, kill switch, seats,
offline restart, replay, the wiring), `private-hosts.test.js`,
`protect-image.test.js`, `dockerfile-base-image.test.js`. Measured: the
protected server boots and serves; 1,419 server tests that exercise behaviour
pass against the compiled copy (the 524 that fail read source text, gone by
design). The License Manager panel was driven in Chromium against a stand-in
API.

---

## Addendum (2026-11-28): installing one, and the app's trust

GOFSCO's server arrived: an Ubuntu VM in their data centre, reached only over
their VPN, no public IP, and — their words — "no certificates". That settles
how a fully on-prem server is installed and trusted, in `infra/onprem/`.

### The installer (`qm-onprem`)

The self-hosted deploy (ADR 0046) pushes from GitHub over SSH; GitHub cannot
reach a machine behind a customer's VPN. Instead the operator runs `qm-onprem`
on the server itself:

- `infra/onprem/scripts/pack-stack.sh` assembles the stack (host + self-hosted
  + on-prem overlays, in that order) into a bundle — shell and Compose only, no
  secrets, no code — scp'd to the server and laid down by its `bootstrap.sh`.
- `infra/onprem/scripts/onprem-settings.sh` makes `settings.env`: production's
  shared keys (names only), this server's `ADMIN_API_TOKEN`, and the two the
  server needs — `QM_ONPREM_LICENSE_KEY` and `QM_PRIVATE_HOSTS`.
- `qm-onprem install` installs Docker, makes the certificate (below), builds the
  database from nothing, **pulls the bytecode image with no GitHub sign-in**
  (`ghcr.io/samiesk/quickmind-onprem`, a public package; a pulled image serves
  nothing without the license), and starts the stack. `update`, `status`,
  `logs`, `fingerprint` after that.

Nothing reaches GitHub; the server only ever receives the bytecode image.

### The certificate, and the app's trust

A machine with no public IP and no certificate authority cannot get a Let's
Encrypt certificate and has none to install. So:

- `onprem-cert.sh` makes a self-signed certificate for the server's addresses
  (its IP, and a hostname if set) and prints its SHA-256. Caddy serves it
  (`compose.onprem.yaml`, `Caddyfile`: `:443` with an explicit `tls`, ACME off).
- The company app is built to trust **exactly** that certificate, by its
  SHA-256, for the API host only. Two mechanisms, because **Electron ignores
  every attempt to ADD a CA to Node's trust store** — measured on 1.0.36 and
  1.0.37, which logged the cert as trusted (via `https.globalAgent`'s CA and a
  `tls.createSecureContext` patch) and still failed every request with "unable
  to verify the first certificate":
  - **Node's `https` module** (`server/apiClient.js` makes every REST call,
    sign-in and the command stream included, with `https.request`) **pins the
    cert manually** (`_pinnedRequest`): for the pinned host only, accept the TLS
    handshake (`rejectUnauthorized: false`) and then require the server's leaf
    certificate's SHA-256 to equal the baked one, tearing the request down on a
    mismatch. This does not touch the CA store, so Electron cannot override it;
    it is real pinning (a man in the middle with a different cert is rejected).
    Verified with a real self-signed handshake — correct cert accepted, a
    different cert rejected — and guarded by `apiclient-cert-pin.test.js`.
  - **Chromium** (`desktop/lib/serverTrust.js`, the `certificate-error` handler)
    accepts the pinned cert on the pinned host for any renderer/Electron-net
    request, and keeps the CA additions as a harmless fallback for environments
    (plain Node) where they do work. `server-trust.test.js`. The build carries it as `SERVER_CERT_PEM` (a public
  cert); the enterprise build's `server_cert_b64` input sets it. QuickMind's own
  apps and servers with a real certificate pin nothing, so this is inert there.

`server-trust.test.js` (pin an on-prem cert, reject an impostor on the right
host, reject the cert on another host, the CA stays additive, both stacks
wired); the cert and installer scripts are shellcheck-clean and the cert's
SANs and fingerprint were checked with openssl. NOT yet run on GOFSCO's server:
`qm-onprem install` printing `serving <commit>` and the fingerprint is the
measurement.

### Building the company app for it (2026-11-28)

Wiring GOFSCO's first real build surfaced two things the private server address
breaks, neither caught earlier because the Actions spending limit had never let
the build run:

- **The release gate refused the private address.** `make-client-env.js` fails a
  release whose `API_BASE_URL`/`AUTH_URL` names a local network
  (`release-address.js`), to stop a developer's `localhost` `.env` shipping. An
  on-prem server lives at a private address by design, so that check now allows a
  private LAN address **when the build pins the server's cert** (`SERVER_CERT_PEM`
  set) — still refusing plain http and the app pointing at itself
  (localhost/127/::1), and still refusing a private address for a normal release.
- **The brand came from an unreachable server.** `enterprise-build.yml` fetched
  the company's name and logo from `api_url` at build time
  (`company-build.js`), which for an on-prem server is a private address the
  GitHub runner cannot reach — **and the company lives only on the on-prem
  server** (its own database, its own id), so production has no copy to read
  either. The build now takes the name and logo **directly**: `company_name` +
  `company_logo` (a committed PNG, e.g. `.github/company-brand/<co>.png`), baked
  in with no brand server contacted. `company-build.js`'s existing `--name`
  `--logo` path. (`brand_api` remains for a company whose brand does sit on a
  reachable server; an on-prem build with neither stops with a clear message
  rather than hitting the wrong server.) The baked logo is the one users see;
  the app only refreshes it from the server when the server has one
  (`brand.js`), so the on-prem company need not store a logo.

**The on-prem company must exist on the on-prem server.** The baked company id
is what the app sends the on-prem server at sign-in
(`ipc/auth.js` → `enterpriseSignInStart`), so it must be the id of a company on
*that* server, not production's. A fresh on-prem server has none; create it
first with the admin API (`POST /api/admin/companies`, `x-admin-token`), which
returns the id to bake. The on-prem **license** (the kill switch, checked in
hourly) is separate from the on-prem **company** (branding + members): both are
needed, and a company in production with the same name is unrelated.

Run it: create the company on the server, then Company app build →
`company_id: <on-prem company id>`, `company_name: <name>`,
`company_logo: <committed PNG path>`, `platform: windows`,
`api_url: https://<server IP>`, `server_cert_b64: <the cert>`.
