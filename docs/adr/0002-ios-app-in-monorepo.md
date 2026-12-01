# 0002 — iOS app lives in this monorepo (`ios/`), built independently

Status: Accepted

## Context

QuickMind is adding a native iOS app. It talks to the SAME backend (`server/`) as
the desktop app — same auth, endpoints, accounts, database. Options considered:
(a) a Git branch, (b) a separate repo, (c) a new folder in this repo.

## Decision

Add the iOS app as a top-level **`ios/`** folder in this repo (sibling to
`desktop/` and `server/`).

- **Not a branch** — a branch is a changeset that merges back; a parallel product
  never does.
- **Not a separate repo** — the shared backend + shared context are the point;
  splitting fractures the API contract and the decision history.

Each app is built by its own toolchain from its own folder and they do **not** share
build outputs:
- Desktop → electron-builder (in `desktop/`) packages only `desktop/` files →
  `.dmg`/`.exe`. It never reaches into `ios/`.
- iOS → Xcode (in `ios/`) packages only `ios/` → `.ipa`/App Store.
- Server → AWS ECS runs `server/`.

Versioning is independent. Git tags are **scoped**: `desktop-vX.Y.Z` and
`ios-vX.Y.Z`, so release pipelines never collide.

## Consequences

- One repo for history + context; a single `AGENTS.md` tree covers all three apps.
- The desktop installer stays lean — an unreferenced folder is invisible to a build.
- iOS CI needs its own macOS-runner workflow triggered on `ios-*` tags (TODO).
- If iOS tooling ever demands isolation, splitting `ios/` out later is cheap;
  merging two repos back is not — so start unified.
