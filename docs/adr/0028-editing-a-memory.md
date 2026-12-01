# ADR 0028 — Editing a memory by hand

Status: accepted (2026-10-22)

## Context

Memory could be read and forgotten, never corrected. A wrong memory ("lives in
Paris" when it is Lyon) had two remedies, both poor: forget it and hope the
next chat teaches it right, or say the right thing in a chat and wait for fact
reconciliation to supersede it. The Memory page now lists a topic's memories
beside the map, so the obvious action next to each one is to fix it.

A memory is more than its text. `user_memory.embedding` is what vector
retrieval matches, and the claim also lives on in the conversation text it was
extracted from (`memory_chunks`) and in summaries (`narrative` rows). Changing
only the text would leave the memory found by its old words, and the old claim
still served from the chunks: the same shape as the "deleted Maya but she's
still everywhere" bug that `deleteMemory` fixed for forgetting.

## Decision

**`PATCH /api/memory/:id` with `{ content }`** replaces a memory's text
(`memory.updateMemory`):

- Only the caller's own row (`WHERE id AND user_id`); a non-UUID id names no
  memory (404). The text is one trimmed paragraph of at most 2,000 characters,
  scrubbed for secrets as every save is (`memoryEdit.cleanMemoryText`).
- **Re-embedded, or nothing changes.** If the new text cannot be embedded the
  request fails (503) and the row keeps its old text and embedding. A row
  whose embedding does not match its words is worse than either.
- **A correction quiets the old claim.** When the new text embeds at least the
  stale-suppression radius away from the old (`memoryEdit.isCorrection`), the
  old embedding is handed to `_suppressStaleContext`, which soft-marks the
  chunks and narratives dominated by it, as when reconciliation supersedes a
  fact. The bound is now (there is no fresh corrective chunk to protect, as
  there is in reconciliation), and the edited row itself is excluded. A
  rewording, still close in meaning, leaves its context alone.
- The always-on cache is flushed, as on forget.

Rules shown in the map are not server memories: editing one edits
`settings.writingRules` on the desktop, as forgetting one already did.
Created dates are kept: an edited memory is not a new one.

## Consequences

- The desktop's Memory page edits in place (Map → a topic → Edit). Mobile can
  call the same route when it grows the same list; nothing it does changes.
- Each edit costs one embedding on QuickMind's key, as extraction does.
- Suppression is non-destructive (`superseded_at`), so an over-eager correction
  can be undone in the database without losing text.
