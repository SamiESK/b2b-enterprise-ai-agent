# Meetings

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
The app can record a meeting from the PC, write a transcript, name the
speakers and produce a summary, notes and action items.

## Who uses it and when
Not available in company apps. It was built for the original product.

## How it works (in plain words)
- In the original product the user starts recording (or the app offers to
  when it sees a call). The app captures the microphone and the PC's sound,
  turns them into text with Deepgram or with a Whisper model on the PC, and
  sends the transcript to the server.
- The server writes the summary, notes and action items with the AI and keeps
  them in the database.
- Outside services: Deepgram (or Whisper on the PC), and the AI provider.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Off | Always (company apps) | The company app loads a "meetings off" version; the recording parts are left out of the build. |
| MODHS | On hold | | |

## Limits and known issues
- Off in every company app; there is no switch to turn it on.
- Recording meetings raises consent and privacy questions that would need a
  decision before any client use.

## Related
- [Voice](voice.md), [Daily brief](daily-brief.md), [Company switches](company-switches.md)
