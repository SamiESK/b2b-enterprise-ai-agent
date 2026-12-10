import { $ } from './utils.js';
import { qmConfirm } from './dialog.js';
import { loadAdminAi } from './admin-ai.js';
import { loadAdminActivity } from './admin-activity.js';
import { loadOrgSourcesAdmin } from './org-sources.js';
import { loadAdminPolicies } from './admin-policies.js';

const api = () => window.electronAPI || {};
const brand = () => (window.qmBrand && window.qmBrand.get && window.qmBrand.get()) || { enterprise: false };

function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat()) if (k != null && k !== false) n.append(k instanceof Node ? k : String(k));
  return n;
}

function selectBox(sel) {
  const caret = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  caret.setAttribute('class', 'qm-select__caret');
  caret.setAttribute('width', '10'); caret.setAttribute('height', '6');
  caret.setAttribute('viewBox', '0 0 10 6'); caret.setAttribute('fill', 'none');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M1 1l4 4 4-4'); path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5'); path.setAttribute('stroke-linecap', 'round'); path.setAttribute('stroke-linejoin', 'round');
  caret.appendChild(path);
  return h('div', { class: 'qm-select qm-org__role' }, sel, caret);
}

function msg(id, text, bad = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-bad', !!bad);
}

const day = (v) => (v ? new Date(v).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const roleWord = (r) => (r === 'admin' ? 'Admin' : 'Member');

let _me = null;

const ADMIN_NAV = ['navAdminLabel', 'navAdminActivity', 'navAdminKeys', 'navAdminSources', 'navAdminPeople', 'navAdminPolicies'];
const ADMIN_VIEWS = ['adminActivityView', 'adminKeysView', 'adminSourcesView', 'adminPeopleView', 'adminPoliciesView'];

const FOCUS_EVERY_MS = 20 * 1000;
const FOCUS_AFTER_FAIL_MS = 3 * 1000;
const RETRY_MS = [5 * 1000, 15 * 1000, 45 * 1000];
const RETRY_LATER_MS = 30 * 1000;
let _admin = null;
let _lastAsk = 0;
let _retryTimer = null;
let _retryStep = 0;

function _showAdminNav(on) { for (const id of ADMIN_NAV) { const el = $(id); if (el) el.hidden = !on; } }

const _cacheKey = () => `qm-admin-nav:${brand().companyId || ''}`;
function _cacheRead() { try { return localStorage.getItem(_cacheKey()); } catch { return null; } }
function _cacheWrite(admin) { try { localStorage.setItem(_cacheKey(), admin ? '1' : '0'); } catch { } }
function _cacheClear() { try { localStorage.removeItem(_cacheKey()); } catch { } }

function _askAgainSoon() {
  if (_retryTimer) return;
  const ms = _retryStep < RETRY_MS.length ? RETRY_MS[_retryStep] : RETRY_LATER_MS;
  _retryStep += 1;
  _retryTimer = setTimeout(() => { _retryTimer = null; revealAdminNav().catch(() => {}); }, ms);
}

export async function revealAdminNav() {
  if (!brand().enterprise) { _showAdminNav(false); return false; }
  _lastAsk = Date.now();
  if (_admin === null && _cacheRead() === '1') _showAdminNav(true);
  let r = null;
  try { r = await api().entMe?.(); } catch { r = null; }
  if (!r || !r.ok) {
    _askAgainSoon();
    return _admin === true;
  }
  _me = r;
  _retryStep = 0;
  if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
  const admin = r.role === 'admin';
  const was = _admin;
  _admin = admin;
  _cacheWrite(admin);
  _showAdminNav(admin);
  if (was === true && !admin) {
    const on = document.querySelector('.view.active');
    if (on && ADMIN_VIEWS.includes(on.id)) { try { window._qm_switchView && window._qm_switchView('homeView'); } catch { } }
  }
  return admin;
}

export function adminNavOnFocus(now = Date.now()) {
  if (!brand().enterprise) return false;
  const failing = !!_retryTimer;
  if (now - _lastAsk < (failing ? FOCUS_AFTER_FAIL_MS : FOCUS_EVERY_MS)) return false;
  if (failing) { clearTimeout(_retryTimer); _retryTimer = null; }
  revealAdminNav().catch(() => {});
  return true;
}

export function adminNavOnSignIn() {
  _admin = null;
  _cacheClear();
  _showAdminNav(false);
  _retryStep = 0;
  if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
  revealAdminNav().catch(() => {});
}

function renderHead(me) {
  const b = brand();
  const head = $('qmOrgHead');
  if (!head) return;
  const logo = b.logoDataUrl ? h('img', { class: 'qm-org__logo', src: b.logoDataUrl, alt: '' }) : null;
  const seats = me && me.seats
    ? `${me.seats.members} of ${me.seats.total} seats used${me.seats.invited ? ` · ${me.seats.invited} invited` : ''}`
    : '';
  head.replaceChildren(
    h('div', { class: 'qm-org__brand' }, logo, h('div', {},
      h('div', { class: 'qm-org__name' }, b.name || ''),
      h('div', { class: 'qm-org__seats' }, seats))),
    h('p', { class: 'qm-org__note' }, 'Your organization’s name and logo come with your app.'));
}

function renderDomain(me) {
  const row = $('qmOrgDomainRow');
  const label = $('qmOrgDomainLabel');
  const toggle = $('qmOrgDomainToggle');
  if (!row || !label || !toggle) return;
  const desc = $('qmOrgDomainDesc');
  if (!me || me.role !== 'admin') { row.hidden = true; return; }
  row.hidden = false;
  const domains = Array.isArray(me.emailDomains) ? me.emailDomains : [];
  toggle.hidden = !domains.length;
  if (!domains.length) {
    label.textContent = 'Join by company email domain: off';
    if (desc) desc.textContent = 'No email domain is set for your organization, so nobody joins this way. Your provider can add one; then you can turn this on here.';
    return;
  }
  label.textContent = `Anyone with an ${domains.map((d) => '@' + d).join(' or ')} email can join`;
  if (desc) desc.textContent = 'They join as members, and still sign in with a code sent to their address.';
  const on = !!me.domainJoin;
  toggle.classList.toggle('is-on', on);
  toggle.setAttribute('aria-checked', on ? 'true' : 'false');
}

async function renderPeople() {
  const table = $('qmOrgPeople');
  if (!table) return;
  let r;
  try { r = await api().entPeople?.(); } catch { r = null; }
  if (!r || !r.ok) { msg('qmOrgPeopleMsg', (r && r.error) || 'Could not load your organization’s people.', true); return; }
  msg('qmOrgPeopleMsg', '');
  const myEmail = ((_me && _me.email) || '').toLowerCase();
  const head = h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Email'), h('th', {}, 'Role'), h('th', {}, 'Status'), h('th', {}, h('span', { class: 'qm-sr' }, 'Actions'))));
  const rows = [];
  for (const m of r.members || []) {
    const sel = h('select', { 'aria-label': `Role for ${m.name || m.email}` },
      h('option', { value: 'member' }, 'Member'), h('option', { value: 'admin' }, 'Admin'));
    sel.value = m.role;
    sel.addEventListener('change', async () => {
      const res = await api().entSetRole?.(m.userId, sel.value);
      if (!res || !res.ok) { sel.value = m.role; msg('qmOrgPeopleMsg', (res && res.error) || 'Could not change the role.', true); return; }
      m.role = sel.value;
      msg('qmOrgPeopleMsg', `${m.name || m.email} is now ${sel.value === 'admin' ? 'an admin' : 'a member'}.`);
    });
    const remove = h('button', { class: 'qm-btn-ghost qm-org__danger', type: 'button', 'aria-label': `Remove ${m.name || m.email}` }, 'Remove');
    remove.addEventListener('click', async () => {
      const ok = await qmConfirm({ title: 'Remove this person?', body: `${m.name || m.email} will no longer be able to use the app. Their own notes and chats stay with their account.`, confirmText: 'Remove', danger: true });
      if (!ok) return;
      const res = await api().entRemoveMember?.(m.userId);
      if (!res || !res.ok) { msg('qmOrgPeopleMsg', (res && res.error) || 'Could not remove them.', true); return; }
      loadOrganization();
    });
    const isMe = myEmail && String(m.email || '').toLowerCase() === myEmail;
    rows.push(h('tr', {},
      h('td', {}, m.name || '—', isMe ? h('span', { class: 'qm-org__you' }, ' (you)') : null),
      h('td', { class: 'qm-org__dim' }, m.email || ''),
      h('td', {}, selectBox(sel)),
      h('td', { class: 'qm-org__dim' }, `Joined ${day(m.joinedAt)}`),
      h('td', { class: 'qm-org__actions' }, remove)));
  }
  for (const i of r.invites || []) {
    const resend = h('button', { class: 'qm-btn-ghost', type: 'button' }, 'Send again');
    resend.addEventListener('click', async () => {
      resend.disabled = true;
      const res = await api().entResendInvite?.(i.id);
      resend.textContent = res && res.ok ? 'Sent' : 'Send again';
      resend.disabled = !!(res && res.ok);
      if (!res || !res.ok) msg('qmOrgPeopleMsg', (res && res.error) || 'Could not send it again.', true);
    });
    const cancel = h('button', { class: 'qm-btn-ghost qm-org__danger', type: 'button' }, 'Cancel');
    cancel.addEventListener('click', async () => {
      const ok = await qmConfirm({ title: 'Cancel this invitation?', body: `${i.email} won’t be able to sign in with it.`, confirmText: 'Cancel invitation', cancelText: 'Keep it', danger: true });
      if (!ok) return;
      const res = await api().entRevokeInvite?.(i.id);
      if (!res || !res.ok) { msg('qmOrgPeopleMsg', (res && res.error) || 'Could not cancel it.', true); return; }
      loadOrganization();
    });
    rows.push(h('tr', { class: 'is-invited' },
      h('td', { class: 'qm-org__dim' }, '—'),
      h('td', {}, i.email),
      h('td', {}, roleWord(i.role)),
      h('td', { class: 'qm-org__invited' }, `Invited ${day(i.sentAt || i.createdAt)}`),
      h('td', { class: 'qm-org__actions' }, resend, cancel)));
  }
  table.replaceChildren(head, h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { colspan: '5', class: 'qm-org__dim' }, 'Nobody yet. Invite your team above.'))));
}

let _wired = false;
function wire() {
  if (_wired) return;
  _wired = true;
  $('qmOrgInviteBtn')?.addEventListener('click', async () => {
    const box = $('qmOrgEmails');
    const emails = String((box && box.value) || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
    if (!emails.length) { msg('qmOrgInviteMsg', 'Add at least one email address.', true); return; }
    const btn = $('qmOrgInviteBtn');
    btn.disabled = true;
    msg('qmOrgInviteMsg', 'Sending…');
    const res = await api().entInvite?.(emails, ($('qmOrgRole') && $('qmOrgRole').value) || 'member');
    btn.disabled = false;
    if (!res || !res.ok) { msg('qmOrgInviteMsg', (res && res.error) || 'Could not send the invitations.', true); return; }
    const n = (res.invited || []).length;
    const skipped = (res.skipped || []).length;
    msg('qmOrgInviteMsg', `${n} invitation${n === 1 ? '' : 's'} sent.${skipped ? ` ${skipped} ${skipped === 1 ? 'was' : 'were'} already in or invited.` : ''}`);
    if (box) box.value = '';
    loadOrganization();
  });
  $('qmOrgDomainToggle')?.addEventListener('click', async () => {
    const t = $('qmOrgDomainToggle');
    const next = !t.classList.contains('is-on');
    t.classList.toggle('is-on', next);
    t.setAttribute('aria-checked', next ? 'true' : 'false');
    const res = await api().entSetDomainJoin?.(next);
    if (!res || !res.ok) {
      t.classList.toggle('is-on', !next);
      t.setAttribute('aria-checked', !next ? 'true' : 'false');
      msg('qmOrgPeopleMsg', (res && res.error) || 'Could not change that.', true);
    }
  });
}

export async function loadPeoplePage() {
  if (!brand().enterprise) return;
  wire();
  try { const r = await api().entMe?.(); _me = r && r.ok ? r : _me; } catch {}
  renderHead(_me);
  renderDomain(_me);
  await renderPeople();
}

export async function loadOrganization() {
  if (!brand().enterprise) return;
  loadAdminAi().catch(() => {});
  loadOrgSourcesAdmin().catch(() => {});
  loadAdminPolicies().catch(() => {});
  await loadPeoplePage();
}

export function loadAdminView(viewId) {
  if (!brand().enterprise) return null;
  if (viewId === 'adminActivityView') return loadAdminActivity();
  if (viewId === 'adminKeysView') return loadAdminAi();
  if (viewId === 'adminSourcesView') return loadOrgSourcesAdmin();
  if (viewId === 'adminPeopleView') return loadPeoplePage();
  if (viewId === 'adminPoliciesView') return loadAdminPolicies();
  return null;
}

if (typeof window !== 'undefined') window._qm_loadAdminView = (viewId) => { try { loadAdminView(viewId)?.catch?.(() => {}); } catch {} };

if (typeof document !== 'undefined') {
  const go = () => { revealAdminNav().catch(() => {}); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true });
  else go();
  window.addEventListener('focus', () => { adminNavOnFocus(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) adminNavOnFocus(); });
  try { window.electronAPI?.onClearUserData?.(() => adminNavOnSignIn()); } catch { }
}
