# ADR 0018 — One run card per request

Status: accepted (2026-09-30)
Supersedes the presentation half of ADR 0017 (the step trail). The step
events, their ids and the server's step loop are unchanged.

## Context

ADR 0017 showed a multi-step request as a trail of steps, with the answer's
side effects drawn by the cards that already existed: a "Setting reminder" busy
card and a "Generating file" card inserted into the answer while it streamed,
a reminder card, a file card, and the email confirmation docked over the
conversation.

A screen recording of one real request ("go through yesterday's meeting, set a
reminder to talk to Ayub at 5, make a PDF, email it to him") showed what that
adds up to in the ~430px strip:

- four loaders in a row before anything real appeared (Thinking, Generating,
  Gathering your context, then the steps), over skeleton bars;
- the model's name as a step ("Using Gemini Flash…");
- the view jumping back up to the question as the trail folded;
- cards appearing in the middle of the answer and pushing the text down while
  it was being read;
- every action said three times: as a card, as a trail row, and as a sentence
  in the answer ("I've set a reminder…", "Here is the PDF…", "I'll send…");
- the email card covering the conversation.

## Decision

One card per request that does real work — the **run card**
(`desktop/src/shared/run-card.js`, `mobile/src/lib/runCard.ts`):

1. **One loader.** From the first step, the card's head line is the only
   "working" indicator. It never shows a model name.
2. **One row per thing, said once.** Lookups are rows; each thing the answer
   makes (reminder `w1`, note `w2`, file `w3`, email/event `w4`) is ONE row.
   It is announced as a placeholder the moment its marker streams in, and the
   real card (with its own buttons: Undo, Download, Save to Drive, Review,
   Send) replaces the placeholder in the same slot.
3. **Grow, never jump.** Rows grow in from zero height. A card created after
   the answer started goes below it, so nothing being read is pushed down. The
   strip follows only when the reader is already at the bottom.
4. **Reads fold, results stay.** When it's done the lookups fold into the head
   line ("2 done · 1 waiting for you"); rows with something to do stay open.
5. **What needs you stays small.** The email is a row with Review and Send;
   Review opens it in place. While it is scrolled out of view the strip shows a
   slim "waiting for you" bar above the input.
6. **The answer doesn't narrate.** The live-data prompt tells the model to
   write only what it found, never a sentence per action.

One thing and no lookups (a plain "remind me at 5") is just the row, with no
head line, which is what that request looked like before.

## Consequences

- The strip, the main window and the phone draw the same card from the same
  step and card events.
- `desktop/src/shared/step-trail.js` keeps its pure helpers (`isWriteStep`,
  `DEFAULT_TAIL`, `applyStep` on mobile); its `renderTrail` is no longer used
  by either desktop window.
- The strip's old docked email card stays in `mini-strip.html` only as the
  fallback for a thread with no message to attach the row to.
- While building it, the strip was found to parse action blocks from text that
  had already been stripped of them, so live reminder and note cards had
  stopped appearing; blocks are now read from the raw text and stripped only
  for display.
