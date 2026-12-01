'use strict';

/**
 * updateSignature.js — the Windows update's signature check, with time to
 * finish.
 *
 * Before a downloaded update is kept, electron-updater asks PowerShell for the
 * installer's Authenticode signature (Get-AuthenticodeSignature) and gives the
 * answer 20 seconds, a number written into its code
 * (windowsExecutableCodeSignatureVerifier.js), not an option. The check reads
 * the whole installer (~375 MB) and Defender scans it as it opens. On a MODHS
 * tester's PC (2026-11-06) it took 22.2 and 21.8 s, so a validly signed 1.0.14
 * was thrown away as a failed download, twice, each time after downloading it
 * all again. Earlier updates there took 13 to 19 s; by hand, 27 to 38 s.
 *
 * NsisUpdater takes a check of the app's own (verifyUpdateCodeSignature). This
 * one is the LIBRARY'S check, called as it is, with its PowerShell call given
 * TIME_LIMIT_MS instead of 20 s, and no console window (windowsHide). Its
 * command, its parsing and its verdicts are untouched: a valid signature by one
 * of win.publisherName is null (keep it), any other signature a refusal (a
 * string), a check that fails or runs out of time a rejection (the download is
 * not installed). update-signature.test.js holds the verdicts equal to the
 * library's on the real node_modules file.
 *
 * How: the library calls child_process.execFile from inside its Promise's
 * executor, so before verifySignature() returns. execFile is swapped for that
 * one synchronous call, for a wrapper that lengthens only a call running
 * Get-AuthenticodeSignature, and put back before anything else can run. If a
 * later electron-updater calls it some other way, the check keeps the 20 s and
 * the log says so.
 */

const path = require('path');
const cp = require('child_process');

const TIME_LIMIT_MS = 3 * 60 * 1000;
const LIBRARY_LIMIT_S = 20;

// The library's verifier, from its own file: electron-updater has no exports
// map, and its main module does not export it.
function _library() {
  return require(path.join(path.dirname(require.resolve('electron-updater')), 'windowsExecutableCodeSignatureVerifier.js'));
}

/**
 * The check for NsisUpdater.verifyUpdateCodeSignature:
 * (publisherNames, file) => Promise<null | string>.
 * @param {{ timeLimitMs?: number, logger?: () => object }} opts
 *   logger  the updater's logger, read at each check (console by default)
 */
function check({ timeLimitMs = TIME_LIMIT_MS, logger = () => console } = {}) {
  const limitS = Math.round(timeLimitMs / 1000);
  return async function verifyUpdateSignature(publisherNames, file) {
    const log = logger() || console;
    const info = (m) => (typeof log.info === 'function' ? log.info(m) : console.log(m));
    const { verifySignature } = _library();
    const execFile = cp.execFile;
    let lengthened = false;
    cp.execFile = function lengthenSignatureCheck(command, args, options, callback) {
      if (!lengthened && Array.isArray(args) && args.some((a) => /Get-AuthenticodeSignature/.test(String(a)))
        && options && typeof options === 'object' && !Array.isArray(options)) {
        lengthened = true;
        options = { ...options, timeout: Math.max(Number(options.timeout) || 0, timeLimitMs), windowsHide: true };
      }
      return execFile.call(this, command, args, options, callback);
    };
    const started = Date.now();
    let pending;
    try {
      pending = verifySignature(publisherNames, file, log);
    } finally {
      cp.execFile = execFile;
    }
    if (!lengthened) log.warn(`[updater] the signature check runs with electron-updater's own ${LIBRARY_LIMIT_S} s limit: it no longer calls execFile as lib/updateSignature.js expects`);
    const took = () => ((Date.now() - started) / 1000).toFixed(1);
    try {
      const verdict = await pending;
      info(`[updater] signature check took ${took()} s (limit ${lengthened ? limitS : LIBRARY_LIMIT_S} s): ${verdict == null ? 'signed by the publisher' : 'refused'}`);
      return verdict;
    } catch (e) {
      log.warn(`[updater] signature check failed after ${took()} s (limit ${lengthened ? limitS : LIBRARY_LIMIT_S} s): ${(e && e.message) || e}`);
      throw e;
    }
  };
}

/**
 * Give the Windows updater (NsisUpdater) this check. Any other updater (a Mac,
 * Linux) has no such check and is left as it is.
 * @returns {boolean} whether it was given
 */
function lengthen(updater, opts = {}) {
  if (!updater || !('verifyUpdateCodeSignature' in updater)) return false;
  updater.verifyUpdateCodeSignature = check({ logger: () => updater.logger, ...opts });
  return true;
}

module.exports = { lengthen, check, TIME_LIMIT_MS };
