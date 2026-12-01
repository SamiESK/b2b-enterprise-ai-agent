# ADR 0041: Notes opens on the list; transforms are QuickDot prompts

Status: built 2026-11-05 on `claude/upbeat-fermat-q76b3z`. Desktop only (the
server already had everything it needed); it needs a desktop build to show.
Not yet run against a real model: in the app, a transform's first answer is
the measurement.

## Context

The owner, on the Notes page (2026-11-05):

> i dont like when we first open up Notes, its this bar in the bottom to start
> typing … the first page should be a list of the notes they have, then a + to
> start new note … that field input field section at the bottom makes no
> sense. we can add a SEARCH BAR that would make sesnse on the top right

Of the mockups (the design canvas, row C):

> i like the C side by side, like if we first click on notes, its just the
> list, and if they click on the note it becomes a side by side? and what if
> they want to expand? and can we add transforms? like custom ones?

Asked whether a transform of their own should also show in QuickDot: "yes
share them with quickdot, build it".

Before this, Notes had two tabs (Notes / New Note) and a "Jot down a new
note…" box at the bottom of the list. Its Transforms menu had three fixed
rows (Polish, More professional, More concise), each run on the WHOLE note
through `processCommand`, the full command pipeline.

## Decision

**1. One page, three ways to stand** (`src/overlay/notes.js` `setMode`):

- `list`: what opening Notes shows. WORKSPACE / Notes, search and New note top
  right, "N notes · newest first", the notes by day (Today, Yesterday, a
  weekday, Last week, then months). No box at the bottom.
- `split`: a note picked (or made with New note) opens beside the list, which
  becomes a 300 px column with its own compact header and the open row marked.
  The toolbar has the save state, Transforms, expand and close.
- `expanded`: the note on its own, centred; "‹ All notes" goes back, the other
  button puts the list beside it again. The choice is remembered
  (`qm_notes_expanded`, this machine only).

Opening Notes from the sidebar always shows the list, a note left open saved
first (`_qm_enterNotes`, views.js). An AI note action only refreshes it
(`_qm_loadNotes`), so it never closes the note being read. A page under 700 px
(a container query on the page, not the window: the sidebar can be open or
closed) shows the note alone with "All notes", as when expanded.

**2. A transform of the user's own IS a QuickDot prompt.** One list, stored
on the server as before (`quickdot_prompts`): the same Free cap, the same
edits. One made in Notes is in QuickDot for text selected in any app; one made
in QuickDot is in Notes. Notes lists only the user's own that CHANGE text
(`kind` 'replace', `note-transforms.js` `isNoteTransform`): a 'read' prompt
such as Explain answers about the text and has nothing to put back in a note.
QuickDot's own built-ins (Polish, Shorten, Explain) stay QuickDot's; Notes
keeps its three. The New / Edit dialog says the transform is in QuickDot too;
there is no switch to keep one out of it.

**3. Every Notes transform runs the way QuickDot runs a prompt.** The request
and the reading of its answer are one module, `lib/transformCommand.js`,
which QuickDot now uses too (byte for byte what it sent before:
`transform-command.test.js` freezes the old text). Notes sends it through
`notes:transform` (`ipc/notes.js` `runTransform`) to the lean QuickDot
endpoint: one fast model, no memory, no lookups, no actions. The command
pipeline that ran the three built-ins could also create reminders, tasks or
notes, or answer with a `[DRAFT]` block, none of which belongs in a rewrite.
A note too long for one QuickDot request (`QUICKDOT_MAX_CHARS`, 20,000 with
the instruction, mirroring `server/config.js`) runs the old way, through the
command pipeline, which reads up to 200,000 characters. *(Superseded
2026-11-08, see the addendum: there is no cap, and the server does a long
transform in pieces.)*

**4. A transform changes the selection, or the whole note.** The selection is
read when Transforms is pressed (mousedown, which keeps the focus in the note
so the selection stays drawn), and the menu says which it will change. What is
sent is a piece of the note (`note-selection.js`): the characters inside one
block; whole list items, sent as a list and put back as items of the same list;
or the whole blocks a wider selection touches. The answer is applied only if
the note did not change while the model worked (and the piece's nodes are
still the note's), and only to the note it was asked about. Otherwise the user
is told, and what they typed stays.

**5. A save the server refuses says why.** `lib/quickdotPromptSave.js` is now
QuickDot's one save: a refused save (Free's sixth prompt, 403
`plan_limit_quickdot`) is taken back out of the cache and comes back with the
server's reason, where it used to stay in the cache, work until the next sync,
and vanish with nothing said. The API answers `null` for a write queued
offline (it answered `[]`, and the cache was emptied until the next sync). The
Notes dialog shows the reason with "See plans"; the QuickDot page's Create
keeps its modal open with it.

## Consequences

- The jot bar is gone; "New note" is the one way to start a note on this page
  (the Dock and tray "New note" press the same button).
- The built-ins' answers come from QuickDot's model routing, not the command
  pipeline's: no user memory or writing rules in them, and no side effects.
- A QuickDot prompt's name and instruction are shown in another window (the
  native Transforms menu): every string is escaped there
  (`note-transforms.js` `transformsMenuHtml`).
- `scripts/notes-page-probe.js` runs the page in Chromium (list, side by side,
  expanded, a narrow window, the menu in its own page, a selection transform,
  the dialog and Free's cap). It found the list-selection bug that
  `note-selection.js` fixes; jsdom could not have shown it.

## Addendum 2026-11-08: no character cap; a long transform in pieces

"Remove the character cap to stop receiving the api errors and ai stream
errors … for both enterprise and the client consumer app." The 20,000-character
cap on `/api/ai/quickdot` (and on `/api/ai/command`) is gone, and so is the
app's copy of it (`QUICKDOT_MAX_CHARS`): a note or a selection of any length
goes to the server whole. Without the cap a long transform would meet the
reply's token limit (8,192 tokens, about 30,000 characters) and come back cut
short, pasted over the person's text, so the server changes a text longer than
12,000 characters piece by piece inside that one request
(`server/transformPieces.js`): split at paragraph breaks (never inside a
``` block), each piece with the same instruction and rules and a line saying it
is part of a longer text, three at a time, joined back in order. A piece the
model declines stays as it was; every piece declined is the decline. It is one
request: one QuickDot use counted, metered piece by piece in one transaction.
The pipeline fallback stays only for a server from before this change, which
still refuses a transform over 20,000 characters with a 400.
