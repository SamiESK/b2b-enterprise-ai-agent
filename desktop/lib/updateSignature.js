'use strict';


const path = require('path');
const cp = require('child_process');

const TIME_LIMIT_MS = 3 * 60 * 1000;
const LIBRARY_LIMIT_S = 20;

function _library() {
  return require(path.join(path.dirname(require.resolve('electron-updater')), 'windowsExecutableCodeSignatureVerifier.js'));
}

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

function lengthen(updater, opts = {}) {
  if (!updater || !('verifyUpdateCodeSignature' in updater)) return false;
  updater.verifyUpdateCodeSignature = check({ logger: () => updater.logger, ...opts });
  return true;
}

module.exports = { lengthen, check, TIME_LIMIT_MS };
