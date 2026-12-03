# Change workflow: from a problem to production

Last updated: 2026-12-03 06:31 UTC

One problem is one issue. Everything done about it links back to that issue,
so either team can follow the story without asking the other.

## Steps

| # | Step | Who | GitHub tool | Result |
|---|---|---|---|---|
| 1 | Record the problem | Whoever found it | Issue | What the user did, what went wrong, the evidence |
| 2 | Find the causes | The team working on it | Issue (edited) | A cause table in the issue |
| 3 | Impact review | The team working on it | Issue comment | What will change, where, and what could break |
| 4 | Write the fix | The team working on it | Branch | The fix, its tests, a changelog entry |
| 5 | Ask to bring it into `dev` | The team working on it | Pull request into `dev`, linked to the issue | The exact code change |
| 6 | Automatic checks | GitHub | Actions: CI | Pass or fail on the pull request |
| 7 | Merge into `dev` | The team working on it | Pull request merge | Label `in dev` |
| 8 | Build | Server: the team working on it. Desktop: Sami | Actions: On-prem image (server) or Company app (desktop) | A server image or an installer |
| 9 | Install for testing | The team working on it | None; on the server or the PC. Recorded in [actions-log.md](actions-log.md) | Label `testing on GOFSCO` (or the client it is tested on) |
| 10 | Retest | The person who reported it | Issue comment with the result | Pass, or roll back and return to step 4 |
| 11 | Ask for release | The team working on it | Pull request from `dev` into `prod`, Sami as reviewer | Label `ready for prod` |
| 12 | Check and release | Sami | Review, then merge | The change is in `prod` |
| 13 | Release build | Server: Sami, or the team working on it. Desktop: Sami | Actions, from `prod`. Recorded in [actions-log.md](actions-log.md) | The official image; apps update from their feeds |
| 14 | Close | The team working on it | Issue closed | Label `released`, with the fixed versions |

## Status labels on an issue

| Label | Meaning |
|---|---|
| `in progress` | Being worked on |
| `in dev` | Merged into `dev`, not installed anywhere yet |
| `testing on GOFSCO` | Installed on that client's server or a test PC, retest under way |
| `ready for prod` | Retest passed, waiting for the release |
| `released` | In `prod` |

## What each tool is for

- **Issues:** the story of a problem, from report to close.
- **Pull requests:** the code. Into `dev` for the work, from `dev` into
  `prod` for a release.
- **Reviews:** the check on a release pull request.
- **Actions:** the automatic checks and the builds.

## Notes

- GOFSCO has one server, used for testing and for production. A `dev` build
  is installed there for the retest (step 9), after a database backup, and the
  previous image stays on the machine for rolling back. See CLAUDE.md rule 2:
  this is done by loading the image file by hand, never by tagging a `dev`
  image `latest`.
- The desktop app is built, signed and published by Sami (agreed 2026-12-03):
  the signing certificate and the update feed are his. EWP writes desktop
  changes and opens the pull request; for the retest, Sami runs Company app
  from `dev` and EWP installs that installer by hand on a test PC.
- Batching: each issue keeps its own pull request into `dev`, but one build
  and one release can carry several. A desktop update is built when a set of
  fixes is ready, not after every fix; the release pull request lists every
  issue it contains, and one row in the actions log names them all.
- A server does not follow a branch. It changes only when a build is installed
  on it.
