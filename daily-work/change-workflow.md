# Change workflow: from a problem to production

Last updated: 2026-12-04 16:30 UTC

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
| 7 | Review and merge into `dev` | Sami reviews; nobody merges their own pull request | Pull request review, then merge | Label `in dev` |
| 8 | Build for the retest | Sami | A release candidate tag `v1.9.0-rc.1` (or a final tag) promoted to the client's test stage in its `client.json`. On-prem test image is for our own test servers only, never a client's | A tagged server image and test installer |
| 9 | Install for testing | The team working on it | None; on the server, only the version the client's `client.json` names (`sudo qm-onprem update v1.9.0-rc.1`), or the PC. Recorded in [actions-log.md](actions-log.md) | Label `testing on GOFSCO` (or the client it is tested on) |
| 10 | Retest | The person who reported it | Issue comment with the result | Pass, or roll back and return to step 4 |
| 11 | Ask for release | The team working on it | Pull request that names the version in the CHANGELOG (**Unreleased** → `## v1.9.0, <date>`), Sami as reviewer | Label `ready for release` |
| 12 | Check and release | Sami | Review, merge, then tag `v1.9.0` on `dev` (Actions: Release builds the images and the GitHub release) | A version |
| 13 | Give it to the client | Sami, or the team working on it | Pull request setting the client's `versions.test`, then `versions.live`, in `clients/<client>/client.json`; the live stage waits for Sami's approval (Actions: Promote). On-prem: `sudo qm-onprem update v1.9.0`. Recorded in [actions-log.md](actions-log.md) | The client runs the version; apps update from their feeds |
| 14 | Close | The team working on it | Issue closed | Label `released`, with the fixed versions |

## Status labels on an issue

| Label | Meaning |
|---|---|
| `in progress` | Being worked on |
| `in dev` | Merged into `dev`, not installed anywhere yet |
| `testing on GOFSCO` | Installed on that client's server or a test PC, retest under way |
| `ready for release` | Retest passed, waiting for a version |
| `released` | In a version that the client runs (name it on the issue) |

## What each tool is for

- **Issues:** the story of a problem, from report to close.
- **Pull requests:** the code, into `dev`; and a client's version, in its
  `clients/<client>/client.json`.
- **Reviews:** the check on a release pull request.
- **Actions:** the automatic checks, the release build on a tag, and the
  promotion to a client.
- **Environments:** each client's test and live stages, with what each runs
  and who approved it.

The whole release workflow: [docs/runbooks/release-workflow.md](../docs/runbooks/release-workflow.md).

## Notes

- GOFSCO has one server, used for testing and for production, so it gets
  only a tagged release its `client.json` names (CLAUDE.md rule 2), after a
  database backup. No `dev` commits and no On-prem test image installs there.
  On 2026-12-04 six `dev` builds were installed there; that was against this
  rule and stopped that day (#84).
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
