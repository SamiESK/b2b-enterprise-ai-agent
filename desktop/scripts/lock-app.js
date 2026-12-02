'use strict';


const fs = require('fs');
const path = require('path');

const FUSES_ON = ['EnableEmbeddedAsarIntegrityValidation', 'OnlyLoadAppFromAsar'];

function integrityEntry(infoPlistText) {
  const m = /<key>ElectronAsarIntegrity<\/key>\s*<dict>([\s\S]*?)<\/dict>\s*<\/dict>/.exec(infoPlistText || '');
  if (!m) return null;
  if (!/<key>Resources\/app\.asar<\/key>/.test(m[1])) return null;
  const hash = /<key>hash<\/key>\s*<string>([0-9a-f]{64})<\/string>/.exec(m[1]);
  return hash ? { file: 'Resources/app.asar', hash: hash[1] } : null;
}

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

async function asarHeaderHash(asarPath) {
  const { readAsarHeader } = require('app-builder-lib/out/asar/asar');
  const { header } = await readAsarHeader(asarPath);
  return require('crypto').createHash('sha256').update(header).digest('hex');
}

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

function readWinIntegrity(exePath) {
  const resedit = require('resedit');
  const res = resedit.NtExecutableResource.from(resedit.NtExecutable.from(fs.readFileSync(exePath)));
  const e = res.entries.find((x) => x.type === 'INTEGRITY' && x.id === 'ELECTRONASAR');
  return e ? JSON.parse(Buffer.from(e.bin).toString('utf8')) : null;
}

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
