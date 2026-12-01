# ADR 0019 — Production on one server

Status: accepted (2026-10-02)
Supersedes the compute and data topology of ADR 0007 (ECS Fargate, ALB, NAT,
RDS, ElastiCache, Secrets Manager). ADR 0008's GoTrue is unchanged; it moves
with everything else.

## Context

The September 2026 AWS bill was $625.32, against $18 the month before. Part
of it was a forgotten staging stack (deleted 2026-10-01). Production on its
own, even after the 2026-10-02 cuts (one NAT gateway, single-AZ RDS, one API
task, no Container Insights), still had a floor of roughly $190 a month,
regardless of traffic:

| Piece | per month |
|---|---|
| RDS `db.t4g.medium` | ~$50 |
| NAT gateway | ~$32 + data |
| API task (1 vCPU / 2 GB) + GoTrue task | ~$45 |
| ALB | ~$18 |
| Public IPv4 (NAT, ALB, bastion) | ~$15 |
| ElastiCache | ~$12 |
| Secrets Manager (30 × $0.40) | ~$12 |

Every item is an hourly charge for a managed service. That shape suits a team
that needs failover and horizontal scale. QuickMind's traffic (about 1,100
requests in 4.5 hours on the day of the decision) needs neither, and the
person paying for it is one developer.

## Decision

Run production on **one EC2 instance** (`t3a.medium`, 2 vCPU / 4 GB, x86 so the
existing image runs unchanged) with Docker Compose:

- **api** — the same image CI builds, `DB_SSL=false`, `RUN_MIGRATIONS=true`
- **gotrue** — same version and settings as ECS (a test keeps them equal)
- **postgres** — `pgvector/pgvector:pg16`, RDS's major version
- **caddy** — TLS from Let's Encrypt, HTTP→HTTPS, `/auth/v1` prefix strip

All of it is in `infra/host/` (Terraform root, stack, scripts, runbook).

| Replaced | By |
|---|---|
| ALB + ACM | Caddy |
| NAT gateway, private subnets | a public subnet; the security group admits only 80/443 |
| RDS (+ the RDS-managed rotating password) | Postgres container, a fixed password in SSM |
| ElastiCache | nothing: one API process, `server/redis.js` uses memory |
| Secrets Manager | SSM Parameter Store SecureString (free) |
| ECS deploys, circuit breaker | `bin/deploy.sh` over SSM: pull, restart, prove `/health` reports the build |
| ALB health checks | Docker restart policy + a 1-minute watchdog timer + EC2 auto-recovery |
| RDS backups | nightly `pg_dump` to S3 (14 days) |
| CloudWatch Logs | Docker's `local` log driver on the instance, rotated (5 × 20 MB per container) |
| SSM bastion | SSM port-forward to the host's loopback (`scripts/db-tunnel.sh`) |

Expected cost: about **$34 a month, flat**: the instance $27.45, the disks
$2.48, one IPv4 address $3.65, and S3 plus ECR about $0.50. Roughly a quarter less
with a one-year Savings Plan once it has proved itself.

### The bill must be predictable

This is the requirement that shaped the design, after a $625 surprise.
Everything in `infra/host/terraform` is either a flat hourly or per-GB price,
or free. Nothing bills by LCU, by GB processed or by GB ingested, and nothing
scales itself. The remaining usage-based items are small and bounded:
internet egress (free to 100 GB a month), S3 and ECR storage, and S3 and KMS
requests (cents). So:

- **No NAT gateway, no load balancer.** Both bill by traffic as well as by
  the hour.
- **No CloudWatch Logs.** Ingestion is $0.50/GB, and a chatty log line in a
  loop is an unbounded bill. Logs stay on the instance.
- **No EBS snapshots.** They bill by changed blocks, which a busy Postgres
  makes unpredictable. The nightly dump to S3 is the backup.
- **Standard CPU credits.** An unlimited-mode burst bills surplus credits;
  standard mode slows down instead.
- **Two budget alarms**: daily over $2 before tax (normal is about $1.15),
  and a monthly forecast over $40 including tax. Plus `scripts/cost-audit.sh`, which lists every
  hourly- or per-GB-billed resource in the account across all regions.

Adding any usage-billed service back is a cost decision, and it belongs in
this ADR.

### Things that are deliberate

- **A separate data volume** with `prevent_destroy`. The instance is
  disposable; the volume is not. A replacement instance mounts the same
  filesystem.
- **`cpu_credits = "standard"`**: an exhausted burst budget slows the box down
  rather than billing for surplus credits. A cost ceiling, by design.
- **IMDS hop limit 1**: containers cannot borrow the instance role.
- **Caddy starts only after DNS points at the host** (`edge-enabled` marker).
  Started earlier, its certificate requests fail and back off for hours.
- **Caddy holds requests during an API restart** (`lb_try_duration 30s`), so a
  deploy is a few seconds of latency rather than a burst of 502s.
- **The ECR repository is adopted, not recreated** (Terraform `import`), so
  CI's push path and every existing image carry over. Ten images are kept.
- **A public address at launch** (`map_public_ip_on_launch`): with no NAT, the
  first-boot script needs it in the seconds before the Elastic IP attaches.
  The launch address is released once the EIP attaches, so only one is ever
  billed.

## Consequences

- **No automatic failover.** A failed instance is recovered by EC2
  auto-recovery, or by replacing it from the data volume, or by restoring the
  last nightly dump: minutes to an hour of downtime, and up to a day of data in
  the worst case. Accepted at this scale; revisit when an outage costs more
  than ~$150 a month of redundancy.
- **Deploys restart the API container.** Caddy absorbs it, but a long SSE
  stream in flight during a deploy ends early, as it did on ECS.
- **One API process.** `desired_count > 1`-style scaling would need Redis back
  (otp.js, rateLimit.js and the token cache keep per-process state; see
  `infra/terraform/elasticache.tf`). Scale vertically first.
- **The app is not a superuser.** The API and GoTrue connect as
  `quickmind_app`, which owns the data. `qm_admin`, the container's superuser,
  is used only for restores, backups and the admin tunnel. RDS's master user
  was never a true superuser, and an injection bug must not gain
  `COPY … FROM PROGRAM`.
- **Restores refuse to overwrite a live host** without `QM_FORCE_RESTORE=1`,
  always take a safety dump first, and compare every table's row count with
  the source. The cutover requires an exact match.
- **Postgres is ours to operate**: version upgrades are a dump and restore,
  and backups are only as good as the last restore test (README has the
  drill).
- **The old root (`infra/terraform`) stays in the repository** until the ECS
  stack is destroyed and the host has run cleanly for a while; until then the
  deploy workflow serves both, and `server/__tests__/host-stack.test.js` keeps
  GoTrue's two configurations equal.
