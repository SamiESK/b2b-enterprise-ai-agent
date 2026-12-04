# Release workflow

Last updated: 2026-12-04 20:00 UTC

All code lives on one branch, `dev`. A release is a version tag cut from
`dev`. Each client runs the version its `clients/<client>/client.json` names,
in two stages: test and live. Clients never get their own branch: a fix is
written once and every client takes it when its version moves.

## Names

| Name | Kind | What it is |
|---|---|---|
| `dev` | Branch | All code. Pull requests only. Merging deploys nothing to a client. |
| `gofsco/some-work` | Branch | One piece of work; deleted when its pull request merges. |
| `release/1.8` | Branch | An older version plus urgent fixes; only while a client runs 1.8. |
| `v1.9.0` | Tag | A release. Never moved, never reused. |
| `v1.9.0-rc.1` | Tag | A release candidate: test stages only. |
| `gofsco-test`, `modhs-test` | Environment | A client's test stage: its secrets, settings, deploy history. |
| `gofsco`, `modhs` | Environment | A client's live stage, with an approval rule. |

```
clients/<client>/client.json
  "versions": { "test": "v1.9.0", "live": "v1.8.2" }
```

## Development

1. An issue for the problem, tagged with who asked.
2. A short branch from `dev`, a pull request into `dev` with its CHANGELOG
   entry under **Unreleased**.
3. CI runs; the pull request merges when green.

Something only one client wants is built on `dev` behind a company switch,
turned on for that client. Code never names a client.

## A release

1. A pull request that renames **Unreleased** in the CHANGELOG to
   `## v1.9.0, 2026-12-10` and starts a new, empty **Unreleased**.
2. Tag the merged commit: GitHub → Releases → Draft a new release → "Choose a
   tag" → type `v1.9.0` → target `dev` → Publish (the workflow fills in the
   notes), or `git tag v1.9.0 && git push origin v1.9.0`.
3. `release.yml` runs the tests (with a real database), builds
   `ghcr.io/samiesk/quickmind-api:v1.9.0` and
   `ghcr.io/samiesk/quickmind-onprem:v1.9.0` (also as a downloadable file),
   and creates the GitHub release from the CHANGELOG section.

Numbers: the middle number for a normal release (`v1.9.0` → `v1.10.0`), the
last for a fix to a released version (`v1.9.0` → `v1.9.1`), `-rc.N` for a
candidate to retest before the release.

## Promoting to a client

1. **Test:** a pull request setting `versions.test` to `v1.9.0` (or an `-rc`).
   On merge, `promote.yml` deploys a cloud client's test server and builds the
   client's app from that tag (kept on the run's page, not published).
2. **Retest** on the test stage; record it in `daily-work/actions-log.md`.
3. **Live:** a pull request setting `versions.live` to `v1.9.0`. The live
   environment waits for its approval, then a cloud client's server is
   deployed and the app is published to the client's update feed.

`promote.yml` refuses a version that is not tagged, and a live version that was
never that client's test version. Clients move independently. Going back is a
pull request to the earlier tag. To run a stage again at its current version:
Actions → Promote → Run workflow.

## On-prem (GOFSCO)

The test stage is the same VM during a test window until GOFSCO has a second
one. On the server:

```
sudo qm-onprem update v1.9.0     # the version the client's file names
sudo qm-onprem version           # what is installed
```

`qm-onprem` backs up and keeps the previous image as before; it never installs
anything it was not named. With no registry access, download the image file
from the release run, `docker load` it, then `qm-onprem update`. Record every
install in the actions log.

A `dev` commit is never installed on a client's server, even for a quick
retest: a client's server gets only the tagged release its `client.json`
names. To retest before a final version, tag a release candidate
(`v1.9.0-rc.1`) and promote it to the client's test stage. Actions → On-prem
test image is for our own test servers only.

## The analysis sandbox image

The sandbox image has its own version (`infra/sandbox/VERSION`) and its own
tags, `sandbox-v<version>`. It is released in two steps: publish from the tag,
then a pull request that pins the new version, digest and config digest
together in `infra/onprem/stack/sandbox.pin`. See "Releasing a sandbox image"
in `infra/onprem/README.md`.

## Hotfixes

- **Everyone, or a client on the newest version:** fix on `dev`, tag the next
  patch (`v1.9.1`), promote as usual.
- **One client on an older version:** fix on `dev` first; create
  `release/1.8` from the client's tag (once); cherry-pick the fix into it by
  pull request; tag `v1.8.3` on it; promote that client. Delete `release/1.8`
  when no client runs 1.8. We support the newest two versions.
- **Security fix:** one patch tag, then one pull request bumping every client
  below it.

## A new client

1. The company in the License Manager (and an on-prem license if needed).
2. `clients/<client>/client.json` (versions `null`), its logo, and later its
   server certificate if on-prem, by pull request; `npm run check`.
3. Settings → Environments: `<client>-test` and `<client>` (approval rule on
   the live one), with the client's secrets.
4. Promote a version to test.

## Still to build (phase 2)

On-prem servers report their running version in the hourly license check-in,
and the License Manager shows "should run" against "runs". That half lives in
QuickMind's license server.
