
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const APP_ID = 'com.quickmind.app';
const HELPER_ID = 'com.quickmind.transcriber';
const HELPER_REL = path.join('Contents', 'Resources', 'mac-transcriber', 'QuickMindTranscriber');

const designated = (id) => `=designated => identifier "${id}"`;

function readRequirement(target) {
  try {
    return execFileSync('codesign', ['-d', '-r-', target], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').find(l => l.startsWith('designated =>')) || '(none)';
  } catch (e) {
    return `(unreadable: ${e.message})`;
  }
}

function hasCodesignIdentity() {
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /(\d+) valid identities found/.exec(out);
    return !!m && Number(m[1]) > 0;
  } catch {
    return false;
  }
}

function make7zaRunnable(appPath) {
  const sevenZip = path.join(appPath, 'Contents', 'Resources', '7za');
  if (!fs.existsSync(sevenZip)) return false;
  fs.chmodSync(sevenZip, 0o755);
  return true;
}

module.exports = async (context) => {
  const { electronPlatformName, appOutDir, packager } = context;
  const appName = (packager && packager.appInfo && packager.appInfo.productFilename) || 'QuickMind';

  if (electronPlatformName === 'win32') {
    const locked = await require('./lock-app').lockWinApp(appOutDir, appName);
    if (locked) console.log(`[adhoc-sign] integrity check on: ${path.basename(locked.exe)} runs only with app.asar ${locked.hash.slice(0, 12)}…`);
    return;
  }
  if (electronPlatformName !== 'darwin') return;

  const appPath = path.join(appOutDir, `${appName}.app`);
  if (make7zaRunnable(appPath)) console.log('[adhoc-sign] Resources/7za made executable (it makes the update zip on the Mac, ADR 0042).');

  const gone = require('./company-build').stripMeetingInfo(appPath);
  if (gone.length) console.log(`[adhoc-sign] a company's app: Info.plist no longer asks for ${gone.join(', ')} (it has no meetings).`);

  const locked = await require('./lock-app').lockMacApp(appPath, appName);
  if (locked) console.log(`[adhoc-sign] integrity check on: the app runs only with app.asar ${locked.hash.slice(0, 12)}…`);

  const willSignForReal =
    process.env.CSC_LINK ||
    process.env.CSC_NAME ||
    (process.env.CSC_IDENTITY_AUTO_DISCOVERY !== 'false' && hasCodesignIdentity());
  if (willSignForReal) {
    console.log('[adhoc-sign] Skipping — a real signing identity is configured.');
    return;
  }

  const appId = (packager && packager.appInfo && packager.appInfo.id) || APP_ID;
  const entitlements = path.join(__dirname, '..', 'entitlements.mac.plist');

  console.log(`[adhoc-sign] Unsigned build — ad-hoc sealing ${appPath}`);
  try {
    execFileSync('codesign', [
      '--force', '--deep', '--sign', '-',
      '--entitlements', entitlements,
      appPath,
    ], { stdio: 'inherit' });

    const helperPath = path.join(appPath, HELPER_REL);
    if (fs.existsSync(helperPath)) {
      execFileSync('codesign', [
        '--force', '--sign', '-',
        '-i', HELPER_ID,
        '-r', designated(HELPER_ID),
        helperPath,
      ], { stdio: 'inherit' });
    }

    execFileSync('codesign', [
      '--force', '--sign', '-',
      '--entitlements', entitlements,
      '-i', appId,
      '-r', designated(appId),
      appPath,
    ], { stdio: 'inherit' });

    execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
    console.log('[adhoc-sign] Seal valid; identity is now the app bundle id, not "Electron".');
    console.log(`[adhoc-sign] app    ${readRequirement(appPath)}`);
    if (fs.existsSync(helperPath)) console.log(`[adhoc-sign] helper ${readRequirement(helperPath)}`);
  } catch (err) {
    console.warn(`[adhoc-sign] FAILED (${err.message}) — this build will not hold a microphone grant.`);
  }
};
