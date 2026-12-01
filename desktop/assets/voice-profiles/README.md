# Voice-profile faces (Insights → Your Voice)

Line-art persona portraits shown in the voice-profile card
(`.qm-ins-vp-card__illus`). `insights.js` maps the user's dominant command
intent to one of these files (`FACE_SLUG`); a missing file falls back to the
hatched placeholder tile, so the set can ship incrementally.

Drop these 7 PNGs here (square-ish crop of just the artwork — no frame):

| File | Persona | Top intent |
|---|---|---|
| `refiner.png`         | The Refiner          | rewrite |
| `synthesizer.png`     | The Synthesizer      | summarize |
| `voice-thinker.png`   | The Voice Thinker    | dictation |
| `communicator.png`    | The Communicator     | reply |
| `knowledge-seeker.png`| The Knowledge Seeker | explain |
| `executor.png`        | The Executor         | extract_tasks |
| `power-user.png`      | The Power User       | general (fallback) |

The card renders each on a cream tile (`.has-face`), so black-line-on-transparent
or black-line-on-cream both read correctly on the dark UI.
