# 0003 — Meeting live-notes cost model

Status: Accepted

## Context

`POST /api/meetings/live-notes` fires on a cadence during a meeting and regenerates
the structured notes. It was the single most expensive action per user — light users
were producing surprisingly high cost. Investigation (`server/routes/meetings.js`)
found two drivers: (1) it was routed to `gemini-2.5-flash`, whose OUTPUT is billed at
$2.50/1M; (2) it re-emits the full, growing notes JSON every tick, so it's
output-token dominated. There was NO premium-model upgrade bug — the routing was
correct; the cost was structural.

A delta-emit rewrite (model emits only new items, server merges) was prototyped and
then reverted: it removed the model's ability to consolidate/rewrite older bullets
mid-meeting, allowing reworded near-duplicates the server's exact-match dedup misses.
The user preferred keeping full re-emit for quality.

## Decision

- **Model:** default live-notes to `gemini-flash-lite` ($0.10 in / $0.40 out) — a
  ~5–6× output-cost cut with equal quality for this structured-extraction task; the
  JSON repairer + anti-loss guards absorb any wobble. Override via
  `MEETING_LIVE_NOTES_MODEL`.
- **Architecture:** keep FULL re-emit (model returns the complete updated notes each
  tick) so it can consolidate older bullets — no delta-merge.
- **Cadence:** desktop tick interval 30s → **90s** (`MEETING_LIVE_NOTES_INTERVAL_MS`
  default in `desktop/ipc/meeting.js`), cutting ticks per meeting to a third.

Net: ~15× cheaper for a typical meeting with no live-panel quality loss. The model
change is server-side (all installs pick it up on deploy); the cadence ships with the
next desktop build. The final one-shot `/summarize` keeps the stronger model.

## Consequences

- Live-notes cost is now dominated by meeting length × 90s ticks × flash-lite.
- The PostHog `live-meeting-notes` flag remains the hard kill-switch.
- If reworded-duplicate bullets ever become visible, add a periodic (every Nth tick)
  consolidation pass rather than reverting to delta-emit.
