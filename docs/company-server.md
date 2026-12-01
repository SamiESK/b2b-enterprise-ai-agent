# A company's own server (MODHS staging)

QuickMind's backend on a company's own machine (ADR 0046): the same API,
GoTrue, Postgres and Caddy as production's single host, plus TEI for memory
search. Deployed by this repo's `.github/workflows/deploy.yml` (its `dev`
branch, building QuickMind's `staging`); QuickMind's production (`main` →
AWS) is not touched by any of this.

This page is the setup, in order. Steps 1 to 4 are done once; after that,
every push to QuickMind's `staging` (once QuickMind sends the
`quickmind-updated` signal, README.md) and every push to this repo's `dev`
that changes the stack deploys it.

## What you decide first

| | Choice |
|---|---|
| Address | `modhs-staging.tryquickmind.com` (a name under our domain; the License Manager lists it, so a different name is one line there too) |
| Memory search | TEI with `Qwen/Qwen3-Embedding-0.6B`, 1024 numbers a text. Step 6 times it on the machine. |
| Dictation | Deepgram, as production (the same keys) |
| Sign-in emails | Resend, as production: `noreply@tryquickmind.com` |
| Dictation cleanup | our OpenRouter account, as production. A company's answers run on its own AI key, which its admin enters in the app. |
| Backups | every 6 hours on the server (two days kept), and to an R2 bucket once step 3's R2 lines are filled in |

## 1. The server

On your laptop, with the server's IP and its current root password:

```bash
# A key for GitHub's deploys, used by nothing else.
ssh-keygen -t ed25519 -f ~/.ssh/modhs-staging-deploy -N '' -C 'github deploy: modhs-staging'
ssh-copy-id -i ~/.ssh/modhs-staging-deploy.pub root@<server IP>
# Your own key too, so you can still get in once passwords are off.
ssh-copy-id root@<server IP>
```

Then on the server (`ssh root@<server IP>`):

```bash
passwd    # a new root password: the old one was shared in a chat
# Keys only from now on. 00- sorts first, and sshd takes the first value it reads.
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' > /etc/ssh/sshd_config.d/00-keys-only.conf
sshd -t && systemctl reload ssh
```

Check from a second terminal that `ssh root@<server IP>` still works with your
key before closing the first.

Nothing else is installed by hand: the first deploy installs Docker.

## 2. The address

In Cloudflare, DNS for `tryquickmind.com`: an **A** record `modhs-staging` →
`<server IP>`, **DNS only** (grey cloud). Caddy on the server gets its
certificate from Let's Encrypt itself, which it cannot do behind Cloudflare's
proxy.

The deploy starts Caddy only once this record points at the server, and says
so when it does not yet.

## 3. The GitHub environment

github.com/SamiESK/QuickMind → Settings → Environments → **New environment**
→ `modhs-staging`.

**Variables**

| Name | Value |
|---|---|
| `SERVER_HOST` | `<server IP>` |
| `SERVER_DOMAIN` | `modhs-staging.tryquickmind.com` |
| `R2_ENDPOINT` | `https://<Cloudflare account id>.r2.cloudflarestorage.com` (leave out for backups on the server only) |
| `R2_BUCKET` | e.g. `modhs-staging-backups` |

`SERVER_SSH_USER` (blank = root), `TEI_MODEL` and `EMBEDDINGS_DIMS` only when
changing them (step 6).

**Secrets**

| Name | Value |
|---|---|
| `SERVER_SSH_KEY` | the contents of `~/.ssh/modhs-staging-deploy` (the private half) |
| `SERVER_SSH_KNOWN_HOSTS` | the line `ssh-keyscan -t ed25519 <server IP>` prints |
| `SERVER_SETTINGS` | the server's keys, made by the script below |

`SERVER_SETTINGS` holds one `KEY=value` a line. With the AWS CLI signed in to
QuickMind's account and `gh` signed in to GitHub:

```bash
server/selfhost/scripts/settings-from-production.sh modhs-staging
```

It copies production's OpenRouter, Deepgram and Resend keys (it prints only
their names), makes the server's License Manager token, writes the block to
`./modhs-staging.settings.env` (readable by you only) and sets it as the
secret. **Keep its `ADMIN_API_TOKEN` line in your password manager** (step 5
asks for it), then delete the file. Without `gh`, paste the file into the
secret by hand.

For backups to R2: make a bucket and an R2 API token for it (Object Read &
Write, that bucket only), fill the two `R2_` lines in the file, and set the
secret again. A lifecycle rule on the bucket (delete after 14 days) keeps it
from growing.

## 4. The first deploy

Actions → **Deploy company server** → Run workflow (or push to this repo's `dev`).
It runs the server's tests against a real Postgres, builds the API image into
GitHub's registry, and over SSH: installs Docker (first time), makes the
server's own secrets (`/etc/quickmind/generated.env`, kept there), sets up the
empty database, starts Postgres, TEI, GoTrue, the API and Caddy, and waits
until `/health` reports the commit.

Then <https://modhs-staging.tryquickmind.com/health> answers with that commit.

The first start of TEI downloads its model (about 1.2 GB) and can take a few
minutes; the deploy says when memory search is ready, and until then it runs
on keywords.

## 5. The company

The License Manager (`tryquickmind.com/qm-lic-z5grvycd36mj7y.html`) →
Server: **MODHS staging** → the `ADMIN_API_TOKEN` from step 3 → New company:
the name (e.g. "MODHS Staging"), the logo, seats, and the admin's email. The
admin gets the invitation from `noreply@tryquickmind.com`.

The server choice is part of the website, which deploys from `main`: until
that page reaches `main`, the License Manager only knows production.

In the app, the company's admin then enters its AI key (Admin → AI models &
keys), adds Compass (Admin → Data sources) and sets its policies.

## 6. The embedding model

On the server, once the deploy said memory search is ready:

```bash
bash -c '. /opt/quickmind/stack/bin/common.sh; dc exec -T api node server/scripts/embeddings-bench.js'
```

It prints how long a search takes on this machine (a command waits on one)
and whether five remembered facts are ranked right. Over a second a search is
felt on every command: try a smaller model, by setting the environment's
`TEI_MODEL` and `EMBEDDINGS_DIMS` (the model's size) and deploying again.
While nothing has been remembered yet, the database's vector columns follow
the new size by themselves; after that they are left alone, and the deploy log
says so.

## 7. The test app

Actions → **Company app (enterprise build)** → Run workflow:
- **company_id**: the company's id on this server (License Manager → the company)
- **api_url**: `https://modhs-staging.tryquickmind.com`

The app is the company's, signs in and sends everything to this server, and
updates from its own folder of the update feed. Its id is new, so it installs
next to the company's production app.

## Day to day

| | |
|---|---|
| Logs | `bash -c '. /opt/quickmind/stack/bin/common.sh; dc logs --tail 100 api'` (or `gotrue`, `tei`, `caddy`) |
| A backup now | `/opt/quickmind/stack/bin/backup-db.sh` |
| Restore one from R2 | `QM_FORCE_RESTORE=1 /opt/quickmind/stack/bin/restore-db.sh s3://<bucket>/db/<time>.dump` |
| Redeploy the same build | Actions → Deploy company server → Run workflow |
| Alerts | `HEALTH_PING_URL` / `BACKUP_PING_URL` in `SERVER_SETTINGS` (free healthchecks.io checks) |

`/etc/quickmind/generated.env` is the one file besides the data to keep safe:
its `GOTRUE_JWT_SECRET` signs everyone in and its `INTEGRATION_ENCRYPTION_KEY`
decrypts every stored AI key and connection. Keep a copy somewhere safe.

## Watching the server

Two dashboards run on the server, both listening on the server itself only
(127.0.0.1), never on the internet. Open them through an SSH tunnel from your
Mac, then use the address in your browser while the tunnel is open:

```bash
ssh -N -L 19999:127.0.0.1:19999 -L 8080:127.0.0.1:8080 root@<server IP>
```

| | Address | What it shows |
|---|---|---|
| Netdata | http://localhost:19999 | CPU, memory, disk, network traffic in and out, each container (api, gotrue, tei, postgres, caddy) |
| Dozzle | http://localhost:8080 | every container's logs, live: the API's requests, GoTrue's sign-ins, Caddy's errors |

Close the tunnel with Ctrl+C. The requests a company's people make (who,
which feature, errors, spend; never the words) are in the company's own app,
Admin → Activity.
