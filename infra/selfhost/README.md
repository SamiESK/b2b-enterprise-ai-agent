# A company's own server

QuickMind's backend on a company's own machine (ADR 0046). The first is the
MODHS staging server; the steps are `docs/runbooks/company-server.md`.

It is production's single host (`../host`, ADR 0019) with what only AWS gave
it replaced, and nothing else changed:

| | QuickMind's host | A company's own server |
|---|---|---|
| Stack | `../host/stack` | the same, with `stack/` here laid over it |
| Compose | `compose.yaml` | the same, merged with `compose.selfhost.yaml` (TEI, sign-in) |
| Memory search | Voyage | TEI on the machine (`server/embeddings.js`) |
| Database | restored from a copy | built from nothing (`bin/init-db.sh`, then the migrations) |
| Secrets | SSM Parameter Store | made on the server (`bin/secrets.sh`) + the `SERVER_SETTINGS` secret |
| Image | ECR | GitHub's registry (ghcr.io) |
| Deploy | SSM from QuickMind's `deploy-api.yml` | SSH from `deploy.yml` (`dev`, or `prod` once a client has a prod server) |
| Backups | S3 | the server's disk, and R2 when set up |
| Sign in with Apple | yes | no (a company's app has none) |

## On the server

```
/opt/quickmind/stack/        ../host/stack + stack/ (replaced on every deploy)
/etc/quickmind/host.conf     address, image, model, R2 bucket (every deploy)
/etc/quickmind/settings.env  SERVER_SETTINGS (every deploy, root only)
/etc/quickmind/generated.env the server's own secrets (made once, KEEP SAFE)
/data/quickmind/             Postgres, TEI's model, Caddy's certificates, backups
```

The host scripts a company server keeps run unchanged on `bin/common.sh`
here: `watchdog.sh`, `restore-db.sh` (its `aws` is R2 here), `enable-edge.sh`.

## Checks

`server/__tests__/selfhost-stack.test.js` runs `secrets.sh` and
`render-env.sh` for real and holds the Compose override to the API's
settings; `server/__tests__/migrations-fresh-db.test.js` builds an empty
database from nothing. Both run in the deploy's test job, with a real
Postgres.
