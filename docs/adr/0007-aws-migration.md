# 0007 — Migrate infrastructure to AWS (compute, Postgres, Redis, auth)

Date: 2026-08-20
Status: accepted

## Context

QuickMind's backend currently runs on managed-startup infrastructure:

- **A managed PaaS** — hosts the Node/Express monolith (`server/index.js`),
  with push-to-deploy, a `/health` gate, overlap/drain windows around
  SIGTERM, and env-var management.
- **Supabase** — two roles, one of which is easy to miss:
  1. **Auth**: `server/auth.js` is a thin raw-HTTPS wrapper over Supabase's
     auth REST endpoints (signup/login/refresh/reset);
     `middleware/authenticate.js` verifies the JWTs. No Supabase SDK.
  2. **Postgres**: `DATABASE_URL` points at Supabase's pooled endpoint
     (PgBouncer, port 6543 — see the pooling note in `config.js`). This is
     the primary store: users, memory/RAG (`pgvector` + HNSW), usage
     metering, integrations.
- **Redis** — optional `REDIS_URL` for distributed rate limiting
  (`redis.js`); the limiter deliberately fails open without it.

Everything else is vendor-neutral SaaS that does not move: OpenRouter,
Deepgram, Voyage, Stripe, Resend, Sentry.

We want industry-standard, scalable infrastructure with real isolation
(VPC/IAM), a compliance posture (SOC 2 path), and operational control.
Decision made with eyes open: AWS costs more in dollars and ops attention
than the managed platforms it replaces; the trade is accepted because QuickMind is heading
toward paying customers at scale.

## Decision

Migrate to **AWS**, in phases, in this order. Auth moves to **Cognito**
(full-AWS decision, accepted 2026-08-20) and goes **last** because it is the
only phase that requires client releases.

| Concern  | Today                       | Target                                        |
|----------|-----------------------------|-----------------------------------------------|
| Compute  | Managed PaaS                | ECS Fargate + ALB (blue/green)                |
| Postgres | Supabase (PgBouncer 6543)   | RDS for PostgreSQL + RDS Proxy                |
| Redis    | Managed add-on              | ElastiCache                                   |
| Auth     | Supabase Auth (GoTrue REST) | Cognito user pool + migrate-on-login trigger  |
| Secrets  | PaaS env vars               | Secrets Manager / SSM Parameter Store         |
| Images   | —                           | ECR                                           |
| IaC      | —                           | Terraform (`infra/terraform/`)                |

### Phase 0 — Containerize (no behavior change, ships now)

`Dockerfile` + `.dockerignore` at repo root. `CMD ["node",
"server/index.js"]` in exec form so node stays **PID 1** and receives
SIGTERM directly — the same invariant the PaaS start command protected
(npm swallows the signal and the graceful drain never fires). The existing
platform can build from this Dockerfile too, so it lands before any AWS
account exists and de-risks the rest.

### Phase 1 — IaC + staging environment

Terraform: VPC (2 AZ, private subnets for RDS/ElastiCache/tasks, ALB
public), ECR, ECS cluster + service + task definition, ALB with the
`/health` target-group check, Secrets Manager entries mirroring today's env
vars. Stand up a **staging** stack pointed at a staging DB first; nothing
production-facing changes.

- ALB idle timeout ≥ 120s (SSE streams; clients already reconnect).
- ALB deregistration delay ≈ 30s replaces `drainingSeconds`.
- ECS rolling deploy (minHealthy 100% / max 200%) replaces `overlapSeconds`.

### Phase 2 — Postgres → RDS

RDS for PostgreSQL 16+ (pgvector with HNSW is supported), RDS Proxy in
front (replaces the Supabase PgBouncer role; `db.js` already targets a
pooled endpoint, so this is the same shape). Migration via **logical
replication** from Supabase to RDS for a near-zero-downtime cutover:
replicate → verify counts/samples → brief write freeze → repoint
`DATABASE_URL` → done. Boot-time idempotent migrations (`migrations.js`)
work unchanged; add a `pg_advisory_lock` around the migration runner before
multi-task ECS deploys so concurrent tasks can't race it.

### Phase 3 — Compute cutover

Deploy the container to the production ECS service, run both stacks in
parallel, then move `api.tryquickmind.com` DNS to the ALB. The old stack
stays hot as instant rollback for a week, then is decommissioned. The server
also serves `/.well-known/assetlinks.json` and the AASA file — verify both
resolve through the ALB before DNS moves (mobile App Links break silently
otherwise).

### Phase 4 — Redis → ElastiCache

One env var. The rate limiter's fail-open design means a botched cutover
degrades to per-instance limiting, not an outage.

### Phase 5 — Auth → Cognito (the only client-visible phase)

Cognito cannot import bcrypt hashes, so use the **migrate-on-first-login
user-migration Lambda**: the Lambda validates credentials against Supabase
auth (which stays alive, auth-only, during the window) and creates the
Cognito user with the same password on success. Users who never log in
during the window get a password reset at cutoff.

Server: `server/auth.js` becomes provider-pluggable (same exported
surface; Cognito implementation beside the Supabase one, selected by env),
`authenticate.js` verifies Cognito JWTs (issuer/JWKS swap — it already
uses `jose`). Both desktop and mobile ship token-endpoint changes
(**invariant 5: a backend change ships to both clients**). Run dual-accept
JWT verification (either issuer) during the transition so old sessions
don't break mid-rollout.

### Phase 6 — Decommission

Supabase project and the old PaaS service deleted only after: 30 days of clean
ECS/RDS operation, Cognito migration window closed, and a final Supabase
backup archived to S3.

## Invariants preserved (CLAUDE.md)

1. **Fail closed on cost/auth gates** — unchanged; Cognito verification
   failure = deny, same as today.
2. **Zero-downtime deploys** — ALB + ECS rolling deploy reproduces the
   overlap/drain semantics; node stays PID 1 in the container.
3. **Secrets never reach clients** — Secrets Manager server-side only; the
   Cognito client swap replaces the Supabase publishable key with a Cognito
   public client id (also safe-public).
4. **Server is the source of truth** — unchanged.

## Risks

- **Cognito migration Lambda is the sharpest edge**: it must fail closed
  (deny sign-in) if Supabase is unreachable, never silently create users.
- **pgvector HNSW parity**: rebuild indexes on RDS and benchmark retrieval
  latency before cutover; index build on large `memory_chunks` takes time.
- **Cost**: expect ~$150–250/mo (Fargate, RDS + Proxy, ElastiCache, ALB,
  NAT) vs ~$30 today. Accepted.
- **Ops ownership**: maintenance windows, minor-version upgrades, IAM
  hygiene are now ours.

## Out of scope

Multi-region, Aurora, EKS, SES (email stays on Resend), CDN. Revisit when
scale demands.
