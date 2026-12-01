# ADR 0022 — Bring your own AI key

Status: accepted (2026-10-07). Phases 1 to 3 (the server: all three
providers, and limits and billing) are built; phases 4 to 6 are listed at the
end. Amends ADR 0001.

## Context

Every AI request runs on QuickMind's OpenRouter key (ADR 0001), so every
user's AI use is QuickMind's cost and is capped by QuickMind's allowances.
Some users would rather pay a provider directly, with an account they already
have, and not be capped by an allowance built around QuickMind's costs.

Dictation is different. It runs on Deepgram, server-metered, and is not part
of this.

## Decision

A user can store their own key for **OpenRouter, Anthropic or OpenAI** and
switch **one** of them on. While it is on, the AI work they chose runs on it.

### What runs on the user's key

- Command mode (`POST /api/ai/command`): the answer, the web-search pass, the
  Google read-tool loop, the step loop, and everything the answer spawns
  (titles, file and email retries, memory extraction, conversation summaries,
  fact reconciliation).
- Chat (`/api/ai/chat`) and QuickDot (`/api/ai/quickdot`).
- Meetings: live notes, the summary, transcript polish, re-summarise, and
  "keep" into memory.
- Memory import (`/api/memory/extract-from-import`).
- The history list's backfill of old conversation titles. It is a side effect
  of listing, so it uses `llmAuthFor`: when the key cannot be used the titles
  wait, and the list itself never fails.

### What stays on QuickMind's key, for everyone

- Dictation and voice: Deepgram speech-to-text and text-to-speech, plus the
  dictation cleanup pass and spoken-command correction inside
  `/api/ai/transcribe`.
- Embeddings (Voyage) for memory and retrieval.
- The daily brief.

### How a request finds its key

- `withLlmAuth` (in `server/llmAuth.js`) is route middleware on the routes
  above. It looks up the user's active key and runs the rest of the request
  inside an `AsyncLocalStorage` context. `openRouterKey()` reads that context
  at call time. It is the only code that reads `OPENROUTER_API_KEY`.
- Every AI call goes through `llmGateway.js`, which reads the same context.
  QuickMind's key and an OpenRouter key go to `openrouterClient.js`; an
  Anthropic or OpenAI key goes to `llmProviders/anthropic.js` or
  `llmProviders/openai.js`. The tool loops do the same per round.
- A key is bound with `run()`, never `enterWith()`. `enterWith()` changes the
  caller's own context. Behind a proxy that reuses one upstream connection
  for many users, the next request on that socket would inherit the previous
  user's key.
- Background work keeps the context of the request that asked for it.
  `llmClient` captures the context when work is queued. `llmQueue` binds each
  job with `AsyncResource.bind`.
  - Before this, a queued job was started from another job's `.finally` and ran
    in that other request's context.
  - That bug also put usage events on the wrong request. It is fixed for both.
- The key is not enumerable on the context object, so no `JSON.stringify` or
  spread can carry it.

### Fail closed

When the user's key is switched on and cannot be used, the request stops with
a code and a sentence the apps can show as they are.

- It never moves to QuickMind's key.
- It never quietly switches model on the user's account:
  - the 404 fallback to Sonnet is off;
  - the overload fallback between background tiers is off.

  A model they did not pick is a charge they did not choose.

| Code | When |
|---|---|
| `byok_invalid_key` | The provider answered 401 (or 403 from Anthropic or OpenAI) |
| `byok_no_credit` | 402, or OpenAI's 429 with a quota or billing body |
| `byok_rate_limited` | 429 after the usual retries |
| `byok_model_unavailable` | 404: the account cannot use the model this needed (or OpenAI asks to verify the organisation first) |
| `byok_provider_unsupported` | The active key's provider has no connection (none since phase 2; kept for a future provider) |
| `byok_unavailable` | The key could not be read or decrypted |

- Refusals are HTTP **409**, never 401: both apps treat 401 as "signed out".
  - SSE routes send `{ type: 'error', code, error }`.
  - The global error handler maps any byok error that reaches it.
  - The status also keeps these errors out of Sentry, whose Express handler
    reports only 5xx.
- A failed key lookup goes to the error handler and stops the request. Not
  knowing whose key pays is not the same as "QuickMind pays".
- Saving a meeting is the one route a key problem does not stop.
  `POST /api/meetings/summarize` is what stores the transcript, and a recorded
  meeting must never wait on an AI key.
  - It uses `withLlmAuthOrRefusal`, which runs the request in a "refused"
    context: every AI call fails with the key's code.
  - The transcript is saved, the polish keeps the raw lines, and the notes come
    back empty with `summary_error_code`.
  - The desktop's retry sweep regenerates the notes through `/resummarize` once
    the key works.
- Lasting problems are stored on the key, so Settings can show them:
  - `invalid` and `no_credit` are written when the provider says so;
  - a key in `invalid` is refused before any round trip;
  - `no_credit` clears on the first success after a top-up.

### Storing a key

- Keys live in `user_llm_keys`, one row per user and provider.
  - Encryption is AES-256-GCM, through `integrations/crypto.js` with the same
    key as the OAuth tokens.
  - A partial unique index allows at most one active key per user.
  - Row-level security is on, like the other user tables.
- A key is checked with its provider before it is saved. Each check is one
  cheap read:

  | Provider | Check |
  |---|---|
  | OpenRouter | `GET /api/v1/key` (a used-up spending cap counts as no credit) |
  | Anthropic | `models.list`, through the official SDK |
  | OpenAI | `GET /v1/models` |

  What happens to the key:
  - a rejected key is not saved;
  - when the provider cannot be reached, nothing is saved;
  - a real key whose account cannot pay is saved, flagged `no_credit`.
- Checks are rate-limited to 10 per 10 minutes per user. Each one calls a
  provider for the user.
- `/api/ai-keys` takes a key in once and never returns it.
  - Responses carry only the last four characters.
  - The key is lifted off `req.body` before anything can fail and log it.
- Error reports never carry it either. `sentryScrub.js` strips request bodies,
  cookies and credential headers from every Sentry event. Provider error bodies
  go through `secretScrub` before they reach a log line or an error message.

### Google data and training

Prompts can carry Gmail, Calendar and Drive data. Google's Limited Use rules
forbid using that data to train models.

- **OpenRouter** requests keep `provider.data_collection: 'deny'` on the user's
  key, as on ours (`providerPrivacy.js`).
- **Anthropic and OpenAI** cannot be told this per request. Before one of their
  keys is switched on, the user confirms their account does not share API data
  for training. This is stored as `training_ack_at`. The privacy policy says
  the same (phase 6).

### Anthropic and OpenAI keys (phase 2)

QuickMind routes by OpenRouter model: Gemini, the fast-reply model, Claude and
GPT. A direct key can only run its own provider's models, so each routed model
maps to a tier, and the tier to that provider's model (`llmModels.js`):

| QuickMind routes to | On an Anthropic key | On an OpenAI key |
|---|---|---|
| A quick tier: Flash, Flash-Lite, the fast-reply model, Haiku, the mini GPTs, Llama, the web model | the `claude-haiku` model | the `gpt-5-mini` model |
| Sonnet, Gemini Pro, GPT-4o, GPT-5 | the `claude-sonnet` model | the `gpt-5` model |
| Opus | the `claude-opus` model | the `gpt-5` model |

- A model that is already the provider's own runs as itself: Claude Sonnet
  picked in Settings, on an Anthropic key, is Claude Sonnet.
- The targets are the same `config.js` entries QuickMind uses on OpenRouter,
  so one change moves both. Each can also be set on its own:
  `ANTHROPIC_FAST_MODEL`, `ANTHROPIC_SMART_MODEL`, `ANTHROPIC_TOP_MODEL`,
  `OPENAI_FAST_MODEL`, `OPENAI_SMART_MODEL`, `OPENAI_TOP_MODEL`.
- What the app shows, and what is priced, is the model that actually answered.

Both connections speak openrouterClient's protocol: text deltas, then the web
sources, then usage in the shape `usageMeter` reads. So nothing above the
gateway changed. Each also stops generating when the app stops reading an
answer; on a user's key, an answer nobody reads is their money.

**Anthropic** goes through the official SDK (`@anthropic-ai/sdk`).

- The client is pinned to `https://api.anthropic.com`, with no auth token. The
  SDK otherwise honours `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` or a local
  profile, any of which could send a user's key somewhere else, or alongside
  another credential. The key check is pinned the same way.
- Prompt caching: the system prompt always, and a conversation's prefix on
  history calls. A one-off message is not cached: it never repeats, and a
  cache write costs more than sending it.
- Background answers stream underneath (`finalMessage()`), so a long one
  cannot hit the SDK's limit on non-streaming requests.
- The tool loops translate both ways: OpenAI `tool_calls` and `role: 'tool'`
  messages become `tool_use` and `tool_result` blocks, and the answer comes
  back in the chat shape the loops read.

**OpenAI** is plain HTTPS to `https://api.openai.com/v1`.

- Chat Completions carries answers, background work and the tool loops. The
  Responses API carries web search.
- Both send `store: false`. The Responses API otherwise keeps every response
  for 30 days.
- Reasoning models (the GPT-5 family) get `reasoning_effort: 'low'` on the
  quick tier, since the default effort costs seconds before the first word.
  They get no `stop`, which they refuse.
- The request and stream shapes come from the official SDK's type definitions
  (`openai` 7.23.0). OpenAI's documentation site is not reachable from the
  environment this was built in.

### Anthropic keys outside a workspace

An Anthropic key can be made outside any workspace. Anthropic then refuses
every request from it that does not name a workspace in an
`anthropic-workspace-id` header: a 400, "This API key is not scoped to a
workspace". The first real key a user brought was one, and the check reported
it as "couldn't be reached", because every unexpected status counted as no
answer.

- **Stored with the key.** `user_llm_keys.workspace_id`, in the clear: a
  workspace ID is not a secret. `PUT /api/ai-keys/anthropic` takes an optional
  `workspaceId` (trimmed; `wrkspc_` and 6 to 64 letters or digits; Anthropic
  only). It is validated before any call to Anthropic, checked together with
  the key, and saved with it. Replacing a key replaces its workspace too.
- **Sent on everything the key pays for.** The key check sends the header when
  there is a workspace. So does the adapter (`llmProviders/anthropic.js`, via
  the SDK's `defaultHeaders`), on every request, since the request context
  (`userAuth`) carries the workspace beside the key.
- **Its own answers.** `key_needs_workspace` (the key needs one and none was
  given), `workspace_malformed`, `workspace_not_supported` (another provider),
  and `workspace_rejected` (Anthropic refused the workspace given, a 400, 403
  or 404 that names it). Each has a sentence saying what to do. Any other
  unexpected status is still "no answer", and is now logged with its reason.
- **On the desktop, only when needed.** Most keys are made inside a workspace,
  so the add-key form shows a Workspace ID field only after the server answers
  `key_needs_workspace`, or when replacing a key that had one. What the user
  typed stays in its field across that re-render, so they never paste the key
  twice. The key's card says which workspace it runs in.

### Web search on a direct key

On a direct key, web search uses the provider's own search tool.

| Key | Web search |
|---|---|
| OpenRouter | OpenRouter's web plugin, as on QuickMind's key |
| Anthropic | Its `web_search` server tool: the basic `web_search_20250305` version, at most 3 searches per answer. The newer version adds a code-execution step and runs only on some models. |
| OpenAI | The Responses API's `web_search` tool |

Their citations come back as the same sources the app already shows, minus any
that only echo QuickMind's own context back (`citations.extractPromptUrls`).

### Plans and limits (phase 3)

A key lifts the AI **cost** limits, and the **product** limits stay. (Phase 3
let any plan use a key; phase 4 narrowed that to Bring Your Own, Pro and Max.
See the next section.)

**How a call on the user's key is recorded.** QuickMind spent nothing and no
credit is drawn, so its `usage_events` row says exactly that:

- `est_cost_usd` 0, `credits` 0, `is_premium` false;
- `paid_by` is `'user'`, and `user_cost_usd` holds what their key spent.
- A company's own key (ADR 0037 addendum, 2026-11-02) is recorded the same
  way with `paid_by` `'company'`; it runs through this same machinery
  (`llmAuth`, `owner: 'company'`), with its own sentences for its people,
  and its admins set it in their app (Settings › Organization).

`usage` and `usage_transactions` gain `user_cost_usd` the same way.

Every reader of these tables measures QuickMind's spend and credits: the cost
caps, the premium pool, the Subscription screen's credit bar, the admin
figures and the analytics scripts. So none of them needed a change to stop
counting the user's key, and none can be missed by a future one.

What QuickMind still pays for on such a request stays QuickMind's: Voyage
embeddings, Deepgram, and paid image search.

| Limit | On the user's own key |
|---|---|
| Daily and period cost ceilings (`checkQuota`) | Lifted: they guard QuickMind's spend |
| Premium credit pool, and top-ups | Not drawn |
| Free's base-models-only rule (`allowPremium`) | Lifted: Auto may pick a premium model, on their key |
| Free's 15 commands a day; the Pro/Max fair-use command ceilings | Kept: they count actions, whoever paid |
| The global daily request cap | Kept: an abuse guard, not a cost one |
| Picking a model in Settings | Kept as a paid-plan feature: Free stays on Auto |
| Memory, rules, chat import, QuickMind in other AI apps | Kept as paid-plan features |
| Dictation minutes, meetings, meeting length | Kept: Deepgram is QuickMind's cost |

The two gates that lift (`checkQuota`'s cost ceilings and `allowPremium`) read
the same request context that chose the key. So they cannot disagree with it:
a request that skips a ceiling is one whose AI cannot run on QuickMind's key.
Both still fail closed when they cannot read what they need.

**What the user is shown.** Both apps get these figures from the server:

- `/api/subscription` adds `ownKey: { provider, estCostUsd, calls }` for the
  period.
- `/api/ai/usage` adds `todayUserCostUsd` and `last30Days.userCostUsd`.

How exact the spend figure is depends on the key:

- **OpenRouter:** exact, since OpenRouter reports what it billed.
- **Anthropic and OpenAI:** tokens at list price, without either provider's
  web search fees. It is labelled an estimate.

A meeting summary the user's key refused is not metered at all, since that
call never ran. Before this, the transcript's length was metered anyway.

### The Bring Your Own plan (phase 4)

A $10 a month plan, **Bring Your Own**: everything in Pro, with all of the
user's AI on their own key and no credits included.

| Plan | Own key | Without a working key |
|---|---|---|
| Free | Not allowed: a saved key is ignored and the request runs on QuickMind's AI | QuickMind's AI, Free limits |
| Bring Your Own | Required | No AI: `409 byok_key_required` (or the key's own `byok_*` code) |
| Pro, Max | Allowed, switched on or off by the user | QuickMind's AI, their credits |

- **No fallback on Bring Your Own.** With no key, or a key that fails, its AI
  stops until the key is fixed. Dictation, meetings, notes and memory keep
  working, since none of them run on the key. QuickMind's AI would be a $10
  route to Pro's features with QuickMind paying for the AI, so it is not
  offered, not even at the Free allowance.
- **Plan rules live in `config.js` `PLANS`**: `ownKey` (may use one) and
  `ownKeyRequired` (must). `llmAuth._resolve` reads them from the same row as
  the key (`llmKeys.activeKeyForSubject` joins `users.plan`), so one query
  decides both. `/api/ai-keys` refuses to save or switch on a key for a plan
  without `ownKey` (`403 plan_required`), before any call to a provider.
- **No credits, no packs.** `premiumModels` is false on Bring Your Own: that
  flag is the credit pool, not model access. Model selection is on, and every
  model runs on the key. Hidden cost ceilings sized for $10 still guard what
  QuickMind pays for (Deepgram, embeddings).
- **One list of plans.** `PLAN_KEYS` (`free`, `byo`, `pro`, `max`) is read by
  admin, the plan overrides and `/api/subscription`. Stripe maps
  `STRIPE_PRICE_BYO` to `byo` both ways.

**On the desktop:**

- **Settings → AI Model** opens with "Your own AI key": add (provider, key,
  and for Anthropic/OpenAI the training confirmation), check, switch on or off,
  replace, remove. Free sees a lock pointing at the plans. Bring Your Own has
  no off switch and no "use QuickMind's AI instead", since it has none. With a
  key on, each model in the list says what it runs as on that key.
- **The fix-it card.** A `byok_*` code in the strip, the main window or
  QuickDot shows the server's sentence, "Fix in Settings" (except a rate
  limit, which is waited out), and **Retry**. Retry removes the failed exchange
  and sends the same command again, so a user who fixed their key does not
  retype it.
- **A refusal before the stream starts reaches the screen.** The stream reader
  used to drop a non-2xx response without a word, so a `409 byok_*` left the
  strip waiting. It now becomes the same `error` event, code included.
- **Subscription** shows Bring Your Own as a wide card under Free, Pro and Max.
  On Bring Your Own the period box lists what was used (the key's spend,
  billed by the provider; dictation; meetings; connected apps) instead of a
  credit bar. On Pro or Max with a key in use, the key's spend sits above the
  credit bar, which it does not touch.

## Consequences

- A broken key shows up as a clear, fixable error, never as QuickMind quietly
  paying or a model quietly changing.
- Amends ADR 0001: on QuickMind's key, everything still goes through
  OpenRouter. From phase 2, a user's key may go to Anthropic or OpenAI
  directly.
- Voyage embeddings and Deepgram stay QuickMind's cost for every user.
- A heavy user on their own key costs QuickMind almost nothing for AI, and
  still has the same command caps and feature set as their plan. The figures
  QuickMind reads for its own costs (`est_cost_usd`, credits) stay true
  without anyone having to remember to filter.
- The `claude-opus` config default is Claude Opus 4.1, which Anthropic retired
  on 2026-08-05. On an Anthropic key, picking Opus answers with
  `byok_model_unavailable` until `OPENROUTER_OPUS_MODEL` (or
  `ANTHROPIC_TOP_MODEL`) names a current Opus. The same default serves
  QuickMind's own key. Changing it is a pricing decision, so it is left to the
  owner.
- Some OpenAI organisations must be verified before they can stream certain
  models. That answers with `byok_model_unavailable`.
- If an Anthropic organisation has web search turned off, web questions on its
  key fail with a generic error. A real-key run of
  `server/scripts/byok-live-check.js` on such an organisation shows the exact
  answer, so it can get a code of its own.

## Phases

1. **Server, OpenRouter (built).**
   - The key store, checks and `/api/ai-keys`.
   - The request context and the queue fix.
   - OpenRouter on the user's key, the codes, and secret hygiene.
   - Anthropic and OpenAI keys could be saved and checked, but not switched on
     (`provider_not_available_yet`).
2. **Anthropic and OpenAI (built).**
   - A direct connection for each, behind `llmGateway.js`: Anthropic through
     its official SDK, OpenAI over plain HTTPS.
   - The model mapping per tier, and the same stream protocol, so the shared
     SSE event union reaches the apps unchanged.
   - Web search through each provider's own tool.
   - An answer the app stops reading stops at the provider.
3. **Limits and billing (built).**
   - Usage records who paid (`paid_by`, `user_cost_usd`). Usage on the user's
     key counts toward no cost ceiling and no premium allowance, and the
     product limits stay (see Plans and limits).
   - The Subscription and usage responses report what the user's key spent.
   - Generation stops when the app stops reading on the OpenRouter path too,
     on either key. QuickMind's own answers that nobody reads stop costing it
     as well.
4. **Bring Your Own plan and desktop (built).**
   - The $10 Bring Your Own plan; own keys on Bring Your Own, Pro and Max
     only; no AI on Bring Your Own without a working key.
   - Settings → AI Model (add, check, switch on, remove), the fix-it card
     with Retry, and the Subscription screen (see The Bring Your Own plan).
5. **Mobile (deferred).** Not planned for now (owner's decision,
   2026-10-08). If it is picked up later: the same screens and card, and
   `mobile/src/lib/api.ts` must stop dropping `code` from errors.
6. **Docs and live checks (built; the real-key run is pending).**
   - The Privacy Policy has a section, "Using your own AI key" (what the
     provider receives, how the key is stored, the training confirmation,
     what is recorded). The Google page names the one exception to "training
     is prevented on every request": a user's own Anthropic or OpenAI key,
     covered by their confirmation. The Terms say the provider bills the user
     and that Bring Your Own has no QuickMind AI to fall back on.
   - `server/scripts/byok-live-check.js` runs the real code paths against each
     provider: the key check, one answer per tier with usage, a conversation,
     web search with sources, a tool round, and stopping an answer. With a
     made-up key it checks that the check says invalid and an answer fails
     with `byok_invalid_key`. Keys come from `BYOK_*_KEY` and are never
     printed.
   - Run from the build container on 2026-10-08, with no keys: Anthropic's
     made-up-key checks pass against the real API. OpenRouter and OpenAI were
     unreachable from that network, so they and every real-key check still
     need a run from a machine with keys and open egress. Expect `top` on an
     Anthropic key to fail with `byok_model_unavailable` until the Opus
     default is current (see Consequences).
