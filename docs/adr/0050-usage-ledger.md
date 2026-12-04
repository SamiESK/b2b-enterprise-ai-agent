# ADR 0050: The usage ledger: what it keeps, for how long, and when it is deleted or unlinked

Date: 2026-12-04 · Status: Proposed (retention: Sami decides). Updated 2026-12-04 for issue #107

## Context

The usage ledger (issue #75, PR #76) records one row per model call
(`usage_calls`) and one per tool use (`usage_tool_calls`) for costing: request,
chat id, company, person, feature, provider, key used, model, tokens, time,
size and cost at list price. It never stores question or answer text, file
contents, tool arguments or results. Old detail is folded into monthly totals
(`usage_monthly`), which hold company, feature, provider, model and tool, but
no person, chat or request.

Sami's review (issue #92) found that the detail rows outlived the account they
described, were kept about four times longer than the activity console's
`company_requests` (120 days), that the export had no bound on its period and
was built in memory as one string, and that nothing ran the roll-up SQL on a
real database.

## Decision

1. **Detail is kept 13 months, then rolled up.** This is longer than the
   activity console's 120 days on purpose. The two answer different questions:
   the console shows an admin what people did recently, so it is kept short; the
   ledger is for costing, and the owner chose 13 months for package costing; a likely reason, still to be
   confirmed by the owner, is comparing a full year with the same month a year
   before, with one month of margin for the month still open. After 13 months only the monthly totals remain, and
   they name no person. **Open:** the owner and Sami to confirm 13 months; the
   number is `KEEP_MONTHS` in `server/usageLedger.js` and the roll-up job reads it.
2. **An account or a company takes its detail with it; deleting chats only
   unlinks.** No foreign keys (rows are written in batches and a missing user
   must not drop a batch), so the ledger acts explicitly, through the same paths
   as the rest of the data:
   - `accountDeletion.deleteAccount` (the one account deletion path, also used
     by `deleteCompany` for the accounts chosen there): deletes all of the
     person's rows, before the `users` row goes, and not at all when the
     deletion is refused (`usageLedger.forgetUser`).
   - `companies.deleteCompany`: deletes all of the company's rows, before the
     company goes (`forgetCompany`).
   - Deleting one chat (`DELETE /api/conversations/:id`): the person's rows for
     that chat keep their costs and lose the chat id (`unlinkUser` with
     `conversationId`).
   - "Clear all chats" (`DELETE /api/conversations`): every chat id on the
     person's rows is set to null; the person stays, so dictation, QuickDot and
     embedding costs and the person's totals stay in the export, matching the
     activity console.
   - "Wipe all data" (`DELETE /api/conversations?scope=all`, sent by the app's
     wipe): chat id and person are both set to null. The costs stay, counted
     for the company, and no longer point to anyone. An app older than this
     change sends the plain call, so its wipe only unlinks the chats.
   - Rows still waiting in the in-memory queue are deleted or unlinked the
     same way, and a flush already running is waited for first.
   The monthly totals are kept in every case: they carry no person or chat.
3. **The export is bounded and streamed.** A period is a month, or from/to days
   that exist and span at most 13 months. The rows are read through a
   database cursor in pages of 1,000 and written to the response as they are
   read, never held whole in memory. `company=<id>` limits it to one company.
   A caller that stops reading for 60 seconds (`EXPORT_IDLE_MS`) is cut off:
   the read-only transaction ends, the pool connection goes back and the
   response is closed (`usageLedger.pipeExport`).
   People are HMAC codes; the key is in the same database, so the codes are
   pseudonymous, not anonymous, and the files stay root-only on the server.
4. **Failures are counted apart from unpriced rows.** `usage_monthly.failed_rows`
   counts failed calls and tool uses; `unpriced_rows` counts only calls with no
   price. A migration moves the failure counts earlier roll-ups wrote into
   `unpriced_rows` for tool rows.
5. **Shutdown writes the queue** before the database pool closes. `drain`
   keeps flushing, waiting for a flush already running, until both queues are
   empty or its 2 seconds are up, and says whether it finished.

## Consequences

- `usage-ledger-db.test.js` runs the migrations (twice, on a database that
  already has ledger rows), the roll-up, the deletions and unlinks, the export and its idle cut-off on a real
  Postgres when `QM_TEST_DATABASE_URL` is set (the release workflow's test job).
- A late row can still be written for a person after their account is deleted
  if one of their requests was running at that moment; it carries an id that no
  longer matches anyone.
