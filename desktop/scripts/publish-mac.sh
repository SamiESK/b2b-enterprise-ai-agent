#!/usr/bin/env bash
# publish-mac.sh — upload a finished `npm run release:mac` build to the R2
# update feed, the same way the workflows publish theirs.
#
#   cd desktop
#   npm run release:mac          # build + sign + notarize (docs/MACOS-RELEASE.md)
#   npm run publish:mac          # this script
#
#   npm run release:mac -- --company <company id>    # a company's own app (ADR 0037)
#   npm run publish:mac -- --company <company id>
#
# QuickMind's app goes to the bucket's root, the feed every installed QuickMind
# reads. A company's goes to companies/<company id>/ and nowhere else, as
# apps.yml's Mac job does it: the company's feed, its fixed-name
# first-install copy (download/mac.dmg), its prune.
#
# Needs the R2 API token, under R2_* names so it never collides with the AWS
# credentials you use for the API. Put it in the repo-root .env once:
#   R2_ACCESS_KEY_ID=…        (32 characters)
#   R2_SECRET_ACCESS_KEY=…
# .env is gitignored, and make-client-env.js bundles only its own allowlist,
# so these never reach a commit or an app build. An exported variable wins.
#
#   npm run publish:mac -- --dmg-only
# uploads ONLY the dmg, to download/QuickMind-Mac.dmg (the website's download
# button), and skips the signing checks. It never touches latest-mac.yml, so
# installed apps are not offered an unsigned build. It is for putting a build on
# the website before the Apple Developer ID exists; that dmg still shows
# "damaged" on other Macs. QuickMind's only: a company's app is always signed.
#
# It REFUSES to publish anything that would break installed apps:
#   · an app sent to a feed other than the one it follows (the feed
#     electron-builder baked into it, Resources/app-update.yml). A company's app
#     at the root would replace QuickMind on every Mac; QuickMind's in a
#     company's folder would replace that company's app with QuickMind;
#   · a build that is not notarized and stapled — Gatekeeper calls it "damaged"
#     on every Mac but yours, and electron-updater cannot install it;
#   · a version that is not newer than the one installed Macs run;
#   · a dist/ that mixes two builds (latest-mac.yml must name the app's own
#     version, and every file it names must be present).
#
# Upload order matters. The installers go up first and latest-mac.yml LAST:
# an app that checks for updates mid-upload must never read a manifest that
# points at a zip which is not there yet.
#
# Every publish also copies the dmg to a name that never changes:
# download/QuickMind-Mac.dmg, where the website's /download/mac points, or for a
# company companies/<id>/download/mac.dmg, its first-install link. So a release
# never needs a website edit. The prune below deletes old versioned files; it
# lists only the feed's own folder, so it cannot touch download/, and
# QuickMind's never reaches companies/.

set -euo pipefail

cd "$(dirname "$0")/.."
ENDPOINT="https://1dce5d381ee347e74c6b78c0cf0bb31f.r2.cloudflarestorage.com"
BUCKET="s3://quickmind-updates"
PUBLIC="https://pub-5fe1f33ffd044f149f21750c66b3f161.r2.dev"

die() { echo "[publish-mac] ERROR: $*" >&2; exit 1; }

DMG_ONLY=0
COMPANY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dmg-only) DMG_ONLY=1 ;;
    --company=*) COMPANY="${1#--company=}"; [ -n "$COMPANY" ] || die "--company needs the company's id." ;;
    --company)
      { [ $# -ge 2 ] && [ -n "$2" ] && [ "${2#--}" = "$2" ]; } \
        || die "--company needs the company's id (License Manager → the company → its id)."
      COMPANY="$2"; shift ;;
    *) die "unknown option $1 (the options are --company <company id> and --dmg-only)" ;;
  esac
  shift
done

# ── Which feed: QuickMind's, or one company's ────────────────────────────────
# PREFIX is the feed's folder in the bucket, "" for QuickMind's root. Every key
# this script writes or deletes starts with it. The company's folder comes from
# lib/companyFeed.js (a checked id), never typed here.
if [ -n "$COMPANY" ]; then
  [ "$DMG_ONLY" = 0 ] \
    || die "--dmg-only puts QuickMind's dmg on its website without the feed. A company's app goes out signed and notarized, with its feed."
  FOLDER=$(node -e 'process.stdout.write(require("./lib/companyFeed").folderFor(process.argv[1]))' "$COMPANY" 2>/dev/null) \
    || die "\"$COMPANY\" is not a company id (License Manager → the company → its id)."
  case "$FOLDER" in
    companies/????????-????-????-????-????????????) ;;
    *) die "not a company folder: $FOLDER" ;;
  esac
  PREFIX="$FOLDER/"
  DIST=dist-company
  STABLE_DMG="${PREFIX}download/mac.dmg"
  REBUILD="npm run release:mac -- --company $COMPANY"
else
  PREFIX=""
  DIST=dist
  STABLE_DMG="download/QuickMind-Mac.dmg"
  REBUILD="npm run release:mac"
fi
FEED="$PUBLIC/$PREFIX"

# Read KEY=value from the repo-root .env without sourcing it (sourcing would run
# whatever else is in there). Surrounding quotes are stripped.
from_env_file() {
  [ -f ../.env ] || return 0
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1=//p" ../.env | tail -1 \
    | sed -e 's/[[:space:]]*$//' -e "s/^['\"]//" -e "s/['\"]$//"
}
R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:-$(from_env_file R2_ACCESS_KEY_ID)}"
R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:-$(from_env_file R2_SECRET_ACCESS_KEY)}"

[ "$(uname)" = "Darwin" ] || die "run this on the Mac that built the release (it checks the signature with codesign/stapler)."
command -v aws >/dev/null || die "the AWS CLI is not installed (brew install awscli). R2 speaks the S3 API."
[ -n "$R2_ACCESS_KEY_ID" ] && [ -n "$R2_SECRET_ACCESS_KEY" ] \
  || die "no R2 token. Add R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY to the repo-root .env (Cloudflare → R2 → Manage API tokens → Object Read & Write on quickmind-updates)."
[ ${#R2_ACCESS_KEY_ID} -eq 32 ] \
  || die "R2_ACCESS_KEY_ID is ${#R2_ACCESS_KEY_ID} characters; an R2 key is 32. (20 is an AWS key — wrong token.)"

# ── Is dist/ one finished build? ─────────────────────────────────────────────
MANIFEST="$DIST/latest-mac.yml"
[ -f "$MANIFEST" ] || die "$MANIFEST not found. Run $REBUILD first."
APP=$(ls -d "$DIST"/mac-arm64/*.app 2>/dev/null | head -1 || true)
[ -n "$APP" ] || die "no .app under $DIST/mac-arm64/. Run $REBUILD first."
VER=$(sed -n 's/^version: *//p' "$MANIFEST" | tr -d "'\"" | head -1)
[ -n "$VER" ] || die "$MANIFEST names no version."
# The app's own number, not package.json's: release:mac writes package.json for
# every build, so after QuickMind's release and then a company's it names the
# company's version, and QuickMind's finished dist/ would read as stale.
APP_VER=$(plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist" 2>/dev/null || true)
[ "$APP_VER" = "$VER" ] \
  || die "latest-mac.yml says $VER but the app in $DIST/ is ${APP_VER:-unreadable}: $DIST/ mixes two builds. Rebuild with $REBUILD."

FILES=()
while IFS= read -r url; do
  [ -n "$url" ] || continue
  [ -f "$DIST/$url" ] || die "latest-mac.yml names $url, which is not in $DIST/."
  FILES+=("$url")
  [ -f "$DIST/$url.blockmap" ] && FILES+=("$url.blockmap")
done < <(sed -n 's/^ *- url: *//p' "$MANIFEST" | tr -d "'\"")
[ ${#FILES[@]} -gt 0 ] || die "latest-mac.yml lists no files."

DMG=$(cd "$DIST" && ls -1 *"-$VER"*.dmg 2>/dev/null | head -1 || true)
[ -n "$DMG" ] || die "no .dmg for $VER in $DIST/."
case " ${FILES[*]} " in
  *" $DMG "*) : ;;                                  # the manifest already lists it
  *) FILES+=("$DMG"); [ -f "$DIST/$DMG.blockmap" ] && FILES+=("$DMG.blockmap") ;;
esac

# ── Is it the app this feed is for? ──────────────────────────────────────────
# An app follows the feed electron-builder baked into it and nothing else
# (lib/companyFeed.js). Sent anywhere else it reaches apps that are not it.
BAKED=$(sed -n 's/^url: *//p' "$APP/Contents/Resources/app-update.yml" 2>/dev/null | tr -d "'\"" | head -1 || true)
{ [ -n "$BAKED" ] && [ "${BAKED%/}" = "${FEED%/}" ]; } \
  || die "the app in $DIST/ follows ${BAKED:-no update feed}, and this would publish it to $FEED. An app goes only to the feed it follows: a company's app at QuickMind's root would replace QuickMind on every Mac, and QuickMind's in a company's folder would replace that company's app. Build it with $REBUILD."
if [ -n "$COMPANY" ]; then
  APP_COMPANY=$(node -p 'require(process.argv[1]).companyId' "$PWD/$APP/Contents/Resources/company.json" 2>/dev/null || true)
  [ "$(printf '%s' "$APP_COMPANY" | tr 'A-F' 'a-f')" = "${FOLDER#companies/}" ] \
    || die "the app in $DIST/ is not company $COMPANY's (its company.json names ${APP_COMPANY:-no company}). Build it with $REBUILD."
fi

r2() {
  env -u AWS_PROFILE -u AWS_SESSION_TOKEN \
    AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
    AWS_DEFAULT_REGION=auto AWS_REGION=auto \
    AWS_REQUEST_CHECKSUM_CALCULATION=WHEN_REQUIRED AWS_RESPONSE_CHECKSUM_VALIDATION=WHEN_REQUIRED \
    aws "$@" --endpoint-url "$ENDPOINT"
}

# put <local file> <key> [extra put-object args…]
# One PutObject request per file, NOT `aws s3 cp`. On a Homebrew aws-cli 2.36
# (Python 3.14) `s3 cp` exited 0 with no output and uploaded nothing, twice;
# its transfer manager is the part that failed, and s3api does not use it.
# R2 takes a single PUT up to ~5 GB, far above a dmg.
put() {
  local f="$1" k="$2"; shift 2
  echo "  ↑ $k ($(wc -c < "$f" | tr -d ' ') bytes)"
  r2 s3api put-object --bucket "${BUCKET#s3://}" --key "$k" --body "$f" "$@" >/dev/null
}

# An upload the CLI calls successful is not proof the object exists: on
# 2026-09-24 `aws s3 cp` exited 0 twice and download/QuickMind-Mac.dmg was
# never in the bucket, so the site's Mac button 404'd behind a "done". Ask the
# bucket, and the public URL visitors actually use, and compare the size.
verify() {  # verify <key> <local file>
  local want got code
  want=$(wc -c < "$2" | tr -d ' ')
  got=$(r2 s3api head-object --bucket "${BUCKET#s3://}" --key "$1" --query ContentLength --output text 2>/dev/null || true)
  [ "$got" = "$want" ] || die "$1 is not in the bucket after upload (expected $want bytes, bucket says '${got:-nothing}'). The CLI reported success anyway; its output is above. Check the token is for the account that owns quickmind-updates, and try: aws --version."
  code=$(curl -s -o /dev/null -I -w '%{http_code}' "$PUBLIC/$1" || true)
  [ "$code" = 200 ] || die "$1 is in the bucket but $PUBLIC/$1 answers $code."
  echo "  ✓ $1 ($got bytes, public URL 200)"
}

# ── Website download only (no feed, no signing requirement) ─────────────────
if [ "$DMG_ONLY" = 1 ]; then
  echo "[publish-mac] --dmg-only: $DMG → $STABLE_DMG (website download; the update feed is untouched)"
  put "$DIST/$DMG" "$STABLE_DMG" --content-type application/x-apple-diskimage \
    --content-disposition "attachment; filename=\"$DMG\""
  verify "$STABLE_DMG" "$DIST/$DMG"
  echo "[publish-mac] done: $PUBLIC/$STABLE_DMG"
  exit 0
fi

# ── Would it open on someone else's Mac? ─────────────────────────────────────
AUTH=$(codesign -dv --verbose=2 "$APP" 2>&1 | sed -n 's/^Authority=//p' | head -1)
case "$AUTH" in
  "Developer ID Application:"*) echo "[publish-mac] signed by: $AUTH" ;;
  *) die "the app is not signed with a Developer ID (got: ${AUTH:-ad-hoc}). Build with $REBUILD." ;;
esac
xcrun stapler validate "$APP" >/dev/null 2>&1 \
  || die "the notarization ticket is not stapled to $APP. Build with $REBUILD."
echo "[publish-mac] notarization ticket stapled."

# ── Is it newer than what installed Macs run? ────────────────────────────────
# An installed app is only offered a NEWER version, and the prune below deletes
# every other Mac build: a lower number would leave the feed naming a build no
# Mac takes, with the one they run gone. Local releases came out 1.0.1021
# against a live 1.0.1077 (package.json's number, which CI never writes back);
# release:mac now takes the number from the feed, and this checks it. A feed
# that cannot be read stops the publish: nothing could be checked.
LIVE_YML="$(mktemp)"
LIVE_CODE=$(curl -sS -o "$LIVE_YML" -w '%{http_code}' "${FEED}latest-mac.yml?t=$(date +%s)" || echo 000)
case "$LIVE_CODE" in
  200) LIVE_VER=$(sed -n 's/^version: *//p' "$LIVE_YML" | tr -d "'\"" | head -1) ;;
  404) LIVE_VER="" ;;   # no Mac build published to this feed yet
  *) rm -f "$LIVE_YML"; die "could not read the live ${FEED}latest-mac.yml (HTTP $LIVE_CODE), so $VER cannot be checked against what installed Macs run. Check the connection and run it again." ;;
esac
rm -f "$LIVE_YML"
if [ -n "$LIVE_VER" ]; then
  NEWER=$(node -e 'const [a,b]=process.argv.slice(1).map((v)=>v.split(".").map(Number));let d=0;for(let i=0;i<3&&!d;i++)d=a[i]-b[i];console.log(d>0?"yes":"no")' "$VER" "$LIVE_VER")
  [ "$NEWER" = yes ] \
    || die "$VER is not newer than the Mac version installed apps run ($LIVE_VER): none would be offered it, and the prune would delete theirs. Build with $REBUILD, which takes the number from the feed."
  echo "[publish-mac] $VER replaces the live $LIVE_VER"
fi

# ── Upload ────────────────────────────────────────────────────────────────────

echo "[publish-mac] publishing $VER to $FEED"
for f in "${FILES[@]}"; do
  put "$DIST/$f" "$PREFIX$f"
done
put "$DIST/$DMG" "$STABLE_DMG" --content-type application/x-apple-diskimage \
  --content-disposition "attachment; filename=\"$DMG\""
verify "$STABLE_DMG" "$DIST/$DMG"
echo "  (manifest last)"
put "$MANIFEST" "${PREFIX}latest-mac.yml" --content-type text/yaml
verify "${PREFIX}latest-mac.yml" "$MANIFEST"

# ── Prune older Mac builds (this feed's folder only; never Windows, never download/) ─
# `s3 ls` of a folder lists its own files and names its sub-folders (download/,
# and at the root companies/) without entering them. Older zips and dmgs go;
# the zips' blockmaps stay for the 10 versions before this one, so a Mac on
# one of them downloads only what changed (scripts/feed-prune.js, the rule
# every feed uses).
echo "[publish-mac] pruning older Mac builds"
r2 s3 ls "$BUCKET/$PREFIX" \
  | sed -E 's/^[0-9-]+ +[0-9:]+ +[0-9]+ +//' \
  | node scripts/feed-prune.js --platform mac --current "$VER" \
  | while IFS= read -r key; do
      echo "  ✕ $PREFIX$key"; r2 s3api delete-object --bucket "${BUCKET#s3://}" --key "$PREFIX$key" >/dev/null
    done

echo
if [ -n "$COMPANY" ]; then
  NAME=$(node -p 'require(process.argv[1]).name' "$PWD/$APP/Contents/Resources/company.json" 2>/dev/null || echo "the company's")
  echo "[publish-mac] done. $NAME apps on Macs will offer $VER on their next update check."
else
  echo "[publish-mac] done. Installed Macs will offer $VER on their next update check."
fi
echo "  feed:     ${FEED}latest-mac.yml"
echo "  download: $PUBLIC/$STABLE_DMG"
echo "No need to commit package.json: the next release takes its number from the feed."
