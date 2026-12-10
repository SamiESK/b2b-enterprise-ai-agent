# Memory

Last updated: 2026-12-10 05:53 UTC
Maintained by: EWP
Status: draft

## What it does
The agent remembers useful facts and preferences from a user's chats, so it
does not have to be told the same things again. Users can see, edit and
forget what it remembers.

## Who uses it and when
Every user, without doing anything: memory works in the background after
each chat. Users open the Memory view when they want to check or correct it.

## How it works (in plain words)
- After a chat exchange, the server asks a small AI model (Claude Haiku 5.5
  on the company's key) to note facts, preferences, open questions and a
  short summary of the chat.
- The server turns each note into a search vector using the embeddings
  service on the company's own server, and keeps notes and vectors in the
  database (PostgreSQL with pgvector).
- When the user asks something new, the server finds the most relevant notes
  and gives them to the AI with the question.
- In the Memory view the user sees a map or a list of notes, searches them,
  edits a note or forgets it. Forgetting a chat or clearing all memory is also
  possible.
- Search combines meaning (vectors) with keywords. With the `arabicText`
  company switch on, keyword search also works in Arabic: the question and
  the stored notes are compared after the same normalization (alef forms,
  taa marbuta, alef maqsura, diacritics, tatweel and Arabic-Indic digits), and
  the article "al" is ignored in the question, so "المستشفي" finds
  "مستشفى". The database normalizes with one SQL function and keeps a search index on
  it; no normalized copy is stored and the memory tables are not rewritten.
  The indexes are built only on a server where at least one company has the
  switch on: in the background after the server starts, or as soon as the
  switch is turned on. They are built concurrently, so the tables keep taking
  writes. Until they are ready, Arabic keyword search works without them.
  If a build stops before an index is made (for example a lock wait that
  timed out, which leaves the index marked invalid), the server tries again
  in the background every 10 minutes, up to 6 times, without a restart; each
  try drops an invalid index and builds it again.
- Each user's memory is private to that user.
- Outside services: the AI provider takes the notes (Anthropic for GOFSCO).
  Embeddings stay on the server.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | Before 2026-12-03 | Note-taking on Claude Haiku 5.5 since 2026-12-03. Local embeddings. |
| MODHS | On hold | | |

## Limits and known issues
From the session memory review (2026-12-04). The direction is agreed; work
has not started:
- If the AI provider is down, note-taking stops without warning. Planned:
  move note-taking to a local model on the server, queue and retry, never
  fall back to an outside service.
- The Haiku 5.5 price in the cost meter is correct (an earlier note said it was about 10 times too low, which was wrong; checked 2026-12-04).
- Planned quality fixes: scrub secrets before sending, do not turn screen
  text into permanent preferences, summarise whole long chats, make deletes
  recoverable and make "forget" also remove attachments. Arabic keyword
  search is built (switch `arabicText`, issue #120). Once any company on a
  server turns `arabicText` on, the shared trigram search indexes add write
  cost for every company on that server.
- No company-wide memory switch and no clean-up when someone leaves. Both
  are planned.

## Related
- [Chat and history](chat-and-history.md), [Import chats](import-chats.md),
  [Screen context](screen-context.md)
