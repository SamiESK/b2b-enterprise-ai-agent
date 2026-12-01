/**
 * afterPack hook — give an UNSIGNED macOS build a coherent ad-hoc signature.
 *
 * THE BUG THIS EXISTS FOR: meetings recorded nothing at all, silently, in a
 * packaged build that worked in dev.
 *
 * electron-builder copies extraResources (the whisper engine, its natives, the
 * native SpeechAnalyzer helper, the backdrop addon) into Contents/Resources
 * AFTER the prebuilt Electron binary's own ad-hoc signature was made. Those
 * files are not in the sealed resource list, so the seal no longer describes the
 * bundle, and `spctl -a` reports:
 *
 *     code has no resources but signature indicates they must be present
 *
 * A bundle in that state still LAUNCHES, which is what makes it so easy to ship.
 * What it cannot do is hold a TCC grant. TCC keys permissions to code identity,
 * and the identity here was `Electron` with no team — the default left on the
 * prebuilt binary — so the microphone grant was recorded against something that
 * is neither stably QuickMind nor verifiable. On macOS 26 the capture then
 * returns silence rather than an error, and a meeting transcribes to nothing
 * with no failure anywhere to notice.
 *
 * Re-signing the whole bundle ad-hoc, deeply, fixes both halves: the seal covers
 * the resources that are actually there, and the identity becomes
 * com.quickmind.app, which is what the user sees and grants in System Settings.
 *
 * THIS IS NOT A SUBSTITUTE FOR A DEVELOPER ID. An ad-hoc signature has no team
 * identifier and cannot be notarised, so Gatekeeper still hard-blocks this build
 * on any Mac but the one that built it, and auto-update cannot deliver to it
 * (ADR 0005, and see notarize.js). It is what makes a LOCAL build testable —
 * meetings included — instead of quietly deaf.
 *
 * Deliberately skipped whenever electron-builder is going to sign for real: a
 * Developer ID signature supersedes this and must never be clobbered by it.
 *
 * ── AND THE GRANT MUST SURVIVE THE NEXT BUILD ────────────────────────────────
 * "Permission required" on a pane where System Settings plainly shows QuickMind
 * switched ON — every single build, forever.
 *
 * TCC does not key a grant to a bundle id. It keys it to the code's DESIGNATED
 * REQUIREMENT, snapshotted when the grant is made. For a Developer ID build that
 * requirement is `identifier "com.quickmind.app" and anchor apple generic and …`
 * — stable across every release, which is why shipping builds keep their
 * permissions. For an ad-hoc signature codesign has no team to name, so it falls
 * back to the only identity it has:
 *
 *     designated => cdhash H"0bbaf77d857b26ef15c8d2993b0e97809c684c2c"
 *
 * A cdhash is the hash of the code. Rebuild anything — one renderer byte — and
 * it changes, so the grant recorded against the OLD hash no longer validates.
 * The stale row stays in System Settings looking enabled (that list shows the
 * bundle id) while the app reads `denied`, and the user re-grants into a new row
 * on every build. Screen Recording is worse: it is bound at process start, so
 * even a fresh grant needs a relaunch (lib/permissionCoach.js).
 *
 * The fix is to name the requirement ourselves, so it describes WHO the code is
 * rather than WHICH BUILD it is. `codesign -r '=designated => identifier "…"'`.
 * DEV-ONLY, and deliberately weaker than a real one: any code that claims this
 * identifier satisfies it, because ad-hoc has no anchor to bind to. That is an
 * acceptable trade for a build that already only runs on the machine that made
 * it — and it is unreachable in release, where this whole hook stands down.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// The identities TCC will remember. The helper gets its own because it holds its
// own grants (Speech Recognition, and the mic while it transcribes) and it is a
// separate process with a separate row in System Settings.
const APP_ID = 'com.quickmind.app';
const HELPER_ID = 'com.quickmind.transcriber';
const HELPER_REL = path.join('Contents', 'Resources', 'mac-transcriber', 'QuickMindTranscriber');

/** `codesign -r` requirement source text — the leading `=` is what marks it as source. */
const designated = (id) => `=designated => identifier "${id}"`;

/** The designated requirement macOS would actually record for a grant. */
function readRequirement(target) {
  try {
    return execFileSync('codesign', ['-d', '-r-', target], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').find(l => l.startsWith('designated =>')) || '(none)';
  } catch (e) {
    return `(unreadable: ${e.message})`;
  }
}

/** Does the login/system keychain hold any valid code-signing identity? */
function hasCodesignIdentity() {
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /(\d+) valid identities found/.exec(out);
    return !!m && Number(m[1]) > 0;
  } catch {
    return false;   // no `security` / no keychain → nothing for electron-builder to discover either
  }
}

/**
 * The 7za the app carries (mac.extraResources, Resources/7za) makes the
 * updater's update.zip from the installed app (lib/updateSeed.js, ADR 0042),
 * so it must run. npm unpacks 7zip-bin's binary without its executable bit,
 * and electron-builder sets it on its own copy only when it zips, after this
 * build has copied it. Set here, in every Mac build, before anything signs the
 * app (afterPack runs before signing).
 */
function make7zaRunnable(appPath) {
  const sevenZip = path.join(appPath, 'Contents', 'Resources', '7za');
  if (!fs.existsSync(sevenZip)) return false;
  fs.chmodSync(sevenZip, 0o755);
  return true;
}

module.exports = async (context) => {
  const { electronPlatformName, appOutDir, packager } = context;
  const appName = (packager && packager.appInfo && packager.appInfo.productFilename) || 'QuickMind';

  // Windows: the same tamper lock as the Mac's (lock-app.js lockWinApp),
  // before electron-builder signs the .exe.
  if (electronPlatformName === 'win32') {
    const locked = await require('./lock-app').lockWinApp(appOutDir, appName);
    if (locked) console.log(`[adhoc-sign] integrity check on: ${path.basename(locked.exe)} runs only with app.asar ${locked.hash.slice(0, 12)}…`);
    return;
  }
  if (electronPlatformName !== 'darwin') return;

  const appPath = path.join(appOutDir, `${appName}.app`);
  if (make7zaRunnable(appPath)) console.log('[adhoc-sign] Resources/7za made executable (it makes the update zip on the Mac, ADR 0042).');

  // A company's app asks for nothing only meetings need, Electron's own
  // NSAudioCaptureUsageDescription included (company-build.js stripMeetingInfo).
  // Here, before the real-signing return below: signed builds need it most, and
  // the signature must cover the Info.plist as it ships.
  const gone = require('./company-build').stripMeetingInfo(appPath);
  if (gone.length) console.log(`[adhoc-sign] a company's app: Info.plist no longer asks for ${gone.join(', ')} (it has no meetings).`);

  // The app refuses to start if its code was changed (lock-app.js). Here,
  // before the real-signing return, so every signed build has it and the
  // signature covers the switched binary.
  const locked = await require('./lock-app').lockMacApp(appPath, appName);
  if (locked) console.log(`[adhoc-sign] integrity check on: the app runs only with app.asar ${locked.hash.slice(0, 12)}…`);

  // Real signing configured → leave it entirely alone. "Configured" means a
  // certificate is supplied (CSC_LINK / CSC_NAME) or auto-discovery is on AND
  // the keychain actually holds a code-signing identity for it to find. It used
  // to read auto-discovery alone: on a Mac with no identity, electron-builder
  // then skips signing ("cannot find valid Developer ID Application identity")
  // and this hook skipped too, so a plain local `npm run build:mac` shipped the
  // exact deaf bundle described above. Ask the keychain, not the env.
  const willSignForReal =
    process.env.CSC_LINK ||
    process.env.CSC_NAME ||
    (process.env.CSC_IDENTITY_AUTO_DISCOVERY !== 'false' && hasCodesignIdentity());
  if (willSignForReal) {
    console.log('[adhoc-sign] Skipping — a real signing identity is configured.');
    return;
  }

  // QuickMind's build is com.quickmind.app; a company's own build (ADR 0037)
  // has its own id, and its grants must not land on QuickMind's.
  const appId = (packager && packager.appInfo && packager.appInfo.id) || APP_ID;
  const entitlements = path.join(__dirname, '..', 'entitlements.mac.plist');

  console.log(`[adhoc-sign] Unsigned build — ad-hoc sealing ${appPath}`);
  try {
    // 1. Everything nested, in one pass. --deep is deprecated for SIGNING a
    //    shipping app (each nested binary should be signed on its own terms),
    //    but it is exactly right here: there is no identity, nothing will be
    //    notarised, and the goal is a seal that matches the bundle's real
    //    contents. It leaves cdhash requirements behind, which steps 2 and 3
    //    then replace on the two binaries that hold TCC grants.
    execFileSync('codesign', [
      '--force', '--deep', '--sign', '-',
      '--entitlements', entitlements,
      appPath,
    ], { stdio: 'inherit' });

    // 2. The native transcriber helper, if this build staged one. Signed with no
    //    entitlements (it is a plain Mach-O; its TCC prompts come from the
    //    Info.plist usage strings compiled into it) and with an explicit
    //    identifier — the linker's ad-hoc signature names it "QuickMindTranscriber"
    //    off the file name, which is not something to hang a grant on.
    const helperPath = path.join(appPath, HELPER_REL);
    if (fs.existsSync(helperPath)) {
      execFileSync('codesign', [
        '--force', '--sign', '-',
        '-i', HELPER_ID,
        '-r', designated(HELPER_ID),
        helperPath,
      ], { stdio: 'inherit' });
    }

    // 3. The app itself, LAST and without --deep: step 2 changed a file inside
    //    Contents/Resources, which invalidates the bundle's resource seal, and
    //    this re-seals it. No --deep, so the requirement just written on the
    //    helper is not overwritten by another cdhash one.
    execFileSync('codesign', [
      '--force', '--sign', '-',
      '--entitlements', entitlements,
      '-i', appId,
      '-r', designated(appId),
      appPath,
    ], { stdio: 'inherit' });

    execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
    console.log('[adhoc-sign] Seal valid; identity is now the app bundle id, not "Electron".');
    // The receipt that matters. If this prints a cdhash, the next rebuild will
    // drop the user's permissions again — the whole point of steps 2 and 3.
    console.log(`[adhoc-sign] app    ${readRequirement(appPath)}`);
    if (fs.existsSync(helperPath)) console.log(`[adhoc-sign] helper ${readRequirement(helperPath)}`);
  } catch (err) {
    // Never fail the build over this — an unsealed build is still the build that
    // existed before this hook, just as deaf. Say so loudly instead.
    console.warn(`[adhoc-sign] FAILED (${err.message}) — this build will not hold a microphone grant.`);
  }
};
