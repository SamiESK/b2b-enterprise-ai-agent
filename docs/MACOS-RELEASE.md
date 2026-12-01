# macOS release

`docs/CODE_SIGNING.md` covers Windows only. This is the macOS half.

Run it **on a Mac** — the build shells out to `swift build`, `lipo`, `codesign`
and `xcrun notarytool`, none of which exist elsewhere. There is no
cross-compile path.

---

## What the app ships as

| | |
|---|---|
| Targets | `dmg` + `zip`, **arm64 only** |
| Signing | Developer ID Application, hardened runtime, `entitlements.mac.plist` |
| Notarization | `afterSign` → `scripts/notarize.js` (`mac.notarize: false` keeps electron-builder from notarizing on its own, which it starts whenever `APPLE_ID` is set and then demands `APPLE_APP_SPECIFIC_PASSWORD`) |
| Updates | generic feed, `publish.url` in `package.json` |

**Intel Macs get nothing.** `mac.target` lists `arch: ["arm64"]` for both
targets, so an x64 machine has no installer at all — not a broken one, none.
That is a deliberate call recorded in `scripts/stage-mac-helper.js`; add
`"x64"` to both target arches if it changes.

---

## One-time setup

1. **Apple Developer Program — $99/yr.** There is no free path. Unnotarized
   macOS apps are hard-blocked by Gatekeeper, worse on Sequoia, and cannot
   auto-update. (ADR 0005.)
2. **Developer ID Application certificate** in the login keychain.
   electron-builder discovers it automatically; `package.json` names no
   identity.
   ```
   security find-identity -v -p codesigning | grep "Developer ID Application"
   ```
3. **An app-specific password** from appleid.apple.com (not your Apple ID
   password).
4. **Xcode 26.** `native/mac-transcriber` targets `platforms: [.macOS("26.0")]`
   and uses SpeechAnalyzer, so it only compiles against the macOS 26 SDK. On an
   older toolchain `stage:mac` warns and stages nothing — and `release:mac` sets
   `QM_REQUIRE_MAC_BUNDLE=1`, which turns that warning into a failed build
   rather than a release that silently omits the native engine.

---

## Every release

```sh
export APPLE_ID='you@example.com'
export APPLE_APP_PASSWORD='xxxx-xxxx-xxxx-xxxx'
export APPLE_TEAM_ID='XXXXXXXXXX'

cd desktop
npm run release:mac
```

`release:mac` (`scripts/release-mac.js`) is `build:mac` with five gates that
turn silent degradation into a failed build, listed once for QuickMind's app
and a company's alike:

| flag | refuses to ship without |
|---|---|
| `QM_REQUIRE_CLIENT_ENV` | `API_BASE_URL`, `AUTH_URL`, `AUTH_ANON_KEY` (the `SUPABASE_*` spellings still satisfy the gate) |
| `QM_REQUIRE_NOTARIZATION` | the three `APPLE_*` vars |
| `QM_REQUIRE_MAC_BUNDLE` | the SpeechAnalyzer transcriber |
| `QM_REQUIRE_WHISPER_BUNDLE` | the whisper binary + models |
| `QM_REQUIRE_BACKDROP` | the `darwin-arm64` composition backdrop |

Each exists because the thing it guards fails **invisibly**. The client-env one
is the sharpest: `server/apiClient.js` falls back to `http://localhost:5000`, so
a build without it installs cleanly on every user's Mac and then points each of
them at their own machine.

The client values come from the repo-root `.env`, layered under anything
already in the environment (CI wins). Only the whitelist in
`scripts/make-client-env.js` is ever bundled — no server secret can reach a
client build.

Notarization takes **5–15 minutes** and the build blocks on it. That is Apple's
queue, not the build.

Output lands in `desktop/dist/`.

### Publish it to the update feed

```sh
# once: put the R2 token (Object Read & Write on quickmind-updates) in the repo-root .env
#   R2_ACCESS_KEY_ID=…   R2_SECRET_ACCESS_KEY=…
npm run publish:mac
```

`scripts/publish-mac.sh` uploads the zip, dmg and blockmaps, then a fixed-name
copy at `download/QuickMind-Mac.dmg` (what the website's `/download/mac`
points at), then `latest-mac.yml` **last**, then deletes older Mac builds.
It refuses a build that is not Developer ID signed with a stapled ticket, a
`dist/` whose `latest-mac.yml` names another version than the app inside it
(two builds mixed), and an app whose own update feed (the one baked into it,
`Resources/app-update.yml`) is not the feed it is being published to: a
company's app at the root would replace QuickMind on every Mac.
It needs the AWS CLI (`brew install awscli`); the R2 token is read from
`R2_*` so it never mixes with your AWS credentials for the API.

Before the Developer ID exists, `npm run publish:mac -- --dmg-only` puts the
dmg on the website (`download/QuickMind-Mac.dmg`) without touching the update
feed. That build still shows "damaged" on other Macs.

### The version

`release:mac` takes its number from the live feed, not from `package.json`
(`scripts/release-version.js`). The workflows number every build
`1.0.<run number>` and never write it back, so `package.json` falls behind:
it said `1.0.1020` while the feed carried `1.0.1078`, and a local release used
to bump that to `1.0.1021`, older than every installed Mac, so none was
offered it. Now:

- **Windows ahead of the Mac** (the CI Mac job did not run): the same number,
  so both halves of one release carry one version. Windows `1.0.1078` live,
  Mac `1.0.1077` → `1.0.1078`.
- **Otherwise** one past the live Mac version.
- **By hand:** `QM_RELEASE_VERSION=1.0.1090 npm run release:mac`.

Whatever the source, it must be newer than the live Mac version, and
`publish:mac` checks again before it uploads; a feed that cannot be read stops
both. Major.minor stay `package.json`'s, as CI keeps them. Nothing needs
committing afterwards. One thing to know: a Mac released here twice in a row
takes the next number the workflows will also use, so that workflow's Mac
build is skipped by installed Macs (same version) until the one after it.

The workflows stamp their own version and set `QM_KEEP_VERSION=1` so the build
does not bump on top of it; when it did, auto-update built `1.0.1033` and went
looking for a `1.0.1032` dmg to publish. A plain `npm run build:mac` (a test
build, never published) still bumps `package.json` by one.

### A company's own app (ADR 0037)

The same two commands with the company's id (License Manager → the company)
build and publish a company's Mac app, as `apps.yml`'s Mac job
does, for when GitHub has no Mac runner (2026-11-04: GOFSCO's run #7 built
Windows 1.0.7 and its Mac job was cancelled after 15 minutes in the queue):

```sh
npm run release:mac -- --company 6725b9b7-02c1-499c-ae2c-76acb959a0d9
npm run publish:mac -- --company 6725b9b7-02c1-499c-ae2c-76acb959a0d9
```

- **The app** comes from the License Manager: `scripts/company-build.js`
  reads the name and logo from the production API and writes
  `build/company/` (app id, icons, its own update feed). No logo, no build.
- **The number** comes from the company's own feed,
  `companies/<id>/latest-mac.yml` and `latest.yml`, by the same rule as
  QuickMind's: GOFSCO's Mac 1.0.6 and Windows 1.0.7 give **1.0.7**.
- **Output** lands in `desktop/dist-company/`, apart from QuickMind's
  `dist/`, so both can be built before either is published.
- **No meeting engine** (2026-11-08): a company's app has no meetings and no
  MagicDot (`desktop/lib/companyFeatures.js`). The build is
  `build:mac:company`, which stages neither the whisper engine nor the Mac
  transcriber, so Xcode 26 and the two engine gates are not needed; the
  company's config leaves them out of the package whatever is staged, and
  its Info.plist asks for no Speech Recognition or call audio.
- **The upload** writes only under `companies/<id>/`: the files, the
  first-install copy `download/mac.dmg`, the manifest last, and a prune of
  that folder's older Mac files (never its Windows ones). It refuses an app
  whose `company.json` or baked feed is another's, QuickMind's included, and
  `--dmg-only`: a company's app is always signed and notarized.

`desktop/src/overlay/__tests__/publish-mac-run.test.js` runs the script
against a stand-in bucket and reads what changed in it, for QuickMind's app
and a company's.

### The server it points at

`release:mac` builds against `https://api.tryquickmind.com` for both the API
and sign-in, as CI does, unless `API_BASE_URL` / `AUTH_URL` are exported. A
repo-root `.env` made for development holds `http://localhost:5000`, and a
release built from it would send every Mac to its own machine. The release
gate (`QM_REQUIRE_CLIENT_ENV`, `scripts/release-address.js`) also refuses any
address that is not https or names this machine or a local network.

---

## From GitHub Actions (the way builds actually ship)

Two workflows build the Mac app; both are manual. Sometimes GitHub's Mac
machine never comes online: the job sits on "waiting for a hosted runner to
come online", runs no step, and GitHub cancels it at 15 minutes. It has hit
one image at a time: `macos-latest` (macos-26) on 2026-10-21 while `macos-15`
worked, and `macos-15` all afternoon on 2026-11-04 (actions/runner#4833
reports it on both). So:

- **Every Mac job takes turns between the two images.** A run starts on
  `macos-26`; a re-run goes to `macos-15`, the next back to `macos-26`. The
  repo variable `MAC_RUNNER` pins one image for every attempt.
- **`mac-runner-retry.yml` makes those re-runs by itself**, up to 3, for
  Auto-update and the company build: only a Mac job cancelled before a step
  ran, only in a run nobody cancelled, and only that job, so the run keeps its
  number and version.

Don't start a new run while one waits: Auto-update cancels the older run.

| workflow | what it produces |
|---|---|
| **Auto-update** (`auto-update.yml`) | signed + notarized dmg/zip **published to the R2 update feed** — every installed app updates to it. Mac job runs only when the repo variable `ENABLE_MAC_UPDATES` is `true`. Run workflow asks which app: pick **mac** to build and publish only the Mac one. |
| **Release** (`release.yml`, on a `v*` tag) | the same build attached to a **draft GitHub Release**. |
| **Test build** (`test-build.yml`) | an **unsigned** dmg artifact, for testing on the Mac that built it only. |

Both shipping jobs refuse to run without the signing secrets, and both set the
same gates as `release:mac` (notarization, whisper, backdrop, and the native
engine once `REQUIRE_MAC_BUNDLE` is set). Checklist, all under
*Settings → Secrets and variables → Actions*:

**Secrets**

| name | value |
|---|---|
| `APPLE_CSC_LINK` | base64 of the Developer ID Application `.p12` (`base64 -i cert.p12 \| pbcopy`) |
| `APPLE_CSC_KEY_PASSWORD` | the `.p12` export password |
| `APPLE_ID` | the Apple ID email |
| `APPLE_APP_PASSWORD` | an app-specific password from appleid.apple.com |
| `APPLE_TEAM_ID` | the 10-character Team ID |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | the R2 token (auto-update only) |

**Check the certificate pair before you upload it.** GitHub never shows a
secret again, and a mismatch only surfaces at the signing step. These run the
same import the build does; type the export password yourself rather than
pasting it (a paste that misses is what cost the first signed build an hour):

```sh
read -rs "P12PASS?Export password: "; echo
security create-keychain -p test /tmp/qm-test.keychain
security import cert.p12 -k /tmp/qm-test.keychain -P "$P12PASS"   # must say "1 identity imported."
security delete-keychain /tmp/qm-test.keychain
printf %s "$P12PASS" | pbcopy                     # → APPLE_CSC_KEY_PASSWORD
base64 -i cert.p12 | pbcopy; pbpaste | wc -c      # → APPLE_CSC_LINK; about 4,000 characters
```

What the signing failures mean:

| build log says | meaning |
|---|---|
| `MAC verification failed during PKCS12 import (wrong password?)` | `APPLE_CSC_KEY_PASSWORD` does not open the `.p12` in `APPLE_CSC_LINK`: two different exports, or a typo. Redo both from one export. |
| `desktop/*** doesn't exist` | `APPLE_CSC_LINK` is not the certificate. electron-builder reads it as base64 only when it is over 2,048 characters or ends in `=`; anything else is taken as a file path. |
| `security set-key-partition-list … SecKeychainUnlock: The user name or passphrase you entered is not correct` | Not the secrets: electron-builder 24's own bug, on a `macos-26` machine. It gives that step the certificate's password instead of its temporary keychain's; macOS 15 never checked, macOS 26 does (every Mac job's first attempt, 2026-11-05). `desktop/scripts/patch-electron-builder-keychain.js` applies electron-builder 26.18's fix at `npm install` (postinstall). If it comes back, the install skipped scripts or electron-builder changed: the `[patch-electron-builder-keychain]` line in "Install desktop dependencies" says which. |

**Variables**

| name | value |
|---|---|
| `ENABLE_MAC_UPDATES` | `true` — turns the auto-update Mac job on |
| `CLIENT_AUTH_URL` | the GoTrue URL baked into the client: `https://api.tryquickmind.com` (the single host serves `/auth/v1/*` from GoTrue, `infra/host/stack/Caddyfile`; no secret) |
| `CLIENT_API_BASE_URL` | optional; defaults to `https://api.tryquickmind.com` |
| `XCODE_VERSION` | the Xcode on the runner that has the macOS 26 SDK, e.g. `26.0`, or `latest-stable` (setup-xcode picks the newest stable one installed) — without it the native SpeechAnalyzer engine is not compiled and **macOS 26 users get whisper and no far-end audio** |
| `REQUIRE_MAC_BUNDLE` | `1` once `XCODE_VERSION` is set — fails the build if the native engine did not compile |

The "Show staged engines and signature" step prints what went into the dmg:
the engine's architectures, the signing authority, and whether the notarization
ticket is stapled. Read it before telling anyone to update.

---

## Permissions in a packaged build

TCC keys every grant to the app's **signing identity**. A Developer ID build
is `com.quickmind.app` + the team anchor, stable across releases, so grants
survive updates. An ad-hoc (`build:mac`, no cert) build is re-identified on
every rebuild — `scripts/adhoc-sign.js` pins the designated requirement so a
dev build keeps its grants too, but that is dev-only.

What a meeting needs on macOS, and how the app asks:

| grant | for | how it is asked |
|---|---|---|
| Microphone | your side | OS prompt, from `meeting:start` |
| **Screen & System Audio Recording** | the other participants (ScreenCaptureKit system-audio capture in the Swift helper; Chromium's loopback for the cloud/whisper paths) | no prompt API. At Record, if it is not granted, the app opens the pane and floats the **drag-to-grant bar** (`lib/permissionCoach.js`) — drag the QuickMind chip into the list, then **Restart** (the grant is bound at process start). The meeting records mic-only underneath and says so on the live page. Once per boot. |
| Speech Recognition | Apple's on-device engine | OS prompt via the helper's `--request-auth`; denied → whisper |

`NSScreenRecordingUsageDescription`, `NSAudioCaptureUsageDescription`,
`NSMicrophoneUsageDescription` and `NSSpeechRecognitionUsageDescription` are
all in `package.json` → `build.mac.extendInfo`; a test pins the set. A
hardened-runtime app that touches one of these without its string is killed
by the OS on first use, with no dialog.

---

## Verify before you publish

```sh
# Signed, hardened, and by whom
codesign -dv --verbose=4 "dist/mac-arm64/QuickMind.app" 2>&1 | grep -E 'Authority|flags'

# Notarization is STAPLED — this is the one that matters. An accepted
# submission whose ticket was never stapled still fails offline.
xcrun stapler validate "dist/mac-arm64/QuickMind.app"

# What Gatekeeper will actually decide
spctl -a -vvv -t install "dist/mac-arm64/QuickMind.app"

# The native pieces are really inside
ls "dist/mac-arm64/QuickMind.app/Contents/Resources/"{mac-transcriber,whisper-transcriber,whisper-models}
```

Then install the **.dmg on a Mac that has never seen the source** — a signed
build opens on the machine that made it whether or not notarization worked, so
your own Mac cannot tell you. Confirm the startup log's `[build] commit=` is the
SHA you shipped: testing against a stale dmg is indistinguishable from a fix not
working, which is why `make-client-env.js` stamps `BUILD_COMMIT`.

---

## Test builds

Drop the flags you can't satisfy:

```sh
npm run build:mac          # no gates — soft-fails everything
```

You get an installer that runs **on this Mac only**. It will not open elsewhere
and cannot auto-update. Fine for checking layout; never for sharing.

---

## “QuickMind is damaged and can’t be opened”

Nothing is damaged. This is Gatekeeper's message for an app it cannot verify,
and a `build:mac` DMG cannot be verified by design. Three things line up:

1. `build:mac` **skips notarization** when `APPLE_ID` / `APPLE_APP_PASSWORD` /
   `APPLE_TEAM_ID` are unset. It says so in the build log —
   `[notarize] Skipping … This build will NOT open on other Macs (Gatekeeper)`.
2. `hardenedRuntime: true` with no Developer ID means electron-builder
   **ad-hoc signs** the bundle rather than signing it as anyone.
3. Downloading the DMG through a browser stamps it `com.apple.quarantine`.

Quarantine + ad-hoc signature + hardened runtime is precisely the combination
macOS reports as *damaged* rather than *unidentified developer*. The wording is
misleading and the file is fine — the same DMG opened from `dist/` on the Mac
that built it usually works, because a locally-created file never gets the
quarantine flag.

**To test the build anyway**, strip the flag after installing:

```sh
xattr -dr com.apple.quarantine /Applications/QuickMind.app
```

That is a local override for your own build. It is not a distribution
strategy — never ask a user to run it, and never post it alongside a download.

**To make it open for anyone else**, there is no shortcut: enrol in the Apple
Developer Program, get the Developer ID Application certificate, export the
three `APPLE_*` variables and run `npm run release:mac` (One-time setup, above).
`release:mac` sets `QM_REQUIRE_NOTARIZATION=1`, so it fails the build rather
than handing you another DMG with this problem.
