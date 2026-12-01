# ADR 0033: One system prompt, with writing defaults

Status: accepted (2026-10-28)

## Context

Command and chat answers come from one system prompt, `server/actionEngine.js`
`COMBINED_SYSTEM_PROMPT`: `processCommandStream` sends it on a first turn and
`processConversationStream` on every follow-up. The repository also carried
three system prompts that nothing sent:

- `server/config.js` `PROMPTS.commandSystem` and `PROMPTS.conversationSystem`
  (with `PROMPT_COMMAND` / `PROMPT_CONVERSATION` overrides), read by no code
  since the repository's first commit;
- `server/actionEngine.js` `CONVERSATION_SYSTEM_PROMPT`, sent only by
  `processCommandWithHistory`, which nothing called.

Rules written into them looked live and were not:

- 2026-07-08 (`9098e12d`): a writing rubric, WRITING QUALITY, to fix generic
  email drafts, appended to the two `config.js` prompts. It never reached a
  model, and neither did their CONTEXT PRIORITY and FORMATTING RULES.
- 2026-10-03 (`572d1614`): the chat dictionary, "add Priya to my dictionary".
  The route carries out `[DICT_ADD]` and the desktop handles
  `dictionary_added`, but the instructions went only into
  `CONVERSATION_SYSTEM_PROMPT`, so no model was told the block exists.
- 2026-10-28: the first fix for memory standing in for the screen went into
  `config.js` too (ADR 0032).

Tests pinned these rules by reading `actionEngine.js`'s source, and passed on
the unsent copy.

## Decision

**1. One system prompt.** `COMBINED_SYSTEM_PROMPT` is it. The three others are
deleted, with `processCommandWithHistory` and the two overrides. The
dictionary section moves into it unchanged. `__tests__/writing-rules.test.js`
fails if a second `*_SYSTEM_PROMPT` appears in `actionEngine.js` or the
`config.js` prompts come back.

**2. Writing defaults, `WRITING_RULES`**, after COMPUTATION and before
REMINDERS. From the July rubric it keeps what the prompt lacked:

- a message the user will send: say what the user asked, answer each question
  the other person asked when the command or the context gives the answer,
  end with one clear ask when there is one, match their tone, no reflexive
  openers or stock phrases;
- a rewrite keeps the meaning, the voice and every name, number, date and link,
  and changes only what was asked (rewrites paste straight into the user's
  document);
- a summary leads with the main point and keeps the figures; an action item
  names an owner or a date only when the source does;
- a "should I" gets a committed answer; when unsure, say so; never invent a
  detail to fill a gap.

It leaves out what RESPONSE QUALITY already says, and four lines that fought
rules in the prompt:

| July rubric | Fought | Now |
|---|---|---|
| Answer in the first sentence | COMPUTATION: the working before the result, so a total is not guessed in one step | Lead with the answer, after the header line; a calculation shows its work first, a form gives each question first |
| Infer a missing detail sensibly | Never invent numbers (FORMS, live data) | A detail the user asked for that is nowhere in the context is a `[placeholder]`, never a guess |
| End with a brief offer to go deeper | ACT, DON'T ASK | Say what is needed, then stop |
| Code: no explanation, just the code | CODE FORMATTING (explanation goes outside the fences); people ask how code works | Dropped; CODE FORMATTING stands |

"After the header line" is new: "lead with the answer" must not push the
INTENT / PASTE line off the top, which the stream parser reads first.

**3. Precedence.** The defaults yield to the USER RULES and WRITING STYLE
blocks and to the REPLY CONTRACT, and name them as those blocks name
themselves (a test ties the names together). The identity and REPLY CONTRACT
text moves unchanged from `routes/ai.js` into `server/replyContract.js`, so
the comparison below sends exactly what the route sends.

**4. Changes are measured.** `server/scripts/writing-rules-compare.js` sends 13
real-shaped requests (an email reply, a price nobody gave, Slack, a user rule,
a rewrite, a summary, action items, a sum, a "should I", code, a form, a
one-line question, a follow-up) through the prompt with and without
`WRITING_RULES`, on production's routing and request code. It scores each
answer: per case (a price made up, a detail dropped, a total before its
working) and on every answer (the header line, the PASTE flag, a "Sure!"
opener, a "Want me to…?" tail). The report prints both answers in full. A
change to the writing defaults runs it first.

## Consequences

- Drafts, rewrites, summaries and action lists change. Auto routes most of
  these to Gemini Flash, Flash-Lite, Gemini Pro or GPT-4o, not Claude, so the
  block's ~540 input tokens (+6% on the prompt) are paid on most requests
  without a cache hit.
- It has not been run against a real model from here: the comparison needs an
  OpenRouter key this environment does not have. Its report is the
  measurement.
- "Add X to my dictionary" in a chat starts working. It never had.
- Still open: the deleted prompts' FORMATTING RULES (bold labels instead of
  `##` headings, lists only for three or more items, no emoji unless the user
  used one) never ran either. Wiring them in is a product call;
  `git show f9673f78:server/config.js` has them.
