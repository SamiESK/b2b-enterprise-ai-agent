import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire as __cr } from 'module';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

const read = (p) => readFileSync(resolve(__dirname, '../../..', p), 'utf8');
const OB = read('onboarding.js');

describe('onboarding: About you', () => {
  it('sits between the account and the permissions in the sign-up flow', () => {
    expect(OB).toMatch(/const ABOUT_STEPS = \['about-role', 'about-uses', 'about-heard'\];/);
    expect(OB).toMatch(/\['signup', 'code', \.\.\.ABOUT_STEPS, \.\.\.SIGNUP_TOUR\]/);
    expect(OB).toMatch(/const SIGNUP_TOUR = \['permissions'/);
  });

  it('Google/Apple sign-up and a resumed tour start there too, unless already answered', () => {
    expect(OB).toMatch(/return !aboutDone && about\.choices \? ABOUT_STEPS\[0\] : 'permissions';/);
    expect(OB.match(/goToStep\(firstTourStep\(aboutDone\)\)/g)).toHaveLength(2);
  });

  it('every question can be skipped, and the answers are saved at the end', () => {
    for (const fn of ['AboutRole', 'AboutUses', 'AboutHeard']) {
      const body = OB.slice(OB.indexOf(`function ${fn}()`), OB.indexOf('\n}\n', OB.indexOf(`function ${fn}()`)));
      expect(body, fn).toMatch(/ghostLink\('Skip'/);
    }
    expect(OB).toMatch(/const finish = async \(\) => \{ if \(busy\) return; busy = true; await saveAbout\(\); next\(\); \};/);
    expect(OB).toMatch(/Promise\.race\(\[send, new Promise\(r => setTimeout\(r, 1500\)\)\]\)/);
  });

  it('has no Back on the first question: the account behind it already exists', () => {
    expect(OB).toMatch(/const hideBack = step\(\) === 'about-role' \|\|/);
    expect(OB).toMatch(/if \(index > 0 && !hideBack\)/);
  });

  it('draws the choices from the server module, over IPC', () => {
    expect(read('preload.js')).toMatch(/getAboutChoices: \(\) => ipcRenderer\.invoke\("onboarding:about-choices"\)/);
    expect(read('preload.js')).toMatch(/saveAboutYou: \(answers\) => ipcRenderer\.invoke\("onboarding:save-about", answers\)/);
    const auth = read('ipc/auth.js');
    expect(auth).toMatch(/const _about = _serverRequire\('aboutYou'\);/);
    expect(auth).toMatch(/ipcMain\.handle\("onboarding:save-about"/);
    expect(auth).toMatch(/aboutDone: !!\(r && r\.aboutDone\)/);
  });

  it('the module ships in the packaged app', () => {
    expect(read('scripts/stage-server.js')).toMatch(/'aboutYou\.js'/);
    expect(ships('server/aboutYou.js')).toBe(true);
  });
});

describe('onboarding: an unfinished tour is always resumed', () => {
  it('the email code screen hands over to routeAfterAuth, like every other sign-in', () => {
    const code = OB.slice(OB.indexOf('function CodeVerify()'), OB.indexOf('function MfaVerify()'));
    expect(code).toMatch(/if \(r && r\.success\) \{ session\.user = r\.user \|\| null; await routeAfterAuth\(\); return; \}/);
    expect(code).not.toMatch(/session\.user = r\.user \|\| null; next\(\);/);
  });

  it('routeAfterAuth asks the server, which sets the marker for an account not yet onboarded', () => {
    const route = cutBetween(OB, 'async function routeAfterAuth()', 'const STEP_KEY =');
    expect(route).toMatch(/await API\.getOnboardingStatus\(\)/);
    const auth = read('ipc/auth.js');
    expect(auth).toMatch(/store\.set\("onboardingInProgress", !onboarded\);/);
  });

  it('offline is not "finished": a machine that never completed the tour keeps the marker', () => {
    const auth = read('ipc/auth.js');
    const status = auth.slice(auth.indexOf('ipcMain.handle("onboarding:get-status"'), auth.indexOf('ipcMain.handle("onboarding:about-choices"'));
    expect(status).toMatch(/if \(!onboarded\) store\.set\("onboardingInProgress", true\);/);
    expect(read('main.js')).toMatch(/if \(hasAuthUser && \(store\.get\("onboardingInProgress"\) \|\| store\.get\("permissionsStepPending"\)\)\)/);
  });
});
