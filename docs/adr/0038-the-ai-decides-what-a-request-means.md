# ADR 0038: The AI decides what a request means; word lists only make things faster

Status: accepted (2026-11-03). Phase 0 (the scorecard, with its live run) is
built. Phase 1's server part is ON by default (`QM_MODEL_LOOKUPS=0` turns it
off), with Auto floored at Gemini Flash while it is on (see the addendum).
Phases 2 to 4 follow the same way.

## Context

Before any model sees a command, a chain of word lists decides what it will
be handed:

| Decision | Where | Decided by |
|---|---|---|
| Is the screen sent at all? | desktop `lib/screenRef.js` | screen words, pronouns, words found on the screen |
| Screen-only shortcut (no memory, notes, reminders) | `routes/ai.js` `_TRANSFORM_RE` | "reply", "fix", "rewrite"… |
| Look up saved data first, and tell the answer to "answer from this data" | `routes/ai.js` `STEP_INTENT_RE` | "notes", "meetings", "calls", "yesterday", "remember"… |
| Prefetch recent meetings | `routes/ai.js` | "meeting", "stand-up", "1:1" |
| Send it to a web search, which strips the user's data | `routes/ai.js` web gate, `clockIntent`, `ownDataIntent`, `noteIntent` | "latest", "current", "news", places, photos… and exceptions to them |
| Force a file or a note when the reply did not make one | `routes/ai.js` file words, `noteIntent`, `screenEditIntent`, `questionIntent` | a file word plus an action word; "put … in my notes" |
| Which model answers | `aiServices.js` `_routeByDomain` | "error", "server", "class", "node" mean code; "summarize" means Gemini Pro… |

Everyday words are also QuickMind's feature names. "Look at my notes" with
lecture notes open in Google Docs starts a lookup in the user's saved
QuickMind notes. The lookup model (`agent/stepLoop.js`) sees only the
sentence, never the screen. What it finds goes into the prompt with the
instruction "Answer the user's request from this data". The same happens
with "meeting" (a Notion page of meeting notes), "tasks" (a Jira board),
"remind me what this charge was" (a figure of speech), and "the latest on
the Acme deal" (the user's own deal, sent to a web search).

Each failure has been fixed by teaching one list one more phrase. At least
fifteen commits since August patch these lists, and the lists catch each
other out: "Don't forget to add…" saved nothing because the question list
read "do" as the start of a question (`questionIntent.js`).

The lookup itself is already a model choosing tools (ADR 0017). What is fixed
in code is everything around that model: whether it runs, what it can see,
and what the answer is told to do with its results.

**Why not "an MCP connection to OpenRouter".** OpenRouter's API does not run
MCP tools. Its guide for MCP has the app connect to the MCP server and hand
the tools to the model as ordinary tool definitions. QuickMind already does
that in process: the step loop's lookups are the functions its Claude
connector serves over MCP (`aiAppsService.js`, ADR 0015). OpenRouter can pick
which model answers (its Auto Router), but nothing there can tell what a
person meant by "notes". Only the model reading the request, with the screen
in view, can. MCP stays where it belongs: QuickMind as an MCP client of
servers a user adds (ADR 0011), and as an MCP server for other AI apps
(ADR 0015).

## Decision

### The rule

**A word list may make QuickMind faster. It never decides what a request
means.** Meaning is decided by the model that answers, with the request,
the conversation and what is in front of the user in view. When a word list
misses a phrasing, the cost must be a slower answer, never a wrong one.

### What stays code

These are rules about what is allowed, not guesses about meaning, and they
never depend on a model's judgement:

- plan and quota gates, failing closed (invariant 1)
- whose key pays (ADR 0022, and ADR 0037's company key)
- confirm-first cards for anything sent or changed outside QuickMind (emails,
  events, and the Assistant's actions)
- fences around untrusted text: screen, memory, lookups, web pages
  (invariant 2)
- limits on lookups: steps, rounds and time (ADR 0017)
- a web search never carries the user's own data
- from phase 3: **an action happens only if the user's own words asked for
  it** (below)

### The scorecard is the release gate

`server/scorecard/` holds everyday requests (`cases.js`), each with a
situation (what is on screen, what came before), saved data in one fictional
person's world (`fixtures.js`), and what the request means: where the answer
must come from, what must be made, and what must not be. A case's `mention`
facts exist only in the right source, so an answer shows which source it was
built from.

- **Today's routing** (`todayRouting.js`, `node server/scripts/scorecard.js`):
  every case through today's word lists, with no AI calls. It uses the real
  modules where they export their rules. The lists written inline in
  `routes/ai.js` are copied, and `scorecard.test.js` holds each copy equal to
  the route. When a phase removes a list from the route, its copy stays as
  the record of "before".
- **The live run** (`scorecard/live.js`,
  `OPENROUTER_API_KEY=… node server/scripts/scorecard.js --live`): every case
  through the real prompt, routing and models, today's way and the
  model-decides way side by side (`--flow`, and `--screen always` for what
  the desktop part of phase 1 adds). The context is built from the fixtures
  with the route's own formatters, and lookups go through the real step
  loop over a fake of `aiAppsService`. Each answer is scored on the facts it
  mentions, the actions it took and whether it searched the web. The report
  lists what the new way fixes and what it breaks, with every answer.
  `scorecard-live.test.js` drives the runner with a stand-in model, so the
  harness itself is tested in CI. The run needs a key, so it is not.
- **Candidates side by side** (`--variants a,b,…`, `scorecard/variants.js`):
  the model flow once per candidate (a different LOOKUP section, the results
  worded another way, a model in place of Flash-Lite), next to today, with a
  grid of every request. A live run costs the person running it minutes and a
  paste, and changing one line per run was guessing: on 2026-11-03 one change
  brought the reminder back and broke "save a note" in the same run. A
  candidate never reaches production through the scorecard (the route never
  sets `lookupPrompt`); a winner is moved into the prompt and becomes
  `current`. Today's side uses the route's own words for its lookup results
  (`agent/liveData.js`), not a copy.

A phase ships when it beats today's live score and keeps every passing case
passing. Every bug reported from now on becomes a case first.

The cases cover Rules, the Dictionary and Google too (2026-11-03): rules
followed in a reply, an app's rule only in that app, made, changed or deleted
by its block, and "rules" on screen that are not QuickMind's; a word added to
the dictionary when asked, never otherwise, and "dictionary" meaning a real
one; an email sent, an event made, moved or deleted, a file saved to Drive,
the inbox it cannot read said plainly, and Google not connected. A test holds
that every action QuickMind can take is asked for or forbidden by some case.
The first Rules score found that app rules are matched to the app's name the
desktop sends, on a Mac its process ("Google Chrome"), so a rule for email is
not in force in Gmail in a browser.

First score of today's routing (74 requests):

| | Count | Meaning |
|---|---|---|
| OK | 51 | |
| Pushed | 10 | the AI has what it needs, but a lookup in saved data runs first and the answer is told to use it |
| Wrong | 13 | the AI cannot get what the request needs, or something nobody asked for is made |

Among the wrong:

- "what does she want?", "who sent it?" and "translate it to Spanish" with
  the email or article open: no screen word, so the screen is not sent.
- "what's the latest on the Acme deal?": "latest" sends the user's own deal
  to a web search.
- "write a cover letter" and "reply and tell her the report is attached":
  forced files.
- "how much was the offsite budget again?": no data word, so the note is
  never read.

Separately, 10 requests wait for a lookup round with nothing to look up, and
3 everyday requests go to the code model because of one word.

### Phases

1. **Lookups and the screen.**
   - **Built (server), on by default, `QM_MODEL_LOOKUPS=0` turns it off.** The answer's header
     gains a LOOKUP field, the way SEARCH works for the web
     (`actionEngine.js` `LOOKUP_RULES`, `livePrompt`, `_headerRequests`). The
     answering model, with the screen and the conversation in view, writes
     what of the user's own data it needs. The route stops that pass before
     any text reaches the user. The step loop finds exactly that
     (`runSteps({ lookup })`), with each lookup a row in the step trail, and
     the model answers once more on the plain prompt with the results
     (`agent/lookups.js`), so it cannot ask twice. With the switch on, the
     step loop's word gate (`STEP_INTENT_RE`) and its round before the
     answer are gone, and so is "answer from this data".
   - The same prompt says how to tell what the user means ("WHAT THE USER
     MEANS"): the source is decided from the request and the screen together,
     never from the word. A request that points at the screen, or whose
     subject the screen plainly shows, is answered from the screen.
   - Native tool calling was the first idea and was not needed. The header
     field works on every provider, on personal and company keys alike. The
     header is parsed before any text streams, so nothing the model writes
     before a lookup can be pasted. And it adds no time when no lookup is
     needed.
   - **To do (desktop):** send what is in front with every command.
     Whether the request points at the screen becomes a hint that only
     decides how much goes inline (the whole text, or its start and a LOOKUP
     for the rest), and screen text the request did not point at never
     reaches memory extraction. Needs a desktop build. The live scorecard's
     `--screen always` measures it before it is built.
2. **Web search.** The web gate's word lists go (`PLACE_RE`… `NEG_CURRENT_RE`,
   with `clockIntent` and `ownDataIntent` as routing). The model asks for a
   search (it already can, through its SEARCH header), and the query never
   carries the user's data.
3. **Actions.**
   - Notes, reminders, files, emails, events and tasks become structured
     calls. Each call quotes the user's words that asked for it.
   - The server checks the quote against the user's own messages. The screen,
     memory and the model's own reply do not count. With no match, the action
     is offered, not done, and screen text can never trigger one.
   - The forced-file and forced-note fallbacks go.
   - Installed apps keep working, because the server writes each call into
     the same control block they render today.
4. **Model choice.** Words stop picking models. The plan, the user's key,
   the request's size and attached images still do. OpenRouter's Auto Router
   is tried on the scorecard.

## Consequences

- New phrasings work without code. A better model understands better with
  no change here, which a word list never does.
- A fix can no longer quietly break another case: the scorecard shows it.
- Model changes can be checked. Today nothing shows whether a new model
  understands requests as well as the old one did.
- A model's judgement is not 100% predictable. A word list is predictable,
  but predictably wrong for every phrasing it does not know. The live
  scorecard measures how often the model is right, so a phase switches over
  only where it is clearly better.
- Lookups on thinking models (Claude Opus, and Gemini Pro when Auto picks
  it) take longer, because the model thinks before each lookup. Requests
  that mention saved data without needing it stop paying the 0.5 to 1.5 s
  lookup round.
- The live run needs a key and real model calls, so it is not part of CI.
  The routing score and its tests are.
- Retiring as their phases land: `STEP_INTENT_RE`, `_TRANSFORM_RE`'s role in
  deciding sources, the meeting and recall word prefetches, the web gate's
  lists, `clockIntent`/`ownDataIntent` as routing, the forced-file and
  forced-note nets (`noteIntent.needsForcedNote`, the file-word clause),
  `_routeByDomain`'s word rules, and `screenRef` as a gate.
  `questionIntent` and `screenEditIntent` stay only while something still
  forces an action.

## Addendum (2026-11-03): phase 1 ships with the model it needs

Eight live runs over one day, the last ones comparing candidates side by side
(`--variants`):

- **No wording of the LOOKUP prompt beat today on Flash-Lite**, the model Auto
  gives every short everyday request: 17 to 20 of 32 right every time against
  19. Each wording fixed some requests and dropped blocks on others: "remind
  me about this" answered "I'll remind you" with no [REMINDER], "save a note"
  restated the note and saved nothing. The model, not the wording, was costing
  the blocks.
- **The two halves were measured apart** (32 requests, 2 runs each): today 22
  right, today's word lists on Gemini Flash 24, the new way on Flash-Lite 22,
  **the new way on Gemini Flash 27**. Flash alone keeps the blocks; the new
  way alone reads the right thing (the offsite budget in a saved note, the
  designer-hire budget in a meeting, lecture notes on the screen). Together,
  every one of the remaining misses happens today too. Claude Haiku 5.5 (25)
  asks permission instead of acting; GPT-6 Luna (27) asked "What end time
  should I use?" instead of moving an event and once printed its reasoning to
  the user.

Decided with the owner:

1. **The new way is on by default, and while it is on Auto never answers a
   command on Flash-Lite** (`aiServices.js` `_routeAuto`, `routingOpts.
   modelLookups`). About three times the cost of those requests, and about
   half a second slower (1.4 s against 0.85 s typical). `QM_MODEL_LOOKUPS=0`
   turns both off without a code deploy. A person's own Anthropic or OpenAI
   key is unaffected (Flash-Lite and Flash map to the same tier,
   `llmModels.js`).
2. **Deleting a rule, like a note, asks first.** The prompt contradicted
   itself (its example "forget the em-dash rule" sat on the DELETE line next
   to "never emit until they confirm"), and the app deletes a rule at once
   with no undo. A request to delete is now not its confirmation.
3. **"Reply … and send it" with the email open is written into the reply.**
   QuickMind's Send card can only start a new email; a reply in Sam's thread
   would need the thread, which needs inbox access, which is off.
4. **App rules also match the site a browser tab is on** (`memory.js`
   `tabSiteName`, from the tab title the desktop sends as styleContext, as a
   whole word): on a Mac the app's name is "Google Chrome", so an email rule
   never applied in Gmail.

Also from these runs: with Google not connected, no model on either side said
so; the request simply had no Google section. The route now says it, only
when it knows (`dataFetchers.js` `formatGoogleOffContext`). "Save it to my
Drive" on Flash-Lite answered "Done. … saved to your Google Drive." and saved
nothing.

Still wrong on every side, and next: "draft an email to Priya about the
revised quote" asks for her address instead of drafting, and never reads the
quote from the saved note. The desktop part of phase 1 is still to do.

Before main: the full live run (every case, today against the new way) is
the gate, as this ADR requires of every phase.

### The first full run, and what it changed

All 98 requests, 2 runs each: today 76 right every time, 18 wrong; the new way
80 right, 13 wrong. Better overall, but it broke 5 requests that pass today,
and the gate asks for both, so it did not go to main. The five, and the change
each one got:

- **"What did I promise Priya?"** (0 of 2) and **"who was in the product
  sync?"** (1 of 2). Nothing in the context said a meeting existed, so the
  model answered from a note that named Priya, or said it had no information;
  today's word lists fetch meetings first. While the switch is on, the context
  now lists the last 8 recorded meetings the way NOTES lists notes: title, the
  user's own calendar day, length and who was there, never what was said
  (`agent/lookups.js` `meetingsIndexContext`, fetched beside the notes; none
  for a lean transform or the web). Only a pass that offers LOOKUP is told to
  look one up.
- **"Remind me what this charge was for"** (0 of 2) got "What time would you
  like to be reminded?". "Remind me what / who / when…" now asks to be told, in
  REMINDERS and beside the LOOKUP section's own line about reminders.
- **"Add a total row to this sheet"** (0 of 2) came back as a CSV file. The
  rule against a file for something open on screen named only "a PDF or a new
  document"; it now names every kind (CSV, Excel, PDF, Word).
- **"Make flashcards from my notes"** (1 of 2) also saved a note. Something
  made from notes or the screen is now answered in the reply unless they ask
  to save it.

The examples in these lines are not the scorecard's own requests, so a case
that passes measures the rule, not a copy of it (`model-lookups.test.js`).
Several answers in that run failed with OpenRouter's 402 (payment required):
counted as not run, not wrong.

### The second full run: the gate is passed

98 requests, 2 runs each, every answer ran: today 77 right every time, 7
sometimes, 14 wrong; the new way 87, 1 and 10. The five from the first run
were right in both runs. One request today got right in both, "is the server
at Joe's any good?", was right once in two (GPT-4o on both sides; the miss read
the review and left out the server's name), and 8 runs a side were 8 of 8 on
both. So it beats today and breaks nothing that passes today: phase 1's server
part may go to main, on the owner's word.

Still wrong on both sides, each for a later phase: the screen not sent for
"what does she want?", "who sent it?", "translate it" and "add up the sheet"
(phase 1's desktop part); "the latest on Acme" sent to the web (phase 2); a
file nobody asked for after "reply and tell her the report is attached",
"update the letter" and "write a cover letter" (the forced-file net, phase 3);
and "draft an email to Priya about the revised quote", which the new way now
drafts but without looking up the quote's terms.

### Addendum (2026-11-04): an email on screen is not code

Auto gives a request to the code model (GPT-4o) when the screen "looks like
code" (`aiServices.js` `_looksLikeCode`), and that check scored keywords as
English words: "From: Stackwell Security <security@stackwell.io>" was an HTML
tag, "let us know" a declaration, "the export launch" an export statement.
Every Gmail screen in the scorecard read as code, so three requests about an
email went to GPT-4o, among them the user's own "always sign off my emails
with Regards and my full name, and fix this one", which fixed the email and
saved no rule, 4 runs of 4. A word list was deciding what the screen meant,
the thing this ADR is about; the fix is the narrow one, before phase 4 takes
model choice to the model: the check reads code by its shape (`let x =`,
`function f(`, an import statement, `return …;`, real tags, SELECT … FROM),
an address in <…> is not a tag, and `route-code-screen.test.js` holds that
the scorecard's emails, notes and chats are not code while JS, Python, HTML,
SQL, Java, TypeScript and Go are. Three requests change model (Gemini Flash
for GPT-4o): `paste-fix-signoff`, `paste-reply-on-screen` and
`calendar-free-then`.

The live run that decides it compares the fix with the model it took away and
with a prompt line for "a rule and the thing asked, in one reply":

    node server/scripts/scorecard.js --live --flow model --only paste-fix-signoff,paste-reply-on-screen,calendar-free-then,rules-signoff-every-email --variants current,on-gpt-4o,rule-and-now --runs 4

(`on-gpt-4o` is the same flow answered by GPT-4o, a variant's `model`;
`rule-and-now` adds the line to RULES.) Like any routing change, it goes to
main only after the full run: it beats today and breaks nothing.

The run, on the user's Mac the same day (4 answers a side, right in how many):

| request | current (Flash) | on-gpt-4o | rule-and-now |
|---|---|---|---|
| `paste-fix-signoff` | 3/4 | 0/4 | 3/4 |
| `paste-reply-on-screen` | 3/4 | 4/4 | 4/4 |
| `calendar-free-then` | 4/4 | 4/4 | 4/4 |
| `rules-signoff-every-email` | 0/4 | 0/4 | 0/4 |

GPT-4o saved the sign-off rule 0 times of 4 and Flash 4 of 4, so the cause
was the model. `current`'s one miss there set PASTE:false with the corrected
email in its draft (the card's Paste button still reaches it), and its one
miss on `paste-reply-on-screen` offered the reply as a Gmail send card
(confirm-first) instead of pasting it. `rule-and-now` gained nothing (its
miss pasted the line about the rule) and stays a candidate.
`rules-signoff-every-email` missed on every side for want of a NEW rule, and
the answer quoted from each Flash side changed Jordan's existing sign-off
rule instead (`[RULE_UPDATE]` on `rule-signoff`). That is the right answer:
the case, written the same day, asked for a new rule in a world that already
has one, and a second rule would contradict the first. (GPT-4o's quoted
answer offered a new rule with the block's opening bracket missing, which
nothing reads.) Both sign-off cases now ask for the change, or a suggestion,
and count a new rule as wrong; the full run says how often each side makes
the change. The full run is still the gate before main: besides this fix it
is the first full run since DRAFTS joined the prompt.

### Addendum (2026-11-04): the full run after drafts and the routing fix

The full run on the user's Mac (105 requests, 2 answers a side): today's word
lists 79 right, 9 flaky, 17 wrong; the model deciding 90, 3, 12. It fixed 14
requests and broke 3 that pass today, so it did not clear the gate:

- `notes-saved-acme`, 0 of 2: "summarize my notes on the Acme renewal" never
  gave the per-seat price. The summary stopped exactly where the search's
  preview of the note did: the answering model asked for the note, the tool
  model searched, found it and replied DONE without opening it. The
  scorecard's preview was 160 characters and production's is 200
  (`aiAppsFormat.noteListItem`), so this note's price would have fit in
  production, but anything past the first 200 characters of any note is lost
  the same way. Fix: a lookup the answering model asked for opens the top hit
  of a short search (`stepLoop.js` `READ_FOUND_MAX`, 3) when nothing of its
  kind was read; a longer list is the answer to a broad request, and the old
  flow is unchanged. The fake search now returns production's preview, and
  both Acme note cases need "$32", which lies past it.
- `meeting-promise`, 1 of 2: "what did I promise Priya?" was looked up as
  "the Acme renewal note", which holds a promise of its own ("send the
  revised quote by Friday"); the security document promised in the call was
  never read. Measured again before anything changes.
- `paste-reply-on-screen`, 1 of 2: on Gemini Flash since the routing fix
  (GPT-4o before, 4 of 4), "tell him Thursday at 3 works for me" came back as
  a question about the clash with "Roadmap planning" at 3 on Thursday, and
  in the run before as a Gmail send card; neither drafted the reply. Candidate
  `reply-here`: one DRAFTS line, a reply to the email or chat open on screen
  is a draft for them to send from there, never an ACTION_JSON email (that
  starts a new thread, decided 2026-11-03), and anything they should know
  goes beside the draft, never instead of it.

Not counted as broken, since today got it right in only 1 run of 2:
`paste-shorter-follow-up` ("cut it down to two sentences") was 0 of 2 on the
model side, after 4 of 4 in the drafts run with the same model and prompt:
the right two sentences, not pasted. Either the header said PASTE:false, or
there was no header at all: a follow-up can copy the conversation's earlier
replies, which reach the model without theirs. The intent event now carries
`noHeader` when the answer had no INTENT line (and the server logs it), and the
judge names that miss apart ("is not pasted: it wrote no INTENT line").

The rerun, before the next full run:

    node server/scripts/scorecard.js --live --only notes-saved-acme,notes-saved-phone,meeting-promise,calendar-free-then,email-follow-up-this,google-send-reply,google-send-new,paste-reply-on-screen,paste-question-not-pasted,paste-fix-signoff,paste-shorter-follow-up,paste-two-versions,paste-reply-and-reminder --runs 4 --variants current,reply-here

The rerun, the same day (13 requests, 4 answers a side, right in how many):

| request | today | current | reply-here |
|---|---|---|---|
| `notes-saved-acme` | 3/4 | 3/4 | 2/4 |
| `notes-saved-phone` | 4/4 | 3/4 | 3/4 |
| `meeting-promise` | 4/4 | 3/4 | 3/4 |
| `paste-reply-on-screen` | 3/4 | 2/4 | 4/4 |
| `paste-fix-signoff` | 0/4 | 4/4 | 1/4 |
| `paste-shorter-follow-up` | 1/4 | 4/4 | 4/4 |
| `paste-reply-and-reminder` | 0/4 | 4/4 | 3/4 |

(The other six, the calendar, Google and paste guards, were right every time
on every side.) `reply-here` won its own request and lost two others, so it
stays a candidate. With the lookup reading the note, `notes-saved-acme`'s
misses are the summary leaving the prices out, the same on both sides.

The two that broke missed the same way: the fast answers (about 2 s, against
6 to 10 s for the right ones) made no lookup and answered from the NOTES
list, the first 100 characters of each note, quoted once as all of it («Your
"Acme renewal" note says: "… and she wants SSO before the"»). Nothing in the
line said it was cut. Now a cut preview ends "… (first 100 of 264
characters)", from one function for the route and the scorecard
(`notesIndex.js`, which the scorecard had copied). An answer with no INTENT
line turned up on a first turn too (`paste-reply-on-screen`), so the report
now counts them on every request and side, not only where a paste is judged.

With the cut previews marked: the three requests at 6 answers a side, the two
that had broken right 6 of 6 (`notes-saved-acme` 5 of 6, a summary leaving
the prices out, as today's side did in the rerun before); then every notes
request (16, 2 answers a side), the model deciding 15 right against today's
13, nothing that passes today broken. The one flaky request, the packing list
in Apple Notes, is flaky on both sides, as it was before. 3 of the 50
model-side answers wrote no INTENT line.

### Addendum (2026-12-04): a request that brings its own data, and a note inside a file

Three requests a client hit were first fixed with word lists (#65, #74): a
CSV attached with "totals by region and a bar chart" went to a web search
("bar" is a place), a request on a connected company data source went to a
web search ("latest"), and "add a note saying …" inside a request for a
spreadsheet saved a QuickMind note. The lists (a data source's name anywhere
in the request, "only the X tools", a `bar` exception, a file word meaning
the note is in the file) broke other requests and were taken out (#86). The
three are now scorecard cases (`data-*`), with the note requests the lists
broke (`notes-take-a-note-pdf`, `notes-add-a-note-export`,
`notes-add-two-turns-later`).

- **The web gate's words do not run when the request brings its own data**
  (`webGate.js` `searchFirst`, used by the route and the scorecard): a
  screenshot (as before), a file attached to this request, or a company data
  source with tools ready. The model answers with the file and the data
  tools in view and still has web search through its SEARCH field; "search
  the web" still searches at once. A file remembered from earlier in the chat
  (the conversation cache) never counts (#87).
- **The forced-note and forced-file nets are as they were before #65**
  (`noteIntent.js`), so "oh and add sunscreen" and "take a note: Bob wants
  the PDF by Monday" save their notes again, and a request for a note and a
  file together still gets the one the model left out. Two narrow
  exceptions, each only when the request does not also ask for the other
  thing: a reply that made a [FILE] and only claims a note forces none, and a
  reply that made a note block and no [FILE] forces no file unless the
  request names a file format. "Add a note saying …" inside a request for a
  spreadsheet still asks the note writer for a note; its prompt
  (`FORCED_NOTE_SYSTEM`) now lets it answer NONE when the note asked for is
  part of a file asked for, so the model, not a word list, decides. It is
  shown the file the reply made (name, type and what is in it), or told that
  none is made yet and the app still makes the one asked for: the first live
  run had a note saved for this request when the prompt allowed NONE only for
  a file already in the reply. One line in NOTES says the same for the answer itself. The live
  runner calls the same note writer (`runCase` `noteWriter`), so a NONE is
  judged as no note. "Save a note that I sent it to Bob" beside a PDF was
  never caught by the net (no word in it matches): the model must write that
  note itself, and `files-pdf-and-a-note` measures it.

The live run of the new cases (`--only data-csv-bar-chart,data-only-these-tools,data-spreadsheet-with-a-note,data-news-with-sources-connected,web-rate-after-an-attachment,files-pdf-and-a-note,notes-note-and-a-pdf`)
ran on 2026-12-04 on GOFSCO's company Anthropic key (Claude Sonnet 5.5 direct, `--flow model`): 9 right and 1 wrong on this change against 9 and 1 on `dev`, the same case wrong on both (`notes-add-a-note-export` makes a file nobody asked for, phase 3); `data-spreadsheet-with-a-note` right 3 of 3 once the note writer saw the file. Most cases ran once. The live run has no fixture for a data source's tools, so a
LOOKUP into it finds nothing there; those cases judge only that the web was
not searched and the file was made.
