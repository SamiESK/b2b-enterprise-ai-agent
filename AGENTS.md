> **In this repository** (forked from QuickMind on 2026-12-01): only the
> server and the desktop app came over, plus the company-server stacks
> (`infra/host/stack`, `infra/selfhost`, `infra/onprem`) and the License
> Manager (`admin/`). Lines below about `mobile/`, `website/`, AWS/ECS/
> Terraform and QuickMind's release tags describe QuickMind, not this repo.
> README.md and CLAUDE.md are this repo's own guide.

## Repo Shape

- Multi-app repo, not a workspace: root is the Node/Express server, `desktop/` is the Electron app with its own `package.json` and lockfile, and `mobile/` is the Expo/React Native app (iOS + Android — runs on-device via Expo Go, no Mac needed; see `mobile/README.md` and `docs/adr/0006`). A native SwiftUI app previously lived in `ios/` — removed in favor of Expo, still in git history as a reference.
- The apps share the backend and history, NOT build outputs: electron-builder packages only `desktop/`, EAS/Metro only `mobile/`, AWS ECS runs `server/`. Release tags are scoped `desktop-vX.Y.Z` / `mobile-vX.Y.Z`.
- Real entrypoints are `server/index.js`, `desktop/main.js`, and `mobile/App.tsx`.
- `website/` is the marketing site (tryquickmind.com), a separate project with its own `package.json`. Edit `site-src/`, run `npm run build:site` in `website/`, and commit the regenerated `public/`: Cloudflare deploys `public/` as-is. Root ESLint, `.dockerignore` and the server/desktop `CI` workflow exclude site-only changes. The separate `Website CI` workflow tests discovery and builds the site; its completion does not trigger API deployment.
- `desktop/src/` is only the Vite renderer surface (`overlay/`, `strip/`, `shared/`). Main-process code stays in `desktop/*.js`, `desktop/ipc/`, and `desktop/lib/`.
- Packaged Electron builds do not read server files from `../server` directly. `desktop/scripts/stage-server.js` copies the client-safe subset into `desktop/server/` before packaging. Treat `desktop/server/` as generated.

## Commands

- Root install and desktop install are separate: `npm install` then `npm --prefix desktop install`.
- Root `.npmrc` sets `legacy-peer-deps=true`; desktop `.npmrc` pins an Electron mirror. Do not remove either unless you mean to change install behavior.
- Run the server only: `npm start`
- Run the desktop app in dev: `npm run desktop` or `npm start --prefix desktop`
- `desktop` start is not Electron-only: it rebuilds the renderer, starts `node server/index.js` from the repo root, waits for the server log to contain `listen`, then launches Electron.
- Enable renderer console forwarding + auto-open DevTools with `npm start --prefix desktop -- --devtools`.

## Verification

- CI order for server work is `npm run lint` then `npm test`.
- `npm run lint` covers both root server code and desktop JS; there is no separate desktop lint script.
- Server tests: `npm test`
- Single server test file: `npx vitest run --root server __tests__/actionEngine.test.js`
- Desktop renderer tests: `npm --prefix desktop test`
- Website checks: `npm --prefix website test` and `npm --prefix website run build:site`; `Website CI` tests both committed and rebuilt discovery and checks discovery-output parity.
- Single desktop renderer test file: `npm --prefix desktop test -- src/overlay/__tests__/home.test.js`
- There is no repo typecheck script at the moment.

## Integration Discovery

- When adding, changing, or removing API endpoints or integration surfaces, update their discovery inventory in the same PR.
- This includes authentication, scopes, transports, production URLs, schemas, and plan restrictions.
- Before completing these changes, follow the [maintenance checklist](website/README.md#maintenance-checklist). It covers existing formats and newly shipped surfaces.

## Build And Packaging

- Packaging commands live in `desktop/package.json`: `build:win`, `build:mac`, `build:all`, `dist`.
- Packaging always runs `build:renderer`, `build:client-env`, and `stage:server`; Windows builds also run `build:uia`.
- `desktop/scripts/make-client-env.js` generates `desktop/build/client.env` from a whitelist of public values layered from repo-root `.env` plus current env vars. Do not add server secrets to that whitelist.
- Windows UI Automation helper source is `desktop/native/uia/QuickMindUIA.cs`; output `QuickMindUIA.exe` is generated and gitignored.
- `desktop/scripts/build-uia-helper.js` is Windows-only and no-ops elsewhere.

## Runtime Gotchas

- Server startup validates env, requires `OPENROUTER_API_KEY` plus a DB connection, and runs DB migrations automatically before listening.
- `WORKERS=auto` or `WORKERS=<n>` enables clustered server workers; default local behavior is single-process.
- In production, empty `ALLOWED_ORIGINS` blocks web origins by design.
- `desktop/main.js` loads `.env` from the packaged app resources when bundled, otherwise from repo root.
- `QM_DEVTOOLS=1` is the runtime switch for renderer log forwarding and detached DevTools.
- `npm start` REGISTERS `quickmind://` to the dev electron binary, last-writer-wins and outliving the process — so it takes the handler from any installed QuickMind and keeps it, and browser consent prompts then read "Electron". `QM_NO_PROTOCOL_REGISTER=1` (repo-root `.env`) skips that, at the cost of `quickmind://` links opening the installed app instead of the one you are debugging. Launching the installed app once also takes the registration back.
- On Windows dev startup, `desktop/scripts/start-all.js` will try to rebuild the native UIA helper when stale so the app avoids the PowerShell fallback.

## Tests And CI Quirks

- CI installs desktop deps with `--ignore-scripts` because renderer tests run under jsdom and do not need the Electron binary. Since Electron 42 the binary is downloaded on first `electron` run, not at install, and `require('electron')` in plain Node downloads it too; `desktop/vite.config.js` sets `ELECTRON_OVERRIDE_DIST_PATH` so tests never do.
- Desktop Vitest coverage is only the Vite renderer tests under `desktop/src/overlay/__tests__/`; there is no broad Electron integration suite wired into CI.

## Existing Agent Instructions

- Issue tracker uses GitHub issues via `gh`; external PRs are not a triage surface. See `docs/agents/issue-tracker.md`.
- Triage uses the default five canonical label strings. See `docs/agents/triage-labels.md`.
- Security issue validation, remediation, and closure: load the self-contained project [security-issue-resolution](.agents/skills/security-issue-resolution/SKILL.md) skill before applying generic triage or implementation steps. No global skill installation is required.
- Architecture decisions are recorded in `docs/adr/` (0001 OpenRouter-sole-provider, 0002 iOS-in-monorepo, 0003 meeting live-notes cost model, 0004 conversation attachment memory, 0005 distribution & code signing). Read these before changing the relevant subsystem, and add a new ADR when you make a decision of similar weight. iOS scope lives in `docs/IOS-PLAN.md`.
