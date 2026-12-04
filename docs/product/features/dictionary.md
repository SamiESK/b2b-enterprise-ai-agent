# Dictionary

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
A personal word list of names, terms and spellings the user wants speech to
text to get right. It only helps when the user speaks to the agent.

## Who uses it and when
Users who dictate or speak commands and find that some words come out wrong.
With voice off it has no use.

## How it works (in plain words)
- The user adds a word, and optionally how it keeps coming out by mistake
  ("it keeps coming out as"). Words can also be added from chat ("add this
  name to my dictionary") or learned when the user corrects a dictation.
- The words are kept per user in the server's database and copied to the PC.
- When the user speaks, the app passes the words to the speech service as
  hints, and swaps known mistakes for the right word.
- Outside services: Deepgram (speech to text) receives the words as hints,
  only when voice is on.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Stored, not used; tab hidden | 2026-12-03 | Voice is off, so the Dictionary tab is hidden and the words are not used. They can still be read and changed through the server. |
| MODHS | On hold | | |

## Limits and known issues
- Words up to 200 characters. Stars are kept only on the PC.
- The chat answer does not use the dictionary; only speech to text does.
- "Clear all data" in Settings also wipes the dictionary.

## Related
- [Voice](voice.md), [Snippets](snippets.md), [Company switches](company-switches.md)
- #12, PR #18
