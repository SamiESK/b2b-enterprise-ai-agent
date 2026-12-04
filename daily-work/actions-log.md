# Actions log

Last updated: 2026-12-04 05:30 UTC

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
| 2026-12-04 05:24 | GOFSCO, server | update | First release through the release workflow: the enterprise repo's on-prem stack and `qm-onprem` laid with `bootstrap.sh` (pins a version, nothing installs unnamed), then `qm-onprem update v1.1.0`; health ok, license active, certificate fingerprint matches the one the apps pin. A stray line in settings.env removed; the license key replaced twice in the License Manager (the old ones were shown in a chat and a screenshot), the server checking in on the new one | server `v1.1.0` | | #33, #34 | Sami | installed, retest pending |
| 2026-12-04 04:03 | GOFSCO, test apps | release | Test apps built from `v1.1.0` by Promote (stage test): Windows signed by Azure Trusted Signing, Mac signed with a new Developer ID certificate and notarized. Kept on the run's page, not published | app 1.1.0 | | #33, #34 | Sami | built, retest pending |
| 2026-12-03 11:28 | GOFSCO, server | settings | Voice and the daily brief turned off for GOFSCO with `qm-onprem feature` | server `4d06772` | #12 | #15 | EWP | done |
| 2026-12-03 11:28 | GOFSCO, server | update | Claude SDK 1.16.0 and Claude 5.5 models (saved Claude Sonnet runs on Sonnet 5.5, background on Haiku 5.5); thinking level, paused web search, newer search tool, refusal message; read a web page from a link; PowerPoint decks; company feature switches. Database backed up first; previous image a4ac1b3 kept; new qm-onprem script and stack file installed (old copies kept); PowerPoint theme folder added (empty, neutral look). Live check with the GOFSCO Claude key: chat on Sonnet 5.5, web search with sources, background on Haiku 5.5 all answered | server `4d06772` | #11, #12, #21, #24, #25 | #13, #14, #15, #16, #19, #22, #27, #28 | EWP | installed, retest pending |
| 2026-12-03 06:58 | GOFSCO, server | fix | Server no longer stops while sending a large file; a file with nothing in it is not produced; Redis added to the on-prem stack so attachments carry into later messages. Installed for retest; database backed up first; previous image kept | server `a4ac1b3`; Redis 8.2.11 | #4 | #8 | EWP | installed, retest pending |
| 2026-12-03 | GOFSCO, server and desktop | starting point | What was running when this log began; nothing from this repository has been installed yet | server `b9bcfe0`; app 1.0.42 (Windows) | | | | recorded |
