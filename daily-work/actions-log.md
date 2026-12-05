# Actions log

Last updated: 2026-12-05 13:55 UTC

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
| 2026-12-05 13:53 | GOFSCO, server | setting | Client admin page sections `usage`, `sources` and `server` switched on with `qm-onprem admin-page`; company library and prompt library switched on with `qm-onprem feature` (library empty, documents to be added). Server on `v1.2.0-rc.2` (updated at 13:37; database backups at 13:39 and 13:53, kept on the server only; logs saved before the change). Health ok, license active | server `v1.2.0-rc.2` | #91, #121, #122 | #128, #130, #124 | EWP | done, retest pending |
| 2026-12-05 12:58 | GOFSCO, server | setting | Data analysis switched back on with `qm-onprem feature` (the #88 fix and sandbox 1.2.2 are in v1.2.0-rc.1); client admin page section `people` switched on with `qm-onprem admin-page` (the #91 fix is in the release). Other admin page sections still off | server `v1.2.0-rc.1` | #88, #91 | #104, #96 | Sami | done, retest pending |
| 2026-12-05 12:56 | GOFSCO, server | update | New stack bundle laid from the tag (`bootstrap.sh`), then `qm-onprem update v1.2.0-rc.1`. Health ok, license active (25 seats), certificate fingerprint matches the one the apps pin, analysis sandbox 1.2.2 pinned by digest, running healthy under runsc. No database backup was taken before the update; one to be taken after | server `v1.2.0-rc.1`; sandbox 1.2.2 | | #148, #150 | Sami | installed, retest pending |
| 2026-12-05 11:55 | GOFSCO, test apps | release | Test apps built from `v1.2.0-rc.1` by Promote (stage test): Windows signed, Mac signed and notarized. Kept on the run's page, not published | app 1.2.0-rc.1 | | #150 | Sami | built, retest pending |
| 2026-12-04 16:08 | GOFSCO, server | setting | Client admin page (all four sections) and data analysis switched off with `qm-onprem admin-page` and `qm-onprem feature`, until a tagged release fixes #91 and #88. Checked: the organization list is empty without sign-in, data analysis off | server `d99a81e` | #88, #91 | | EWP | done |
| 2026-12-04 14:58 | GOFSCO, server | feature | One install: notes only when asked (also inside file requests); agent name per company, GOFSCO's set to "GOFSCO AI Agent" with `qm-onprem agent-name` (company stays "GOFSCO"); client admin web page at `/admin`, view only, all four sections switched on with `qm-onprem admin-page`; usage ledger (every model and tool call, priced at list price, `qm-onprem usage-export`). New stack bundle laid (new `qm-onprem`); database backed up and logs saved first. Checked: health ok, page served, sections refuse without sign-in, export writes its files. `d99a81e` is a `dev` commit, not a release: against CLAUDE.md rule 2 (#84) | server `d99a81e` (dev, not a release) | #64, #70, #72, #75 | #71, #73, #74, #76 | EWP | installed, retest pending |
| 2026-12-04 14:20 | GOFSCO, server | setting | Company name set to "GOFSCO AI Agent" at about 13:59, then back to "GOFSCO" at about 14:20: it was decided that the company stays GOFSCO and the app and agent are named "GOFSCO AI Agent". The app name is in `clients/gofsco/client.json` for the next build; the agent name waits for #71 | server `ff7296f` | #68, #70 | #69 | EWP | done |
| 2026-12-04 14:05 | GOFSCO, test apps | release | Test apps built from `v1.1.1` by Promote (stage test, Sami's run). Planned before #69, so still named "GOFSCO". Row written by EWP in #77 | app 1.1.1 | #68 | #66 | EWP | built |
| 2026-12-04 13:44 | GOFSCO, server | fix | Requests with a file attached, a "bar chart", or a named company data source are no longer moved to web search; a note is written only when asked; the log names the real route. Database backed up and logs saved first | server `ff7296f` | #64 | #65 | EWP | installed; data source retest passed (run 2); notes follow-up in #74 (merged, not installed) |
| 2026-12-04 10:14 | GOFSCO, server | fix | Clickable sources on web answers, dates on live figures, switched-off features named as off, PowerPoint charts with real numbers, data source tool schemas with $ref/anyOf; gVisor shares the sandbox socket; internal data source certificate trusted (`qm-onprem trust`). Database backed up and logs saved first | server `73f8a0a` | #59, #60, #61, #62, #63 | #54, #55, #58 | EWP | installed; retest DT-20261204-3 passed (#59 to #62 closed), X1 led to #64 |
| 2026-12-04 09:52 | GOFSCO, server | feature | Data analysis sandbox installed (gVisor runsc, sandbox image 1.2.1, no network, per-job isolation) and data analysis switched on for GOFSCO. Database backed up first | server `5e39a51`; sandbox 1.2.1 | #23, #46 | #39, #41 | EWP | installed; calculation and chart checked (DT-20261204-3 M3.8 passed) |
| 2026-12-04 08:35 | GOFSCO, server | fix | Web search on the company's own Claude key; an image attached in a new chat is kept for later messages | server `0a7cfaa` | | #42 | EWP | installed; retest DT-20261204-2 (D2 passed, sources partial, fixed later in #58) |
| 2026-12-04 07:45 | GOFSCO, server | update | `0106db7` is the merge of #39, the data analysis sandbox (part 1), on top of the v1.1.1 server fixes (an empty answer is asked again, a link that cannot be read is explained and the agent still answers). The sandbox code came with it, switched off. A `dev` commit, not a release | server `0106db7` (dev) | | #38 | EWP | installed; retest DT-20261204-1 |
| 2026-12-04 05:24 | GOFSCO, server | update | First release through the release workflow: the enterprise repo's on-prem stack and `qm-onprem` laid with `bootstrap.sh` (pins a version, nothing installs unnamed), then `qm-onprem update v1.1.0`; health ok, license active, certificate fingerprint matches the one the apps pin. A stray line in settings.env removed; the license key replaced twice in the License Manager (the old ones were shown in a chat and a screenshot), the server checking in on the new one | server `v1.1.0` | | #33, #34 | Sami | installed, retest pending |
| 2026-12-04 04:03 | GOFSCO, test apps | release | Test apps built from `v1.1.0` by Promote (stage test): Windows signed by Azure Trusted Signing, Mac signed with a new Developer ID certificate and notarized. Kept on the run's page, not published | app 1.1.0 | | #33, #34 | Sami | built, retest pending |
| 2026-12-03 11:28 | GOFSCO, server | settings | Voice and the daily brief turned off for GOFSCO with `qm-onprem feature` | server `4d06772` | #12 | #15 | EWP | done |
| 2026-12-03 11:28 | GOFSCO, server | update | Claude SDK 1.16.0 and Claude 5.5 models (saved Claude Sonnet runs on Sonnet 5.5, background on Haiku 5.5); thinking level, paused web search, newer search tool, refusal message; read a web page from a link; PowerPoint decks; company feature switches. Database backed up first; previous image a4ac1b3 kept; new qm-onprem script and stack file installed (old copies kept); PowerPoint theme folder added (empty, neutral look). Live check with the GOFSCO Claude key: chat on Sonnet 5.5, web search with sources, background on Haiku 5.5 all answered | server `4d06772` | #11, #12, #21, #24, #25 | #13, #14, #15, #16, #19, #22, #27, #28 | EWP | installed, retest pending |
| 2026-12-03 06:58 | GOFSCO, server | fix | Server no longer stops while sending a large file; a file with nothing in it is not produced; Redis added to the on-prem stack so attachments carry into later messages. Installed for retest; database backed up first; previous image kept | server `a4ac1b3`; Redis 8.2.11 | #4 | #8 | EWP | installed, retest pending |
| 2026-12-03 | GOFSCO, server and desktop | starting point | What was running when this log began; nothing from this repository has been installed yet | server `b9bcfe0`; app 1.0.42 (Windows) | | | | recorded |
