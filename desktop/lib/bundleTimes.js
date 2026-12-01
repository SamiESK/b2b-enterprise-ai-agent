'use strict';

/**
 * bundleTimes.js — one modification date for every file in the Mac app
 * (ADR 0042), so an update downloads only what changed.
 *
 * The Mac update is a zip, and a zip records each file's date beside the file.
 * The build writes a fresh copy of every file outside app.asar (the
 * dependencies, since ADR 0042) on each run, so every one of those dates
 * changed from build to build, and with them the bytes around every small
 * file: measured on 1.0.16 → 1.0.17, 7,805 entries of the zip had a different
 * date and one had different content, and the update downloaded 19 MB where
 * 6.7 MB had changed. With one date for all, a file that did not change is
 * the same bytes in both zips and is skipped.
 *
 * Two callers, one rule:
 *   · the build: the afterSign hook (scripts/notarize.js), after notarization
 *     has stapled the app and before electron-builder makes the zip and the
 *     dmg from it. A signature covers what files contain, not their dates, so
 *     this leaves the signature and the staple as they are.
 *   · the installed app (lib/updateSeed.js): a copy of itself gets the same
 *     date before it is zipped again into the updater's update.zip, which
 *     must be the published zip byte for byte. The copy is the one changed,
 *     never the installed app.
 * Windows needs neither: its update (the installer's 7z, built with -mtm=off)
 * stores no dates.
 *
 * Asynchronous, so the app's main thread never waits on ~8,000 files.
 */

const fs = require('fs');
const path = require('path');

const FIXED = new Date('2020-01-01T00:00:00Z');

/** Every file, folder and link under root (root too) gets `when`. Links are not followed. Resolves to how many. */
async function fixTimes(root, when = FIXED) {
  const visit = async (p) => {
    const st = await fs.promises.lstat(p);
    if (st.isSymbolicLink()) {
      try { await fs.promises.lutimes(p, when, when); } catch { /* a link's own date is not always settable */ }
      return 1;
    }
    let count = 1;
    if (st.isDirectory()) for (const name of await fs.promises.readdir(p)) count += await visit(path.join(p, name));
    await fs.promises.utimes(p, when, when);
    return count;
  };
  return visit(root);
}

module.exports = { fixTimes, FIXED };
