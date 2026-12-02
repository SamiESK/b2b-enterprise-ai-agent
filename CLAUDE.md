# CLAUDE.md — b2b-enterprise-ai-agent

The enterprise AI agent: server, desktop app, client folders, company servers
and on-prem installs. Forked from QuickMind on 2026-12-01 and independent of
it. Read README.md first (layout, branches, clients, setup).

**Background:** `docs/product-notes.md` is QuickMind's own working guide,
carried over: how the server and app think (AI pipeline, memory, metering,
auth, licenses, white label) and every invariant learned the hard way. Its
note at the top maps QuickMind's names to this repo's. Read the section for
a subsystem before changing it, and the ADR it names (`docs/adr/`). AGENTS.md
has the build mechanics.

## Rules

1. **One folder per client, never a branch per client.** `clients/<slug>/`
   holds everything about a client; `scripts/clients.js` is the one reader of
   it. A feature one client asked for is built in the product behind a switch
   and turned on for that client.
2. **`dev` never reaches a live client.** A dev app build is published to a
   feed only if the client's `feed` lists `dev` (test clients only); a dev
   on-prem image is tagged `dev`, never `latest` (what `qm-onprem update`
   pulls). `tests/clients.test.js` holds this; don't loosen it.
3. **No secrets in the repo.** Keys, passwords, license keys and server
   settings are GitHub secrets, per environment. A client's logo and its
   server's certificate (public) may be committed.
4. **App versions** are `1.0.<run number + VERSION_OFFSET>` (apps.yml). Never
   lower the offset: installed apps update only to a higher version.
5. **The dropdowns** in `apps.yml` and `deploy.yml` (the `client` input's
   options) must list the client slugs and `all`; `npm run check` reads the
   YAML and holds them equal to `clients/`.
6. **Servers are a stack in layers:** `infra/host/stack`, then
   `infra/selfhost/stack`, then (on-prem) `infra/onprem/stack`. Anything run
   on a server is tested twice: the second deploy fails in ways the first does
   not (Ubuntu's Rust coreutils, `put.sh`).
7. **The invariants in docs/product-notes.md hold here too**: fail closed on
   cost, license and auth gates; untrusted content stays untrusted; secrets
   never reach a client; the server is the source of truth for actions and
   metering.

## Commits are Sami's

Author and committer `Sami Eskirjeh <32425558+SamiESK@users.noreply.github.com>`,
signing off, no `Co-Authored-By: Claude` or `Claude-Session:` lines:

```
git config user.name "Sami Eskirjeh"
git config user.email "32425558+SamiESK@users.noreply.github.com"
git config commit.gpgsign false
```

## No comments in code

The code carries no comments, by decision (2026-12-02): don't add any. Tool
settings live in config instead: test environments in
`desktop/vite.config.js` (`environmentMatchGlobs`), lint globals in
`eslint.config.js`, shellcheck rules in `.shellcheckrc`. Background belongs in
docs/ (product-notes.md, ADRs, runbooks). Tests anchor on code, never on a
comment, and a test's cut throws when its anchor is missing.

## Checks

```
npm install && npm run lint && npm run check && npm test
cd desktop && npm install --ignore-scripts && npm test
```

Server tests that need a real Postgres (`*-db.test.js`) run when
`QM_TEST_DATABASE_URL` names one (deploy.yml's test job has one).
