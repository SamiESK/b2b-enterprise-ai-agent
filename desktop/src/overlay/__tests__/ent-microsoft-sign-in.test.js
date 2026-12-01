import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// "Continue with Microsoft" in a company's app (ADR 0043, addendum
// 2026-11-08), the main process's side: the real lib/entMicrosoftSignIn.js
// with the server, the loopback and the browser stood in for, then the wiring
// in ipc/auth.js, the preload and the sign-in screen. What it must keep:
//   - only this app's loopback (no URL scheme to fall back on in a company's
//     app), only Microsoft's sign-in page opened;
//   - the answer taken by its own state, the session kept as the code's is;
//   - every way it ends is a sentence, the emailed code named where it helps;
//   - a second press gives the first one up; a sign-in nobody finishes ends.

const require_ = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const S = require_('../../../lib/entMicrosoftSignIn.js');
const MC = require_('../../../lib/microsoftConnect.js');
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

// The one address a company's IT registers on its own Microsoft app (ADR 0043 addendum 2026-11-08).
const LOOPBACK = 'http://localhost:43110/oauth-callback';
const PAGE = `https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?client_id=c&redirect_uri=${encodeURIComponent(LOOPBACK)}&state=${'a'.repeat(48)}`;

let calls, state, startAnswer, completeAnswer, loopbackUp;
function run(extra = {}) {
  const api = {
    enterpriseSignInMicrosoftStart: async (...a) => { calls.push(['start', ...a]); if (startAnswer instanceof Error) throw startAnswer; return startAnswer; },
    enterpriseSignInMicrosoftComplete: async (...a) => { calls.push(['complete', ...a]); if (completeAnswer instanceof Error) throw completeAnswer; return completeAnswer; },
  };
  return S.signInWithMicrosoft({
    api, companyId: 'co-1', email: 'jordan@modhs.org', state, redirectUri: LOOPBACK,
    startLoopback: async () => { calls.push(['loopback:start']); return loopbackUp ? {} : null; },
    closeLoopback: () => calls.push(['loopback:close']),
    openExternal: (u) => calls.push(['open', u]),
    persist: (r) => { calls.push(['persist', r.access_token, r.refresh_token]); return { email: r.user.email }; },
    ...extra,
  });
}
const refused = (status, body) => Object.assign(new Error(body.error), { statusCode: status, body });

beforeEach(() => {
  calls = []; state = {}; loopbackUp = true;
  startAnswer = { url: PAGE, state: 'a'.repeat(48) };
  completeAnswer = { access_token: 'AT', refresh_token: 'RT', user: { email: 'jordan@modhs.org', name: 'Jordan' }, role: 'admin', firstTime: false };
});

describe('the sign-in, start to session', () => {
  it('opens Microsoft’s page, takes the answer for its own state, keeps the session as the code’s is', async () => {
    const p = run();
    await flush();
    expect(calls).toEqual([['loopback:start'], ['start', 'co-1', LOOPBACK, 'jordan@modhs.org'], ['open', PAGE]]);
    expect(state._pendingEntSignIn.state).toBe('a'.repeat(48));
    await state._pendingEntSignIn.finish({ code: 'the-code' });
    expect(await p).toEqual({ success: true, user: { email: 'jordan@modhs.org' }, role: 'admin', firstTime: false });
    expect(calls.slice(3)).toEqual([['complete', 'co-1', 'a'.repeat(48), 'the-code'], ['persist', 'AT', 'RT']]);
    expect(state._pendingEntSignIn).toBe(null);
  });

  it('Microsoft’s refusal is a sentence that names the way in that always works', async () => {
    const p = run();
    await flush();
    await state._pendingEntSignIn.finish({ error: 'access_denied', errorDesc: 'AADSTS65004: User declined to consent to access the app.\r\nTrace ID: 1' });
    const r = await p;
    expect(r.success).toBe(false);
    expect(r.error).toBe('The Microsoft sign-in wasn’t finished. If Microsoft said it needs approval, your IT needs to grant the app’s permissions for everyone in Microsoft Entra (the app → API permissions → Grant admin consent); sign in with the emailed code.');
    expect(calls.some((c) => c[0] === 'complete' || c[0] === 'persist')).toBe(false);
  });

  it('the server’s refusal is its own sentence (an address not invited)', async () => {
    completeAnswer = refused(403, { error: 'mallory@x.io isn’t invited. Use the email your invitation went to, or ask your admin to invite mallory@x.io.', code: 'not_invited' });
    const p = run();
    await flush();
    await state._pendingEntSignIn.finish({ code: 'c' });
    expect(await p).toEqual({ success: false, error: 'mallory@x.io isn’t invited. Use the email your invitation went to, or ask your admin to invite mallory@x.io.', code: 'not_invited' });
    expect(calls.some((c) => c[0] === 'persist')).toBe(false);
  });

  it('a session without both tokens is not kept', async () => {
    completeAnswer = { access_token: 'AT' };
    const p = run();
    await flush();
    await state._pendingEntSignIn.finish({ code: 'c' });
    expect((await p).success).toBe(false);
    expect(calls.some((c) => c[0] === 'persist')).toBe(false);
  });
});

describe('what it never does', () => {
  it('no loopback, no sign-in: a company’s app has no URL scheme to fall back on', async () => {
    loopbackUp = false;
    expect(await run()).toEqual({ success: false, error: S.PORT_TAKEN });
    expect(calls).toEqual([['loopback:start']]);
  });

  it('opens nothing but Microsoft’s sign-in page, whatever the server names', async () => {
    for (const url of [PAGE.replace('login.microsoftonline.com', 'login.evil.example'), PAGE.replace('https:', 'http:'), PAGE.replace('/oauth2/v2.0/authorize', '/v2.0/adminconsent'), 'file:///etc/passwd', undefined]) {
      calls = []; state = {};
      startAnswer = { url, state: 'a'.repeat(48) };
      expect(await run()).toEqual({ success: false, error: 'Couldn’t open Microsoft’s sign-in. Try again.' });
      expect(calls.filter((c) => c[0] === 'open')).toEqual([]);
      expect(calls[calls.length - 1]).toEqual(['loopback:close']);
    }
  });

  it('a start the server refused says why and frees the port', async () => {
    startAnswer = refused(503, { error: 'Signing in with Microsoft isn’t available yet. Use the emailed code.', code: 'microsoft_not_configured' });
    expect(await run()).toEqual({ success: false, error: 'Signing in with Microsoft isn’t available yet. Use the emailed code.', code: 'microsoft_not_configured' });
    expect(calls[calls.length - 1]).toEqual(['loopback:close']);
  });

  it('a second press gives the first up; a sign-in nobody finishes ends and frees the port', async () => {
    vi.useFakeTimers();
    try {
      const first = run();
      await vi.advanceTimersByTimeAsync(0);
      const second = run();
      expect(await first).toEqual({ success: false, cancelled: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(state._pendingEntSignIn).toBeTruthy();
      await vi.advanceTimersByTimeAsync(S.TIMEOUT_MS + 10);
      expect(await second).toEqual({ success: false, error: 'The Microsoft sign-in timed out. Try again.' });
      expect(state._pendingEntSignIn).toBe(null);
      expect(calls[calls.length - 1]).toEqual(['loopback:close']);
    } finally { vi.useRealTimers(); }
  });

  it('the words: what the organization’s IT does, a personal or another organization’s account, sign-in rules; never a trace id', () => {
    const w = MC.signInErrorWords;
    expect(w('invalid_client', 'AADSTS65001: The user or administrator has not consented')).toBe('Signing in with Microsoft isn’t ready yet: your IT needs to grant the app’s permissions for everyone in Microsoft Entra (the app → API permissions → Grant admin consent). Until then, sign in with the emailed code.');
    expect(w('invalid_request', 'AADSTS50011: redirect')).toBe('Signing in with Microsoft isn’t ready yet: your IT needs to add http://localhost:43110/oauth-callback as a Web redirect URI on the app in Microsoft Entra. Until then, sign in with the emailed code.');
    expect(w('invalid_request', 'AADSTS50020: User account from identity provider live.com does not exist')).toBe('Sign in with your work account. A personal Microsoft account, or one from another organization, can’t sign in here.');
    expect(w('interaction_required', 'AADSTS53003: blocked\r\nTrace ID: x')).toMatch(/sign-in rules blocked this/);
    expect(w('server_error', 'AADSTS70011: bad scope\r\nTrace ID: x')).toBe('Microsoft refused the sign-in (AADSTS70011). Try again, or sign in with the emailed code.');
    for (const s of [w('x', 'plain\r\nTrace ID: 1'), w('', '')]) expect(s).not.toMatch(/Trace ID|QuickMind/);
    expect(MC.isSignInUrl(PAGE)).toBe(true);
    expect(MC.isSignInUrl(PAGE.replace('/oauth2/v2.0/authorize', '/oauth2/v2.0/token'))).toBe(false);
  });
});

describe('the wiring', () => {
  const AUTH = read('ipc/auth.js');

  it('the loopback hands the sign-in its answer before anything else waiting there, and its page says signed in', () => {
    const cb = AUTH.slice(AUTH.indexOf('async function handleIntegrationCallback(url)'));
    const ent = cb.indexOf('if (pendingEnt && oauthState && oauthState === pendingEnt.state) {');
    expect(ent).toBeGreaterThan(0);
    expect(ent).toBeLessThan(cb.indexOf('const pending = state._pendingIntegration;'));
    expect(cb.slice(ent, ent + 200)).toContain('pendingEnt.finish({ code, error, errorDesc });');
    const loop = AUTH.slice(AUTH.indexOf('function _startLoopback()'), AUTH.indexOf('function buildSocialAuthUrl'));
    const leg = loop.slice(loop.indexOf("u.pathname === '/oauth-callback'"), loop.indexOf("u.pathname === '/signed-in'"));
    expect(leg.indexOf("const entSignIn = !!(state._pendingEntSignIn && u.searchParams.get('state') === state._pendingEntSignIn.state);"))
      .toBeLessThan(leg.indexOf('handleIntegrationCallback('));
    expect(leg).toContain("if (entSignIn) { _redirectToLanding(res, 'signed-in'); return; }");
    expect(loop).toContain('? (company ? signedInHtml(company) : SUCCESS_HTML)');
    const page = AUTH.slice(AUTH.indexOf('function signedInHtml(appName)'), AUTH.indexOf('function _closeLoopback()'));
    expect(page).not.toMatch(/QuickMind/);
    expect(page).toContain('${n}');
  });

  it('the handlers: a company’s app only, the loopback’s own address, the session kept as the code keeps it', () => {
    const h = AUTH.slice(AUTH.indexOf('ipcMain.handle("auth:ent-microsoft"'), AUTH.indexOf('ipcMain.handle("auth:mfa-pending"'));
    expect(h).toContain('if (!b.enterprise || !b.companyId) return { success: false');
    expect(h).toContain('redirectUri: `http://localhost:${LOOPBACK_PORT}/oauth-callback`,');
    expect(h).toContain('_persistSession({ access_token: r.access_token, refresh_token: r.refresh_token }, (r.user && r.user.email) || "", true);');
    expect(h).toContain('store.set("companyRole", r.role === "admin" ? "admin" : "member");');
    const o = AUTH.slice(AUTH.indexOf('ipcMain.handle("auth:ent-options"'), AUTH.indexOf('ipcMain.handle("auth:ent-microsoft"'));
    expect(o).toContain('return { microsoft: !!(r && r.microsoftSignIn === true) };');
    expect(read('preload.js')).toContain('entSignInMicrosoft: (email) => ipcRenderer.invoke("auth:ent-microsoft", { email }),');
    expect(read('preload.js')).toContain('entSignInOptions:   () => ipcRenderer.invoke("auth:ent-options"),');
  });

  it('the screen offers it only when the server says so, under the code, and never names QuickMind', () => {
    const ob = read('onboarding.js');
    const scr = ob.slice(ob.indexOf('function EntEmail()'), ob.indexOf('function EntCode()'));
    expect(scr).toContain("if (on) msSlot.replaceChildren(orDivider(), microsoftButton(() => emailI.value.trim().slice(0, LIMITS.email), err));");
    expect(scr.indexOf('    btn,\n    msSlot,')).toBeGreaterThan(0);
    expect(scr).not.toMatch(/QuickMind/);
  });
});
