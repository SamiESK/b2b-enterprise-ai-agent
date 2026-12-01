# 0004 — Conversation attachment memory (documents & images across follow-ups)

Status: Accepted

## Context

Attachments were injected into the prompt for ONE request and never persisted. The
client clears the attachment chip after send, so follow-up turns arrived with no
attachment and the model went blind ("I can't see the document/image you're
referring to"). Images had a per-conversation Redis cache (`convimg:`) but it was
only consumed by the file-generation path, never by plain Q&A.

## Decision

Attachments persist per conversation server-side (`server/routes/ai.js`) and are
transparently recovered on follow-up turns:

- **Documents:** cache the extracted text per conversation in Redis
  (`convfile:<conversationId>`, ~2h). On a turn with no fresh `fileText`, recover it
  and run the same RAG path as turn 1. Pro users also get a durable `memory_chunks`
  copy (conversation-boosted retrieval) for cross-session recall. Keys are stable
  because the client mints the `conversationId` before turn 1.
- **Images:** the `convimg:` cache (TTL raised to ~2h) is now also consumed for
  vision Q&A — recovered into the vision payload when a follow-up references the
  prior image. Gated on an explicit reference (images are un-trimmable vision tokens,
  so unrelated follow-ups must not re-embed them).
- **Multi-file:** up to 5 documents attach as ONE combined context; each is RAG'd
  independently and concatenated under `[Attached file: NAME]` headers. A single file
  collapses to the exact legacy path. See ADR 0002-era multi-file work.

## Consequences

- Follow-up Q&A ("can we terminate this contract?", "what colour is the logo?") now
  works without re-attaching.
- Server-side, so it reaches all app versions on deploy — no client rebuild.
- Cost: doc RAG re-embeds per follow-up (bounded); image recovery re-sends vision
  tokens only when referenced.
