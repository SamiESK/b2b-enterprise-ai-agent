'use strict';

/**
 * lock-app.js — a Mac app that will not run if its code was changed
 * (2026-11-25, with scramble-app.js: "anyone was able to just read this and
 * reverse engineer").
 *
 * Electron's "fuses" are switches written into the app's own binary. Two go
 * on here, from adhoc-sign.js (afterPack), BEFORE signing, so the signature
 * covers them:
 *
 *   · EnableEmbeddedAsarIntegrityValidation: the app checks app.asar against
 *     the hash electron-builder wrote into Info.plist (ElectronAsarIntegrity)
 *     and refuses to start if a single byte of our code differs. Editing the
 *     app to remove a check, or shipping a modified QuickMind, stops working.
 *   · OnlyLoadAppFromAsar: the app loads its code only from app.asar, never
 *     from a loose resources/app folder put beside it.
 *
 * Left alone on purpose: RunAsNode (the meeting engine, the browser
 * extension's bridge and the AI-apps installer run the app's own binary as
 * Node, ELECTRON_RUN_AS_NODE), and everything else.
 *
 * Mac: electron-builder 24 writes the hash into Info.plist; a Mac app with no
 * hash fails the build instead of shipping an app that cannot start.
 *
 * Windows (2026-11-25, "do the windows tamper lock"): electron-builder 24
 * writes no hash there (26 does), so lockWinApp writes it the way 26 and
 * Electron's packager do: a resource of type INTEGRITY named ELECTRONASAR in
 * the .exe, `[{ file: "resources\\app.asar", alg: "SHA256", value }]`, the
 * value being the SHA-256 of app.asar's header (electron-builder's own
 * readAsarHeader, the same hash the Mac gets). Written in afterPack, before
 * electron-builder signs the .exe, so the signature covers it.
 *
 *   QM_NO_FUSES=1  builds without the switches (to debug a packaged app).
 */

const fs = require('fs');
const path = require('path');

const FUSES_ON = ['EnableEmbeddedAsarIntegrityValidation', 'OnlyLoadAppFromAsar'];

/** The integrity entry electron-builder wrote for app.asar, or null. */
function integrityEntry(infoPlistText) {
  const m = /<key>ElectronAsarIntegrity<\/key>\s*<dict>([\s\S]*?)<\/dict>\s*<\/dict>/.exec(infoPlistText || '');
  if (!m) return null;
  if (!/<key>Resources\/app\.asar<\/key>/.test(m[1])) return null;
  const hash = /<key>hash<\/key>\s*<string>([0-9a-f]{64})<\/string>/.exec(m[1]);
  return hash ? { file: 'Resources/app.asar', hash: hash[1] } : null;
}

/**
 * Turn the switches on in a packed Mac app. Throws when the app has no
 * integrity hash (the switch would make it unable to start).
 * @returns {Promise<{binary: string, hash: string} | null>} null when QM_NO_FUSES
 */
async function lockMacApp(appPath, productFilename, deps = {}) {
  if (process.env.QM_NO_FUSES) return null;
  const plist = fs.readFileSync(path.join(appPath, 'Contents', 'Info.plist'), 'utf8');
  const entry = integrityEntry(plist);
  if (!entry) {
    throw new Error(`${path.basename(appPath)} has no ElectronAsarIntegrity for Resources/app.asar in its Info.plist: `
      + 'turning on the integrity check would leave an app that cannot start. Is asar on, and electron-builder ≥ 23?');
  }
  const binary = path.join(appPath, 'Contents', 'MacOS', productFilename);
  const fuses = deps.fuses || await import('@electron/fuses');
  const wire = { version: fuses.FuseVersion.V1, resetAdHocDarwinSignature: process.platform === 'darwin' };
  for (const name of FUSES_ON) wire[fuses.FuseV1Options[name]] = true;
  await fuses.flipFuses(binary, wire);
  return { binary, hash: entry.hash };
}

/** SHA-256 of an asar's header, exactly as electron-builder hashes it for the Mac. */
async function asarHeaderHash(asarPath) {
  const { readAsarHeader } = require('app-builder-lib/out/asar/asar');
  const { header } = await readAsarHeader(asarPath);
  return require('crypto').createHash('sha256').update(header).digest('hex');
}

/** Write Electron's Windows integrity resource into an .exe (as electron-builder 26 does). */
function writeWinIntegrity(exePath, list) {
  const resedit = require('resedit');
  const exe = resedit.NtExecutable.from(fs.readFileSync(exePath));
  const res = resedit.NtExecutableResource.from(exe);
  const info = resedit.Resource.VersionInfo.fromEntries(res.entries);
  if (info.length !== 1) throw new Error(`${path.basename(exePath)}: no single version resource to take the language from`);
  const langs = info[0].getAllLanguagesForStringValues();
  if (langs.length !== 1) throw new Error(`${path.basename(exePath)}: no single language in its version resource`);
  res.entries = res.entries.filter((e) => !(e.type === 'INTEGRITY' && e.id === 'ELECTRONASAR'));
  res.entries.push({ type: 'INTEGRITY', id: 'ELECTRONASAR', bin: Buffer.from(JSON.stringify(list)), lang: langs[0].lang, codepage: langs[0].codepage });
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
}

/** The integrity resource an .exe carries, or null. */
function readWinIntegrity(exePath) {
  const resedit = require('resedit');
  const res = resedit.NtExecutableResource.from(resedit.NtExecutable.from(fs.readFileSync(exePath)));
  const e = res.entries.find((x) => x.type === 'INTEGRITY' && x.id === 'ELECTRONASAR');
  return e ? JSON.parse(Buffer.from(e.bin).toString('utf8')) : null;
}

/**
 * Lock a packed Windows app: the integrity resource, then the same two
 * switches as the Mac. Throws when there is no app.asar to vouch for.
 * @returns {Promise<{exe: string, hash: string} | null>} null when QM_NO_FUSES
 */
async function lockWinApp(appOutDir, productFilename, deps = {}) {
  if (process.env.QM_NO_FUSES) return null;
  const exe = path.join(appOutDir, `${productFilename}.exe`);
  const asar = path.join(appOutDir, 'resources', 'app.asar');
  if (!fs.existsSync(asar)) throw new Error(`no resources\\app.asar beside ${path.basename(exe)}: is asar on?`);
  const hash = await (deps.hash || asarHeaderHash)(asar);
  (deps.writeIntegrity || writeWinIntegrity)(exe, [{ file: 'resources\\app.asar', alg: 'SHA256', value: hash }]);
  const fuses = deps.fuses || await import('@electron/fuses');
  const wire = { version: fuses.FuseVersion.V1, resetAdHocDarwinSignature: false };
  for (const name of FUSES_ON) wire[fuses.FuseV1Options[name]] = true;
  await fuses.flipFuses(exe, wire);
  return { exe, hash };
}

module.exports = { lockMacApp, lockWinApp, integrityEntry, asarHeaderHash, writeWinIntegrity, readWinIntegrity, FUSES_ON };
