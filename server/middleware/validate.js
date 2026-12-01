'use strict';

/**
 * validate.js — Shared input validation helpers.
 *
 * Reusable guards for string length, array size, numeric bounds, email format,
 * and ID format. Each returns a sanitised value or throws a 400-friendly error.
 */

class ValidationError extends Error {
  constructor(msg) { super(msg); this.status = 400; }
}

/** Ensure value is a string within length bounds. Returns trimmed string. */
function str(val, name, { min = 0, max = 10000 } = {}) {
  if (typeof val !== 'string') throw new ValidationError(`${name} must be a string`);
  const v = val.trim();
  if (v.length < min) throw new ValidationError(`${name} must be at least ${min} characters`);
  if (v.length > max) throw new ValidationError(`${name} exceeds maximum length of ${max}`);
  return v;
}

/** Ensure value is a string, but allow null/undefined (returns null). */
function optStr(val, name, { max = 10000 } = {}) {
  if (val === null || val === undefined || val === '') return null;
  return str(val, name, { min: 0, max });
}

/** Ensure value is an integer within bounds. */
function int(val, name, { min = 0, max = 100000 } = {}) {
  const n = parseInt(val, 10);
  if (isNaN(n)) throw new ValidationError(`${name} must be a number`);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

/** Ensure value is an array within size bounds. */
function arr(val, name, { max = 200 } = {}) {
  if (!Array.isArray(val)) throw new ValidationError(`${name} must be an array`);
  if (val.length > max) throw new ValidationError(`${name} exceeds maximum of ${max} items`);
  return val;
}

/** Ensure value is a plain object (not array, not null). */
function obj(val, name, { maxKeys = 100 } = {}) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) throw new ValidationError(`${name} must be an object`);
  if (Object.keys(val).length > maxKeys) throw new ValidationError(`${name} has too many keys`);
  return val;
}

/** Validate email format (RFC 5322 simplified) and length. */
function email(val, name = 'email') {
  const v = str(val, name, { min: 3, max: 254 });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new ValidationError(`${name} is not a valid email address`);
  return v.toLowerCase();
}

/** Validate an ID param (alphanumeric, hyphens, underscores, max 128 chars). */
function id(val, name = 'id') {
  const v = str(val, name, { min: 1, max: 128 });
  if (!/^[a-zA-Z0-9_\-:.]+$/.test(v)) throw new ValidationError(`${name} contains invalid characters`);
  return v;
}

/** Express error handler for ValidationError */
function validationErrorHandler(err, _req, res, next) {
  if (err instanceof ValidationError) {
    return res.status(400).json({ error: err.message });
  }
  next(err);
}

module.exports = { ValidationError, str, optStr, int, arr, obj, email, id, validationErrorHandler };
