'use strict';

/**
 * otp.js — Custom 6-digit OTP via Resend.
 *
 * Codes are stored in-memory with a 10-minute expiry and max 5 verification attempts.
 */

const { Resend } = require('resend');
const { client: redis } = require('./redis');

// In-memory fallback: email → { code, expiresAt, attempts }
const _store = new Map();
const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
// Who signup codes come FROM — the API's one sender address, with the story
// of why it is not onboarding@resend.dev (mailer.js).
const { MAIL_FROM } = require('./mailer');

const CODE_TTL_S  = 10 * 60;
const MAX_ATTEMPTS = 5;

function _getResend() {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY is not set.');
  return new Resend(apiKey);
}

/** Generate and store a 6-digit OTP, then email it via Resend. */
async function sendOtp(email) {
  const code = String(Math.floor(100000 + Math.random() * 900000)); // "100000"–"999999"
  const key = email.toLowerCase();
  const data = { code, expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 };
  if (redis) {
    try { await redis.set(`otp:${key}`, JSON.stringify(data), 'EX', CODE_TTL_S); }
    catch { _store.set(key, data); }
  } else {
    _store.set(key, data);
  }

  const resend = _getResend();
  const { error } = await resend.emails.send({
    from: MAIL_FROM,
    to: email,
    subject: `${code} — Your QuickMind verification code`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto">
        <h2 style="margin-bottom:8px">Verify your email</h2>
        <p style="color:#6b7280;margin-top:0">Enter the code below in the QuickMind app to complete sign-up.</p>
        <div style="font-size:48px;font-weight:700;letter-spacing:12px;text-align:center;margin:32px 0">${code}</div>
        <p style="color:#9ca3af;font-size:12px">This code expires in 10 minutes. If you didn't request this, ignore this email.</p>
      </div>
    `,
  });

  if (error) throw new Error(error.message || 'Failed to send verification email.');
  return true;
}

/** Verify a code for the given email. Throws on failure. */
async function verifyOtpCode(email, code) {
  const key = email.toLowerCase();

  // Load entry from Redis or in-memory fallback
  let entry = null;
  let fromRedis = false;
  if (redis) {
    try {
      const raw = await redis.get(`otp:${key}`);
      if (raw) { entry = JSON.parse(raw); fromRedis = true; }
    } catch { /* fall through */ }
  }
  if (!entry) entry = _store.get(key);

  if (!entry) throw new Error('No verification code found. Please request a new one.');
  if (Date.now() > entry.expiresAt) {
    if (fromRedis) redis.del(`otp:${key}`).catch(() => {}); else _store.delete(key);
    throw new Error('Verification code has expired. Please request a new one.');
  }

  entry.attempts = (entry.attempts || 0) + 1;
  if (entry.attempts > MAX_ATTEMPTS) {
    if (fromRedis) redis.del(`otp:${key}`).catch(() => {}); else _store.delete(key);
    throw new Error('Too many failed attempts. Please request a new code.');
  }

  if (entry.code !== String(code).trim()) {
    // Persist updated attempt count
    if (fromRedis) {
      const ttl = Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000));
      redis.set(`otp:${key}`, JSON.stringify(entry), 'EX', ttl).catch(() => {});
    }
    throw new Error('Incorrect verification code.');
  }

  if (fromRedis) redis.del(`otp:${key}`).catch(() => {}); else _store.delete(key);
  return true;
}

module.exports = { sendOtp, verifyOtpCode };
