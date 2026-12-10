import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';


const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const html = read('overlay.html');
const start = html.indexOf('<div class="view qm-admin-view" id="adminActivityView">');
const end = html.indexOf('<div class="view" id="memoryView"', start);
if (start < 0 || end < 0) throw new Error('the admin views are not where they were');
const PANEL = html.slice(start, end);
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

let org;
beforeAll(async () => {
  document.body.innerHTML = `<div id="navAdminLabel" hidden></div><button id="navAdminPeople" hidden></button>${PANEL}`;
  window.qmBrand = { get: () => ({ enterprise: true, name: 'GOFSCO', logoDataUrl: null }) };
  window.electronAPI = {
    entMe: async () => ({ ok: true, role: 'admin', email: 'focav48853@hiringview.com', seats: { total: 10, members: 1, invited: 1 }, emailDomains: ['gofsco.com.kw'], domainJoin: false }),
    entPeople: async () => ({
      ok: true,
      members: [{ userId: 'u1', name: null, email: 'focav48853@hiringview.com', role: 'admin', joinedAt: '2026-11-01T10:00:00Z' }],
      invites: [{ id: 'i1', email: 'l.alissa@gofsco.com.kw', role: 'admin', sentAt: '2026-11-01T11:00:00Z' }],
    }),
  };
  org = await import('../organization.js');
});

const isAppDropdown = (sel) => {
  const box = sel.parentElement;
  return !!box && box.classList.contains('qm-select') && !!box.querySelector('.qm-select__caret');
};

describe('the Organization panel’s role pickers are the app’s own dropdown', () => {
  it('"Join as" for invitations', () => {
    const sel = document.getElementById('qmOrgRole');
    expect(sel.tagName).toBe('SELECT');
    expect(isAppDropdown(sel)).toBe(true);
    expect([...sel.options].map((o) => o.textContent)).toEqual(['Member', 'Admin']);
  });

  it('each person’s role in the People table', async () => {
    await org.loadOrganization();
    await flush();
    const roles = [...document.querySelectorAll('#qmOrgPeople select')];
    expect(roles).toHaveLength(1);
    expect(roles.every(isAppDropdown)).toBe(true);
    expect(roles[0].value).toBe('admin');
    expect(roles[0].getAttribute('aria-label')).toBe('Role for focav48853@hiringview.com');
  });

  it('no picker in the panel is left bare, and the dropdown keeps its dark options', () => {
    expect([...document.querySelectorAll('#adminPeopleView select')].every(isAppDropdown)).toBe(true);
    expect(read('css/overlay/07-settings.css')).toMatch(/\.qm-select select option \{ background: #16161c; color: #fff; \}/);
    expect(read('css/overlay/34-organization.css')).not.toMatch(/qm-org__select/);
  });
});

describe('People & invites always says whether people can join by email domain', () => {
  const row = () => document.getElementById('qmOrgDomainRow');
  const toggle = () => document.getElementById('qmOrgDomainToggle');
  const label = () => document.getElementById('qmOrgDomainLabel').textContent;
  const load = async (me) => {
    window.electronAPI.entMe = async () => ({ ok: true, seats: { total: 10, members: 1, invited: 0 }, ...me });
    await org.loadPeoplePage();
    await flush();
  };

  it('with a domain: the switch, and its state', async () => {
    await load({ role: 'admin', emailDomains: ['example.com'], domainJoin: true });
    expect(row().hidden).toBe(false);
    expect(toggle().hidden).toBe(false);
    expect(label()).toBe('Anyone with an @example.com email can join');
    expect(toggle().getAttribute('aria-checked')).toBe('true');
  });

  it('with no domain set: says it is off and why, with no switch', async () => {
    await load({ role: 'admin', emailDomains: [], domainJoin: false });
    expect(row().hidden).toBe(false);
    expect(toggle().hidden).toBe(true);
    expect(label()).toBe('Join by company email domain: off');
    expect(document.getElementById('qmOrgDomainDesc').textContent).toMatch(/No email domain is set/);
  });

  it('not for members, and a hidden row really is hidden', async () => {
    await load({ role: 'member' });
    expect(row().hidden).toBe(true);
    expect(read('css/overlay/34-organization.css')).toContain('#qmOrgDomainRow[hidden] { display: none; }');
  });
});
