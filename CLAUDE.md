# CLAUDE.md — b2b-enterprise-ai-agent

The client side of QuickMind's enterprise edition. README.md has the layout,
branches and setup; read it first. The product code is SamiESK/QuickMind: a
change to what the app or server DOES belongs there (behind a switch when one
client asked for it), never copied here.

## Rules

1. **One folder per client, never a branch per client.** `clients/<slug>/`
   holds everything about a client. `scripts/clients.js` is the only reader of
   it; workflows call it, nothing else parses `client.json`.
2. **`dev` never reaches a live client.** A dev app build is not published to
   a feed unless the client's `feed` lists `dev` (only test clients). A dev
   on-prem image is tagged `dev`, never `latest` (what `qm-onprem update`
   pulls). `tests/clients.test.js` holds this; don't loosen it.
3. **No secrets in the repo.** Keys, passwords, license keys and server
   settings are GitHub secrets, per environment. A client's logo and its
   server's certificate (public) may be committed.
4. **QuickMind is checked out at the client's `core` ref**, at the workspace
   root, with this repo in `enterprise/` (apps, deploy) so QuickMind's build
   scripts run unchanged. QuickMind's host stack (`infra/host/stack`) is the
   base of every server; `server/selfhost/stack` and `server/onprem/stack` lay
   over it, in that order.
5. **App versions** are `1.0.<run number + VERSION_OFFSET>` (apps.yml). Never
   lower the offset: installed apps update only to a higher version.
6. **The dropdowns** in `apps.yml` and `deploy.yml` list the client slugs
   between `# clients-dropdown-start` and `# clients-dropdown-end`;
   `npm run check` holds them equal to `clients/`.
7. **Anything run on a server** is tested twice: the second deploy fails in
   ways the first does not (Ubuntu's Rust coreutils, put.sh).

## Commits are Sami's

Author and committer `Sami Eskirjeh <32425558+SamiESK@users.noreply.github.com>`,
signing off, no `Co-Authored-By: Claude` or `Claude-Session:` lines:

```
git config user.name "Sami Eskirjeh"
git config user.email "32425558+SamiESK@users.noreply.github.com"
git config commit.gpgsign false
```

## Checks

`npm ci && npm run check && QUICKMIND_DIR=../QuickMind npm test` (the stack
tests read QuickMind's host stack; a sibling checkout named QuickMind is the
default).

## Where the decisions are

In QuickMind's `docs/adr/`: 0037 (companies, white label), 0046 (a company's
own server), 0047 (on-prem license and kill switch, fully on-prem).
