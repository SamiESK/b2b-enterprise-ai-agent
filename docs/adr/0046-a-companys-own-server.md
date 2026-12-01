# ADR 0046: A company's own server

Date: 2026-11-11 · Status: accepted

## Context

MODHS asked for QuickMind's backend on a machine of its own. A test server was
bought to prove the method first ("the server is a test server, just for us to
make sure everything is good"), and the same setup moves to MODHS's real
server once it is proven. The owner's decisions:

- a new `staging` branch deploys to the test server; `main` keeps deploying
  production on AWS, untouched;
- memory search moves off Voyage to an embedding model on the machine, TEI
  (Hugging Face's Text Embeddings Inference);
- dictation stays on Deepgram, sign-in emails on Resend as they are, and the
  address stays under QuickMind's domain ("I don't want to do a lot of work");
- MODHS's answers run on its own AI key (ADR 0037 addendum), as they already
  can.

Two things production never needed turned out to be broken for a new machine.
Production's database was restored from a copy, so nothing had ever built one
from nothing:

1. **The boot migrations failed on an empty database.** `user_memory` was the
   first table in `server/migrations.js`, before the `users` and
   `conversations` tables it references.
2. **GoTrue cannot start on a bare database.** It migrates into the `auth`
   schema and cannot create it ("no schema has been selected to create in").
   Given the schema, its 70 migrations (v2.196.0) run as `quickmind_app`, not
   a superuser: tried on the real image's binary against Postgres 16.

## Decision

**Production's single host, with what only AWS gave it replaced**
(`infra/selfhost`). The server runs `infra/host/stack` with
`infra/selfhost/stack` laid over it, and Compose merges
`compose.selfhost.yaml` over production's `compose.yaml`, so the two cannot
drift: Postgres, GoTrue, the API and Caddy are production's, by version.

| | Production's host | A company's own server |
|---|---|---|
| Secrets | SSM | made on the server once (`secrets.sh`: database passwords, GoTrue's secret and both its keys, the encryption key, the License Manager token) + `SERVER_SETTINGS`, one GitHub secret of `KEY=value` lines (OpenRouter, Deepgram, Resend, R2) |
| Image | ECR | ghcr.io, pulled with the deploy run's own token, signed out after |
| Deploy | SSM, from `main` | SSH, from `staging` (`deploy-selfhost.yml`, GitHub environment `modhs-staging`) |
| Backups | S3 | the disk (two days) and R2 when set up, through the AWS CLI in a container, so `restore-db.sh` runs unchanged |
| Database | restored | `init-db.sh`: on an EMPTY database only, `quickmind_app` (owner, not a superuser, past RLS as on the host), pgvector, and the `auth` schema; GoTrue and the migrations build the rest |

**Memory search on TEI** (`server/embeddings.js`). `EMBEDDINGS_PROVIDER`
is `voyage` (the default, unchanged) or `tei`. A search is embedded as a query
with the model's own query prompt, stored text as a document: Qwen3-Embedding
asks for an instruction before a search and none before a passage, Voyage's
model here takes neither. The vector columns take the model's size
(`EMBEDDINGS_DIMS`; 1536 for Voyage, 1024 for Qwen3-Embedding-0.6B): a new
database is built to fit, an empty column follows a changed model at boot, and
a column that holds vectors is left alone with a sentence in the log. An
unknown provider or a size pgvector cannot index stops the boot.

On a CPU, a model's time grows with the text: a text is searched by its first
2,000 characters, and an attachment of more chunks than
`EMBEDDINGS_RAG_MAX_TEXTS` is not searched at all but goes to the answer
whole (nothing is cut, ADR 0045). `server/scripts/embeddings-bench.js` times
the model on the machine and checks it ranks the right fact first, which is
how the model is chosen.

**The migrations build an empty database**: `user_memory` comes after what it
references, and `migrations-fresh-db.test.js` builds one from nothing on a
real Postgres. The deploy workflow's test job runs every real-database test
against `pgvector/pgvector`, production's image (main's CI has no database).

**The company app for the server** is the enterprise build's `api_url`: it
now sets the sign-in address too (a single host serves GoTrue at its own
address). **The License Manager** lists the servers it may send a token to, a
fixed list chosen on the sign-in card, never an address from the URL.

Found on the way: the attachment search's splitter never stopped at the end of
the text and padded every document to 460 chunks with copies of its last 80
characters, all embedded (on Voyage, in production too). A 13,000-character
file is 26 chunks now.

## Consequences

- One codebase: the server runs `staging`'s code, and production gets it when
  `staging` is merged into `main`. Nothing here runs from `main`, and
  production's deploy has no SSH key; this one has no AWS access.
- Dictation cleanup, and the API's other jobs that run on QuickMind's key
  (llmAuth.js), still go to OpenRouter on QuickMind's account. Moving them to
  the company's key is a separate change.
- The License Manager's server list is part of the website, which deploys
  from `main`.
- `/etc/quickmind/generated.env` is the server's other irreplaceable file:
  GoTrue's secret signs everyone in, and the encryption key decrypts every
  stored AI key and connection.
- The server's coreutils is Ubuntu's Rust one (uutils, the default since
  25.10), not GNU's, and they differ at the edges. The first deploy
  (2026-11-12) went through; the second stopped at "install: No such file or
  directory": the settings step read its text with `install -m 600 /dev/stdin
  <file>`, and uutils' install looks up the source's real path whenever the
  file already exists, which a pipe's `/dev/stdin` does not have (measured
  with Ubuntu 26.04's own builds, 0.8.0 and 0.10.0). Text sent over SSH is
  written by `bin/put.sh` (a temporary file renamed over the old one), and
  `selfhost-stack.test.js` runs that step twice. Anything new that runs on the
  server is tried on a second deploy, not only the first.
- The first deploy served its build (2026-11-12). Not yet measured: the
  embedding bench (`server/scripts/embeddings-bench.js`).
