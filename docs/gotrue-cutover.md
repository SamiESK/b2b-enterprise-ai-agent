# GoTrue cutover runbook

Moving authentication from hosted Supabase to self-hosted GoTrue (ADR 0008)
**without logging anyone out.**

> **DONE 2026-08-31 — the Supabase project is deleted.** Kept as the record of
> how it was done, and because the dual-issuer mechanism it describes
> (`server/authIssuers.js`) is reusable for any future move between auth servers.
>
> It did not run as written. The clients were never shipped before the project
> was deleted, so step 4's drain never happened: sessions were cut and everyone
> signed in again, which at two users was cheaper than the wait. Read the step
> ordering as load-bearing anyway — deleting the project while installed builds
> still point at it is what makes sign-in impossible rather than merely
> inconvenient, and that is exactly what happened to the desktop app.
>
> Two things the runbook did not say, both confirmed against production on the
> day: the Google Console redirect URI
> `https://api.tryquickmind.com/auth/v1/callback` was already registered (the
> authorize redirect lands on Google's sign-in page, not `redirect_uri_mismatch`),
> and **no anon-key work is needed** — standalone GoTrue does not enforce the
> `apikey` header the Supabase gateway did, and `authIssuers.js` falls back to
> `SUPABASE_ANON_KEY` for the legacy issuer, which is the correct key for it.

## Why a flag day does not work

Clients bake their auth URL in at build time — the desktop build writes it from
the `CLIENT_ENV` repo secret, mobile from `EXPO_PUBLIC_SUPABASE_URL`. An
installed build cannot be repointed remotely.

The server verifies a session by calling `{SUPABASE_URL}/auth/v1/user`, so
flipping that one value makes it ask GoTrue to validate **Supabase-signed**
tokens. The JWT secrets differ and Supabase's was deleted, so they can never be
made to match: every installed client 401s at once.

## What makes it safe

`server/authIssuers.js` routes each token to the issuer that minted it, read
from the JWT's own `iss` claim (routing only — the chosen server still checks
the signature). With `LEGACY_AUTH_URL` set, **both** issuers are accepted, so
old and new clients work at the same time and the cutover becomes an ordinary
rolling deploy.

## Sequence

### 1. Pre-flight

Passwords must have survived the migration into `auth.users`, or email login
breaks for everyone at step 2 while social sign-in keeps working — a confusing
half-outage. Through the bastion tunnel (`npm run tunnel`):

```sql
SELECT count(*) FILTER (WHERE encrypted_password IS NOT NULL) AS with_password,
       count(*) AS total
FROM auth.users;
```

Both numbers should match what Supabase holds. Also confirm GoTrue is serving:

```sh
curl -s https://api.tryquickmind.com/auth/v1/health
curl -s https://api.tryquickmind.com/auth/v1/settings   # google: true, email: true
```

> **Names.** The `SUPABASE_*` env vars were renamed to `AUTH_*` in code
> (`server/authConfig.js`), which still reads the old spellings as a fallback.
> **Secrets Manager has not been renamed**, so every `--secret-id` below is still
> correct as written. Finishing the infra half is described in
> `infra/terraform/variables.tf`.

### 2. Flip the server — old clients keep working

Both values together, then roll:

```sh
aws secretsmanager put-secret-value --region us-east-1 \
  --secret-id quickmind/production/SUPABASE_URL \
  --secret-string 'https://api.tryquickmind.com'
aws secretsmanager put-secret-value --region us-east-1 \
  --secret-id quickmind/production/LEGACY_AUTH_URL \
  --secret-string 'https://vezhsmydruayqzlgdsez.supabase.co'
aws ecs update-service --cluster qm-production --service api \
  --force-new-deployment --region us-east-1
```

Setting `SUPABASE_URL` **without** `LEGACY_AUTH_URL` is the one ordering that
logs everyone out. Set both or neither.

After this: new sessions come from GoTrue; existing Supabase sessions keep
verifying and refreshing against Supabase. Installed builds notice nothing.

### 3. Ship clients

**Set one repo variable** - Settings -> Secrets and variables -> Actions ->
**Variables** tab -> New repository variable:

```
Name:  CLIENT_AUTH_URL
Value: https://api.tryquickmind.com
```

Then re-run **Auto-update (Windows -> R2)**. That is the entire client change.

A variable, not a secret, because it is a public URL that ships inside the app -
and because it can be read back and edited, which `CLIENT_ENV` cannot. The build
passes it as `SUPABASE_URL`, and `make-client-env.js` layers `process.env` over
the repo `.env`, so it wins over `CLIENT_ENV` without anyone retyping a
multi-line secret GitHub will not display. Deleting the variable reverts the
next build.

For mobile, set `EXPO_PUBLIC_SUPABASE_URL` to the same value and publish. This is what moves **social sign-in**, which goes from the client
straight to `{SUPABASE_URL}/auth/v1/authorize` and never touches our server.

Until a client ships, Google sign-in still runs through Supabase. That is fine —
it mints a Supabase token, which step 2 already accepts.

### 4. Watch the legacy counter

Every request authenticated by the retiring issuer increments `legacyAuth`,
visible on `/health` and in the 60s ops line:

```sh
curl -s https://api.tryquickmind.com/health | jq '.metrics.totals.legacyAuth'
```

It only stops climbing once every client has updated *and* every old session has
expired. Do not guess at this — it is the whole reason the counter exists.

**But do not read it off `/health` alone.** `server/metrics.js` keeps the totals
in a plain module-level object, so the number is **per task and resets on every
deploy** — at `desired_count = 2` a `/health` call answers from whichever task
the ALB picked, and any push to `main` zeroes both. A flat zero read that way can
just mean "we deployed five minutes ago".

The durable signal is the 60s ops line, which every task emits and CloudWatch
keeps across deploys:

```sh
aws logs tail /ecs/qm-production-api --since 3h --region us-east-1 --no-cli-pager \
  | grep -o 'legacyAuth=[0-9]*' | sort -u
```

### 5. Retire Supabase

Once `legacyAuth` has been flat at zero for longer than a refresh-token
lifetime:

```sh
# 'unused', not '': Secrets Manager rejects an empty SecretString (min length 1),
# and authIssuers.js treats any value that will not parse as a URL as no legacy
# issuer at all. Same convention REDIS_URL used before ElastiCache existed.
aws secretsmanager put-secret-value --region us-east-1 \
  --secret-id quickmind/production/LEGACY_AUTH_URL --secret-string 'unused'
aws ecs update-service --cluster qm-production --service api \
  --force-new-deployment --region us-east-1
```

Old tokens then fail closed, which is correct once nobody holds one. Only after
this is the Supabase project safe to delete — deleting it earlier removes the
fallback that step 2 depends on.

## Rollback

At any point before step 5, swap the two secrets back and redeploy. Both issuers
stay live throughout, so rollback costs one deployment and logs nobody out.

Keep the Supabase redirect URI registered in Google Cloud Console until step 5
is done — rollback needs it.
