# 0008 — Self-host GoTrue rather than move auth to Cognito

Date: 2026-08-29
Status: accepted — server cut over 2026-08-31, clients pending

> **Where this actually stands (2026-08-31).** The GoTrue service has been live
> since 2026-08-28, and on 2026-08-31 `SUPABASE_URL` was pointed at
> `api.tryquickmind.com` with `LEGACY_AUTH_URL` set to the Supabase project, so
> **both issuers are accepted right now** (`server/authIssuers.js`). The
> `legacyAuth` counter on `/health` went positive within minutes of the roll —
> that is an existing Supabase session being honoured, which is the whole point
> of the dual-issuer window, not a fault.
>
> Still to do: ship the clients (`CLIENT_AUTH_URL` repo variable and
> `EXPO_PUBLIC_SUPABASE_URL`), wait for `legacyAuth` to sit flat at zero for
> longer than a refresh-token lifetime, then clear `LEGACY_AUTH_URL` and delete
> the Supabase project. Sequence and commands: `docs/gotrue-cutover.md`.

## Context

ADR 0007 moved compute and Postgres to AWS. The Postgres half completed on
2026-08-29: `pg_dump | pg_restore` from the Supabase pooler into
`qm-production-pg`, ~19 minutes of downtime, exact row counts on every table.

That leaves **auth** as the only reason the Supabase project still exists.
`server/auth.js` is a raw-HTTPS wrapper over nine Supabase endpoints —
signup, login, PKCE exchange, refresh, OTP verify/resend, password reset,
profile update — and both clients ship `SUPABASE_URL` + `SUPABASE_ANON_KEY`
as critical config. Delete the project and nobody can sign in.

**The migration moved more than we planned for.** `pg_dump` was not scoped to
`public`, so every schema came across. Verified in RDS after the cutover:

| | |
|---|---|
| `auth.users` | 7 |
| with `encrypted_password` | 4, all `$2a$` — standard bcrypt |
| `auth.identities` | 7 — **5 google, 2 email** |
| `auth.refresh_tokens` | 101 |

The users, the credentials and the Google links are already in our database.
Supabase is now only a **service** in front of data we own.

## Decision

Run **GoTrue** — the open-source server that Supabase Auth is built on, and
the software that created the `auth` schema now sitting in our RDS — as a
second ECS service against that same database. Prefer it over Cognito.

## Consequences

**Why this over Cognito.** Cognito is the more AWS-native answer and was the
original phase-5 sketch, but from where we actually stand it is strictly more
work for a worse migration: rewrite all nine functions in `server/auth.js`,
replace JWT verification, re-link 5 Google identities by hand, update desktop
and mobile, and force every user to re-authenticate — in order to abandon a
schema we now own and a set of bcrypt hashes that are already portable.
GoTrue keeps `server/auth.js` unchanged: same `/auth/v1/*` paths, only
`SUPABASE_URL` moves to our own host.

**What this costs.** We become the operator of an auth server: its upgrades,
its CVEs, its email deliverability. Supabase did that. This is the same trade
ADR 0007 accepted for Postgres, made a second time with open eyes.

**The JWT secret is the whole risk.** GoTrue signs with a symmetric secret.
Reuse Supabase's and every issued token stays valid and nobody notices the
change. Use a new one and all 101 refresh tokens are void — everyone is
logged out once, on every device. Either is survivable; choosing by accident
is not.

**Email is not a detail.** Supabase currently sends confirmation, OTP and
password-reset mail. GoTrue needs SMTP configured or those flows fail
silently at the worst moment. We already use Resend — point it there.

## Plan

1. **ECS service `auth`** — `supabase/gotrue` image, `DATABASE_URL` at
   `qm-production-pg`, `GOTRUE_DB_NAMESPACE=auth`. Reuses the VPC, subnets,
   secrets and log group the API already has.
2. **JWT secret** — copy Supabase's `JWT_SECRET` into
   `quickmind/production/JWT_SECRET`. Decides the logout question above.
3. **Google OAuth** — reuse the existing client id/secret; add the new
   callback URL alongside the Supabase one so both work during cutover.
4. **SMTP** — Resend credentials into GoTrue's mailer settings.
5. **Routing** — ALB rule for `auth.tryquickmind.com` (or `/auth/*` on the
   existing listener) → the new target group. ACM cert covers it.
6. **Cut over** — set `SUPABASE_URL` to the new host. `server/auth.js` and
   both clients are untouched; they call the same paths.
7. **Verify on desktop AND mobile**: email signup, email login, Google
   sign-in, token refresh, password reset, OTP resend. Mobile matters
   separately here — its OAuth goes through App Links (ADR 0007 / the
   `oauth-verification.md` work), not the desktop loopback flow.
8. **Then** delete the Supabase project.

Rollback at every step before 8 is to point `SUPABASE_URL` back.

## Not in scope

Redis. The limiter has been running its in-memory fallback since the AWS
move (`REDIS_URL` is literally the string `unused`, and `redis.js` ignores
anything that is not a `redis://` URL). That is fine at `desired_count = 1`
and becomes wrong the moment we scale to 2, because the fallback counts
per task. ElastiCache belongs with that scale-up, not with this.
