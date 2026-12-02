// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';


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
    await vi.advanceTimersByTimeAsync(21_000);
    answers.push(new Error('net::ERR_INTERNET_DISCONNECTED'));
    await focus();
    for (const ms of [5000, 15_000, 45_000]) {
      answers.push(new Error('net::ERR_INTERNET_DISCONNECTED'));
      await vi.advanceTimersByTimeAsync(ms); await flush();
    }
    expect(asks).toBe(11);
    expect(hidden()).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await focus();
    expect(asks).toBe(11);
    await vi.advanceTimersByTimeAsync(3000);
    answers.push(ADMIN);
    await focus();
    expect(asks).toBe(12);
    expect(shown()).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
    await flush();
    expect(asks).toBe(12);
  });

  it('QuickMind\'s own app never shows it and never asks', async () => {
    window.qmBrand = { get: () => ({ enterprise: false }) };
    await vi.advanceTimersByTimeAsync(21_000);
    await focus();
    expect(shown()).toBe(true);
    expect(await org.revealAdminNav()).toBe(false);
    expect(asks).toBe(12);
    expect(hidden()).toBe(true);
  });
});
