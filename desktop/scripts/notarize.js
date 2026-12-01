/**
 * afterSign hook — submits the built .app to Apple notarization.
 *
 * Requires these environment variables (set in CI or locally):
 *   APPLE_ID          — your Apple ID email
 *   APPLE_APP_PASSWORD — app-specific password from appleid.apple.com
 *   APPLE_TEAM_ID     — your 10-char Team ID from developer.apple.com
 *
 * If any variable is missing the step is silently skipped so local
 * `npm run build:mac` still works without a signing identity.
 *
 * RELEASE BUILDS MUST SET QM_REQUIRE_NOTARIZATION=1. An un-notarized macOS app
 * is not "a build with a warning" the way an unsigned Windows installer is —
 * Gatekeeper HARD BLOCKS it on any Mac but the one that built it, and
 * electron-updater cannot ship updates to it (ADR 0005). The other three
 * optional bundle steps already guard themselves this way
 * (QM_REQUIRE_SIGNING, QM_REQUIRE_MAC_BUNDLE, QM_REQUIRE_WHISPER_BUNDLE);
 * notarization was the one that could still fail silently — and a silent skip
 * has already shipped once here, as an unsigned Windows installer nobody
 * noticed until the field.
 */

const { notarize } = require('@electron/notarize');
const path = require('path');
const { fixTimes } = require('../lib/bundleTimes');

// Last, after the staple: every file one date, so the update zip electron-builder
// makes next changes only where the app did (ADR 0042, lib/bundleTimes.js).
//
// And the zip is made in UTC. A zip records each date in LOCAL time, so the
// same app zipped in New York and in Paris is two different files. An
// installed Mac makes this zip again from itself (lib/updateSeed.js), in UTC,
// and keeps it only if it is the published one byte for byte. electron-builder
// zips in this same process, after this hook, and its 7za inherits the
// variable (builder-util's exec passes process.env on).
async function oneDate(appPath) {
  const n = await fixTimes(appPath);
  process.env.TZ = 'UTC';
  console.log(`[notarize] ${n} files and folders given one date, so updates download only what changed (the zip is made in UTC).`);
}

module.exports = async (context) => {
  const { electronPlatformName, appOutDir } = context;
  if (electronPlatformName !== 'darwin') return;
  const appPath = path.join(appOutDir, `${context.packager.appInfo.productFilename}.app`);

  const { APPLE_ID, APPLE_APP_PASSWORD, APPLE_TEAM_ID } = process.env;
  if (!APPLE_ID || !APPLE_APP_PASSWORD || !APPLE_TEAM_ID) {
    const missing = [
      !APPLE_ID && 'APPLE_ID',
      !APPLE_APP_PASSWORD && 'APPLE_APP_PASSWORD',
      !APPLE_TEAM_ID && 'APPLE_TEAM_ID',
    ].filter(Boolean).join(', ');
    if (process.env.QM_REQUIRE_NOTARIZATION === '1') {
      throw new Error(
        `[notarize] QM_REQUIRE_NOTARIZATION=1 but ${missing} not set — refusing to ship an ` +
        'un-notarized macOS build. Gatekeeper hard-blocks it on every Mac except this one, ' +
        'and auto-update cannot deliver to it. Set the APPLE_* vars, or unset ' +
        'QM_REQUIRE_NOTARIZATION for an intentional local/test build.'
      );
    }
    console.log(`[notarize] Skipping — ${missing} not set.`);
    console.log('[notarize] This build will NOT open on other Macs (Gatekeeper) and cannot auto-update.');
    console.log('[notarize] For a release build set QM_REQUIRE_NOTARIZATION=1 to make this fatal.');
    await oneDate(appPath);
    return;
  }

  console.log(`[notarize] Submitting ${appPath} …`);

  await notarize({
    appPath,
    appleId: APPLE_ID,
    appleIdPassword: APPLE_APP_PASSWORD,
    teamId: APPLE_TEAM_ID,
  });

  console.log('[notarize] Done.');
  await oneDate(appPath);
};
