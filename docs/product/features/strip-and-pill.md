# Strip and pill

Last updated: 2026-12-09 21:40 UTC
Maintained by: EWP
Status: draft

## What it does
The pill is a small bar that floats on the screen above other apps. Clicking
it, or pressing a shortcut, opens the strip: a compact chat panel where the
user can ask the agent something without leaving the app they are in.

## Who uses it and when
Any user who wants a quick answer while working in another app, for example
to rewrite a paragraph, explain something on screen or draft a reply.

## How it works (in plain words)
- The pill shows its state: idle, thinking or an error. With voice off it is
  a typing-only "Ask" pill; the microphone buttons are hidden.
- In the strip the user types a question, attaches a file or pastes an image,
  and adds context from the + menu (screen, open apps and browser tabs,
  highlighted text).
- The strip has a header with history, new chat, new note and settings, and
  a small notes panel.
- Questions go to the company's server the same way as in the main window.
  Chats started in the strip appear in the main window's history.
- Strip settings (auto-dismiss and its delay, shortcut, auto copy, auto
  replace of selected text, start at login, size) are kept on the PC.
- Outside services: none beyond the AI provider used for chat.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On (typing only) | Before 2026-12-03 | Voice buttons hidden since 2026-12-03, when voice was switched off. |
| MODHS | On hold | | |

## Limits and known issues
- The "Record meeting" button and spoken questions are hidden in company
  apps (meetings are always off; voice is off for GOFSCO).
- The glass tint slider in Settings has no visible effect on Windows (#40).
- A strip the user opens stays open after an answer; before PR #159
  (v1.2.0-rc.2) it still minimised itself after 5 seconds.
- GOFSCO has test builds only (1.2.0-rc.2 tested; 1.2.0-rc.3 built, not
  installed yet); not yet published to the live stage.

## Related
- [Chat and history](chat-and-history.md), [Screen context](screen-context.md),
  [Settings](settings.md), [Voice](voice.md)
- #40, #20, PR #159
