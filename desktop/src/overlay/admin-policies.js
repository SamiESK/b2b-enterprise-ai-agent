/* ══ ADMIN › POLICIES ══ (a company's app, its admins only — ADR 0037 addendum 2026-11-06)
 *
 * What the organization's people's apps can do, for two switches: screen
 * context, and the open apps and tabs in the + menu. (MagicDot was a third,
 * until a company's app stopped having MagicDot at all on 2026-11-08,
 * lib/companyFeatures.js; the server still keeps its column.) Each is one of
 * four choices: on for everyone (locked), on but each person can turn it off,
 * off but each person can turn it on, off for everyone (locked). A change is
 * saved at once (PUT /api/enterprise/policies); everyone's app picks it up
 * within minutes (lib/companyPolicy.js), and this admin's own app at once.
 *
 * The server refuses anyone who is not an admin; this page is shown only to
 * admins anyway (organization.js). Everything shown goes in as text.
 */
import { $ } from './utils.js';

const api = () => window.electronAPI || {};

export const SETTINGS = [
  { key: 'screenContext', title: 'Screen context',
    desc: 'Lets the assistant read the window in front when someone asks it something.' },
  { key: 'runningApps', title: 'Open apps and tabs in the + menu',
    desc: 'Lists open apps and browser tabs so people can add one to a request. Turned off, the app also stops checking which apps and tabs are open.' },
];

// The server's defaults (server/companyPolicies.js), marked on their tiles.
// MagicDot's stays listed so the two are held equal; no tile shows it.
export const DEFAULTS = { screenContext: 'off', magicDot: 'off', runningApps: 'on' };

export const CHOICES = [
  { id: 'on-locked', label: 'On for everyone', hint: 'Locked on', locked: true },
  { id: 'on', label: 'On, can turn off', hint: 'Each person decides' },
  { id: 'off', label: 'Off, can turn on', hint: 'Each person decides' },
  { id: 'off-locked', label: 'Off for everyone', hint: 'Locked off', locked: true },
];

const LOCK_SVG = '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

let _policy = null;
let _saving = false;

function msg(text, bad = false) {
  const el = $('qmAdminPoliciesMsg');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-bad', !!bad);
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

const day = (v) => (v ? new Date(v).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '');

function render() {
  const host = $('qmAdminPolicies');
  if (!host || !_policy) return;
  const cards = SETTINGS.map((s) => {
    const current = (_policy[s.key] && _policy[s.key].choice) || DEFAULTS[s.key];
    const card = el('section', 'qm-pol');
    card.setAttribute('aria-labelledby', `qmPol-${s.key}`);
    const text = el('div', 'qm-pol__text');
    const h = el('h3', 'qm-pol__title', s.title);
    h.id = `qmPol-${s.key}`;
    text.append(h, el('p', 'qm-pol__desc', s.desc));
    const group = el('div', 'qm-pol__choices');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', `qmPol-${s.key}`);
    for (const c of CHOICES) {
      const b = el('button', 'qm-pol__choice' + (c.id === current ? ' is-on' : ''));
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', c.id === current ? 'true' : 'false');
      b.dataset.key = s.key;
      b.dataset.choice = c.id;
      b.disabled = _saving;
      const top = el('span', 'qm-pol__label', c.label);
      if (c.locked) top.insertAdjacentHTML('beforeend', LOCK_SVG);
      const hint = el('span', 'qm-pol__hint', c.id === DEFAULTS[s.key] ? `${c.hint} · default` : c.hint);
      b.append(top, hint);
      b.addEventListener('click', () => pick(s.key, c.id));
      group.appendChild(b);
    }
    card.append(text, group);
    return card;
  });
  const foot = el('p', 'qm-pol__foot', 'A change reaches everyone’s app within a few minutes.');
  const by = _policy.updatedBy;
  if (_policy.updatedAt && by) foot.append(document.createTextNode(` Last changed by ${by.name || by.email} on ${day(_policy.updatedAt)}.`));
  host.replaceChildren(...cards, foot);
}

async function pick(key, choice) {
  if (_saving || !_policy) return;
  const before = _policy;
  if ((before[key] && before[key].choice) === choice) return;
  _saving = true;
  _policy = { ...before, [key]: { ...(before[key] || {}), choice } };
  render();
  msg('Saving…');
  let r = null;
  try { r = await api().entSetPolicies?.({ [key]: choice }); } catch {}
  _saving = false;
  if (!r || !r.ok || !r.policies) {
    _policy = before;
    render();
    msg((r && r.error) || 'Couldn’t save that. Try again.', true);
    return;
  }
  _policy = r.policies;
  render();
  msg('Saved. Everyone’s app picks it up within a few minutes.');
}

/** Fill the Policies page (organization.js calls this when it opens). */
export async function loadAdminPolicies() {
  const host = $('qmAdminPolicies');
  if (!host) return;
  msg('');
  let r = null;
  try { r = await api().entPolicies?.(); } catch {}
  if (!r || !r.ok || !r.policies) {
    host.replaceChildren();
    msg((r && r.error) || 'Couldn’t load your organization’s policies. Try again in a moment.', true);
    return;
  }
  _policy = r.policies;
  render();
}

export function _resetAdminPoliciesForTests() { _policy = null; _saving = false; }
