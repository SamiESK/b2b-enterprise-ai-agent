#!/usr/bin/env node
'use strict';

/**
 * patch-electron-builder-keychain.js — a signed Mac build works on macOS 26.
 * Runs at postinstall, after patch-electron-icon.js.
 *
 * electron-builder 24.13.3 (app-builder-lib/out/codeSign/macCodeSign.js)
 * creates a temporary keychain with a random password, imports the Developer
 * ID certificate into it, and then runs
 *
 *   security set-key-partition-list -S apple-tool:,apple: -s -k <password> <keychain>
 *
 * with the CERTIFICATE's password (CSC_KEY_PASSWORD) where the KEYCHAIN's own
 * password belongs. macOS 15 never checked that password on a keychain that is
 * already unlocked; macOS 26 does, so every signed build on a macos-26 runner
 * stops there with "SecKeychainUnlock: The user name or passphrase you entered
 * is not correct" (2026-11-05: the MODHS and GOFSCO Mac apps of company build
 * #11 and QuickMind's of Auto-update #1088, each on its own machine). The Mac
 * jobs start on macos-26 and only a re-run lands on macos-15, so every first
 * attempt failed, and when macos-15 has no machines nothing could sign at all.
 *
 * electron-builder fixed it upstream (app-builder-lib 26.18: importCerts takes
 * the keychain's password). This makes the same three-line change to the copy
 * we install. Electron-builder 24 → 26 is a bigger upgrade than this fix.
 *
 *   the shape it knows (24.13.3)   → patched
 *   already fixed (by this script, or by a newer electron-builder) → untouched
 *   anything else                  → untouched, with a warning; and
 *     electron-builder-keychain.test.js fails, so an upgrade cannot drop the
 *     fix without anyone noticing.
 *
 *   node scripts/patch-electron-builder-keychain.js [--file <macCodeSign.js>]
 */

const fs = require('fs');
const path = require('path');

const TAG = '[patch-electron-builder-keychain]';

// [what 24.13.3 says, what it says after the fix]: upstream's change, in its
// own words, each found exactly once.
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

/**
 * The fix applied to macCodeSign.js's source. Pure.
 * @returns {{ status: 'patched' | 'fixed' | 'unknown', source: string }}
 */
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

/** Every installed copy of the file electron-builder signs with. */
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
