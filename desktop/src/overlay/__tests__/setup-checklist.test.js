/**
 * Finish setup (src/overlay/setup-checklist.js): what setup left off on this
 * Mac, as one quiet row in the sidebar and the small list it opens — never a
 * pop-up of its own (docs/adr/0030). Driven against the real sidebar markup.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const html = readFileSync(path.join(D, 'overlay.html'), 'utf8');
const SIDEBAR_BOTTOM = html.slice(html.indexOf('<div class="setup-chip-wrap"'), html.indexOf('</aside>'));

let mod, api, perms, reopen;
const $ = (sel) => document.querySelector(sel);
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const btn = (label) => [...document.querySelectorAll('.setup-pop button')].find((b) => b.textContent.trim() === label);

beforeAll(async () => {
  document.body.innerHTML = `<aside class="sidebar">${SIDEBAR_BOTTOM}</aside>`;
  api = window.electronAPI = {};
  mod = await import('../setup-checklist.js');
});

beforeEach(() => {
  try { localStorage.removeItem('qm_setup_hidden'); } catch { /* fresh jsdom */ }
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));   // close a list a test left open
  perms = { platform: 'darwin', mic: 'granted', accessibility: false, screen: 'denied', automation: { systemEvents: 'not-determined' } };
  reopen = false;
  Object.assign(api, {
    checkPermissions: vi.fn(async () => JSON.parse(JSON.stringify(perms))),
    screenReopenNeeded: vi.fn(async () => reopen),
    requestMicPermission: vi.fn(async () => true),
    requestAutomationPermission: vi.fn(async () => 'granted'),
    requestAccessibilityPermission: vi.fn(async () => false),
    requestScreenRecordingPermission: vi.fn(async () => 'denied'),
    openPrivacyPane: vi.fn(async () => true),
    relaunchApp: vi.fn(async () => {}),
    permissionsDone: vi.fn(async () => true),
  });
  window._qm_switchView = vi.fn();
});

describe('what is left', () => {
  it('counts what is off on a Mac; nothing on Windows', () => {
    const s = mod.setupState(perms);
    expect(s).toMatchObject({ show: true, left: 2 });
    expect(s.rows.map((r) => [r.key, r.state])).toEqual([['mic', 'on'], ['access', 'off'], ['screen', 'off']]);
    expect(mod.setupState(perms, { reopen: true }).rows[2].state).toBe('reopen');
    expect(mod.setupState({ ...perms, accessibility: true, screen: 'granted' })).toMatchObject({ show: false, left: 0 });
    expect(mod.setupState({ platform: 'win32', mic: 'denied' }).show).toBe(false);
    expect(mod.setupState(null).show).toBe(false);
  });

  it('the ring lights a third per thing done', () => {
    const [lit, all] = mod.ringDash(1, 3).split(' ').map(Number);
    expect(lit).toBeCloseTo(all / 3, 1);
    expect(mod.ringDash(0, 3).startsWith('0.00')).toBe(true);
  });
});

describe('the sidebar row and its list', () => {
  it('shows “Finish setup · 2 left” and opens the list of what is off', async () => {
    await mod.refreshSetup();
    expect($('#setupChipWrap').hidden).toBe(false);
    expect($('#setupChipLeft').textContent).toBe('2 left');
    $('#setupChip').click();
    expect($('.setup-pop')).toBeTruthy();
    expect($('.setup-pop').textContent).toContain('2 things are still off');
    expect($('.setup-pop').textContent).toContain('Accessibility');
    expect([...document.querySelectorAll('.setup-pop .is-on .setup-pop__name')].map((n) => n.textContent)).toEqual(['Microphone']);
    $('#setupChip').click();   // closes again
    expect($('.setup-pop')).toBe(null);
  });

  it('Turn on asks the way setup does: System Events first, then Accessibility', async () => {
    await mod.refreshSetup();
    $('#setupChip').click();
    document.querySelector('[data-setup-act="access"]').click();
    await flush();
    expect(api.requestAutomationPermission).toHaveBeenCalledWith('systemEvents');
    expect(api.requestAccessibilityPermission).toHaveBeenCalledTimes(1);
    expect(api.requestAutomationPermission.mock.invocationCallOrder[0]).toBeLessThan(api.requestAccessibilityPermission.mock.invocationCallOrder[0]);
  });

  it('once a row it turned on lands, it hands back to QuickMind (closing the Settings it opened), once', async () => {
    await mod.refreshSetup();
    $('#setupChip').click();
    document.querySelector('[data-setup-act="access"]').click();
    await flush();
    await mod.refreshSetup();
    expect(api.permissionsDone).not.toHaveBeenCalled();   // still off
    perms.accessibility = true;   // dragged in, switched on
    await mod.refreshSetup();
    expect(api.permissionsDone).toHaveBeenCalledWith('access');
    await mod.refreshSetup();
    expect(api.permissionsDone).toHaveBeenCalledTimes(1);
  });

  it('Screen & audio already on but not yet live offers the reopen instead', async () => {
    reopen = true;
    await mod.refreshSetup();
    $('#setupChip').click();
    expect($('.setup-pop').textContent).toContain('On. QuickMind needs to reopen to use it');
    btn('Reopen QuickMind').click();
    await flush();
    expect(api.relaunchApp).toHaveBeenCalledTimes(1);
  });

  it('All permissions goes to Settings; Hide this puts it away on this Mac', async () => {
    await mod.refreshSetup();
    $('#setupChip').click();
    btn('All permissions').click();
    expect(window._qm_switchView).toHaveBeenCalledWith('settingsView');
    expect($('.setup-pop')).toBe(null);

    $('#setupChip').click();
    btn('Hide this').click();
    expect($('#setupChipWrap').hidden).toBe(true);
    expect(localStorage.getItem('qm_setup_hidden')).toBe('1');
    await mod.refreshSetup();
    expect($('#setupChipWrap').hidden).toBe(true);   // stays away
  });

  it('goes by itself once nothing is left', async () => {
    await mod.refreshSetup();
    expect($('#setupChipWrap').hidden).toBe(false);
    perms.accessibility = true; perms.screen = 'granted';
    await mod.refreshSetup();
    expect($('#setupChipWrap').hidden).toBe(true);
  });

  it('is wired into the app: imported by the overlay, styled, and above the account row', () => {
    expect(readFileSync(path.join(D, 'src/overlay/main.js'), 'utf8')).toMatch(/import '\.\/setup-checklist\.js';/);
    expect(readFileSync(path.join(D, 'overlay.css'), 'utf8')).toMatch(/@import url\('css\/overlay\/33-setup\.css'\);/);
    expect(html.indexOf('id="setupChipWrap"')).toBeLessThan(html.indexOf('<div class="sidebar-bottom">'));
  });
});
