# QuickMind on one server

Production on a single EC2 instance running Docker Compose: API, GoTrue,
Postgres and Caddy. It replaces the ECS stack in `infra/terraform` and costs
about **$34 a month, flat**, instead of about $190. ADR 0019 explains the
reasoning and the trade-offs.

## Why the bill cannot surprise you

| Item | per month | Billed by |
|---|---|---|
| `t3a.medium` instance | $27.45 | the hour, flat. Standard CPU credits mean a busy day slows it down; it never bills extra |
| 16 GB + 15 GB gp3 disks | $2.48 | the GB, flat |
| 1 Elastic IP | $3.65 | the hour, flat |
| S3 (14 days of 6-hourly dumps, versioned) + ECR (10 images) | ~$0.60 | the GB, and only grows with the database |
| VPC, security group, IAM, SSM parameters, budgets | $0 | |
| **Total** | **~$34** | |

None of these exist here: a NAT gateway, a load balancer, RDS, ElastiCache,
Secrets Manager, CloudWatch Logs, EBS snapshots, or autoscaling. Each of those
bills by usage, and most of them were on the $625 bill.

What still bills by usage, and why it stays tiny:
- **Internet egress** is free up to 100 GB a month. QuickMind's API traffic
  (text, plus audio forwarded to Deepgram by `/transcribe`) is far below that.
- **S3 and ECR storage** grows only with the database and the image size.
- Sign-in checks stay on the machine: the API reaches Caddy locally, not
  through the public IP.

The budgets below are what catch anything unexpected.

**Two alarms**, if you pass `budget_alert_email`:
- an email when a **day** costs more than $2 before tax (normal is about $1.15);
- an email when the **month** is heading past $40, tax included.

Both will fire while the old stack is still running. Once it is destroyed,
an alarm email means something new is billing. Find it with:

```bash
infra/host/scripts/cost-audit.sh
```

It lists every hourly- or per-GB-billed resource it knows about: instances,
public IPv4 addresses, disks, snapshots, NAT gateways, load balancers, RDS
(including retained backups), ElastiCache, ECS, endpoints, ECR, S3 buckets,
secrets, KMS keys, logs, alarms, DNS zones and security services. It checks
us-east-1 in full and every other region for the expensive ones.

```
infra/host/
  terraform/   the AWS side: VPC, security group, instance, data volume, EIP,
               S3 bucket, IAM, budgets
  stack/       what runs ON the instance: compose.yaml, Caddyfile, bin/, systemd/
  scripts/     what you run from your laptop: secrets, migration, cutover,
               deploys, shell, database tunnel
```

You need the AWS CLI, the Session Manager plugin (the one the old database
tunnel used), Terraform, and an up-to-date checkout of `main`. Run every
command from the repository root unless a step says otherwise.

---

## The move, step by step

### 0. Ship the server change first

The host's API reaches Postgres without TLS (`DB_SSL=false`), and only builds
that include that change support it. Merge this work to `main` and wait for
the "Deploy API" workflow to go green. It deploys the old stack as usual, and
also pushes the image tagged `latest` that the host starts from.

### 1. Copy the secrets into SSM (2 minutes)

```bash
infra/host/scripts/copy-secrets.sh
```

This prints only names, never values. It also generates the host database's
password (once) and the two connection strings built from it.

### 2. Create the server (about 5 minutes)

```bash
cd infra/host/terraform
terraform init -backend-config=production.backend.hcl
terraform plan -var 'budget_alert_email=you@example.com' -out host.plan
terraform apply host.plan
cd ../../..
```

The plan should show 2 resources **imported** (the existing ECR repository
and its lifecycle policy) and about 30 to **add**. Nothing should be
**destroyed**. The instance bootstraps itself in 3 to 5 minutes. To check on it:

```bash
infra/host/scripts/host-exec.sh 'tail -5 /var/log/qm-bootstrap.log'
```

It should end with "no data restored yet — Postgres is up …". That is
expected at this stage.

### 3. Rehearse the database copy (10 minutes, no downtime)

```bash
infra/host/scripts/migrate-db.sh
```

This dumps RDS from inside the old network, restores the dump on the host, and
starts GoTrue and the API on that copy. The old stack keeps serving and is not
touched. It ends with the restored counts and `serving <commit>`. Check it:

```bash
infra/host/scripts/host-exec.sh 'curl -s localhost:5000/health; echo; curl -s localhost:9998/health'
```

### 4. Cut over (15 to 30 minutes of downtime)

```bash
infra/host/scripts/cutover.sh
```

The script does the following:

1. Stops the old API and GoTrue.
2. Copies the database again, so nothing written in between is lost.
3. Tells you exactly which Cloudflare record to change, and waits for the
   change to be visible. The record becomes an **A record** pointing at the
   server's IP, **DNS only** (grey cloud).
4. Starts HTTPS on the host and checks `/health` and `/auth/v1/health`.

If something is wrong afterwards, run `infra/host/scripts/rollback.sh`. It
brings the old stack back and tells you how to revert the DNS record. Anything
written on the host since the cutover is not in RDS, so decide quickly.

### 5. Check it with real use

- Sign in on the desktop app and on mobile, with a password and with Google.
- Send a password-reset email. It should contain a code, not a link.
- Run a command, start a meeting, connect Google.
- Check that Stripe webhooks succeed (Stripe dashboard → Developers → Webhooks).
- `curl -s https://api.tryquickmind.com/health` should report `"redis":"in-memory"`.
  That is expected now, because there is a single API process.

### 6. Tear down the old stack (after 2 or 3 good days)

```bash
cd infra/terraform
terraform init -reconfigure -backend-config=environments/production.backend.hcl
terraform state rm aws_ecr_repository.api aws_ecr_lifecycle_policy.api
aws rds modify-db-instance --db-instance-identifier qm-production-pg --no-deletion-protection --apply-immediately
aws elbv2 modify-load-balancer-attributes --attributes Key=deletion_protection.enabled,Value=false \
  --load-balancer-arn "$(aws elbv2 describe-load-balancers --names qm-production --query 'LoadBalancers[0].LoadBalancerArn' --output text)"
terraform plan -destroy -var-file=environments/production.tfvars -var 'budget_alert_email=you@example.com' -out destroy.plan
terraform apply destroy.plan
```

- **Both deletion-protection lines are needed.** Without them the destroy
  stops on RDS or on the load balancer, and the load balancer keeps billing
  about $25 a month together with its public IPs.
- **The `state rm` line is load-bearing.** The host root now owns the ECR
  repository, and this line makes the old root forget it instead of deleting
  it. If you skip it, the destroy fails on "repository not empty" and nothing
  is lost.
- **RDS takes a final snapshot**, `qm-production-pg-final`. Keep it for a
  month (about $2), then delete it:
  `aws rds delete-db-snapshot --db-snapshot-identifier qm-production-pg-final`.
- **The Secrets Manager secrets** are scheduled for deletion in 30 days.
  Secrets awaiting deletion are not billed.
- **Delete the older manual snapshot** from the GoTrue move. It costs about
  $2 a month:
  `aws rds delete-db-snapshot --db-snapshot-identifier qm-production-pre-gotrue-202608290354`
- **Check for retained RDS backups.** If RDS kept automated backups after the
  instance was deleted, delete them too. `cost-audit.sh` lists them.
- **Remove the old Terraform from the repository**, so that nobody can
  `terraform apply` the $190 stack back into existence. Ask for it, and
  `infra/terraform` goes in its own commit, together with the six server tests
  that read it (they would fail CI, and CI is what deploys).
- **Run `infra/host/scripts/cost-audit.sh`.** Everything under "Should be
  EMPTY" should say `none`.

---

## Day to day

| Task | How |
|---|---|
| Deploy | Automatic: every green build of `main` (`.github/workflows/deploy-api.yml`). By hand: `infra/host/scripts/deploy-host.sh <commit-sha>` |
| Logs | `infra/host/scripts/logs.sh api` (also `gotrue`, `postgres`, `caddy`; e.g. `logs.sh api 500 30m`). They stay on the server: 5 × 20 MB per container, rotated |
| Is anything else billing? | `infra/host/scripts/cost-audit.sh` |
| Shell on the server | `infra/host/scripts/host-shell.sh` |
| One command | `infra/host/scripts/host-exec.sh 'docker ps'` |
| Database in TablePlus | `infra/host/scripts/db-tunnel.sh`, then `localhost:5433`, user `qm_admin`, database `quickmind`, SSL off. Password: `aws ssm get-parameter --name /quickmind/production/db/POSTGRES_PASSWORD --with-decryption --query Parameter.Value --output text` |
| Change a secret | `aws ssm put-parameter --name /quickmind/production/api/<NAME> --type SecureString --overwrite --value '…'`, then redeploy |

### Hosted MCP client callbacks

For Executor or another hosted client, approve its exact HTTPS return URL through
the API's `CONNECTOR_EXTRA_REDIRECTS` parameter. See the
[connector-client setup guide](../../docs/connector-clients.md) for preserving
existing entries, the preview/apply operator helper, API-only activation,
verification and rollback.

### Backups and restoring

- A `pg_dump` runs every 6 hours (01:30, 07:30, 13:30, 19:30 UTC) and is
  written to `s3://qm-production-host-<account>/db/`, so at most 6 hours of
  data is at risk. Each dump is kept for 14 days.
- The bucket is **versioned**: a dump that is overwritten or deleted (a bug,
  or a compromised host) stays recoverable as a previous version for 14 days.
  `aws s3api list-object-versions --bucket <bucket> --prefix db/` shows them.
- There are no EBS snapshots. Snapshots bill for every block that changes, so
  the cost is hard to predict. The nightly dump is the backup.

**Restore a nightly dump.** This replaces the live database, so it needs
`QM_FORCE_RESTORE=1`. It takes a safety dump of the current database to
`db/pre-restore-<time>.dump` first:

```bash
aws s3 ls s3://qm-production-host-$(aws sts get-caller-identity --query Account --output text)/db/
infra/host/scripts/host-exec.sh 'QM_FORCE_RESTORE=1 /opt/quickmind/stack/bin/restore-db.sh s3://qm-production-host-<account>/db/<file>.dump'
```

Run this drill once after the move. A backup that has never been restored is
a hope, not a backup.

### Knowing when it is down

Nothing on AWS watches the site (CloudWatch bills by usage). Two free
healthchecks.io checks cover it — **set these up; until you do, an outage at
night goes unnoticed**:

1. **Health heartbeat** (period 5 minutes, grace 10 minutes). Every 5 minutes
   `bin/heartbeat.sh` pings it when the API and GoTrue answer, the public
   HTTPS endpoint answers (DNS, Caddy, certificate) and no disk is over 85%;
   otherwise it pings `<url>/fail` with what broke. A dead or unreachable host
   stops pinging, which alerts too. Store its URL once:
   `aws ssm put-parameter --name /quickmind/production/host/HEALTH_PING_URL --type String --value 'https://hc-ping.com/…'`
2. **Backup heartbeat** (period 6 hours, grace 1 hour). Every successful backup
   pings it:
   `aws ssm put-parameter --name /quickmind/production/host/BACKUP_PING_URL --type String --value 'https://hc-ping.com/…'`

Both are read on each run, so no redeploy is needed after setting them. An
outside uptime monitor (UptimeRobot) on `https://api.tryquickmind.com/health`
is a fine extra, not a replacement: it cannot see a full disk.

### Replace the instance

Do this if the server is broken, or to pick up a new Ubuntu image. The data
volume survives the replacement.

```bash
cd infra/host/terraform
terraform apply -var termination_protection=false -var 'budget_alert_email=you@example.com'
terraform apply -replace=aws_instance.host -var termination_protection=false -var 'budget_alert_email=you@example.com'
terraform apply -var 'budget_alert_email=you@example.com'   # protection back on
```

The new instance mounts the same data volume, so the database, the
certificates and the markers are all still there, and it starts serving by
itself. The Elastic IP moves over, so DNS does not change.

### Lowering it further

Once it has run cleanly for a month, a 1-year **Compute Savings Plan**
(Billing → Savings Plans) takes roughly a quarter off the $27.45 with no
upfront payment, bringing the total to about $27. Check the exact rate on the
purchase page before committing for a year.
