'use strict';


function errorText(err) {
  if (err == null) return 'unknown error';
  if (typeof err === 'string') return err || 'unknown error';
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length) {
    return [...new Set(err.errors.map(errorText))].join('; ');
  }
  return err.code || err.name || 'unknown error';
}

const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET']);

function isUnreachable(err) {
  if (!err || typeof err !== 'object') return false;
  if (UNREACHABLE_CODES.has(err.code)) return true;
  if (Array.isArray(err.errors) && err.errors.some(isUnreachable)) return true;
  return /timeout exceeded when trying to connect|Connection terminated/i.test(err.message || '');
}

module.exports = { errorText, isUnreachable };
