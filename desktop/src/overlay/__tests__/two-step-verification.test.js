import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const ROOT = path.resolve(D, '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

/**
 * Two-step verification on the desktop (ADR 0010). The rule — an enrolled
 * account's aal1 session is not a sign-in — lives in server/mfa.js and is
 * tested there; these pin that every sign-in path on this surface runs
 * through it, that the parked session can only be completed by a code, and
 * that the Security row is a real feature rather than a button bound to
 * nothing (which it was).
 */

describe('every sign-in path runs through the gate before anything is persisted', () => {
  const src = read('desktop/ipc/auth.js');

  it('password and Google both finish via _completeSignIn', () => {
    expect(src).toMatch(/const tokens = await loginWithEmail\(email, password\);\s*return await _completeSignIn\(tokens, email, remember\);/);
    expect(src).toMatch(/state\._pkceResolve = async \(tokens\) => \{\s*try \{ resolve\(await _completeSignIn\(tokens, null, remember\)\); \}/);
    // Neither path persists on its own any more — the pasted blocks are gone.
    const login = src.slice(src.indexOf('ipcMain.handle("auth:login"'), src.indexOf('ipcMain.handle("auth:social"'));
    const social = src.slice(src.indexOf('ipcMain.handle("auth:social"'), src.indexOf('ipcMain.handle("complete-onboarding"'));
    expect(login).not.toMatch(/secureSet|store\.set\("authUser"/);
    expect(social).not.toMatch(/secureSet|store\.set\("authUser"/);
  });

  it('uses the SAME gate the API applies, and fails closed when the account cannot be read', () => {
    expect(src).toContain("const { sessionAal, hasVerifiedFactor, mfaRequired } = _serverRequire('mfa');");
    const fn = src.slice(src.indexOf('async function _completeSignIn'), src.indexOf('ipcMain.handle("auth:mfa-pending"'));
    expect(fn).toMatch(/catch \(e\) \{[\s\S]*throw new Error\(`Could not verify the account/);
    expect(fn).toMatch(/if \(mfaRequired\(\{ aal: sessionAal\(tokens\.access_token\), enrolled \}\)\) \{[\s\S]*_mfaPending = \{ tokens/);
    // Parked, not persisted: no store write before the return.
    const gate = fn.slice(fn.indexOf('if (mfaRequired'), fn.indexOf('return { success: false, mfaRequired: true'));
    expect(gate).not.toMatch(/secureSet|_persistSession/);
  });

  it('a code or a recovery code is the only way out of the parked state', () => {
    expect(src).toMatch(/ipcMain\.handle\("auth:mfa-verify"[\s\S]*challengeFactor\(p\.tokens\.access_token, p\.factorId\)[\s\S]*verifyFactor\([\s\S]*_mfaPending = null;\s*const u = _persistSession\(session, p\.email, p\.remember\)/);
    expect(src).toMatch(/ipcMain\.handle\("auth:mfa-recover"[\s\S]*await recoverMfa\(code\);\s*_mfaPending = null;\s*const u = _persistSession\(p\.tokens, p\.email, p\.remember\)/);
    // A failed recovery does not leave the parked token installed as the client's bearer.
    expect(src).toMatch(/await recoverMfa\(code\);[\s\S]*?catch \(e\) \{\s*setAuthToken\(null\);/);
  });

  it('an existing session that owes a second step is parked, at launch and mid-session', () => {
    expect(src).toMatch(/async function checkExistingSessionMfa\(\)[\s\S]*if \(!mfaRequired\(\{ aal: sessionAal\(access\), enrolled: hasVerifiedFactor\(user\) \}\)\) return false;/);
    expect(src).toContain('return { connectIntegrationAppBound, connectMcpServerAppBound, connectCompanyMcpAppBound, checkExistingSessionMfa };');
    expect(src).toMatch(/setOnMfaRequired\(\(\) => \{[\s\S]*checkExistingSessionMfa\(\)\.then/);
    const main = read('desktop/main.js');
    expect(main).toMatch(/else if \(hasAuthUser && await authApi\.checkExistingSessionMfa\(\)\) \{[\s\S]*?createOnboardingWindow\(store\);/);
    // …and that branch comes BEFORE the plain "existing user → overlay" one.
    expect(main.indexOf('await authApi.checkExistingSessionMfa()')).toBeLessThan(main.indexOf('if (!store.get("onboardingComplete")) store.set("onboardingComplete", true);'));
  });

  it('the API client does not try to refresh its way past mfa_required', () => {
    const api = read('server/apiClient.js');
    const branch = api.slice(api.indexOf("err.body.code === 'mfa_required'"), api.indexOf('if (err.statusCode === 401 && attempt === 0 && _refreshToken) {'));
    expect(branch.length).toBeGreaterThan(0);
    expect(branch).toMatch(/_onMfaRequired\(\)/);
    expect(branch).toMatch(/throw err;/);
    expect(branch).not.toMatch(/_doRefresh|refreshSession|_renewAfter401/);
  });
});

describe('the Security-row handlers use a CURRENT token', () => {
  // Field report: "Couldn't start two-step verification — token is expired",
  // an hour into every session. The handlers read the sign-in token from the
  // store, which nothing updated; apiClient had refreshed its own copy.
  const src = read('desktop/ipc/auth.js');
  const block = src.slice(src.indexOf('async function _freshAccessToken'), src.indexOf('ipcMain.handle("auth:mfa-regenerate-codes"'));

  it('asks apiClient for a token with a minute left, through the app\'s one renewal', () => {
    // apiClient's freshAccessToken renews through refreshSession, the renewal
    // every caller shares; main.js persists what it brings (all three keys).
    expect(block).toMatch(/return freshAccessToken\(60000\);/);
    expect(block).not.toMatch(/refreshAccessToken\(/);
    // Its own renewal is gone from the whole file — it was one of four.
    expect(src).not.toMatch(/refreshAccessToken\(/);
  });

  it('no handler reads the stored sign-in token directly any more', () => {
    const handlers = src.slice(src.indexOf('ipcMain.handle("auth:mfa-status"'), src.indexOf('ipcMain.handle("auth:login"'));
    expect(handlers).not.toMatch(/secureGet\(store, "authToken"\)/);
    expect(handlers.match(/await _freshAccessToken\(\)/g).length).toBeGreaterThanOrEqual(6);
  });

  it('a refresh carries the rotated refresh token all the way to the store', () => {
    expect(read('server/auth.js')).toMatch(/refresh_token: res\.data\.refresh_token \|\| null \}/);
    expect(read('server/routes/authRoutes.js')).toMatch(/\.\.\.\(refresh_token \? \{ refresh_token \} : \{\}\)/);
    const api = read('server/apiClient.js');
    expect(api).toMatch(/if \(data\.refresh_token\) setRefreshToken\(data\.refresh_token\);/);
    expect(api).toMatch(/_onTokenRefreshed\(access, data\.refresh_token \|\| null\)/);
    const main = read('desktop/main.js');
    expect(main).toMatch(/store\.set\("authToken", _enc\(newIdToken\)\);/);
    expect(main).toMatch(/if \(newRefreshToken\) store\.set\("authRefreshToken", _enc\(newRefreshToken\)\);/);
  });
});

describe('the second-step screen', () => {
  const ob = read('desktop/onboarding.js');

  it('exists, takes six digits, and offers the recovery path', () => {
    expect(ob).toContain("mfa: ['mfa', 'permissions'],");
    expect(ob).toContain("case 'mfa':         screen = MfaVerify(); break;");
    expect(ob).toContain('const TOTP_LEN = 6;');
    expect(ob).toMatch(/otpInput\(v => \{ code = v; sync\(\); \}, TOTP_LEN\)/);
    expect(ob).toMatch(/useRecovery \? await API\.authMfaRecover\(recI\.value\) : await API\.authMfaVerify\(code\)/);
  });

  it('password, Google and a parked session at boot all route to it', () => {
    expect(ob).toMatch(/if \(r && r\.mfaRequired\) \{ session\.email = r\.email \|\| email; switchMode\('mfa'\); return; \}/);
    expect(ob).toMatch(/if \(r && r\.mfaRequired\) \{ session\.email = r\.email \|\| session\.email; switchMode\('mfa'\); return; \}/);
    const boot = ob.slice(ob.indexOf('async function bootOnboarding'));
    expect(boot.indexOf('authMfaPending')).toBeLessThan(boot.indexOf('getAuthUser'));
  });

  it('is bridged in the preload', () => {
    const pre = read('desktop/preload.js');
    for (const k of ['authMfaPending', 'authMfaVerify', 'authMfaRecover', 'mfaStatus', 'mfaEnroll', 'mfaEnrollVerify', 'mfaEnrollCancel', 'mfaDisable', 'mfaRegenerateCodes']) {
      expect(pre, k).toMatch(new RegExp(`^\\s*${k}:`, 'm'));
    }
  });
});

describe('Profile → Security is a real feature now', () => {
  const profile = read('desktop/src/overlay/profile.js');
  const html = read('desktop/overlay.html');

  it('the button is bound, and enrolment ends with recovery codes shown once', () => {
    expect(profile).toMatch(/\$\('qmEnable2FA'\)\?\.addEventListener\('click', \(\) => \(_mfaEnabled \? disableMfa\(\) : enableMfa\(\)\)\)/);
    expect(profile).toMatch(/mfaEnrollVerify\(e\.factorId, v\)/);
    expect(profile).toMatch(/await showRecoveryCodes\(codes, \{ fresh: true \}\)/);
    // Cancelling drops the half-made factor.
    expect(profile).toMatch(/if \(!result\) \{ try \{ await window\.electronAPI\.mfaEnrollCancel\(e\.factorId\); \}/);
    // Turning off asks for a current code.
    expect(profile).toMatch(/mfaDisable\(v\)/);
    expect(profile).toContain('refreshMfaRow();');
  });

  it('the row has a live status line and a recovery-codes button, and no invented copy', () => {
    expect(html).toContain('id="qm2FASub"');
    expect(html).toContain('id="qm2FACodes" hidden');
    expect(html).toContain('id="qmEnable2FA"');
    expect(html).not.toContain('Last changed 3 months ago');
  });

  it('the QR is drawn from the otpauth URI; the auth server\'s picture is only a fallback', () => {
    // GoTrue's qr_code field has had three shapes across versions and the
    // first build guessed wrong — the dialog opened with no QR at all.
    expect(profile).toContain("import QRCode from 'qrcode';");
    const fn = profile.slice(profile.indexOf('async function enableMfa'), profile.indexOf('async function disableMfa'));
    expect(fn).toMatch(/qr\.innerHTML = await QRCode\.toString\(e\.uri, \{ type: 'svg'/);
    expect(fn).toMatch(/const at = raw\.indexOf\('<svg'\);\s*if \(at >= 0\) qr\.innerHTML = raw\.slice\(at\);/);
    expect(fn).toMatch(/else qr\.hidden = true;/);
    expect(readFileSync(path.join(ROOT, 'desktop', 'package.json'), 'utf8')).toMatch(/"qrcode":/);
  });

  it('the key sits in its own block — a label line, then the key with Copy', () => {
    const fn = profile.slice(profile.indexOf('async function enableMfa'), profile.indexOf('async function disableMfa'));
    expect(fn).toMatch(/keyLabel\.className = 'qm-2fa-key__label';/);
    expect(fn).toMatch(/keyRow\.append\(code, copy\);\s*key\.append\(keyLabel, keyRow\);/);
    expect(fn).not.toMatch(/secret\.append\(document\.createTextNode/);
    const css = readFileSync(path.join(ROOT, 'desktop', 'css', 'overlay', '14-profile.css'), 'utf8');
    expect(css).toMatch(/\.qm-2fa-key__row code \{[^}]*word-break: break-all/);
  });
});
