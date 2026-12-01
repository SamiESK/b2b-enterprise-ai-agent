# QuickMind — secure development and operations practices

What we actually do, written down so it can be shown to a reviewer (Google
OAuth verification, security questionnaires). Everything here is
verifiable in this repository or in the AWS account; nothing is aspirational.
Last reviewed: 2026-09-10.

## Who we are

QuickMind is built and operated by a single independent developer (sole
proprietor). There is no separate security team; the practices below are the
controls that make one person's process safe rather than a description of an
organisation.

## Development lifecycle

- **All code lives in one Git repository on GitHub** (`SamiESK/QuickMind`).
  Every change is a commit with a descriptive message; there are no
  out-of-band edits to production.
- **Continuous integration on every push and pull request**
  (`.github/workflows/ci.yml`): ESLint over the whole repository, the server
  test suite (Vitest, ~580 tests) and the desktop renderer suite (~2,100
  tests). A red run is not deployed.
- **Deployment is automated and gated on CI** (`deploy-api.yml`): a push to
  `main` builds a container, pushes it to ECR and rolls the ECS service with
  zero-downtime draining. Only code that passed CI is deployed. `/health`
  reports the commit that is live.
- **Architecture decisions are recorded** as ADRs (`docs/adr/`), including
  the auth server choice, the AWS migration, and two-step verification.
- **Security-relevant behaviour is pinned by tests**, not just implemented:
  OAuth state ownership (`server/__tests__/oauth-app-bound.test.js`),
  fail-closed plan and quota gates, and the packaging allowlists that stop
  server secrets reaching a client build.
- **Security review is part of the process**: an internal security and
  hardening pass in 2026-08 found and closed an OAuth account-attachment
  issue (`docs/oauth-verification.md`); the fix is the app-bound flow
  described in the architecture diagram.

## Secrets and credentials

- **No secrets in the repository.** Production secrets live in AWS Secrets
  Manager under `quickmind/production/*` and are injected into the ECS task
  at start. Terraform manages the secret *names* only; values are set with
  `put-secret-value`.
- **Client builds carry public values only.** `desktop/scripts/make-client-env.js`
  whitelists what may be bundled (API URL, auth URL, publishable keys); a
  test asserts server-only modules are not packaged.
- **Database credentials rotate automatically** (RDS-managed master
  password, 7-day rotation); the API reads the live password from Secrets
  Manager (`server/dbPassword.js`).
- **Third-party OAuth tokens** (Google and the other connectable providers) are encrypted with AES-256-GCM
  under a dedicated key before storage (`server/integrations/crypto.js`).
  Tokens are never logged.

## Transport and storage

- **TLS everywhere.** The public load balancer uses
  `ELBSecurityPolicy-TLS13-1-2-2021-06` (TLS 1.2 and 1.3 only,
  `infra/terraform/alb.tf`). The API connects to PostgreSQL over TLS with
  certificate verification and to Redis with in-transit encryption. All
  outbound calls (Google, OpenRouter, Deepgram, Stripe) are HTTPS.
- **Encryption at rest**: RDS storage encryption and ElastiCache at-rest
  encryption are enabled in Terraform. Application-level encryption is
  applied to OAuth tokens as above.
- **Tenant isolation**: every content table carries a user id, and
  PostgreSQL row-level security is enabled on the main tables
  (`server/migrations.js`).

## Authentication and access

- Self-hosted GoTrue issues short-lived JWTs (1 hour) with rotating refresh
  tokens; the API verifies every request. Optional TOTP two-step
  verification is enforced fail-closed (`docs/adr/0010`).
- Webhooks are authenticated: Stripe by signature over the raw body. An
  unconfigured or unsigned webhook is refused, never processed.
- Rate limiting (`express-rate-limit`, Redis-backed) and `helmet` headers
  on the API; CORS is an explicit allowlist in production.
- AWS access is via the account owner's credentials with MFA; CI assumes an
  IAM role through GitHub OIDC (no long-lived AWS keys in GitHub).

## Dependencies and vulnerability handling

- Dependencies are pinned in lockfiles and updated deliberately. `npm audit`
  is run before releases. The self-hosted auth server version is watched by
  a scheduled workflow (`gotrue-release-watch.yml`) that opens an issue when
  it falls behind upstream.
- **We do not currently run automated SAST/DAST tooling or third-party
  penetration tests.** This is stated plainly in submissions rather than
  implied otherwise.

## Monitoring and incident response

- Errors are reported to Sentry; application logs go to CloudWatch with a
  retention policy. Logs contain no tokens or secrets.
- Deployment health is checked by the load balancer; a failing task is
  replaced automatically, and a bad deploy is rolled back by redeploying the
  previous commit.
- **Incident response**: the developer is the on-call. On a suspected
  compromise the order is: revoke the affected credential (Secrets Manager
  and the provider console), roll the service, review CloudWatch and Sentry
  for scope, notify affected users by email, and record the event and fix in
  the repository. Provider tokens can be revoked in bulk by deleting rows
  from `user_integrations`, which also invalidates them at the provider on
  the next use.

## Data handling and retention

`docs/DATA-HANDLING.md` describes what is stored, where, for how long, and
how deletion works, including the honest edge cases. For connected providers:
data read through a provider API is held in a 5-minute in-memory cache and
never written to the database; the OAuth token is deleted immediately on
disconnect or on account deletion.
