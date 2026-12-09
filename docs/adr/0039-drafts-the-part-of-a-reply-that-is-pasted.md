# ADR 0039: Drafts, the part of a reply that is pasted

Status: built 2026-11-04; the prompt ships with main, the card needs a
desktop build. The card's own Paste was taken out the same day (the last
addendum): decision 3 and the first addendum describe it as it was.

## Context

The user, 2026-11-04, after setting up an email sign-off rule in the strip:

> It said, "Got it. It seems like the rule we created was a bit too
> specific…" and then "If that sounds good, here is the corrected draft" and
> gave me the corrected email. But I want to copy that email. I don't want to
> copy everything … I should have a separate copy button for that email.

> It didn't auto paste the email … It should have just pasted that email.

A paste was the whole reply or nothing. The header's PASTE flag said whether
to paste, and the strip pasted the entire answer (control blocks stripped).
A reply that held a message AND anything else (a line about the rule it had
just changed, a question) could only be pasted with the chat in it, so the
model rightly set PASTE:false and nothing was pasted. Copy was the whole
reply too.

A second cause, in the desktop: a command TYPED into the strip never pasted,
whatever the flag. `replace-selection` skipped every paste while the strip had
keyboard focus ("nothing external to paste into"), so a corrected email asked
for in the strip could not land in the Gmail reply behind it even when marked.

## Decision

1. **The model marks the message.** When a reply holds text the user will send
   or put into their app and anything else, that text goes between `[DRAFT]`
   and `[/DRAFT]`, each marker on its own line (`actionEngine.js`
   `DRAFT_RULES`, right after the PASTE flag rules, on both prompts). A reply
   that is only the message needs no block, so every reply that pasted before
   pastes the same now. A corrected or changed draft is a draft (PASTE:true
   when it is the text they will send). Two or more versions to choose from:
   one block each, PASTE:false.
2. **Only the draft is pasted.** `drafts.js` (server, `desktop/src/shared`,
   `mobile/src/lib`, one set of cases in `server/__tests__/drafts.test.js`)
   gives `pasteTextOf`: the one draft; the whole reply when there is none;
   nothing when there are several. The strip pastes through it
   (`shared/markers.js` `pasteTextFor`), at the end of a stream and for a
   prefilled answer alike.
3. **A draft is a card with its own Copy, and in the strip its own Paste.**
   The shared markdown renderer (`shared/markdown.js`) draws it, so the strip
   and the main window both have it, live while it streams (the strip's
   stable/tail split never cuts a draft in two). One document listener answers
   every card's buttons from `data-draft`. The whole-reply Copy, read-aloud and
   the Home feed get the draft's words without its markers. The old
   "Email"/"Letter" card around a whole reply is not drawn when there is a
   draft. Its look is the one the user put together from the designs (the
   addendum below), in `shared/draft-card.js`.
4. **Typed or spoken, the same request pastes the same way.** An answer marked
   for pasting, from a command typed into the strip, pastes into the app the
   strip was opened over (`state.lastFocusedApp`, which never names
   QuickMind), taken and spent inside the paste's own handler. Text typed to
   paste as it is (Shift+Enter) and anything with no app behind still never
   pastes into the strip.
5. **The phone** removes the markers and shows the draft's text in the reply.
   It has no paste and, for now, no Copy of a draft's own.

## Measured, and how to measure

- The scorecard judges pasting: `paste` (the answer's PASTE flag),
  `pasteHas` and `pasteNot` (what the paste would send, as the desktop sends
  it: `scorecard/live.js` `pastedText`). Six cases in the `paste` area
  (`paste-fix-signoff` is the user's own report, renamed), and
  `rules-signoff-every-email` for the sign-off rule that took the user
  several tries to set up.
- Before and after in one run, on both flows:
  `node server/scripts/scorecard.js --live --area paste --variants current,before-drafts,today-before-drafts`
  (`current` is the model flow as it runs, with drafts; `before-drafts` the
  same without the DRAFTS section, through `routingOpts.plainPrompt` and
  `lookupPrompt`, which the route never sets; `today` and
  `today-before-drafts` are the same pair on the old word-list flow). Leave
  out `current` and the run has no "after" on the flow that runs: the first
  run, with `--variants before-drafts,today-before-drafts`, did that.
- The page: `desktop/scripts/strip-draft-probe.js` on the real strip (a
  streamed reply with a draft is one card while it streams and once done; its
  Copy copies the email alone; the paste sends the email alone, marked as an
  answer; two versions paste nothing; no marker is ever shown).

## Consequences

- A corrected draft pasted into a field that still holds the first version
  lands at the caret, beside it, as a voice "make it shorter" always did.
  Selecting the old text first replaces it.
- The model must keep to the block. A reply that forgets it is a reply with
  no draft: pasted whole when PASTE:true, as before, which is the case the
  scorecard's `pasteNot` catches.
- NOT yet run against a live model or in the built app on a Mac: the
  scorecard's paste area is the first measurement, and
  `[paste] typed in the strip: pasting the answer into "…", the app behind it`
  is the log line for decision 4.

## Addendum (2026-11-04): the card the user put together

The first card (a box, Copy at its bottom right) was turned down on sight. Four
directions were drawn on the real strip page, and the one picked (a thin blue
rail down the side, "Copy · Paste" as words) was turned down once built: a
rail down the side of a block is a stock AI-chat look. Six more were drawn on
a design canvas, each in a full copy of the strip with working buttons: a
glass sheet, a reply preview, a card that says what happened, a letter in a
serif, versions in one card, rewrite chips. The user asked for "a combination
of 2, 3 and 5", shown on the canvas first and then built
(`desktop/src/shared/draft-card.js`, styles in `css/action-cards.css`):

- **2, it looks like the message about to go out.** A header with who it is
  to, from its greeting ("Hi ReelHunter," → "To ReelHunter", an avatar with
  the initial; anything else is "Draft"), and where it goes: the app behind
  the strip by the name its window gives (the last part of a title, "Inbox (3)
  - you@x.com - Gmail" → "Gmail"; `pasteTargetLabel`), set live by the strip's
  app context (`setDraftTarget`). Then the message, then **Copy** and
  **Paste into Gmail**. The greeting is read for a label only, never for what
  the reply means.
- **3, it says what happened.** When main says a paste landed, the card's foot
  turns green: "Pasted into Gmail · just now", with Copy and Paste again. The
  automatic paste at the end of a reply does it too (`expectDraftPaste`, told
  before the paste is sent, with the command's app), and what was pasted is
  remembered by its text, so the card drawn again (the strip reopened) still
  says so. With no app to paste into, Paste copies the message and says
  **Copied**, as it does when a paste could not land and main left it on the
  clipboard.
- **5, versions in one card.** Drafts with nothing but a label line between
  them ("Formal:", "**Casual:**", up to three words) are one card with a
  switch; the labels are the switch's, else "Version 1", "Version 2". Paste
  sends the one showing; the switch then says "Friendly pasted", and the other
  offers "Paste this one instead". Two versions are still never pasted by
  themselves. A sentence between two drafts keeps them apart, and a version
  still being written folds in once it is whole.
- **Spaced as an email.** A blank line is a paragraph break and a single line
  break stays one ("Regards," over the name), as the message looks once
  pasted. The reply renderer gave every line its own paragraph and every blank
  line a `<br>`. A block with a list, a quote, a heading or a table renders as
  the reply does; a code fence sends the whole draft there.
- **Not while it is written.** The foot appears once the reply is whole
  (`.streaming .qm-draft-foot`): half an email is not offered.
- **The main window** draws the same card with Copy only: nothing is behind it
  to paste into, and its own `replaceSelection` would land in QuickMind.
- Measured on the real strip page: `strip-draft-probe.js`, ten checks (the
  card, the spacing, the automatic paste and the green foot, Copy and Paste
  again, two versions, the switch and "Paste this one instead", nothing to
  paste into), three runs; the main window's chat styles draw the card with
  Copy only. NOT yet seen in a built app: the strip's app context names the
  app behind it on a real Mac or PC.

## Addendum (2026-11-04): every request judges the paste decision

Until today only the six paste requests checked whether the answer asked to
be pasted (its PASTE flag): an answer about the calendar typed into the
user's document would have passed every run, and a wrong paste is the worse
mistake, since it types into their app uninvited. Every scorecard case now
says `paste: true` (a reply or message to what is open on screen: ten of
them) or `paste: false` (everything the user reads or asks QuickMind to do:
eighty-six), except nine where it is a matter of taste, named with the reason
in `cases.js` `PASTE_UNJUDGED` (a list or letter edited in place, code, a
tweet with a news page in front, a draft with nothing open).
`scorecard.test.js` holds that a new case sets it or names its reason. The
saved report now marks each answer "pasted" or "no INTENT line".

The first run with it (the model deciding, 105 requests, 2 answers each, the
paste instructions word for word as in production): of the 168 answers that
must not be pasted, 1 was, "what's the current status on this?" with
Jazmine's email open, answered as a reply to her. Of the 20 that must be, 16
were. The other four came from two requests whose email never reached the
model: "reply the way I usually write" and "reply and tell her the report is
attached" hold no word the desktop's screen gate counts, so the screen was
not sent, and the answer asked what to reply to or wrote a reply to no one.
That is ADR 0038's desktop part (the screen with every command), not the
paste decision. 16 of the 210 answers wrote no INTENT line, and the report
names them: 5 were Perplexity's web answers, 1 GPT-4o's, 3 follow-ups, 1 the
answer after a lookup, the rest questions, confirmations ("Delete your
groceries note?") and action cards. None cost a paste: every paste miss had
its header. Only the second "draft an email to Priya about the revised quote"
may have lost something to it, the lookup of the saved quote it could not
ask for (that request fails for other reasons too). So asking the model again
when the header is missing waits until it costs a paste or a lookup.

## Addendum (2026-11-04): a new email is sent, not pasted

The user asked QuickMind to "write an email to Irene Soto (hr)" and got a card
with "Paste into Gmail". Next to Claude's card for the same request (a Subject
line, Copy, and "Send via Gmail" with a menu), they asked: "instead of a paste
to gmail, it should be a Send via Gmail, and a drop down … to Open in Mail. And
when i clicked on Send via Gmail, it would open a compose email tab … with the
subject body etc. left for me to add the receipient."

- **A new email carries its subject.** `DRAFT_RULES`: a new email (one that
  starts a conversation, not a reply inside a thread open on screen) always
  goes in a block, even when it is the whole reply, and its first line is
  `Subject: …`. A reply in an open thread, a chat message or a post has none:
  the thread keeps its own.
- **`splitSubject`** (`drafts.js`, the same in the server, the desktop and the
  phone, `drafts.test.js`) takes the subject off the top of a draft.
  `pasteTextOf` never carries it: a paste goes into the message.
- **The card.** A draft with a subject shows it as a field, and its foot is
  Copy and **Send via Gmail ▾** instead of Paste. Send via Gmail opens Gmail's
  compose page in the browser (`mail.google.com/mail/?view=cm&fs=1&su=…&body=…`),
  To left empty: the draft names who it is to, not their address. The ▾ offers
  Send via Gmail and **Open in Mail**, a new message in the computer's own mail
  app (`mailto:?subject=…&body=…`, CRLF line ends). The message goes as plain
  text (markdown's bold and links are taken out). The main window has the same
  buttons; it never had Paste.
- **A reply keeps Paste.** A new compose would take a reply out of its thread,
  which is why replies were written into the open email in the first place
  (decided 2026-11-03).
- **Long messages.** Electron hands Windows no link past 2,048 characters, and a
  mail app there takes no more; past 2,000 (8,000 elsewhere) the message goes on
  the clipboard, the link carries the subject alone, and the button says
  "Message copied: paste it in".
- **The menu hangs from the page**, not the card, so the card's rounded clip
  and the thread's scroll never cut it off, and the strip counts it as the
  strip (`strip-init.js`), or its click-through would let a click on it fall
  to the app behind.
- **Not the Gmail send card.** QuickMind can already send through Google
  (`send_email`, confirm first), but only with Google connected and a full
  address, and only when the user asks to send. This works for everyone and
  leaves the sending to them, as asked.

Measured: `strip-draft-probe.js` checks 11 to 14 on the real strip page (the
card, the Gmail link, the menu inside the window and clickable, the mailto
link). The scorecard judges it: `subject` (true for a new email, which must be
one block with a Subject line; false for a reply in its thread), set on the
user's own request (`email-new-payroll`), `email-draft-priya`, and five
in-thread replies. NOT yet run live:

    node server/scripts/scorecard.js --live --only email-new-payroll,email-draft-priya,paste-reply-on-screen,screen-reply,rules-email-reply,google-send-reply,memory-reply-my-way --runs 4

NOT yet seen in a built app.

## Addendum (2026-11-04): the first live run of the new email

The user ran that command on their Mac (7 requests, 4 runs each, today's way
and the model deciding). What it showed:

- **Replies stayed without a subject on the model's side.** `screen-reply`,
  `rules-email-reply` and `google-send-reply` were right 4 of 4 on both sides.
  Today's side (Flash-Lite) gave 3 of 4 `paste-reply-on-screen` replies a
  `Subject: Re: Quick sync?` line.
- **The payroll email always had its subject, not always its block.** Some
  answers on the model's side were the email alone, Subject line first, with no
  `[DRAFT]` around it, so the strip showed plain text: no card, no Send via
  Gmail.
- **"Is pasted into the app, which nobody asked for"** on every payroll run
  was the case's mistake, not the model's: PASTE's rules paste a message the
  user will send, and a new email with nothing open to paste into is a matter
  of taste, like `email-draft-priya`. It is in `PASTE_UNJUDGED` now.
- `email-draft-priya` still leaves out the 10% (open before this work), and
  `memory-reply-my-way` is not given the screen (the desktop part of ADR 0038).

What changed:

- **An email without its block is its card all the same.** `emailWithoutBlock`
  (`drafts.js`, all three copies) takes a reply that is ONLY a new email: its
  first line the subject, then a blank line, then the message. A line before
  it, no blank line, or no message, and it is not one (an answer that quotes
  "Subject: Q3 results" over "From: Bob" stays an answer). `renderReply`
  (`shared/markdown.js`) draws it as the email's card, and every reply
  renderer uses it: the strip while it streams (one card that grows), when it
  ends and from history, the main window's chat, and the meeting chat. Notes
  keep `renderMarkdown`: a saved note shaped like an email stays a note. The
  strip's "Email" box (`detectArtifact`) steps aside for it, as for a block.
  The scorecard counts such an answer as right.
- **The rule shows the layout and closes the "Re:" gap.** `DRAFT_RULES` now
  gives a new email's block as an example (a parking email to Leila, not one of
  the scorecard's requests), and says a reply in its thread never has a
  Subject line, not even "Re: …".

Measured: `strip-draft-probe.js` check 15 streams the payroll email without its
block onto the real strip page: one card while it streams and once done, its
subject, Send via Gmail with both filled in, no "Email" box, nothing loose. On
the old rendering it fails (no card, an "Email" box). NOT yet rerun live; the
same command is the check.

## Addendum (2026-11-04): no Paste on the card

In the strip, the card for an email to Irene in HR offered "Paste into
Claude": Claude was the app behind the strip. The user: "remove that paste to
claude button and logic. its gonna cause issues and i dont want it anymore",
and again, "do remove that paste into <app> button though".

- **Gone:** the card's Paste in every form. That is "Paste into Gmail", "Paste
  again" on the green foot, "Paste this one instead" and "Friendly pasted" on
  versions, and the Copied it fell back to with nothing to paste into. The
  app's name in the card's header ("To ReelHunter · Gmail") went too. A card
  has Copy, and a new email has Send via Gmail ▾. Nothing on a card pastes:
  `draft-card.js` never calls `replaceSelection`, and a test holds that.
- **Stays:** the reply's own automatic paste, which its PASTE flag decides. A
  spoken command's answer goes into the app or tab it came from. A typed one
  goes into the app behind the strip (decision 4, which the user asked for:
  "It should have just pasted that email"). When it lands, its card still
  turns green, "Pasted into Gmail · just now", with Copy alone. The app's
  name there is still the strip's `setDraftTarget`. Versions are never pasted,
  so their card never turns green.
- **Not the cause of the missing Send via Gmail that day.** The user was on
  the downloaded app, 1.0.1086, built at 18:04 UTC from c7c44741, before the
  card existed. The server already had the rule: the request asked in the strip
  came back with "Subject: Payroll Schedule Update". The same request in the
  main window came back with no Subject line, a miss of the rule.

Measured: `strip-draft-probe.js` on the real strip page, 15 checks. Checks 2
and 7 to 10 were rewritten: no Paste and no app named, with Gmail and then
Claude behind the strip; the green foot's Copy alone; Copy on a version.
`strip-drafts.test.js` clicks every button on a card in the strip and finds
no paste.

## Addendum (2026-11-04): a reply's "Subject: Re: …" line is dropped

The rerun on qm-dev (7 requests, 4 runs a side). The layout example worked:
the payroll email was right 8 of 8, its subject first, on both sides. A rule
was not enough to keep replies clean. "Not even Re: …" was in the prompt,
and still Flash-Lite (today's side) gave all 4 in-thread replies a "Subject:
Re: Quick sync?" line. Flash (the side production runs) gave 1 of 4
`screen-reply` answers one, which the report counted as broken.

"Re:" is how mail itself marks a reply, so the parser reads it rather than
hoping the model leaves it out. `splitSubject` (`drafts.js`, all three
copies) treats a subject that starts "Re:" ("RE:", "Re[2]:") as the
thread's own:

- it returns no subject, and the message without the line;
- the card is a reply's: no subject field, no Send via Gmail, and Copy takes
  the message alone;
- the paste never carries the line;
- the scorecard, which reads answers through the same function, counts such
  a reply right.

A new email that calls itself "Re:" has no subject of its own, and is judged
so. A forward's "Fwd:" keeps its subject, since a forward is a new message.
This reads the model's own output format and decides nothing about what the
request means (ADR 0038).

## Addendum (2026-12-09): "Open in Gmail", not "Send via Gmail"

The button opens Gmail's compose page in the browser with the subject and
message filled in. It does not use the Google connection, and it was shown
whether Google was connected or not. "Send via Gmail" read like sending from
a connected account (issue #155). The button and its menu item now say
**Open in Gmail**, next to **Open in Mail**; the ▾ is "More ways to open it";
the button's tooltip says nothing is sent. The DRAFTS rule tells the model
that opening the email sends nothing, so it never says the card sends it or
that it was sent. Sending from a connected Gmail is still the `send_email`
action, with its own Review and Send card. The earlier addenda keep the old
name as it was at the time.
