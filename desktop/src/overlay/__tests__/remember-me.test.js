/**
 * "REMEMBER ME" DID NOTHING. The box on the sign-in screen drew, toggled, and
 * was bound to `() => {}`: every session was kept on the computer whatever it
 * said. Ticked (still the default) keeps it; unticked, the session lasts until
 * QuickMind is quit. These pin the rule (lib/authRemember.js) and every place
 * that has to honour it.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const DESKTOP = resolve(__dirname, '../../..');
const read = (p) => readFileSync(resolve(DESKTOP, p), 'utf8');
const MOD = resolve(DESKTOP, 'lib/authRemember.js');

// A fresh copy each time: the module remembers its store and "forgotten".
const load = () => { delete require_.cache[MOD]; return require_(MOD); };

const fakeStore = (init = {}) => {
  const m = new Map(Object.entries(init));
  return {
    get: (k, d) => (m.has(k) ? m.get(k) : d),
    set: (k, v) => { m.set(k, v); },
    delete: (k) => { m.delete(k); },
    has: (k) => m.has(k),
  };
};
const SIGNED_IN = { authToken: 'a', authIdToken: 'a', authRefreshToken: 'r', authUser: { email: 'x@y.z' } };
const signedIn = (s) => ['authToken', 'authIdToken', 'authRefreshToken', 'authUser'].every((k) => s.has(k));
const signedOut = (s) => ['authToken', 'authIdToken', 'authRefreshToken', 'authUser'].every((k) => !s.has(k));

describe('the rule', () => {
  let R;
  beforeEach(() => { R = load(); });

  it('ticked (the default): quitting and launching keep the session', () => {
    const s = fakeStore(SIGNED_IN);
    R.setRemember(true, s);
    expect(R.onQuit(s)).toBe(false);
    expect(R.atLaunch(s)).toBe(false);
    expect(signedIn(s)).toBe(true);
    expect(s.has(R.KEY)).toBe(false);   // ticked leaves nothing behind
  });

  it('unticked: quitting forgets it, and a refresh landing after must not write it back', () => {
    const s = fakeStore(SIGNED_IN);
    R.setRemember(false, s);
    expect(R.sessionOnly(s)).toBe(true);
    expect(R.onQuit(s)).toBe(true);
    expect(signedOut(s)).toBe(true);
    expect(R.forgotten()).toBe(true);
    // Still marked: a token written after this is this run's, and goes too.
    expect(s.get(R.KEY)).toBe(false);
    s.set('authToken', 'late'); s.set('authUser', { email: 'x@y.z' });
    expect(R.atLaunch(s)).toBe(true);
    expect(signedOut(s)).toBe(true);
  });

  it('unticked, and the app crashed (no quit ran): the next launch forgets it', () => {
    const s = fakeStore(SIGNED_IN);
    R.setRemember(false, s);
    expect(R.atLaunch(s)).toBe(true);
    expect(signedOut(s)).toBe(true);
    expect(R.atLaunch(s)).toBe(false);   // nothing left the second time
    expect(R.forgotten()).toBe(false);   // this run starts signed out, free to sign in
  });

  it('a restart QuickMind makes itself keeps it, once', () => {
    const s = fakeStore(SIGNED_IN);
    R.setRemember(false, s);
    R.keepForRestart(s, 1000);
    expect(R.onQuit(s, 2000)).toBe(false);
    expect(R.atLaunch(s, 3000)).toBe(false);
    expect(signedIn(s)).toBe(true);
    expect(s.has(R.KEEP)).toBe(false);   // used up
    // …and quitting after that forgets it as usual.
    expect(R.onQuit(s, 4000)).toBe(true);
    expect(signedOut(s)).toBe(true);
  });

  it('a restart that never happened does not shelter a later quit', () => {
    const s = fakeStore(SIGNED_IN);
    R.setRemember(false, s);
    R.keepForRestart(s, 0);
    expect(R.onQuit(s, R.KEEP_MS + 1)).toBe(true);   // the window passed
    const t = fakeStore(SIGNED_IN);
    R.setRemember(false, t);
    R.keepForRestart(t, 0);
    R.cancelRestart(t);                              // the update declined to install
    expect(R.onQuit(t, 1)).toBe(true);
  });

  it('a kept session is never marked for a restart; signing out clears the choice', () => {
    const s = fakeStore(SIGNED_IN);
    R.keepForRestart(s);
    expect(s.has(R.KEEP)).toBe(false);
    R.setRemember(false, s);
    R.keepForRestart(s);
    R.clear(s);
    expect(s.has(R.KEY)).toBe(false);
    expect(s.has(R.KEEP)).toBe(false);
  });

  it('works on the store main.js hands it, for the restart paths that have none', () => {
    const s = fakeStore(SIGNED_IN);
    R.init(s);
    R.setRemember(false);
    R.keepForRestart(undefined, 10);
    expect(s.get(R.KEEP)).toBe(10 + R.KEEP_MS);
  });
});

describe('main honours it', () => {
  const main = read('main.js');
  it('hands over the store, checks at launch before anything reads the session, forgets on quit', () => {
    expect(main).toMatch(/const authRemember = require\('\.\/lib\/authRemember'\);\s*authRemember\.init\(store\);/);
    const atLaunch = main.indexOf('authRemember.atLaunch(store)');
    expect(atLaunch).toBeGreaterThan(main.indexOf('app.whenReady().then('));
    expect(atLaunch).toBeLessThan(main.indexOf('secureGetToken(store, "authIdToken")'));
    expect(atLaunch).toBeLessThan(main.indexOf('const hasAuthUser = !!store.get("authUser");'));
    // Never in a second instance: that exits before whenReady, and would
    // otherwise wipe the running app's session from under it.
    expect(main.indexOf('app.exit(0)')).toBeLessThan(atLaunch);
    const quit = main.slice(main.indexOf('app.on("will-quit"'), main.indexOf('app.on("will-quit"') + 600);
    expect(quit).toContain('authRemember.onQuit(store)');
    expect(main).toMatch(/setOnTokenRefreshed\(\(newIdToken, newRefreshToken\) => \{[\s\S]{0,200}if \(authRemember\.forgotten\(\)\) return;/);
  });

  it('every restart QuickMind makes itself keeps the session through it', () => {
    const relSrc = read('lib/relaunch.js');
    const rel = relSrc.slice(relSrc.indexOf('function relaunchApp() {'));
    expect(rel.indexOf("require('./authRemember').keepForRestart()")).toBeGreaterThan(-1);
    expect(rel.indexOf("require('./authRemember').keepForRestart()")).toBeLessThan(rel.indexOf('app.relaunch()'));
    const coach = read('lib/permissionCoach.js');
    const restart = coach.slice(coach.indexOf("ipcMain.on('perm-coach-restart'"), coach.indexOf('function _sendState'));
    expect(restart.indexOf("require('./authRemember').keepForRestart()")).toBeLessThan(restart.indexOf('app.relaunch();'));
    const upd = read('ipc/updater.js');
    const now = upd.slice(upd.indexOf('function _restartNow('), upd.indexOf('function _tryRestart('));
    expect(now.indexOf("require('../lib/authRemember').keepForRestart()")).toBeGreaterThan(-1);
    expect(now.indexOf("require('../lib/authRemember').keepForRestart()")).toBeLessThan(now.indexOf('autoUpdater.quitAndInstall(true, true)'));
    expect(now).toMatch(/did not quit for the update[\s\S]{0,200}require\('\.\.\/lib\/authRemember'\)\.cancelRestart\(\)/);
  });
});

describe('every sign-in records its choice', () => {
  const auth = read('ipc/auth.js');
  it('password, Google and Apple carry the box to the one gate', () => {
    expect(auth).toContain('ipcMain.handle("auth:login", async (_, { email, password, remember }) => {');
    expect(auth).toContain('ipcMain.handle("auth:social", async (_, provider, remember) => {');
    const gate = auth.slice(auth.indexOf('async function _completeSignIn('), auth.indexOf('ipcMain.handle("auth:mfa-pending"'));
    expect(gate).toContain('const keep = remember !== false;');
    expect(gate).toContain('_mfaPending = { tokens, email: email || user.email, factorId, challengeId: null, remember: keep };');
    expect(gate).toContain('const u = _persistSession(tokens, email || user.email, keep);');
  });

  it('a session saved again keeps its own choice; only a new sign-in sets one', () => {
    const persist = auth.slice(auth.indexOf('function _persistSession('), auth.indexOf('// ── Two-step verification (ADR 0010)'));
    expect(persist).toContain("if (typeof remember === 'boolean') authRemember.setRemember(remember, store);");
    // Turning two-step on re-saves the session without a choice.
    expect(auth).toContain('_persistSession(session, store.get("authUser")?.email);');
    // A new account, a confirmed code and a reset password are kept.
    for (const h of ['ipcMain.handle("auth:signup"', 'ipcMain.handle("auth:reset-password"', 'ipcMain.handle("auth:verify-otp"']) {
      const block = auth.slice(auth.indexOf(h), auth.indexOf('secureSet(store, "authToken"', auth.indexOf(h)));
      expect(block, h).toContain('authRemember.setRemember(true, store);');
    }
  });

  it('signing out clears it with the session', () => {
    const out = auth.slice(auth.indexOf('async function _teardownToOnboarding'), auth.indexOf('ipcMain.handle("auth:logout"'));
    expect(out).toMatch(/store\.delete\("authUser"\);\s*authRemember\.clear\(store\);/);
  });

  it('the screen sends it: the box starts ticked and is wired, for the password and the buttons', () => {
    const ob = read('onboarding.js');
    const signIn = ob.slice(ob.indexOf('function SignIn() {'), ob.indexOf('/* N-digit OTP'));
    expect(signIn).toContain('let remember = true;');
    expect(signIn).toContain('const r = await API.authLogin(email, password, remember);');
    expect(signIn).toContain('socialRow(() => remember),');
    expect(signIn).toContain("roundCheck(remember, (v) => { remember = v; }, 'Remember me')");
    expect(ob).not.toContain("roundCheck(false, () => {}, 'Remember me')");
    // Sign-up has no box, and a new account is kept.
    expect(ob).toContain('const r = await API.authSocial(provider, getRemember ? getRemember() : true);');
    const pre = read('preload.js');
    expect(pre).toContain('authLogin: (email, password, remember) => ipcRenderer.invoke("auth:login", { email, password, remember }),');
    expect(pre).toContain('authSocial: (provider, remember) => ipcRenderer.invoke("auth:social", provider, remember),');
  });
});
