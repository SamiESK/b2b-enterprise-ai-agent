# QuickMind iOS — Plan & Scope

Status: **scaffolding** (skeleton in `ios/`, no live features yet).
Owner: Sami. Backend: shared `server/` on AWS ECS Fargate at
`https://api.tryquickmind.com` (same accounts/DB as desktop).

## The core constraint

iOS is a locked-down sandbox. The desktop app's defining features **cannot** be
ported:

| Desktop feature | On iOS? | Why |
|---|---|---|
| Global command overlay | ❌ | No system-wide floating window |
| Reads other apps' screen/UI | ❌ | No cross-app access (AX/UIAutomation don't exist) |
| Injects keystrokes / pastes into apps | ❌ | No global input injection |
| Screenshot the desktop for context | ❌ | No screen capture of other apps |

So iOS is **not** "the desktop app on a phone." It's a companion that reuses the
same backend for the features that *do* make sense on a phone.

## What the iOS app IS

The on-the-go QuickMind: your AI, meetings, memory, and documents in your pocket,
same account as desktop.

| Feature | Backend it reuses | Notes |
|---|---|---|
| **AI chat** | `POST /api/ai/command` (SSE) | No screen context; pure conversation + web search + memory |
| **Meetings** | `/api/meetings`, `/summarize`, `/live-notes` | Record on-device mic → same transcription/notes pipeline |
| **Memory** | existing memory endpoints | Read/browse what QuickMind remembers; carries across devices |
| **Documents** | multi-file upload → `files[]` on `/command` | Ask about PDFs/docs from Files/iCloud (see multi-file work) |
| **Daily Brief** | `/api/brief` (server + storage already exist) | Morning summary as a native view / notification |

## Phases

**Phase 0 — Auth (do first; everything needs a token).**
Google OAuth (PKCE) + email OTP against the shared Supabase project. Mirror
`server/auth.js` / `desktop/ipc/auth.js`. Store the session in the Keychain; wire
the access token into `APIClient`. Publishable key only.

**Phase 1 — AI chat.** Wire `ChatView` to the real SSE stream; parse the frame
types (`chunk`/`status`/`file_ready`); render markdown. Conversation history via the
same conversation endpoints.

**Phase 2 — Meetings.** List (done in skeleton) → detail view with notes → on-device
recording (iOS mic) posting to `/live-notes` + `/summarize`.

**Phase 3 — Documents & memory.** Files/iCloud picker → multi-file combined context
(the server already supports `files[]`). Memory browser.

**Phase 4 — Polish.** Push notifications (Daily Brief), widgets, iPad layout, App
Store submission.

## Non-goals (for now)

Any attempt to replicate the overlay/automation. Offline AI. A separate backend.

## Distribution

Apple Developer Program ($99/yr) → TestFlight → App Store. Unlike Windows
SmartScreen, iOS has no reputation grind — it's notarized-by-store or nothing.
See `docs/adr/0005-distribution-and-code-signing.md`.

## Open questions

- Reuse a Supabase Swift SDK vs. hand-rolled GoTrue REST (desktop hand-rolls it).
- On-device meeting transcription (SFSpeechRecognizer / WhisperKit) vs. server STT.
- Plan/billing surface on iOS (StoreKit vs. deferring to web checkout — note Apple's
  30% cut on in-app purchases).
