
const { notarize } = require('@electron/notarize');
const path = require('path');
const { fixTimes } = require('../lib/bundleTimes');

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
