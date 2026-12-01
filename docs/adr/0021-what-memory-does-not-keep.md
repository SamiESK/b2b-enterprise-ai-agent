# ADR 0021 — What memory does not keep

Status: accepted (2026-10-07)

## Context

Memory has two stores (`server/memory.js`): `user_memory` (extracted facts,
narratives, preferences) and `memory_chunks` (raw text, retrieved directly and
quarantined in the prompt as source excerpts). An audit of what goes into them
found four things that cost more than they return:

1. **Screen text.** Every command saved the screen context verbatim as
   `highlighted` chunks. That was up to 16,000 characters of whatever window was
   in front: an inbox, a Slack channel, a bank page. It was mostly other
   people's words, kept for 90 days, never shown on the Memory page,
   retrieved into later prompts, and returned by the AI-apps connector's memory
   search (ADR 0015). It was also most of the rows: one capture is up to about
   11 chunks, while a typical message is 1–3.
2. **The assistant's replies.** Each reply was saved verbatim as
   `conversation` chunks, while the extraction prompt's whole premise is "record
   who the user is, NOT what the AI said". Old answers, wrong ones and unsent
   drafts included, came back as source excerpts, so the model cited itself.
3. **Narratives.** One narrative was saved per exchange, plus a conversation
   summary at exchange 2 and then every 4 exchanges, each summary appended
   rather than replacing the last. A 12-exchange chat left about 16 rows
   restating each other. RECENT ACTIVITY (the 5 newest narratives, always
   injected) filled with a single conversation.
4. **Curiosity facts.** The prompts asked for "curiosities … and questions the
   user had", so every one-off question became a fact ("User was curious about
   pasta cooking"). Facts are capped at 1,500 with oldest-out eviction, so this
   noise gradually pushes out the facts that matter.

## Decision

- **Screen text is not saved as memory.** It still informs the fact extraction
  of the exchange it came with, so what it reveals about the user is kept.
  Documents the user attaches are still saved (`imported`).
- **Only the user's own messages are saved as `conversation` chunks.**
- **One narrative per conversation.** The first exchange's narrative stands in
  until the conversation summary arrives. Each summary replaces every earlier
  narrative of its conversation (`extractAndSaveConversationSummary`). Later
  exchanges save no narrative of their own.
- **A one-off question is not a fact.** The extraction prompts keep only lasting
  interests: a topic the user comes back to, or says matters. A plain Q&A
  yields no facts.
- **Existing rows are cleaned up once** (`migrations.js`, marker table
  `_memory_trim_v1`):
  - every `highlighted` chunk;
  - every `conversation` chunk found inside an assistant message of its own
    conversation and in no user message;
  - every narrative but the longest of each conversation.

  Existing curiosity facts are not identified by any rule and are left alone.

## Consequences

- Recall of a past reply's exact wording goes. The conversation itself is still
  in History, and what it produced is in facts and the summary.
- Asking later about something that was only on screen and never discussed
  ("what was in that email I had open last week") no longer works. That is the
  intent: memory is about the user, and screen content belongs to other people.
- Fewer embeddings per command (no screen text, no reply), so lower Voyage cost
  and a smaller keyword scan per retrieval.
## Addendum — the rest of the audit (same day)

- **What the user chose to keep is not aged out.** The 90-day prune
  (`jobs.js`) and the 10,000-row cap (`saveChunks`) now count and evict only
  chat-message chunks. Kept meeting transcripts and attached or imported
  documents (`MEM.chunkKeptSources`) were losing their searchable copy after 90
  days; for documents, memory is the only lasting copy. They still leave with
  their source: deleting the meeting cascades (`source_meeting_id`), and
  deleting the conversation removes its chunks.
- **Secrets are scrubbed before anything is stored.** `secretScrub.js` runs in
  `saveChunks` (before chunking, so the embedding never sees the secret) and in
  `saveMemories`. It replaces each match with `[secret removed]`:
  - vendor keys and tokens (OpenAI, Anthropic, AWS, GitHub, Slack, Stripe,
    Google), JWTs and private-key blocks;
  - card numbers that pass the Luhn check;
  - values labelled as a password, PIN, API key, secret or token.

  The live command is untouched; only what is saved is scrubbed. A bare
  one-time code is not matched, since it is indistinguishable from any other
  number and expires in minutes.
- **Keyword retrieval is index-driven.** Both keyword queries now admit only
  rows containing at least one term (`lower(content) LIKE … OR …`). Trigram
  GIN indexes on `lower(content)` answer that with one index scan per term.
  The result set is unchanged, because rows matching no term were already
  dropped. The extension and the indexes are created behind exception guards,
  so a database that refuses them still boots and keeps the sequential scan.
  The operator class is qualified by the extension's own schema: a database
  that came from Supabase keeps extensions in `extensions`.

## Addendum — the AI's account of the screen (2026-10-28)

A fifth thing memory does not keep: **what the AI said was on the user's
screen.** "what the price of this house" with a Zillow listing pinned came back,
on the second turn, as "The 'Clips Engine' Google Sheet is open…". The listing
had not been read, and memory notes from an earlier chat about that sheet
filled the gap. The house chat's narrative then saved the mistake as what the
user did: "The user was attempting to find the price of a house, having shared
a Google Sheet titled 'Clips Engine'." The next retrieval would have served it
back as history.

The rule is the one this ADR already applies to the AI's replies: they are not
evidence about the user. The fact extraction (single and combined), the
narrative and the conversation summary prompts (`server/config.js`) now say:

- which page, tab, sheet or document was open or shared, and what it held, is
  recorded only when the user says so, never from the AI's account;
- when the user corrects the AI ("I'm talking about this"), neither the
  mistaken account nor the mix-up is recorded;
- passwords and other credentials, and where they are kept ("a sheet holding
  the accounts' passwords"), are never recorded. The scrubber above removes
  secret values; this keeps the description of where they live out too.

Reading memory got the matching rule (ADR 0032): a page named in memory is one
the user had open before, never what is on screen now.
`server/__tests__/memory-not-the-screen.test.js` pins both sides.

## Addendum — what the AI said it could not do (2026-10-28)

A sixth thing memory does not keep: **the AI's own excuses.** A WhatsApp chat
QuickMind had not read (its window was on another desktop, ADR 0034) left the
model to invent a reason, and the narratives kept it: "The AI clarified that it
was not being blocked but rather that its functionalities did not permit it to
read private chat messages directly from the user's screen." RECENT ACTIVITY
puts every recent narrative into every prompt, so from then on the model
refused with the chat open in front of the user ("My functionality does not
permit reading private conversations due to privacy and access limitations"),
and each refusal was saved again. A Google Sheet's "lack of deeper integration"
was kept the same way.

- The four extraction prompts (`server/config.js` `NOT_THE_AI_EXCUSE`) never
  record what the AI said it could not do or was not allowed to do, or why it
  did not do something. They record what the user was trying to do.
- Ones already stored are taken out of the prompt a sentence at a time
  (`server/aiExcuse.js`, used by `formatMemoryContext`,
  `formatRecentActivityContext` and `formatPreferencesContext`). The rows are
  untouched: the rest of a narrative still counts, and the Memory page still
  shows it. Quoted source excerpts are the user's own material and are not
  filtered.
- The live prompt (`actionEngine.js` `NO_INVENTED_LIMITS_RULE`): the user's own
  chats and messages in this turn's context are there to be read; memory and
  earlier replies never decide what the model can do; when something is not in
  the context, say it was not received, never a privacy or permission reason.

`server/__tests__/ai-excuse.test.js` pins all three.
