'use strict';

/**
 * Errors, said in words. Node's own connection errors can arrive with no
 * message at all: a refused connection to a name with two addresses
 * (localhost is ::1 and 127.0.0.1) is an AggregateError whose message is ''
 * and whose reasons sit in .errors. Logged as `${err.message}`, that read
 * "Scheduled task tick failed: " with nothing after it, every minute.
 */

/** Its message, or what lies under it when it has none. Pure. */
function errorText(err) {
  if (err == null) return 'unknown error';
  if (typeof err === 'string') return err || 'unknown error';
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length) {
    return [...new Set(err.errors.map(errorText))].join('; ');
  }
  return err.code || err.name || 'unknown error';
}

// A connection that never got made: no database there, a laptop that slept,
// no network. Not a bug in the code that asked.
const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET']);

/** Whether the error is the other end not being reachable. Pure. */
function isUnreachable(err) {
  if (!err || typeof err !== 'object') return false;
  if (UNREACHABLE_CODES.has(err.code)) return true;
  if (Array.isArray(err.errors) && err.errors.some(isUnreachable)) return true;
  return /timeout exceeded when trying to connect|Connection terminated/i.test(err.message || '');
}

module.exports = { errorText, isUnreachable };
