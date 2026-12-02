#!/usr/bin/env node
'use strict';


const fs = require('fs');
const path = require('path');

const TAG = '[patch-electron-builder-keychain]';

const EDITS = [
  [
    'return await importCerts(keychainFile, certPaths, [cscKeyPassword, cscIKeyPassword].filter(it => it != null));',
    'return await importCerts(keychainFile, certPaths, [cscKeyPassword, cscIKeyPassword].filter(it => it != null), keychainPassword);',
  ],
  [
    'async function importCerts(keychainFile, paths, keyPasswords) {',
    'async function importCerts(keychainFile, paths, keyPasswords, keychainPassword) {',
  ],
  [
    '["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", password, keychainFile]',
    '["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", keychainPassword, keychainFile]',
  ],
];

const BROKEN = '"-k", password, keychainFile]';
const FIXED = '"-k", keychainPassword, keychainFile]';

function occurrences(text, needle) {
  let n = 0;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) n++;
  return n;
}

function patchMacCodeSign(source) {
  const text = String(source == null ? '' : source);
  const takesKeychainPassword = /function importCerts\([^)]*\bkeychainPassword\)/.test(text);
  if (text.includes(FIXED) && !text.includes(BROKEN) && takesKeychainPassword) {
    return { status: 'fixed', source: text };
  }
  if (!EDITS.every(([from]) => occurrences(text, from) === 1)) return { status: 'unknown', source: text };
  let out = text;
  for (const [from, to] of EDITS) out = out.replace(from, () => to);
  return { status: 'patched', source: out };
}

function installedFiles(desktopDir = path.join(__dirname, '..')) {
  const rel = path.join('app-builder-lib', 'out', 'codeSign', 'macCodeSign.js');
  return [
    path.join(desktopDir, 'node_modules', rel),
    path.join(desktopDir, 'node_modules', 'electron-builder', 'node_modules', rel),
  ].filter((f) => fs.existsSync(f));
}

function main(argv) {
  const at = argv.indexOf('--file');
  const files = at !== -1 ? [argv[at + 1]] : installedFiles();
  if (!files.length || !files.every((f) => f && fs.existsSync(f))) {
    console.log(`${TAG} electron-builder is not installed, skipping.`);
    return 0;
  }
  for (const file of files) {
    const { status, source } = patchMacCodeSign(fs.readFileSync(file, 'utf8'));
    if (status === 'patched') {
      fs.writeFileSync(file, source);
      console.log(`${TAG} applied: set-key-partition-list now gets the keychain's own password (macOS 26 signing) → ${file}`);
    } else if (status === 'fixed') {
      console.log(`${TAG} already fixed, leaving ${file} untouched`);
    } else {
      console.warn(`${TAG} WARNING: ${file} is not the electron-builder code this patch knows, so it was left as it is. `
        + 'A signed Mac build on macOS 26 may stop with "SecKeychainUnlock: The user name or passphrase you entered is not correct". '
        + 'See desktop/scripts/patch-electron-builder-keychain.js.');
    }
  }
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { patchMacCodeSign, installedFiles, main, EDITS };
