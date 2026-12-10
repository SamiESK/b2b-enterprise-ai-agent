# Updates

Last updated: 2026-12-09 21:40 UTC
Maintained by: EWP
Status: draft

## What it does
The app can find, download and install a newer version of itself, so users
stay up to date without a new install.

## Who uses it and when
Every user, when a new version is published for their company. The user sees
an update button and a notification.

## How it works (in plain words)
- Each company's app is built with its own update address, a folder only for
  that company. The app checks it for a newer version.
- If there is one, the user can download it and restart to install.
- On Windows the app checks that the new version is signed by the right
  publisher before installing.
- If the build has no company update address, or the address is not the
  company's own, updates are off and a new version needs a new install.
- Outside services: the company's update folder (HTTPS).

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On only if the company feed is enabled in the build | | Test builds only (1.2.0-rc.2 tested; 1.2.0-rc.3 built, not installed yet); not yet published to the live stage. To confirm whether the GOFSCO build has its feed on. |
| MODHS | On hold | | |

## Limits and known issues
- Server updates are separate: they are installed on the company server with
  `qm-onprem update` and logged in `daily-work/actions-log.md`.
- Off in development builds.
- Renaming a client's app no longer installs a second app: `installName` in
  the client's `client.json` keeps the install folder, program and data
  folder, while shortcuts and windows show the new name (PR #161,
  v1.2.0-rc.2). GOFSCO's is "GOFSCO".

## Related
- #20 (desktop build), #82, PR #33, PR #36, PR #38, PR #161
