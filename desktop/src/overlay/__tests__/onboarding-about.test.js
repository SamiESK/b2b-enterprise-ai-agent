/**
 * Onboarding: About you, three optional questions after the account exists
 * and before the permission requests (server/aboutYou.js holds the choices).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire as __cr } from 'module';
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
    // routeAfterAuth and the boot resume both go through it
    expect(OB.match(/goToStep\(firstTourStep\(aboutDone\)\)/g)).toHaveLength(2);
  });

  it('every question can be skipped, and the answers are saved at the end', () => {
    for (const fn of ['AboutRole', 'AboutUses', 'AboutHeard']) {
      const body = OB.slice(OB.indexOf(`function ${fn}()`), OB.indexOf('\n}\n', OB.indexOf(`function ${fn}()`)));
      expect(body, fn).toMatch(/ghostLink\('Skip'/);
    }
    expect(OB).toMatch(/const finish = async \(\) => \{ if \(busy\) return; busy = true; await saveAbout\(\); next\(\); \};/);
    // a slow network cannot hold the tour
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
  // Email sign-ups stepped from the code screen straight into the tour without
  // asking the server where the account stood, and that ask is what leaves the
  // "tour not finished" marker. One who quit mid-tour relaunched into the app,
  // was never marked onboarded, and used QuickMind without ever finishing.
  it('the email code screen hands over to routeAfterAuth, like every other sign-in', () => {
    const code = OB.slice(OB.indexOf('function CodeVerify()'), OB.indexOf('function MfaVerify()'));
    expect(code).toMatch(/if \(r && r\.success\) \{ session\.user = r\.user \|\| null; await routeAfterAuth\(\); return; \}/);
    expect(code).not.toMatch(/session\.user = r\.user \|\| null; next\(\);/);
  });

  it('routeAfterAuth asks the server, which sets the marker for an account not yet onboarded', () => {
    const route = OB.slice(OB.indexOf('async function routeAfterAuth()'), OB.indexOf('/* The canvas is a fixed'));
    expect(route).toMatch(/await API\.getOnboardingStatus\(\)/);
    const auth = read('ipc/auth.js');
    expect(auth).toMatch(/store\.set\("onboardingInProgress", !onboarded\);/);
  });

  it('offline is not "finished": a machine that never completed the tour keeps the marker', () => {
    const auth = read('ipc/auth.js');
    const status = auth.slice(auth.indexOf('ipcMain.handle("onboarding:get-status"'), auth.indexOf('ipcMain.handle("onboarding:about-choices"'));
    expect(status).toMatch(/if \(!onboarded\) store\.set\("onboardingInProgress", true\);/);
    // …and startup sends a marked account back into the tour, not the app.
    expect(read('main.js')).toMatch(/if \(hasAuthUser && \(store\.get\("onboardingInProgress"\) \|\| store\.get\("permissionsStepPending"\)\)\)/);
  });
});
