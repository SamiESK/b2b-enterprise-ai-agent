# ADR 0042: Updates download only what changed

Date: 2026-11-06. Status: accepted (built; needs a new build of each app to take effect).
Addendum the same day: the Mac's first update after an install from the dmg (below).

## Context

"It feels like when I am downloading the new update, it's like I'm
downloading the entire app again, not just the updates."

electron-updater (6.8.9) can download only the parts of a new installer that
differ from the installed one. It compares two blockmaps, the new file's and
the installed version's, chunked by content (app-builder, chunks of 8–32 KB,
robust to inserted and removed bytes). It copies matching chunks from the old
file it keeps, and downloads the rest. On Windows the old file is the
installer the NSIS script copies into the updater's cache at every install.
On a Mac it is the previous update's zip, which the updater copies there after
it downloads one.

Three things made updates come down whole, or nearly:

1. **The old blockmaps were deleted from the feed.** Every publish removed
   them (fixed earlier on 2026-11-06: `scripts/feed-prune.js` keeps the 10
   newest).
2. **The code archive moved as one piece.** electron-builder writes app.asar
   with the app's own files first and every dependency after them. Each
   release changes the size of our code, which shifts every byte behind it.
   The update compresses app.asar as one stream (LZMA2 in the Windows
   installer's 7z, deflate in the Mac zip), and a compressed stream never
   lines up again after a shift. So the whole compressed archive came down
   with every update: 168 MB of code and libraries, compressed to about
   45 MB on Windows and 60 MB on a Mac, even when less than 1 MB of code had
   changed.
3. **A Mac zip records each file's date**, and a build writes every file
   outside app.asar fresh. 7,805 entries carried a new date between 1.0.16
   and 1.0.17 while one had new content, and the date sits in the bytes next
   to each file's data. (The Windows 7z is built with `-mtm=off` and stores no
   dates.)

## Measured

1.0.16 → 1.0.17, the app's part of the update (app.asar and what sits beside
it), with the real tools: @electron/asar, 7za with electron-builder's
arguments, app-builder's blockmap and electron-updater's own download plan.
The Electron runtime and the speech models are the same bytes in both
versions, so a partial update skips them either way.

| | Windows | Mac |
|---|---|---|
| Before (dependencies in app.asar) | 35.9 MB | 46.0 MB |
| Dependencies outside app.asar | 6.7 MB | 19.2 MB |
| Dependencies outside, one date per file | **6.7 MB** | **6.4 MB** |
| Only packages over 1 MB outside | 8.5 MB | 17.7 MB |

The whole installer is about 374 MB on Windows and the Mac zip about 430 MB.

A second run of the chosen layout (`update-size-probe.js`, which also packs
the Linux-only canvas build) gave 6.9 MB and 9.4 MB. In both runs one entry
of the Mac zip differed between the versions: app.asar, 8.6 MB compressed.
Every other entry was identical. How much of that compressed stream the
blockmap still matches varies from build to build, so a code change costs a
Mac between about 6 and 9 MB. It never costs more than app.asar's compressed
size plus under 1 MB of zip directory.

`desktop/scripts/update-size-probe.js <old desktop/> <new desktop/>` repeats
the measurement for any two versions. `--layout before` gives the old layout.

## Decision

1. **Dependencies live outside app.asar**: `asarUnpack: ["node_modules/**", …]`
   in `desktop/package.json`, inherited by every company build
   (`companyConfig`). app.asar keeps only the app's own files (about 17 MB).
   An update downloads those again and skips every dependency that did not
   change. This is about 6,600 files beside app.asar. The longest path was
   already outside it before this change (koffi's, 142 characters inside
   `resources/`), so Windows path lengths do not grow. electron-builder
   already moved every package with a .dll, .dylib or .so out of app.asar, so
   no native code changes place. Electron reads the files through app.asar's
   paths as before, and no fuse restricts loading to the archive.
2. **One date for every file in the Mac app** (`lib/bundleTimes.js`,
   2020-01-01 UTC), set at the end of the afterSign hook (`scripts/notarize.js`).
   That runs after notarization has stapled the app and before electron-builder
   makes the zip and the dmg from it. A signature covers file contents, not
   dates, so the signature and the staple are untouched.
3. **The Mac signing step skips the data files that moved out**
   (`mac.signIgnore`: font maps, images, fonts, wasm and the like under
   `app.asar.unpacked/node_modules`). osx-sign signs every binary-looking file
   it finds, one `codesign` call each with Apple's timestamp server. There
   would be 676 of them, and the app's own signature already seals them.
   Native code (`.node`, `.dylib`, extensionless executables) is still signed.

## Consequences

- The app's part of the installer grows a little: the Windows 7z by about
  8 MB (53 vs 45 MB) and the Mac zip by about 4 MB (63 vs 60 MB), since files
  are compressed one by one. That is 1–2% of either installer.
- **One larger update in between.** The first update from a build made before
  this change to one made after it moves every dependency, so it downloads
  them once. Measured (1.0.16 as built before → 1.0.17 as built now), that is
  44.9 MB on Windows and 53.8 MB on a Mac, about 9 MB more than an update
  before this change. Every update after it is the small one.
- **The Mac's first update after an install from the dmg downloaded
  everything** (about 430 MB). electron-updater diffs against the last update
  zip it downloaded itself (`MacUpdater`: "Unable to locate previous
  update.zip for differential download (is this first install?)"), and a dmg
  install leaves none. Every update after that one was partial. Fixed by the
  addendum below.
- Windows needed nothing for dates. Its first update after a hand install can
  already be partial: the installer leaves its own copy in the cache, and the
  feed keeps the old blockmap.

## Checking it

In the app's log (`quickmind.log` in the app's data folder), electron-updater
writes `Full: 374 MB, To download: N MB (P%)` for a partial download. It
writes `Cannot download differentially, fallback to full download: …` or, on
a Mac, `Unable to locate previous update.zip …` when it downloads everything.
`desktop/src/overlay/__tests__/update-size.test.js` runs the real tools on a
small app and goes red on the old layout.

## Addendum (2026-11-06): the Mac's first update after a dmg install

A Mac now makes the update.zip that electron-updater diffs against, from the
installed app, once, when the feed first says the app is up to date
(`desktop/lib/updateSeed.js`, called from `ipc/updater.js` on
`update-not-available`, three minutes after the check):

1. The installed app is cloned into the updater's cache
   (`~/Library/Caches/<name>-updater/seed-work.noindex/`) with `cp -c`, an APFS
   clone that takes no space. The installed app is never changed.
2. Every file in the clone gets the build's one date (`lib/bundleTimes.js`,
   the same function the build runs). An install from the dmg need not keep
   dates, so the zip never depends on how the app was copied.
3. The clone is zipped by the 7za the build zipped it with: 7zip-bin's
   `mac/arm64/7za`, now shipped in the app as `Resources/7za`
   (`mac.extraResources`; `scripts/adhoc-sign.js` sets its executable bit
   before signing, since npm leaves 7zip-bin's binary without it). Same
   arguments as electron-builder's `compute7zCompressArgs('zip')`, same locale,
   and UTC: a zip records local times, so the build now zips in UTC too
   (`scripts/notarize.js` sets `TZ=UTC` after the date step; electron-builder's
   7za inherits it). It runs under `taskpolicy -b` (efficiency cores, throttled
   disk).
4. It is kept as `update.zip` only if its size and SHA-512 are the published
   zip's (`latest-mac.yml`, the info `update-not-available` carries). It is
   linked in only where no update.zip exists (an update that finished meanwhile
   keeps its own), and a `current.blockmap` left in the cache is removed, so
   the next update reads this version's blockmap from the feed (the feed keeps
   the 10 newest, `scripts/feed-prune.js`). Anything else is deleted and
   recorded in `seed-failed.json`, and that version is not tried again.

It is not made off a Mac, in a development run, for an app macOS runs from a
temporary copy (AppTranslocation) or a disk image, when an update.zip is
already there, or when the feed's version is not the app's. It waits for a
later check on battery, under 4× the zip's size of free space, or during a
meeting, a call, dictation or a command. Quitting stops a 7za still running.

Why it can only help: a partial download is checked against the release's
SHA-512 (`DifferentialDownloader`), so even a wrong update.zip would mean a
full download, never a broken update.

Measured on Linux with 7zip-bin's Linux build of the same p7zip
(`update-seed.test.js`): a copy that kept no dates, given the one date again,
zips to the published bytes; zipped as it was installed, it does not; the
thread count and locale make no difference for ASCII names; another time zone
does. NOT yet run on a real Mac. The first build with this, installed from its
dmg, says in `quickmind.log` either
`[updater] update.zip made from the installed app in N s, and it is X's published zip byte for byte`
or why not, and its next update says `Full: …, To download: …` instead of
"Unable to locate previous update.zip".

It needs one build to take effect: the app must carry 7za, and the published
zip must have been made in UTC. A Mac installed from a dmg built before this
downloads its next update in full once, then is partial from there.

## Addendum (2026-11-06): the first Mac builds of the new layout failed to pack

Auto-update #1094 and company build #18 (the first runs after this change):
every Mac job stopped about a minute in, while electron-builder packed the
app, with `EEXIST: file already exists, link
'node_modules/balanced-match/LICENSE.md' -> '…/app.asar.unpacked/node_modules/balanced-match/LICENSE.md'`.
Every Windows job built and published.

The cause was already there before this change. The release jobs install the
repo root's dependencies (the server's) and desktop's, and electron-builder's
dependency tree (app-builder `node-dep-tree`) takes 46 of desktop's packages
from the root's `node_modules` as well as from desktop's. Both copies go to
`app/node_modules`, and 254 files arrive twice. Five of those packages differ
in version between the two installs (minimatch 3.1.5 at the root, 5.1.9 in
desktop; also brace-expansion, core-util-is, ms, p-limit). Inside app.asar
the later copy, desktop's, quietly replaced the first. Once the dependencies
were copied out beside app.asar, electron-builder copied them by hard link,
which it does on CI on a Mac or Linux and never on Windows, and a hard link
refuses a file that already exists.

`build:mac` now runs electron-builder with `USE_HARD_LINKS=false`, so it
copies, as Windows does. Checked with electron-builder's own packer on Linux
(hard links forced, as on CI): the build fails as the Mac did without the
setting and packs with it, and all 6,577 dependency files come out the same,
by path and content, as in the old layout's app.asar. The duplicate
dependencies are therefore no new risk, but they are still collected; keeping
the repo root's install out of the desktop build would remove them, and is
left for a separate change. `update-size.test.js` runs electron-builder's
packer the way CI does, with one package from both installs: it fails with
hard links and packs with build:mac's settings.

To repeat the packing locally, from `desktop/` with both installs present:
`USE_HARD_LINKS=true npx electron-builder --linux --dir --publish never
--config.npmRebuild=false --config.electronDist=node_modules/electron/dist`
fails, and the same with `USE_HARD_LINKS=false` packs.
