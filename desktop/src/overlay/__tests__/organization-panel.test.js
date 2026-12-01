// @vitest-environment jsdom
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Settings › Organization in a company's own app (ADR 0037). Its two role
// pickers ("Join as", and each person's role) were bare <select>s: on Windows
// they opened as the system's white list, the white option text unreadable on
// it ("it looks white. It doesn't match the aesthetic"). They are the app's own
// dropdown now, .qm-select with its caret and its dark options, as every other
// dropdown in Settings (Microphone, Language) is. This runs the real module on
// the real panel.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const html = read('overlay.html');
// The Admin pages (the sidebar's Admin group; Settings › Organization until
// 2026-11-06): one block in overlay.html between two markers.
const start = html.indexOf('<!-- ADMIN VIEWS START');
const PANEL = html.slice(start, html.indexOf('<!-- ADMIN VIEWS END -->'));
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
    expect(roles).toHaveLength(1);   // the member; an invitation's role is text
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
