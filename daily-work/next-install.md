# Next GOFSCO install

Last updated: 2026-12-04 15:00 UTC

What EWP plans to install on the GOFSCO server next, in one install, once
everything below is ready and the owner approves. When it is installed, it
moves to [actions-log.md](actions-log.md) and this list starts again.

The GOFSCO server runs dev `ff7296f`, which is newer than `v1.1.1`. Please do
not run `qm-onprem update v1.1.1` on it.

| What | Issue | Pull request | State |
|---|---|---|---|
| "Add a note" inside a file request goes in the file, not in Notes | #64 | #74 | merged into dev |
| Agent name per company, set by EWP (`qm-onprem agent-name`); GOFSCO's agent becomes "GOFSCO AI Agent", the company stays "GOFSCO" | #70 | #71 | checks passed, waiting to merge |
| Admin web page for the client admin at `/admin`: view only, four sections that EWP switches on per client (`qm-onprem admin-page`) | #72 | #73 | checks passed, waiting to merge |
| Usage ledger: every AI call and tool call with tokens, model, chat and cost at list price, kept 13 months, exported on request (`qm-onprem usage-export`) for package costing | #75 | #76 | checks passed, waiting to merge |

## Steps

1. Merge the pull requests into dev (#71, #73 and #76 touch the same lines in
   `CHANGELOG.md`, `migrations.js`, `routes/admin.js` and `qm-onprem`; each
   later one gets a small rebase).
2. Build the "On-prem test image" for dev.
3. Save the API logs and back up the database.
4. Lay the new stack bundle (new `qm-onprem`), then `qm-onprem update <dev sha>`.
5. `qm-onprem agent-name "GOFSCO AI Agent"` and switch on the admin page
   sections the owner chose.
6. Check the admin page in Edge and run a short Cowork test; record the
   result here and in `docs/testing/`.
