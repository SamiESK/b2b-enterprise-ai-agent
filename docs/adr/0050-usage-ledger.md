# ADR 0050: A usage ledger for costing

Date: 2026-12-04 · Status: Proposed (not yet reviewed by Sami)

Last updated: 2026-12-04 16:21 UTC

## Context

To price a package for a client, we need to know what each AI request really
costs: which model, how many tokens of each kind, which tools ran, and how
long they took. The existing cost meter (`usageMeter.js`) keeps one total per
request for budgets. It misses cache read and write rates, long prompts that
cost more, and web search fees (issue #75).

The ledger came in PR #76.

## Decision

**One row per model call and one row per tool use.** `server/usageLedger.js`
writes two tables:

- `usage_calls`: time, request, conversation, company, person, feature,
  step, provider, the key used (company key, own key or vendor), model asked
  and used, input, output, cache and thinking tokens, web searches, time
  taken, status and the cost at the provider's list price
  (`server/usagePrices.js`, with a price version).
- `usage_tool_calls`: time, request, conversation, company, person, feature,
  tool kind (data source, built-in tool, web search, sandbox, file), source
  and tool name, count, time, success, size and CPU seconds.

**No content.** The ledger never stores question or answer text, file
contents, tool arguments or tool results.

**Written in the background.** Rows wait in a bounded queue in memory and are
written in batches every 2 seconds. When the queue is full, rows are dropped
and counted, so the ledger never slows or blocks an answer. The ledger can be
turned off with `USAGE_LEDGER=off`.

**Detail kept 13 months, then monthly totals.** A daily job
(`server/jobs.js`) folds rows older than 13 months into `usage_monthly` and
deletes them.

**Nothing is sent anywhere.** The operator exports CSV files when needed with
`qm-onprem usage-export` (calls, tools and monthly totals), written to
`/data/quickmind/exports/`, readable by root only. People appear as codes made
with an HMAC whose secret is kept in the server's database
(`usage_ledger_secret`); names and emails are not in the export.

## Consequences

- Package costing uses real per-call numbers at list price, including the
  rates the cost meter misses.
- The ledger adds a few small writes per request, off the answer's path.
- Up to 2 seconds of rows can be lost when the server stops.

## Open points

These are open and must be settled before this ADR is accepted:

- **#92, retention:** the detail rows keep the person, conversation and
  request ids for 13 months. The admin activity console keeps 120 days. The
  right period, and whether the two should match, is still to be confirmed
  by the owner and Sami.
- **#92, deletion:** the ledger rows have no foreign keys and are not removed
  when an account, a company or a person's data is deleted. The export codes
  are pseudonymous, not anonymous: the secret is in the same database, and
  the conversation id joins back to the chat.
- **#92, export:** the date range is not bounded, the result is built in
  memory, and there is no company filter on a shared server.
- **#92, tests:** no test runs the ledger's migrations or the roll-up SQL on
  a real Postgres.
