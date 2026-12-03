# Actions log

Last updated: 2026-12-03 06:58 UTC

Every feature and fix installed on a server or released as an app, newest
first. One row per install or release. Times are UTC.

## How to add a row

Add it at the top of the table, in the same pull request as the change when
possible, or in a small pull request of its own right after the install.

- **When:** date and time the install or release finished.
- **Where:** the client and what was changed there (server, desktop app, or
  `prod` for a release).
- **Kind:** feature, fix, or setting.
- **Version:** the server image's commit, or the app version.
- **Result:** installed, retest passed, retest failed, rolled back, released.

## Log

| When (UTC) | Where | Kind | What | Version | Issue | Pull request | By | Result |
|---|---|---|---|---|---|---|---|---|
| 2026-12-03 06:58 | GOFSCO, server | fix | Server no longer stops while sending a large file; a file with nothing in it is not produced; Redis added to the on-prem stack so attachments carry into later messages. Installed for retest; database backed up first; previous image kept | server `a4ac1b3`; Redis 8.2.11 | #4 | #8 | EWP | installed, retest pending |
| 2026-12-03 | GOFSCO, server and desktop | starting point | What was running when this log began; nothing from this repository has been installed yet | server `b9bcfe0`; app 1.0.42 (Windows) | | | | recorded |
