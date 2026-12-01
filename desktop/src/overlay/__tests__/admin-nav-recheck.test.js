// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// "As an admin, he was not able to see the admin section … only after he
// killed the app and restarted it did it begin to show up" (a tester,
// 2026-11-09). Who is an admin was asked once, when the window loaded, and an
// ask that failed counted as "not an admin"; the window outlives that answer
// (a sign-in reuses it, a launch at sign-in to the computer can open it before
// the network is up, a role can change while it is open). The real module,
// its server answers stood in for, step by step on one open window.

const NAV = ['navAdminLabel', 'navAdminActivity', 'navAdminKeys', 'navAdminSources', 'navAdminPeople', 'navAdminPolicies'];
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const shown = () => NAV.every((id) => !document.getElementById(id).hidden);
const hidden = () => NAV.every((id) => document.getElementById(id).hidden);

const answers = [];
let asks = 0;
let clearUserData = null;
let org;

beforeAll(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-09T09:00:00Z'));
  document.body.innerHTML = NAV.map((id) => `<div id="${id}" hidden></div>`).join('')
    + '<div class="view" id="homeView"></div><div class="view" id="adminPeopleView"></div>';
  window.qmBrand = { get: () => ({ enterprise: true, name: 'Acme' }) };
  window._qm_switchView = vi.fn((id) => {
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === id));
  });
  window.electronAPI = {
    entMe: async () => {
      asks += 1;
      const a = answers.length ? answers.shift() : new Error('no answer queued');
      if (a instanceof Error) throw a;
      return a;
    },
    onClearUserData: (cb) => { clearUserData = cb; },
  };
  // The launch: the network is not up yet.
  answers.push(new Error('getaddrinfo ENOTFOUND api.tryquickmind.com'));
  org = await import('../organization.js');
  await flush();
});

afterAll(() => { vi.useRealTimers(); });

const ADMIN = { ok: true, role: 'admin', email: 'dana@acme.com' };
const MEMBER = { ok: true, role: 'member', email: 'dana@acme.com' };
const focus = async () => { window.dispatchEvent(new Event('focus')); await flush(); };

describe('the Admin group keeps up while the window stays open', () => {
  it('a first ask that fails hides nothing for good: asked again in 5 s, and an admin sees it then, no restart', async () => {
    expect(asks).toBe(1);
    expect(hidden()).toBe(true);
    answers.push(ADMIN);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(asks).toBe(2);
    expect(shown()).toBe(true);
  });

  it('a later ask that fails leaves it as it is', async () => {
    await vi.advanceTimersByTimeAsync(21_000);
    answers.push({ ok: false, error: 'Could not reach the server.' });
    await focus();
    expect(asks).toBe(3);
    expect(shown()).toBe(true);
    // …and that failure is asked about again soon: still an admin.
    answers.push(ADMIN);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(asks).toBe(4);
    expect(shown()).toBe(true);
  });

  it('coming to the front asks at most every 20 s', async () => {
    await vi.advanceTimersByTimeAsync(3000);
    await focus();
    expect(asks).toBe(4);
  });

  it('made a member while it is open: the group goes, and an Admin page on screen gives way to Home', async () => {
    window._qm_switchView('adminPeopleView');
    await vi.advanceTimersByTimeAsync(21_000);
    answers.push(MEMBER);
    await focus();
    expect(asks).toBe(5);
    expect(hidden()).toBe(true);
    expect(window._qm_switchView).toHaveBeenLastCalledWith('homeView');
    expect(document.querySelector('.view.active').id).toBe('homeView');
  });

  it('made an admin while it is open: the group comes the next time the window is in front', async () => {
    await vi.advanceTimersByTimeAsync(21_000);
    answers.push(ADMIN);
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(asks).toBe(6);
    expect(shown()).toBe(true);
  });

  it('a sign-in (the window reused): nothing shown until the person signing in is asked about', async () => {
    expect(typeof clearUserData).toBe('function');
    answers.push(MEMBER);
    clearUserData();
    expect(hidden()).toBe(true);
    await flush();
    expect(asks).toBe(7);
    expect(hidden()).toBe(true);
  });

  it('back at the app after asks that failed (the app restarted itself while they were away): asked at once, not at the next retry', async () => {
    // A silent restart (an update installed while idle) or a login launch
    // loads the page with the network down: each ask fails, and the retries
    // spread out to every 2 minutes.
    await vi.advanceTimersByTimeAsync(21_000);
    answers.push(new Error('net::ERR_INTERNET_DISCONNECTED'));
    await focus(); // asks 8: fails; retry in 5 s
    for (const ms of [5000, 15_000, 45_000]) {
      answers.push(new Error('net::ERR_INTERNET_DISCONNECTED'));
      await vi.advanceTimersByTimeAsync(ms); await flush(); // asks 9, 10, 11; the next retry is 2 minutes off
    }
    expect(asks).toBe(11);
    expect(hidden()).toBe(true);
    // A moment after a failed ask, coming back does not ask again yet...
    await vi.advanceTimersByTimeAsync(1000);
    await focus();
    expect(asks).toBe(11);
    // ...a few seconds after it does, at once: the person is looking for the group now.
    await vi.advanceTimersByTimeAsync(3000);
    answers.push(ADMIN);
    await focus();
    expect(asks).toBe(12);
    expect(shown()).toBe(true);
    // and the waiting retry is gone: nothing more is asked of its own accord
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
    await flush();
    expect(asks).toBe(12);
  });

  it('QuickMind\'s own app never shows it and never asks', async () => {
    window.qmBrand = { get: () => ({ enterprise: false }) };
    await vi.advanceTimersByTimeAsync(21_000);
    await focus();
    expect(shown()).toBe(true); // what the company app last showed...
    expect(await org.revealAdminNav()).toBe(false); // ...goes, without a question to the server
    expect(asks).toBe(12);
    expect(hidden()).toBe(true);
  });
});
