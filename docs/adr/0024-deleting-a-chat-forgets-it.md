# ADR 0024 — Deleting a chat forgets what it taught

Status: accepted (2026-10-09)

## Context

A chat leaves three kinds of memory behind (`server/memory.js`):

- **facts and preferences** extracted from its exchanges, and its **summary**
  (one narrative per conversation, ADR 0021): `user_memory` rows whose
  `source_conversation_id` is the chat;
- its **embedded text**: `memory_chunks` rows with `source_type =
  'conversation'` and `source_ref` = the chat's id.

Deleting a chat removed the chunks (`db/conversations.js` already did that) but
not the memories. `user_memory.source_conversation_id` is `ON DELETE SET NULL`,
so once the conversation row went, its facts and summary stayed, unlinked, and
kept informing answers. The person deleting the chat expected otherwise, and
said so: "if I delete a chat, will it also delete the memories too? It should."
Mobile's delete confirmation already promised it ("QuickMind also forgets what
it learned from it"). Meetings already behave this way: their memories cascade
(`source_meeting_id ... ON DELETE CASCADE`).

## Decision

**Deleting a chat forgets everything that chat taught**: its facts,
preferences and summary, and its embedded text. "Delete all chat history" does
the same for every chat; memories from meetings and imports stay.

- `memory.forgetConversation(userId, chatId)` and
  `memory.forgetAllConversations(userId)` delete the chunks, then the memories,
  in one transaction, retried on a deadlock as `clearUserMemories` is, and
  flush the always-on cache.
- `db/conversations.js` calls them **before** deleting the conversation row:
  after it, `SET NULL` has erased the link and the rows can no longer be found.
- **The fence.** Extraction runs for seconds after an exchange. Each forget
  records a fence (in-process and in Redis, like the full wipe's): one per
  chat, and one for every chat. The save paths (`saveChunks`, `saveMemories`)
  skip a chat's save that began before its fence, so a delete cannot be undone
  by an extraction still in flight.
- **Not a cascade.** The FK stays `SET NULL`. Other code deletes conversation
  rows too (the `hist_` twin cleanup in `migrations.js` removes duplicate rows
  of the same chat), and a cascade would take real memories with them. The
  forgetting is explicit, on the paths a person triggers.

## Consequences

- One route serves both clients (`DELETE /api/conversations/:id`, and
  `DELETE /api/conversations` for all), so desktop and mobile behave the same.
  The desktop's confirmations now say so; mobile's already did.
- A fact is attributed to the chat that last wrote it (an update re-points
  `source_conversation_id`), so a fact learned in one chat and restated in a
  later one goes with the later chat.
- Memories from chats deleted before this change have no link left and stay;
  they can be forgotten one by one on the Memory page.
- A chat deleted while signed out is deleted on the device only; its memories
  live on the server and are untouched until it is deleted there.
