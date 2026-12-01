# ADR 0010 — Two-step verification: authenticator-app TOTP, opt-in, with our own recovery codes

**Status:** accepted · 2026-09-09

## Context

Accounts had one factor. The Profile → Security page has shown an "Enable 2FA"
button since the page existed; it was bound to nothing. We run GoTrue
ourselves (ADR 0008), and GoTrue v2.196 ships multi-factor auth: TOTP
enrolment, challenge, verify, unenrol, and an assurance level on every
session (`aal` claim — `aal1` password only, `aal2` password plus a second
step). Two things it does not do are the decisions this record makes.

## Decision

**Method: TOTP (authenticator app), opt-in per user.** Free, no vendor, works
identically for password and Google sign-in, and GoTrue does the whole
cryptographic part. SMS was rejected (a Twilio dependency, a per-message cost,
SIM-swap weakness). Passkeys as a second factor are plausible later on top of
this; Electron's onboarding window and Expo both need native plumbing first.

**Enforcement is the API's, and fails closed.** GoTrue will issue and honour
an `aal1` session for a user who has a verified factor — it leaves the policy
to the application. `server/middleware/authenticate.js` already asks GoTrue
`/user` per token; that answer lists the user's factors, and the token carries
`aal`. Enrolled + not `aal2` → `401 { code: "mfa_required" }`, on the cached
path and the fresh one alike. Clients cannot skip the second step by ignoring
it, which is the same invariant as every other auth gate here. The only routes
that serve an enrolled user's `aal1` session are the ones that finish or
recover the second step (`/api/mfa`, via `authenticate.allowAal1`).

**Recovery codes are ours.** GoTrue has none; losing the phone would mean
losing the account or a support ticket resolved by hand with the service key.
`/api/mfa/recovery-codes` mints eight `xxxx-xxxx` codes (alphabet without
look-alikes), stores SHA-256 only, shows plaintext once. `/api/mfa/recover`
takes one unused code from an `aal1` session, burns it, and unenrols every
factor through GoTrue's admin API — every factor, because "I cannot use my
authenticator" applies to all of them, and leaving one would lock the user
out again at the next sign-in. Five attempts per fifteen minutes per user;
the limiter failing is a refusal, not a pass.

**Clients.** Both surfaces enrol (QR / secret → six digits → recovery codes
shown once), disable (a current code), and handle `mfa_required` at sign-in
with a second screen that also accepts a recovery code. Mobile shows the
secret and an `otpauth://` link rather than a QR, since the authenticator is on
the same device.

## Consequences

- `GOTRUE_MFA_*` in `infra/terraform/gotrue.tf`; turning it on is a
  `terraform apply`. Max three enrolled factors per user.
- The auth cache entry gains `mfa: { aal, enrolled }`; entries from before
  carry no verdict and are re-verified rather than trusted.
- A new table, `mfa_recovery_codes`, cascades with the user.
- Sessions issued before enrolment are `aal1`: enrolling on one device makes
  the API refuse the other device's session until it re-authenticates. That
  is the feature working; the clients treat `mfa_required` as "sign in again
  with your code", not as an error.
- Lost the phone AND the codes: the one exit that is not self-service, on
  purpose. Both code screens print `support@tryquickmind.com`; a human
  verifies identity and runs `POST /api/admin/user/mfa-reset` —
  `docs/runbooks/mfa-reset.md`.
- Unenrolling a verified factor through GoTrue requires an `aal2` session;
  the disable flow therefore verifies a code first. Recovery bypasses that
  through the admin API, which is why the service key must be configured for
  recovery to be available at all (it answers 503 otherwise, never "ok").
