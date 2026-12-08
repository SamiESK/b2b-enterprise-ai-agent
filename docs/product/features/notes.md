# Notes

Last updated: 2026-12-04 21:28 UTC
Maintained by: EWP
Status: draft

## What it does
Users write and keep notes in the app. The agent can create or change notes
when asked in chat, and can use notes when answering. Notes can be rewritten
with one click ("Polish", "More professional", "More concise" or the user's
own transforms).

## Who uses it and when
Any user who wants to keep text, a to-do list or meeting points close to the
agent, and get help rewriting it.

## How it works (in plain words)
- The user writes in the Notes view or the strip's notes panel. Notes save
  themselves as the user types.
- The agent can make, change or delete a note from a chat ("save this as a
  note"); the user can undo it.
- Notes are kept per user in the server's database. When the user asks a
  question, the server gives the AI a short list of the user's notes so it
  can refer to them.
- When the agent searches notes, it matches the words of the question. With
  the `arabicText` company switch on, Arabic words match however they are
  spelled (alef forms, taa marbuta, alef maqsura, diacritics, tatweel,
  Arabic-Indic digits, and the article "al" in the question), using a search
  index the database keeps on the normalized text (no stored copy). The index
  is built only on a server where a company has the switch on.
- Transforms send the note text to the AI and put the rewritten text back.
- Outside services: the AI provider, for transforms and answers.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | Before 2026-12-03 | Dictating into a note is off with voice off. |
| MODHS | On hold | | |

## Limits and known issues
- Title up to 500 characters; note text up to 50,000 characters.
- The transform list is shared with [QuickDot](quickdot.md) prompts. QuickDot
  itself is off in company apps; only its prompt list is kept for notes.

## Related
- [QuickDot](quickdot.md), [Chat and history](chat-and-history.md)
