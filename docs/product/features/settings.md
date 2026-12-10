# Settings

Last updated: 2026-12-10 00:30 UTC
Maintained by: EWP
Status: draft

## What it does
Settings let each user set the app up the way they like: shortcuts, look and
feel, connections, imports and data clean-up.

## Who uses it and when
Every user, mostly when they start and now and then after.

## How it works (in plain words)
| Section | What users do there |
|---|---|
| General | Set shortcuts for the strip; grant permissions (Mac); clear all data on the PC |
| Assistant and strip | Auto-dismiss and delay, auto copy, auto replace, start at login, always show, floating pill, notification sound, strip size, glass tint, interface size; screen context and open-apps switches (may be locked by the admin) |
| Connect | Connect Google or Microsoft 365; sign in to company data sources |
| Import Chats | See [Import chats](import-chats.md) |
| Footer | App version; check for, download and install updates |

- Most settings are kept on the PC. Some (such as writing styles and rules)
  are kept on the server so they follow the user.
- Profile: name, photo and language.
- Outside services: none.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | Before 2026-12-03 | Microphone, voice and dictation settings hidden (voice off). |
| MODHS | On hold | | |

## Limits and known issues
- Hidden in company apps: the personal "AI model" tab (the company chooses
  models), the AI Apps section, plans and billing, and the Assistant
  actions switch.
- Windows glass tint slider: fixed in dev, not released yet (#40). With the
  app's own glass off it now shades the window; before, it changed nothing.

## Related
- #40
- [Strip and pill](strip-and-pill.md), [Updates](updates.md),
  [Company switches](company-switches.md)
