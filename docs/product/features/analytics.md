# Analytics

Last updated: 2026-12-07 18:15 UTC
Maintained by: EWP
Status: draft

## What it does
Analytics counts how the app is used (for example how many chats or which
features), so we can see what helps and what breaks. It never sends what
users type or read.

## Who uses it and when
The product team, to improve the agent. Company admins have their own usage
view in the [admin console](admin-console.md) (Activity), which stays on the
company server.

## How it works (in plain words)
- The app and the server can send usage events to PostHog, an analytics
  service in the US. They do so only if a PostHog key is set: in the
  desktop build for the app, in the server's settings for the server.
- Before sending, fields that could hold user text (question, answer,
  content, file name, email, screen and similar) are removed, and long text
  values are dropped.
- Crash notes and some processing receipts stay on the PC.
- Requests the agent could not do are counted on the company server only, by
  kind of request and without the question or the answer. They are not sent
  to PostHog. See the [admin console](admin-console.md).
- Outside services: PostHog (US), only when a key is set.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Unknown, to confirm | | Desktop: on only if Sami's build includes a key. Server: on only if a key is in the server settings. |
| MODHS | On hold | | |

## Limits and known issues
- Whether the GOFSCO desktop build has a PostHog key is not known yet.
- Desktop logs stay on the PC; there is no central logging (#6).

## Related
- #6, #7, #186
- [Admin console](admin-console.md), older notes in `docs/POSTHOG.md`
