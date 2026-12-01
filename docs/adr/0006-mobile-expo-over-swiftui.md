# 0006 — Mobile app: Expo/React Native, not native SwiftUI

Status: Accepted (supersedes the SwiftUI approach in `ios/`)

## Context

The mobile app was first scaffolded as native SwiftUI (`ios/`) and CI-verified via a
macOS runner. But the founder develops on **Windows** and has no Mac. Native iOS
requires Xcode/macOS for every build, and there is no way to run a SwiftUI app on a
phone from Windows. The founder has **Expo Go**, which runs Expo/React Native apps.

## Decision

Build the mobile app with **Expo + React Native + TypeScript** (`mobile/`), replacing
the SwiftUI `ios/`.

- **Develop on Windows** — `npx expo start` → scan the QR in Expo Go → the app runs on
  the phone with hot reload. No Mac.
- **Same language as the rest of the stack** (server + desktop renderer are JS), so
  logic (API client, auth flow, SSE parsing, types) ports directly.
- **iOS + Android** from one codebase.
- Streaming chat uses **`expo/fetch`** (RN's default fetch can't read a streaming
  body); everything else stays within the Expo SDK so it runs in stock Expo Go.

The SwiftUI `ios/` is removed from the tree but preserved in git history as the
reference implementation (its auth flow, endpoint map, and SSE frame handling all
carried over to `mobile/`). The `ios-build.yml` CI is likewise removed; `mobile/` gets
a `tsc --noEmit` typecheck CI instead.

## Consequences

- Windows-only dev loop with instant on-device testing — the founder's core need.
- Expo Go covers the current scope (auth, API/chat, secure storage, later audio);
  a **development build** (via EAS, still cloud/no-Mac) is only needed if a native
  module outside the Expo SDK is added later.
- Shipping still needs the **$99 Apple Developer account** (+ Google Play) and an
  **EAS cloud build** — Expo removes the Mac for *development*, not *distribution*.
- Two frontends (Electron desktop + RN mobile) share logic but not UI. Mitigation:
  keep API/auth/types/SSE logic in `mobile/src/lib` cleanly separable so it can be
  extracted into a shared TS package the desktop also consumes.
- Supersedes ADR 0002's assumption that the mobile app is SwiftUI; the monorepo +
  independent-build + scoped-tag decisions from 0002 still hold (`mobile-vX.Y.Z`).
