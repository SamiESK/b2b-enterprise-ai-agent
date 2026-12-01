import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as mfa from '../mfa.js';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

/**
 * Two-step verification (ADR 0010). GoTrue does the TOTP; these pin the parts
 * that are ours: the gate that refuses a session which skipped the second
 * step, the recovery codes, and the wiring that turns the feature on.
 */

const jwt = (payload) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;

describe('reading the session level', () => {
  it('aal2 only when the token says aal2', () => {
    expect(mfa.sessionAal(jwt({ aal: 'aal2' }))).toBe('aal2');
    expect(mfa.sessionAal(jwt({ aal: 'aal1' }))).toBe('aal1');
    expect(mfa.sessionAal(jwt({}))).toBe('aal1');
  });

  it('an unreadable token is aal1, never more — the gate fails closed', () => {
    expect(mfa.sessionAal('garbage')).toBe('aal1');
    expect(mfa.sessionAal('')).toBe('aal1');
    expect(mfa.sessionAal(null)).toBe('aal1');
    expect(mfa.sessionAal('a.!!!.c')).toBe('aal1');
  });
});

describe('the gate', () => {
  it('only a VERIFIED factor counts as enrolled', () => {
    expect(mfa.hasVerifiedFactor({ factors: [{ status: 'verified' }] })).toBe(true);
    expect(mfa.hasVerifiedFactor({ factors: [{ status: 'unverified' }] })).toBe(false);
    expect(mfa.hasVerifiedFactor({ factors: [] })).toBe(false);
    expect(mfa.hasVerifiedFactor({})).toBe(false);
    expect(mfa.hasVerifiedFactor(null)).toBe(false);
  });

  it('refuses enrolled + aal1; allows everything else', () => {
    expect(mfa.mfaRequired({ aal: 'aal1', enrolled: true })).toBe(true);
    expect(mfa.mfaRequired({ aal: 'aal2', enrolled: true })).toBe(false);
    expect(mfa.mfaRequired({ aal: 'aal1', enrolled: false })).toBe(false);
    expect(mfa.mfaRequired({ aal: undefined, enrolled: true })).toBe(true);
  });
});

describe('recovery codes', () => {
  it('eight distinct codes, xxxx-xxxx, from an alphabet with no look-alikes', () => {
    const codes = mfa.generateRecoveryCodes();
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    for (const c of codes) {
      expect(c).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}$/);
      expect(c).not.toMatch(/[01iol]/);
    }
  });

  it('normalises what a person types — case, spaces, the dash', () => {
    expect(mfa.normalizeRecoveryCode(' ABCD-EFGH ')).toBe('abcdefgh');
    expect(mfa.normalizeRecoveryCode('abcd efgh')).toBe('abcdefgh');
    expect(mfa.normalizeRecoveryCode('abcdefgh')).toBe('abcdefgh');
    expect(mfa.normalizeRecoveryCode('abc')).toBe('');
    expect(mfa.normalizeRecoveryCode('')).toBe('');
    expect(mfa.normalizeRecoveryCode(null)).toBe('');
  });

  it('hashes the normalised form, so the typed variants match the stored one', () => {
    const h = mfa.hashRecoveryCode('abcd-efgh');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(mfa.hashRecoveryCode(' ABCD EFGH ')).toBe(h);
    expect(mfa.hashRecoveryCode('abcd-efgi')).not.toBe(h);
    expect(mfa.hashRecoveryCode('nope')).toBeNull();
  });
});

describe('wiring', () => {
  it('authenticate applies the gate on both the cached and the fresh path, and carries the verdict', () => {
    const src = read('server/middleware/authenticate.js');
    expect(src).toContain("require('../mfa')");
    expect(src).toMatch(/mfa:\s*\{ aal: sessionAal\(token\), enrolled: hasVerifiedFactor\(user\) \}/);
    expect(src).toMatch(/code: 'mfa_required'/);
    // Cached path: gate BEFORE next(); a pre-mfa cache entry is re-verified, not trusted.
    const cached = src.slice(src.indexOf('const cachedUser = await cacheGet'), src.indexOf('Known-bad token'));
    expect(cached).toMatch(/if \(cachedUser\.mfa\) \{[\s\S]*_mfaGate\(req, res, cachedUser\)[\s\S]*return next\(\);/);
    // Fresh path: cache the verdict, THEN gate.
    const fresh = src.slice(src.indexOf('const verdict = {'), src.indexOf('Set Sentry user context'));
    expect(fresh.indexOf('cacheSet(tokenHash, verdict)')).toBeLessThan(fresh.indexOf('_mfaGate(req, res, verdict)'));
    expect(src).toMatch(/authenticate\.allowAal1 = function/);
    expect(src).toMatch(/authenticate\.invalidateToken = async function/);
  });

  it('only the mfa router lifts the aal1 gate', () => {
    const routes = read('server/routes/mfa.js');
    expect(routes).toContain('router.use(authenticate.allowAal1, authenticate);');
    // Minting codes is the one route here that must itself demand aal2.
    expect(routes).toMatch(/recovery-codes'[\s\S]*?aal !== 'aal2'\) return res\.status\(403\)/);
    // Recovery fails closed on a limiter error and on a missing service key.
    expect(routes).toMatch(/catch \{ limit = \{ ok: false \}; \}/);
    expect(routes).toMatch(/if \(!svcKey \|\| !base\) \{[\s\S]*?status\(503\)/);
    // No other router opts out.
    const others = ['authRoutes', 'conversations', 'settings', 'ai', 'tickets', 'memory', 'snippets', 'dictionary', 'notes', 'quickdot', 'integrations', 'meetings', 'reminders', 'deepgram', 'admin', 'subscription', 'billing', 'dailyBrief'];
    for (const r of others) expect(read(`server/routes/${r}.js`), r).not.toContain('allowAal1');
  });

  it('the lost-everything exit is a human with one admin call, and the code screen says so', () => {
    const admin = read('server/routes/admin.js');
    const fn = admin.slice(admin.indexOf("router.post('/user/mfa-reset'"), admin.indexOf("router.post('/user/reset-usage'"));
    // Behind the same shared-token guard as every admin route (router.use above it).
    expect(admin.indexOf("router.use((req, res, next) => {")).toBeLessThan(admin.indexOf("router.post('/user/mfa-reset'"));
    expect(fn).toMatch(/SELECT id, email, supabase_id FROM users WHERE LOWER\(email\) = LOWER\(\$1\)/);
    expect(fn).toMatch(/\/auth\/v1\/admin\/users\/\$\{encodeURIComponent\(user\.supabase_id\)\}\/factors\/\$\{encodeURIComponent\(f\.id\)\}`, \{ method: 'DELETE'/);
    expect(fn).toMatch(/DELETE FROM mfa_recovery_codes WHERE user_id = \$1/);
    expect(fn).toMatch(/logger\.warn\('admin', `MFA RESET by support:/);
    expect(fn).toMatch(/status\(503\)/); // no service key → refused, never "ok"
    // The address the screens print, and the runbook the endpoint points at.
    expect(read('desktop/onboarding.js')).toContain("const SUPPORT_EMAIL = 'support@tryquickmind.com';");
    expect(read('docs/runbooks/mfa-reset.md')).toMatch(/\/api\/admin\/user\/mfa-reset/);
  });

  it('is mounted, migrated, and switched on in GoTrue', () => {
    expect(read('server/index.js')).toMatch(/app\.use\('\/api\/mfa',\s+apiLimiter,\s+mfaRouter\)/);
    expect(read('server/migrations.js')).toMatch(/CREATE TABLE IF NOT EXISTS mfa_recovery_codes/);
    const compose = readFileSync(path.join(ROOT, 'infra', 'host', 'stack', 'compose.yaml'), 'utf8');
    for (const k of ['GOTRUE_MFA_ENABLED', 'GOTRUE_MFA_TOTP_ENROLL_ENABLED', 'GOTRUE_MFA_TOTP_VERIFY_ENABLED']) {
      expect(compose).toMatch(new RegExp(`${k}:\\s*"true"`));
    }
  });
});
