/**
 * Setup's permissions, one per screen (docs/adr/0030-asking-for-permissions.md).
 *
 * 2026-10-23: the screen was six cards at once (Microphone, Screen Context,
 * Meeting Audio, Accessibility, App Control, Full Disk Access), seven macOS
 * asks and three trips to System Settings before the user had tried
 * anything. Now: Microphone, then "Use QuickMind in any app" (macOS's System
 * Events pop-up, then Accessibility), then Screen & audio, each moving on by
 * itself; the rest is asked when a feature needs it. These boot the real
 * onboarding.js against a stand-in for main and click through it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const JS = readFileSync(path.join(D, 'onboarding.js'), 'utf8');

let api, perms, fresh, reopen;
const text = () => document.getElementById('root').textContent;
const button = (label) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
const tick = (ms) => vi.advanceTimersByTimeAsync(ms);

function boot({ platform = 'darwin', status = { onboarded: false, aboutDone: true }, pending = false } = {}) {
  document.body.innerHTML = '<div id="root"></div>';
  document.documentElement.className = '';
  api = {
    platform,
    authMfaPending: async () => ({ pending: false }),
    getAuthUser: async () => ({ email: 'sami@example.com', name: 'Sami' }),
    getOnboardingStatus: async () => status,
    getPermissionsPending: async () => pending,
    getSettings: async () => ({}),
    getStripSettings: async () => ({}),
    getAboutChoices: async () => null,
    onOnboardingHotkey: () => {},
    setPermissionsPending: vi.fn(async () => true),
    checkPermissions: vi.fn(async () => JSON.parse(JSON.stringify(perms))),
    requestMicPermission: vi.fn(async () => { perms.mic = 'granted'; return true; }),
    requestAutomationPermission: vi.fn(async () => { perms.automation.systemEvents = 'granted'; return 'granted'; }),
    requestAccessibilityPermission: vi.fn(async () => false),
    requestScreenRecordingPermission: vi.fn(async () => 'denied'),
    screenGrantFresh: vi.fn(async () => fresh),
    screenReopenNeeded: vi.fn(async () => reopen),
    openPrivacyPane: vi.fn(async () => true),
    permissionsDone: vi.fn(async () => true),
    completeOnboarding: vi.fn(async () => ({ success: true })),
  };
  window.electronAPI = api;
  if (!window.requestAnimationFrame) window.requestAnimationFrame = (f) => setTimeout(f, 16);
  new Function(JS)();
}

beforeEach(() => {
  vi.useFakeTimers();
  perms = { platform: 'darwin', mic: 'not-determined', accessibility: false, screen: 'denied', automation: { systemEvents: 'not-determined' } };
  fresh = false;
  reopen = false;
});
afterEach(() => { vi.useRealTimers(); });

describe('Mac: three steps, one at a time', () => {
  it('Microphone first: one button, macOS’s pop-up, and it moves on by itself', async () => {
    boot();
    await tick(50);
    expect(text()).toContain('Step 1 of 3');
    expect(text()).toContain('Let QuickMind hear you');
    expect(api.setPermissionsPending).toHaveBeenCalledWith(true);
    // none of the old cards
    for (const gone of ['Meeting Audio', 'App Control', 'Full Disk Access', 'Screen Context', 'Just a few quick permissions']) expect(text()).not.toContain(gone);
    // an empty slot is left out, not printed (replaceChildren writes "null")
    expect(text()).not.toMatch(/null/);

    button('Allow microphone').click();
    await tick(10);
    expect(api.requestMicPermission).toHaveBeenCalledTimes(1);
    expect(text()).toContain('Microphone is on');
    await tick(950);
    expect(text()).toContain('Step 2 of 3');
    expect(text()).toContain('Use QuickMind in any app');
  });

  it('“Any app” asks for System Events first, then opens Accessibility, and waits there', async () => {
    perms.mic = 'granted';
    boot();
    await tick(50);
    expect(text()).toContain('Step 2 of 3');   // mic was already on: no beat on it
    button('Turn on').click();
    await tick(10);
    expect(api.requestAutomationPermission).toHaveBeenCalledWith('systemEvents');
    expect(api.requestAccessibilityPermission).toHaveBeenCalledTimes(1);
    expect(api.requestAutomationPermission.mock.invocationCallOrder[0]).toBeLessThan(api.requestAccessibilityPermission.mock.invocationCallOrder[0]);
    expect(text()).toContain('Waiting for you in System Settings…');
    expect(button('Open System Settings again')).toBeTruthy();

    perms.accessibility = true;   // dropped into the list
    await tick(810);
    expect(text()).toContain('QuickMind works in every app');
    // the moment it turns on: main closes Settings (if QuickMind opened it) and brings setup back
    expect(api.permissionsDone).toHaveBeenCalledWith('access');
    await tick(950);
    expect(text()).toContain('Step 3 of 3');
  });

  it('never asks System Events twice: once macOS has an answer, only Accessibility opens', async () => {
    perms.mic = 'granted';
    perms.automation.systemEvents = 'denied';
    boot();
    await tick(50);
    button('Turn on').click();
    await tick(10);
    expect(api.requestAutomationPermission).not.toHaveBeenCalled();
    expect(api.requestAccessibilityPermission).toHaveBeenCalledTimes(1);
  });

  it('Screen & audio: System Settings, the Quit & Reopen note, and a fresh check that moves on', async () => {
    perms.mic = 'granted'; perms.accessibility = true;
    boot();
    await tick(50);
    expect(text()).toContain('See your screen, hear your meetings');
    expect(text()).toContain('Choose Later: QuickMind reopens once, when you finish setup.');
    button('Open System Settings').click();
    await tick(10);
    expect(api.requestScreenRecordingPermission).toHaveBeenCalledTimes(1);
    expect(button('I’ve turned it on')).toBeTruthy();

    fresh = true;   // this process can't see it; a new one can
    await tick(850);   // the next poll asks the fresh check
    expect(api.screenGrantFresh).toHaveBeenCalled();
    expect(text()).toContain('On. It switches on when QuickMind reopens');
    expect(api.permissionsDone).toHaveBeenCalledWith('screen');
    await tick(950);
    expect(api.setPermissionsPending).toHaveBeenLastCalledWith(false);
    expect(text()).not.toContain('See your screen, hear your meetings');   // on into the tour
  });

  it('Skip moves on without asking anything', async () => {
    boot();
    await tick(50);
    button('Skip for now').click();
    await tick(10);
    expect(api.requestMicPermission).not.toHaveBeenCalled();
    expect(text()).toContain('Step 2 of 3');
  });

  it('Back goes to the step before, which says it is on and waits for Continue', async () => {
    perms.mic = 'granted';
    boot();
    await tick(50);
    expect(text()).toContain('Step 2 of 3');
    button('Back').click();
    await tick(10);
    expect(text()).toContain('Step 1 of 3');
    expect(text()).toContain('Microphone is on');
    await tick(2000);
    expect(text()).toContain('Step 1 of 3');   // nothing moves on by itself here
    button('Continue').click();
    await tick(10);
    expect(text()).toContain('Step 2 of 3');
  });

  it('everything already on: straight past the permissions', async () => {
    perms = { platform: 'darwin', mic: 'granted', accessibility: true, screen: 'granted', automation: { systemEvents: 'granted' } };
    boot();
    await tick(100);
    expect(text()).not.toContain('Step 1 of 3');
    expect(api.setPermissionsPending).toHaveBeenLastCalledWith(false);
    expect(api.permissionsDone).not.toHaveBeenCalled();   // nothing was asked: nothing to close
  });

  it('a returning account on a new Mac finishes the steps, then reopens once for Screen & audio', async () => {
    perms.mic = 'granted'; perms.accessibility = true;
    reopen = true;
    boot({ status: { onboarded: true, aboutDone: true }, pending: true });
    await tick(50);
    expect(text()).toContain('See your screen, hear your meetings');
    button('Open System Settings').click();
    fresh = true;
    await tick(1700);
    await tick(950);
    expect(api.completeOnboarding).toHaveBeenCalledTimes(1);
    expect(api.completeOnboarding.mock.calls[0][0]).toMatchObject({ reopen: true });
  });
});

describe('Windows: the microphone switch, only when it is off', () => {
  it('one step, no counter, and the button opens Windows’ own switch', async () => {
    perms = { platform: 'win32', mic: 'denied', accessibility: true, screen: 'granted' };
    boot({ platform: 'win32' });
    await tick(50);
    expect(text()).toContain('Let QuickMind hear you');
    expect(text()).not.toContain('Step 1 of');
    button('Open microphone settings').click();
    await tick(10);
    expect(api.openPrivacyPane).toHaveBeenCalledWith('Win_Microphone');
    expect(text()).toContain('Waiting for you in Settings…');
    perms.mic = 'granted';
    await tick(810);
    expect(text()).toContain('Microphone is on');
  });
});

describe('the wiring behind it', () => {
  const read = (p) => readFileSync(path.join(D, p), 'utf8');

  it('preload: the fresh check and the reopen question', () => {
    const pre = read('preload.js');
    expect(pre).toMatch(/screenGrantFresh: \(\) => ipcRenderer\.invoke\("permissions:screen-fresh"\)/);
    expect(pre).toMatch(/screenReopenNeeded: \(\) => ipcRenderer\.invoke\("permissions:screen-reopen-needed"\)/);
  });

  it('main: a reopen saves everything, waits briefly for the server, then restarts instead of opening windows', () => {
    const auth = read('ipc/auth.js');
    const done = auth.slice(auth.indexOf('ipcMain.handle("complete-onboarding"'), auth.indexOf('ipcMain.handle("check-permissions"'));
    expect(done).toMatch(/const reopen = !!\(data && data\.reopen\) && process\.platform === 'darwin';/);
    expect(done).toMatch(/await Promise\.race\(\[Promise\.allSettled\(\[_marked, _synced\]\), new Promise\(\(r\) => setTimeout\(r, 2500\)\)\]\);/);
    expect(done).toMatch(/require\('\.\.\/lib\/relaunch'\)\.relaunchApp\(\)/);
    expect(done.indexOf("relaunchApp()")).toBeLessThan(done.indexOf('windowManager.createOverlayWindow(store)'));
    expect(done).toMatch(/if \(!reopen\) setTimeout\(\(\) => \{\s*try \{ require\("\.\.\/lib\/focusTracker"\)\.startAppTracking\(\)/);
    // no burst of browser prompts the moment setup ends: they come on first use
    expect(done).not.toMatch(/enableBrowserDomAccessMac/);
    expect(done).toMatch(/store\.set\("browserDomAccessSetup", true\)/);
  });

  it('a launch that opens the sign-in, setup or code screen asks macOS for nothing', () => {
    // 2026-10-23: signed out, with permissions reset, the app put macOS's
    // "control System Events" prompt over the sign-up form 0.6 s in. The
    // running-apps scan, the focus tracker and the input hook started on
    // onboardingComplete alone, a per-machine flag that outlives a sign-out.
    const main = read('main.js');
    expect(main).not.toMatch(/if \(process\.platform === 'darwin' && store\.get\('onboardingComplete'\)\) startMacContextWatchers\(\);/);
    // only the branch that opens the main window sets it, and starts the scan
    const appBranch = main.slice(main.indexOf('} else if (hasAuthUser) {'), main.indexOf('} else if (!isLoginLaunch) {'));
    expect(appBranch).toMatch(/windowManager\.createOverlayWindow\(store\);\s*_openedTheApp = true;\s*if \(process\.platform === 'darwin'\) startMacContextWatchers\(\);/);
    expect(main.match(/_openedTheApp = true;/g)).toHaveLength(1);
    expect(main).toMatch(/if \(_openedTheApp\) setTimeout\(_startInputHook, 5000\);/);
    expect(main).toMatch(/if \(_openedTheApp\) \{\s*const \{ startAppTracking \} = require\('\.\/lib\/focusTracker'\);/);
    // leaving the sign-in window, complete-onboarding starts all three
    const auth = read('ipc/auth.js');
    const done = auth.slice(auth.indexOf('ipcMain.handle("complete-onboarding"'), auth.indexOf('ipcMain.handle("check-permissions"'));
    for (const start of ['startAppTracking()', 'startMacContextWatchers?.()', 'startInputHook?.()']) expect(done).toContain(start);
  });
});
