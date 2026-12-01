# 0027 — Sign in with Apple through GoTrue, its secret minted on the host

Date: 2026-10-22
Status: accepted — built; on once the key is in SSM (`docs/runbooks/sign-in-with-apple.md`)

## Context

The desktop sign-in and sign-up screens have shown an Apple button next to
Google's since the onboarding redesign. It never worked: the desktop sends it
down the same PKCE flow as Google (`auth:social` in `desktop/ipc/auth.js` is
provider-agnostic), and GoTrue answered that Apple was not enabled. The mobile
app's Apple button says "Coming soon!", and the App Store requires Sign in
with Apple on iOS for any app that offers Google sign-in.

GoTrue (ADR 0008) supports Apple. Read in its source at the pinned v2.196.0:
`GOTRUE_EXTERNAL_APPLE_CLIENT_ID` is a comma-separated list, the web flow uses
the FIRST entry, an ID token from a native app is accepted for ANY entry, and
Apple's answer comes back as a form POST to `/callback` (which Caddy passes
through). The awkward part is the client secret.

## Decision

**Apple through GoTrue, the same way as Google.** The desktop needs no change:
its Apple button already starts `/auth/v1/authorize?provider=apple` with PKCE
and the loopback redirect, which the allow-list already holds.

**Apple's identifiers live under `tryquickmind`.** Apple's identifier
namespace is global and `com.quickmind.app` belongs to someone else, so the
App ID is `com.tryquickmind.app` and the Services ID, which is GoTrue's client
ID for the web flow, is `com.tryquickmind.signin`. Return URL
`https://api.tryquickmind.com/auth/v1/callback`. The Mac app's own bundle ID
stays `com.quickmind.app`: Developer ID distribution never registers it, and
Apple sign-in on the desktop goes through the Services ID, not the app.

**The client secret is minted, never stored.** Apple does not issue one: it is
an ES256 JWT signed with the Sign in with Apple key (the `.p8`), naming the
team, the key and the Services ID, and Apple refuses one older than six
months. GoTrue takes it verbatim and cannot renew it, so a stored secret is an
outage on a timer. The key itself does not expire, so the key is what we keep
(SSM `/quickmind/<env>/apple/SIGNIN_KEY` + `_KEY_ID`), and
`infra/host/stack/bin/apple-secret.sh` mints a 150-day secret from it, inside
the API image (`server/appleClientSecret.js`), into `gotrue.env`:

- at **every deploy**, after the new image is pulled and before GoTrue starts;
- on the **1st of every month** (`qm-apple-secret.timer`), restarting GoTrue,
  so a quiet half-year with no deploys still never reaches the limit.

**Off unless it can be on.** No key in SSM: Apple's lines are left out of
`gotrue.env` and the provider is off. A failed mint does the same and the
deploy carries on: one sign-in button is not worth blocking every API fix.
`GOTRUE_EXTERNAL_APPLE_ENABLED` is never set in `compose.yaml`, because
Compose's `environment` overrides `env_file` and would switch Apple on with no
secret behind it.

**The single host only.** The ECS stack (`infra/terraform/gotrue.tf`) is being
retired (ADR 0019) and gets no Apple configuration; `host-stack.test.js`
checks Terraform's settings against Compose, not the other way round.

## Consequences

- **The key is the one secret to keep.** `scripts/upload-apple-signin-key.sh`
  uploads `AuthKey_<KEYID>.p8` from Downloads, reads the Key ID from its name
  and deletes the local copy. If the key is ever revoked, make a new one and
  run it again; the next deploy uses it.
- **What Apple shares.** The name only on the very first authorization; the
  email may be a private relay (`…@privaterelay.appleid.com`). Mail to a relay
  address is delivered only from a domain registered with Apple ("Sign in with
  Apple for Email Communication"), so `tryquickmind.com` has to be registered
  there before those users get our email. Not yet done.
- **Accounts.** GoTrue links an Apple identity to an existing account with the
  same verified email; a relay address makes a separate account.
- **Mobile is next.** Native Sign in with Apple on iOS sends Apple's ID token
  to GoTrue (`grant_type=id_token`). It needs no client secret, only the iOS
  App ID added AFTER the Services ID in `GOTRUE_EXTERNAL_APPLE_CLIENT_ID`,
  with the Sign in with Apple capability. The iOS bundle ID
  (`com.quickmind.ios`) may meet the same global-namespace problem as the
  Mac's did.
