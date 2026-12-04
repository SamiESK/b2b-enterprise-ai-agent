# QuickDot

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
QuickDot (also called MagicDot in the code) is a small dot that appears next
to text the user highlights in any app. Clicking it runs a prompt on that
text, such as Polish, Shorten or Explain, and can replace the text.

## Who uses it and when
Not available in company apps. Its list of prompts is kept because Notes use
it for transforms.

## How it works (in plain words)
- In the original product the app watches for highlighted text, shows the dot,
  copies the text, sends it to the server with the chosen prompt, and pastes
  the result back.
- Prompts are kept per user on the server.
- Outside services: the AI provider.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Off | Always (company apps) | Only the prompt list is kept, for [Notes](notes.md) transforms. |
| MODHS | On hold | | |

## Limits and known issues
- Off in every company app. A company policy for it exists on the server
  (default off), but the app does not offer the feature.

## Related
- [Notes](notes.md), [Company switches](company-switches.md)
