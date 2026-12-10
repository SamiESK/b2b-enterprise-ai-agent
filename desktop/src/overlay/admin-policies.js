import { $ } from './utils.js';

const api = () => window.electronAPI || {};

export const SETTINGS = [
  { key: 'screenContext', title: 'Screen context',
    desc: 'Lets the assistant read the window in front when someone asks it something.' },
  { key: 'runningApps', title: 'Open apps and tabs in the + menu',
    desc: 'Lists open apps and browser tabs so people can add one to a request. Turned off, the app also stops checking which apps and tabs are open.' },
];

export const DEFAULTS = { screenContext: 'off', magicDot: 'off', runningApps: 'on' };

export const FEATURES = [
  { key: 'voice', title: 'Voice', desc: 'Dictation, spoken commands, read aloud and AI Voice.' },
  { key: 'dailyBrief', title: 'Daily brief', desc: 'The Home card and the morning notification.' },
  { key: 'dataAnalysis', title: 'Data analysis', desc: 'Calculations and charts from attached data, run in the server\'s sandbox.' },
  { key: 'toolChaining', title: 'Tool chaining', desc: 'Calculations and charts on looked-up data (data sources, notes, mail) within one answer; needs data analysis.' },
  { key: 'longTasks', title: 'Long tasks', desc: 'Data source jobs that take minutes run on the server in the background; the answer is added to the chat when done.' },
  { key: 'library', title: 'Company library', desc: 'Company documents added on the server, searched and cited in answers.' },
  { key: 'promptLibrary', title: 'Prompt library', desc: 'Starter prompts the company publishes for its people.' },
  { key: 'canvas', title: 'Canvas', desc: 'A document beside the chat that the person and the agent change in place.' },
  { key: 'webFiles', title: 'Web files', desc: 'Reading PDF and Office files, and using images, from links people give.' },
];

export const CHOICES = [
  { id: 'on-locked', label: 'On for everyone', hint: 'Locked on', locked: true },
  { id: 'on', label: 'On, can turn off', hint: 'Each person decides' },
  { id: 'off', label: 'Off, can turn on', hint: 'Each person decides' },
  { id: 'off-locked', label: 'Off for everyone', hint: 'Locked off', locked: true },
];

const LOCK_SVG = '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

let _policy = null;
let _features = null;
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
  if (_features) cards.push(featuresCard());
  const foot = el('p', 'qm-pol__foot', 'A change reaches everyone’s app within a few minutes.');
  const by = _policy.updatedBy;
  if (_policy.updatedAt && by) foot.append(document.createTextNode(` Last changed by ${by.name || by.email} on ${day(_policy.updatedAt)}.`));
  host.replaceChildren(...cards, foot);
}

export function featuresCard(features = _features) {
  const card = el('section', 'qm-pol qm-pol--features');
  card.setAttribute('aria-labelledby', 'qmPol-features');
  const text = el('div', 'qm-pol__text');
  const h = el('h3', 'qm-pol__title', 'Features');
  h.id = 'qmPol-features';
  text.append(h, el('p', 'qm-pol__desc', 'Set by your provider. Ask them to change one.'));
  const list = el('div', 'qm-pol__choices');
  list.setAttribute('role', 'list');
  for (const f of FEATURES) {
    if (!features || !features[f.key]) continue;
    const on = features[f.key].on !== false;
    const row = el('div', 'qm-pol__choice is-readonly' + (on ? ' is-on' : ''));
    row.setAttribute('role', 'listitem');
    row.dataset.feature = f.key;
    const top = el('span', 'qm-pol__label', `${f.title}: ${on ? 'on' : 'off'}`);
    top.insertAdjacentHTML('beforeend', LOCK_SVG);
    row.append(top, el('span', 'qm-pol__hint', f.desc));
    list.appendChild(row);
  }
  card.append(text, list);
  return card;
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
  _features = r.features && typeof r.features === 'object' ? r.features : null;
  render();
}

export function _resetAdminPoliciesForTests() { _policy = null; _features = null; _saving = false; }
