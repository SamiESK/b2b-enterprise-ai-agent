// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// "I signed out of the VPN … it stopped showing me the admin panel … it showed
// it after I restarted the app" (GOFSCO, 2026-11-29). The window starts with the
// Admin group hidden and showed it only once the server answered, so a launch
// with the server out of reach — off the VPN, or the updater's silent restart
// while away — had no Admin group until the server came back. The last answer
// is now kept on this computer and shown at launch; the server's next answer
// replaces it, and a sign-in clears it. Menu only: every admin request is still
// checked by the server.

const NAV = ['navAdminLabel', 'navAdminActivity', 'navAdminKeys', 'navAdminSources', 'navAdminPeople', 'navAdminPolicies'];
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const shown = () => NAV.every((id) => !document.getElementById(id).hidden);
const hidden = () => NAV.every((id) => document.getElementById(id).hidden);
const KEY = 'qm-admin-nav:co-1';

const answers = [];
let clearUserData = null;
let org;

beforeAll(async () => {
  vi.useFakeTimers();
  document.body.innerHTML = NAV.map((id) => `<div id="${id}" hidden></div>`).join('')
    + '<div class="view" id="homeView"></div>';
  window.qmBrand = { get: () => ({ enterprise: true, name: 'Acme', companyId: 'co-1' }) };
  window._qm_switchView = vi.fn();
  window.electronAPI = {
    entMe: async () => {
      const a = answers.length ? answers.shift() : new Error('no answer queued');
      if (a instanceof Error) throw a;
      return a;
    },
    onClearUserData: (cb) => { clearUserData = cb; },
  };
  // Last time, the server said: admin. This launch, the server is out of reach.
  localStorage.setItem(KEY, '1');
  answers.push(new Error('connect EHOSTUNREACH 192.168.0.101:443'));
  org = await import('../organization.js');
  await flush();
});

afterAll(() => { vi.useRealTimers(); });

describe('the Admin group at a launch the server does not answer', () => {
  it('an admin last time sees it at once, though the server is out of reach', () => {
    expect(shown()).toBe(true);
  });

  it('the server saying "member" replaces the remembered answer', async () => {
    answers.push({ ok: true, role: 'member', email: 'dana@acme.com' });
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(hidden()).toBe(true);
    expect(localStorage.getItem(KEY)).toBe('0');
  });

  it('a sign-in forgets it, so it never carries over to another person', async () => {
    localStorage.setItem(KEY, '1');
    answers.push(new Error('offline'));
    clearUserData();
    await flush();
    expect(localStorage.getItem(KEY)).toBe(null);
    expect(hidden()).toBe(true);
  });
});
