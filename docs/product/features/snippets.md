# Snippets

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
A snippet is a short spoken phrase that the app replaces with longer text,
for example "my address" becomes the full address. It works only when the
user dictates.

## Who uses it and when
Users who dictate the same text often. With voice off it has no use.

## How it works (in plain words)
- The user adds a trigger phrase and the text it stands for.
- Snippets are kept per user in the server's database and copied to the PC.
- When the user dictates exactly the trigger phrase, the app pastes the
  longer text instead.
- Outside services: none of its own; dictation uses Deepgram when voice is on.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Stored, not used; tab hidden | 2026-12-03 | The app hides the Snippets tab when voice is off, and snippets are only matched in dictation. |
| MODHS | On hold | | |

## Limits and known issues
- The whole dictation must match the trigger; a trigger inside a longer
  sentence is not expanded.
- There is no way to use a snippet by typing.
- "Clear all data" in Settings also wipes snippets.

## Related
- [Voice](voice.md), [Dictionary](dictionary.md), [Company switches](company-switches.md)
