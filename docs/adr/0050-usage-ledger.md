# ADR 0050: The usage ledger: what it keeps, for how long, and when it is deleted

Date: 2026-12-04 · Status: Proposed (not yet reviewed by Sami; retention to be confirmed by the owner and Sami)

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
2. **A person's or company's detail goes when they are deleted.** No foreign
   keys (rows are written in batches and a missing user must not drop a batch),
   so the ledger deletes explicitly, through the same paths as the rest of the
   data:
   - `accountDeletion.deleteAccount` (the one account deletion path, also used
     by `deleteCompany` for the accounts chosen there): all of the person's rows,
     before the `users` row goes, and not at all when the deletion is refused.
   - `companies.deleteCompany`: all of the company's rows, before the company goes.
   - Clearing all chats (`DELETE /api/conversations`, which "Wipe all data" calls):
     all of the person's rows. Deleting one chat: that person's rows for that chat.
   - Rows still waiting in the in-memory queue for that person or company are
     dropped as well.
   The monthly totals are kept in every case: they carry no person or chat.
3. **The export is bounded and streamed.** A period is a month, or from/to days
   that exist and span at most 13 months. The rows are read through a
   database cursor in pages of 1,000 and written to the response as they are
   read, never held whole in memory. `company=<id>` limits it to one company.
   People are HMAC codes; the key is in the same database, so the codes are
   pseudonymous, not anonymous, and the files stay root-only on the server.
4. **Failures are counted apart from unpriced rows.** `usage_monthly.failed_rows`
   counts failed calls and tool uses; `unpriced_rows` counts only calls with no
   price. A migration moves the failure counts earlier roll-ups wrote into
   `unpriced_rows` for tool rows.
5. **Shutdown writes the queue** (up to 2 seconds) before the database pool closes.

## Consequences

- `usage-ledger-db.test.js` runs the migrations (twice, on a database that
  already has ledger rows), the roll-up, the deletions and the export on a real
  Postgres when `QM_TEST_DATABASE_URL` is set (the release workflow's test job).
- A late row can still be written for a person after their account is deleted
  if one of their requests was running at that moment; it carries an id that no
  longer matches anyone.
