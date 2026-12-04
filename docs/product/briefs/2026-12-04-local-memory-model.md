# Local model for memory writing

Last updated: 2026-12-04 15:00 UTC
Owner: EWP
Status: agreed (direction); work not started

## The problem or request

Memory search already runs on the client's own server: the store, the
embeddings and the search are all local. But writing memory is not. After
each answer, the server sends the exchange to the AI provider to pull out
facts, write a summary of the chat, tidy old facts and make a title. At
GOFSCO this goes to Anthropic (Claude Haiku 5.5) on the company's key.

Problems found in the session memory review (2026-12-04):

| # | Problem | Effect |
|---|---|---|
| 1 | Memory text leaves the server | Against the aim of keeping company data on site |
| 2 | If the provider is down, memory stops without telling anyone | No retry, no alert |
| 3 | If the company has no key, the vendor's OpenRouter key is used | Company data under the vendor's account (see the vendor key brief) |
| 4 | Withdrawn 2026-12-04: the Haiku 5.5 price in the cost meter is correct; the smaller gaps (cache rates, long prompts, web search fees) are priced by the usage ledger (#75) | None |

### Finding: the server cannot talk to a local model yet

The server knows three AI routes only: Anthropic, OpenAI and OpenRouter, each
at a fixed internet address. The OpenAI route is fixed to OpenAI's own
address. There is no setting to point it at a model on the same server. So a
new provider route is needed first: an "OpenAI-compatible" route with its own
address and no key, used for background jobs.

## Who asked, and who it helps

- Asked by the owner (EWP), following the session memory review.
- Helps company admins: no memory text leaves the server, and memory writing
  costs nothing per call.
- Helps staff: memory keeps working when the provider is slow or down.

## Proposed answer

| Point | Decision |
|---|---|
| Model | Qwen3-8B class, 4-bit, run with llama.cpp on the server's CPU, after a one-day speed test (a 4B model if 8B is too slow) |
| Interface | OpenAI-compatible. Any such server (llama.cpp, vLLM, Ollama) and any model can be used: it is a setting, so the harness stays model-neutral |
| What moves | All background memory work: fact extraction, chat summaries, fact tidying, titles, imports. The main chat answer keeps the company's chosen model |
| Answers | Asked for in a fixed JSON shape, so they always parse |
| If the local model is down | The job is queued and retried. It never falls back to an outside provider |
| Cost | Local calls cost nothing |

The owner also decided, alongside this:

- a company switch for memory, and removal of a person's memory when they
  leave the company;
- quality fixes: remove secrets before text is sent; do not turn screen text
  into lasting preferences; summarise the whole of a long chat, not only its
  start; make deletes recoverable; "forget" should not delete attached
  documents; keyword search in Arabic;
- one GitHub issue per problem.

## What it would take (rough size, who)

| Step | Who | Size |
|---|---|---|
| Speed test of 4B and 8B models on the GOFSCO CPU | EWP | 1 day |
| New OpenAI-compatible provider route with its own address | EWP, reviewed by Sami | Part of below |
| Background jobs to the local route, JSON answers, retry queue, no outside fallback | EWP | 2 to 3 days |
| New `llm` service in the stack beside TEI, pinned image and model file | EWP | Small |
| Memory switch, leaver clean-up, quality fixes | EWP | One issue each |

No desktop build is needed: the app only talks to the server. Downloads (a
llama.cpp image and one model file, about 5 GB) are pre-approved for agent
tool work; they will be pinned and recorded.

## Decision needed

- The direction is agreed (2026-12-04). The owner said "not yet" to starting:
  confirm when work may begin.
- After the speed test: confirm the model size (8B or 4B).
