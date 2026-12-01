/* ══ HELP · RESOURCES ══
   The four Resources links on the Help page open a sheet each:

     Keyboard shortcuts   the user's OWN shortcuts, read live from settings
     Documentation        short guides (help-content.js DOCS)
     What's new           release notes (help-content.js CHANGELOG)
     System status        live checks: the API, the account, Google,
                          permissions, the installed version and updates

   Everything shown is either read from the app at the moment the sheet opens
   or written in help-content.js; nothing is a placeholder. */
import { docsFor, changelogFor } from './help-content.js';
import { featureOff } from '../shared/company-features.js';

// The guides and release notes this app shows: a company's app has no meetings
// and no QuickDot (src/shared/company-features.js), so neither are their guides.
// Kept while what is off stays the same, so a guide found in it is the same
// object the next look finds (docPage's previous and next).
const _off = () => ['meetings', 'quickDot'].filter(featureOff);
let _docs = null, _docsKey = null;
function docs() {
  const off = _off(), key = off.join(',');
  if (!_docs || key !== _docsKey) { _docs = docsFor(off); _docsKey = key; }
  return _docs;
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const api = () => window.electronAPI || {};
const isMac = () => (api().platform || (navigator.platform || '').toLowerCase()) === 'darwin' || /mac/i.test(navigator.platform || '');

// ── keycaps ────────────────────────────────────────────────────────────────
const MAC_KEYS = { Alt: '⌥', Option: '⌥', Cmd: '⌘', Command: '⌘', Meta: '⌘', CommandOrControl: '⌘', Ctrl: '⌃', Control: '⌃', Shift: '⇧', Space: 'Space', Enter: '↩', Return: '↩', Escape: 'Esc', Esc: 'Esc',
  // One right-side modifier on its own (lib/soloKey.js), either platform's name.
  RightOption: 'Right ⌥', RightAlt: 'Right ⌥', RightCommand: 'Right ⌘', RightWin: 'Right ⌘', RightControl: 'Right ⌃', RightCtrl: 'Right ⌃', RightShift: 'Right ⇧' };
const WIN_KEYS = { Alt: 'Alt', Option: 'Alt', Cmd: 'Ctrl', Command: 'Ctrl', Meta: 'Win', Super: 'Win', CommandOrControl: 'Ctrl', Ctrl: 'Ctrl', Control: 'Ctrl', Shift: 'Shift', Space: 'Space', Enter: 'Enter', Return: 'Enter', Win: 'Win',
  RightAlt: 'Right Alt', RightOption: 'Right Alt', RightWin: 'Right Win', RightCommand: 'Right Win', RightCtrl: 'Right Ctrl', RightControl: 'Right Ctrl', RightShift: 'Right Shift' };
/** "Alt+Z" → ['⌥', 'Z'] on a Mac, ['Alt', 'Z'] on Windows. Pure. */
export function keycaps(accel, mac = isMac()) {
  const map = mac ? MAC_KEYS : WIN_KEYS;
  return String(accel || '').split('+').map((k) => k.trim()).filter(Boolean).map((k) => map[k] || (k.length === 1 ? k.toUpperCase() : k));
}
const caps = (list) => list.map((k) => `<kbd class="qm-kbd">${esc(k)}</kbd>`).join('<span class="qm-kbd-plus"></span>');
const capsFor = (accel) => (accel ? caps(keycaps(accel)) : '<span class="qm-res-none">Not set</span>');

// ── the sheet ──────────────────────────────────────────────────────────────
let _sheet = null;
function sheet() {
  if (_sheet) return _sheet;
  const el = document.createElement('div');
  el.className = 'qm-res-overlay';
  el.hidden = true;
  el.innerHTML =
    '<div class="qm-res" role="dialog" aria-modal="true" aria-labelledby="qmResTitle">' +
      '<div class="qm-res__head"><span class="qm-res__icon"></span><div class="qm-res__titles"><h2 class="qm-res__title" id="qmResTitle"></h2><p class="qm-res__sub"></p></div>' +
      '<button class="qm-res__close" type="button" aria-label="Close"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button></div>' +
      '<div class="qm-res__body"></div>' +
    '</div>';
  document.body.appendChild(el);
  const close = () => { el.hidden = true; el.dataset.kind = ''; };
  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  el.querySelector('.qm-res__close').addEventListener('click', close);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.hidden) close(); });
  el.addEventListener('click', (e) => {
    const a = e.target.closest('[data-url]');
    if (a) { e.preventDefault(); try { api().openExternalUrl(a.dataset.url); } catch {} }
  });
  _sheet = { el, close };
  return _sheet;
}
function open(kind, { icon, title, sub }, body) {
  const s = sheet();
  s.el.dataset.kind = kind;
  s.el.querySelector('.qm-res__icon').innerHTML = icon || '';
  s.el.querySelector('.qm-res__title').textContent = title;
  s.el.querySelector('.qm-res__sub').textContent = sub || '';
  const b = s.el.querySelector('.qm-res__body');
  b.innerHTML = '';
  b.scrollTop = 0;
  if (typeof body === 'string') b.innerHTML = body; else if (body) b.appendChild(body);
  s.el.hidden = false;
  return b;
}
const goSettings = (tab = 'general') => {
  try { sheet().close(); } catch {}
  try { window._qm_switchView && window._qm_switchView('settingsView'); } catch {}
  setTimeout(() => { try { document.querySelector(`[data-settings-tab="${tab}"]`)?.click(); } catch {} }, 60);
};

const ICON = {
  keys: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="6" width="20" height="12" rx="2.5"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/></svg>',
  docs: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M8 13h8M8 17h5"/></svg>',
  news: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/></svg>',
  status: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
};

// ── Keyboard shortcuts ─────────────────────────────────────────────────────
export async function openShortcuts() {
  const b = open('shortcuts', { icon: ICON.keys, title: 'Keyboard shortcuts', sub: 'Yours, as they are set right now.' }, '<p class="qm-res-muted">Reading your settings…</p>');
  let s = {}, strip = {}, prompts = [];
  try { s = (await api().getSettings()) || {}; } catch {}
  try { strip = (await api().getStripSettings()) || {}; } catch {}
  try { prompts = (await api().getQuickDotPrompts()) || []; } catch {}
  if (!Array.isArray(prompts)) prompts = prompts.prompts || [];
  const row =(what, how, accel) => `<div class="qm-sc-row"><div class="qm-sc-what"><b>${esc(what)}</b><span>${esc(how)}</span></div><div class="qm-sc-keys">${accel}</div></div>`;
  // A company's app has no QuickDot: no preset hotkeys to list, nothing to turn on.
  const dotHere = !featureOff('quickDot');
  const dots = dotHere ? prompts.filter((p) => p && p.shortcut) : [];
  const mod = isMac() ? '⌘' : 'Ctrl';
  b.innerHTML =
    '<div class="qm-sc-group"><div class="qm-sc-label">Anywhere on your computer</div>' +
      row('Dictate', 'Hold while you talk; let go to type it. Double-tap for hands-free.', capsFor(s.dictationShortcut)) +
      row('Ask QuickMind', 'Hold and ask out loud about what’s on your screen. Selected text comes along.', capsFor(s.shortcut)) +
      row('Show or hide the strip', 'Open the assistant strip without talking.', capsFor(strip.stripHotkey)) +
      row('Cancel', 'Stop a dictation, a command, or an answer while it runs.', caps(['Esc'])) +
    '</div>' +
    (dots.length ? '<div class="qm-sc-group"><div class="qm-sc-label">Quick Dot, on selected text' + (s.magicDotEnabled ? '' : ' <em>(turned off)</em>') + '</div>' +
      dots.map((p) => row(p.name || 'Prompt', 'Rewrites the selected text in place.', capsFor(p.shortcut))).join('') + '</div>' : '') +
    '<div class="qm-sc-group"><div class="qm-sc-label">In QuickMind</div>' +
      row('Send', featureOff('meetings') ? 'In the strip, the chat and notes.' : 'In the strip, the chat, notes and meetings.', caps(['Enter'])) +
      row('New line', 'Without sending.', caps(isMac() ? ['⇧', '↩'] : ['Shift', 'Enter'])) +
      row('Stop the answer', 'While it is still writing, in the strip.', caps(['Esc'])) +
      row('Save a snippet or rule', 'In their editors.', caps([mod, isMac() ? '↩' : 'Enter'])) +
      row('Next or previous image', 'In the image viewer.', caps(['←']) + '<span class="qm-kbd-or">or</span>' + caps(['→'])) +
    '</div>' +
    '<div class="qm-res-actions"><button type="button" class="qm-res-btn qm-res-btn--pri" data-go="shortcuts">Change shortcuts</button>' +
      (s.magicDotEnabled || !dotHere ? '' : '<button type="button" class="qm-res-btn" data-go="quickdot">Turn on Quick Dot</button>') + '</div>';
  b.querySelectorAll('[data-go]').forEach((btn) => btn.addEventListener('click', () => goSettings('general')));
}

// ── Documentation ──────────────────────────────────────────────────────────
// Grouped guides with a search, each opening on a header in its own colour
// with the user's own shortcut for it, numbered steps, phrases to try (click
// to copy), what's good to know, and buttons that go where the guide says.
const DOC_ICONS = {
  spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  // The next nine are the sidebar's own icons (overlay.html nav), so a guide
  // looks like the page it is about.
  mic: { vb: '0 0 20 20', sw: 1.4, body: '<rect x="8" y="2.5" width="4" height="9" rx="2"/><path d="M4.5 9.5C4.5 12.5 7 14.5 10 14.5C13 14.5 15.5 12.5 15.5 9.5"/><line x1="10" y1="14.5" x2="10" y2="17"/><line x1="7" y1="17" x2="13" y2="17"/>' },
  ask: { vb: '0 0 20 20', sw: 1.4, body: '<path d="M3 6C3 4.9 3.9 4 5 4H15C16.1 4 17 4.9 17 6V12C17 13.1 16.1 14 15 14H8L4.5 17V14H5C3.9 14 3 13.1 3 12V6Z"/>' },
  dot: { vb: '0 0 20 20', sw: 1.4, body: '<circle cx="10" cy="10" r="3" fill="currentColor" stroke="none"/><circle cx="10" cy="10" r="6.5"/>' },
  rec: { vb: '0 0 20 20', sw: 1.4, body: '<rect x="3.5" y="5" width="9" height="10" rx="1.5"/><path d="M12.5 8L16.5 5.5V14.5L12.5 12"/>' },
  brain: { vb: '0 0 24 24', sw: 2, body: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3"/>' },
  note: { vb: '0 0 24 24', sw: 1.6, body: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/>' },
  book: { vb: '0 0 20 20', sw: 1.4, body: '<path d="M4 4.5C4 3.95 4.45 3.5 5 3.5H15C15.55 3.5 16 3.95 16 4.5V16.5C16 17.05 15.55 17.5 15 17.5H5C4.45 17.5 4 17.05 4 16.5V4.5Z"/><path d="M4 14H16"/><path d="M7 7.5H13M7 10.5H11"/>' },
  snip: { vb: '0 0 20 20', sw: 1.4, body: '<path d="M7.5 3.5L4.5 8L7.5 12.5M12.5 3.5L15.5 8L12.5 12.5M11.5 4L8.5 16"/>' },
  rules: { vb: '0 0 20 20', sw: 1.4, body: '<path d="M5 16L10 4L15 16M7 12.5H13"/>' },
  cal: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M3 10h18M8 3v4M16 3v4M8 14h3"/>',
  plug: '<path d="M9 7V3M15 7V3M7 7h10v4a5 5 0 0 1-10 0zM12 16v5"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
  clock: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 4v5h-5"/><path d="M12 7.5V12l3 2"/>',
};
const docIcon = (k, size = 18) => {
  const ic = DOC_ICONS[k] || DOC_ICONS.note;
  const vb = ic.vb || '0 0 24 24', sw = ic.sw || 1.8, body = ic.body || ic;
  return `<svg width="${size}" height="${size}" viewBox="${vb}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
};
const I_CHECK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
const I_COPY = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
const I_SEARCH = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>';

/** All the words in a guide, for the search box. Pure. */
export function docText(d) {
  return [d.title, d.lede, d.intro, ...(d.steps || []).flatMap((x) => [x.t, x.d]), ...(d.tryIt || []), ...(d.good || []),
    ...(d.examples || []).flatMap((x) => [x.k, x.v])].join(' ').toLowerCase();
}

async function _myKeys() {
  const out = {};
  try { const s = (await api().getSettings()) || {}; out.shortcut = s.shortcut; out.dictationShortcut = s.dictationShortcut; } catch {}
  try { let p = (await api().getQuickDotPrompts()) || []; if (!Array.isArray(p)) p = p.prompts || []; out.quickdot = (p.find((x) => x && x.shortcut) || {}).shortcut; } catch {}
  return out;
}

// ── Guide illustrations ────────────────────────────────────────────────────
// A short loop at the top of a guide, showing the feature doing its job. Pure
// HTML + CSS (10-help.css, .qm-demo): every element's RESTING style is the
// last frame, and the keyframes only add the earlier ones, so reduced motion
// (which switches the animations off) shows the finished result.
const DEMOS = {
  dictionary: {
    label: 'A misheard name, fixed once and learned',
    html:
      '<div class="qm-demo__app"><div class="qm-demo__bar"><i></i><i></i><i></i><span>Messages</span></div>' +
        '<div class="qm-demo__field">Lunch with <span class="qdx-swap"><span class="qdx-wrong">Pria</span><span class="qdx-right">Priya</span></span> on Friday?<span class="qdx-caret"></span></div>' +
        '<div class="qm-demo__keys"><kbd class="qdx-enter">Enter ↩</kbd></div>' +
      '</div>' +
      '<div class="qm-demo__card qdx-card"><b>Add “Priya” to your dictionary?</b><span class="qdx-btn">Add</span></div>' +
      '<div class="qm-demo__toast qdx-done">✓ Priya is in your dictionary</div>',
  },
  snippets: {
    label: 'Saying a trigger types the whole text',
    html:
      '<div class="qm-demo__pill qsx-pill"><span class="qsx-wave"><i></i><i></i><i></i><i></i><i></i></span><span class="qsx-said">“my address”</span></div>' +
      '<div class="qm-demo__app"><div class="qm-demo__bar"><i></i><i></i><i></i><span>Email</span></div>' +
        '<div class="qm-demo__field qm-demo__field--tall">Please send it to:<br><span class="qsx-out">42 Harbour Street, Apt 5<br>Portland, OR 97201</span></div>' +
      '</div>',
  },
  quickdot: {
    label: 'Select text, click the dot, pick a prompt',
    html:
      '<div class="qm-demo__app"><div class="qm-demo__bar"><i></i><i></i><i></i><span>Slack</span></div>' +
        '<div class="qm-demo__field qkx-field">' +
          '<span class="qkx-swap">' +
            '<span class="qkx-before"><span class="qkx-sel">hey can u send the deck by fri, thx</span><span class="qkx-dot"></span></span>' +
            '<span class="qkx-after">Hi! Could you send the deck over by Friday? Thanks.</span>' +
          '</span>' +
          '<div class="qkx-menu">' +
            `<div class="qkx-item qkx-item--on"><b>Polish</b><kbd>${isMac() ? '⌥1' : 'Alt+1'}</kbd></div>` +
            `<div class="qkx-item"><b>Shorten</b><kbd>${isMac() ? '⌥2' : 'Alt+2'}</kbd></div>` +
            `<div class="qkx-item"><b>Explain</b><kbd>${isMac() ? '⌥3' : 'Alt+3'}</kbd></div>` +
          '</div>' +
        '</div>' +
      '</div>',
  },
  rules: {
    label: 'A rule changes what QuickMind writes',
    html:
      '<div class="qm-demo__rule qrx-rule"><span class="qrx-dot"></span><b>No em dashes</b><span class="qrx-on">On</span></div>' +
      '<div class="qm-demo__app"><div class="qm-demo__bar"><i></i><i></i><i></i><span>Reply</span></div>' +
        '<div class="qm-demo__field qm-demo__field--tall"><span class="qrx-before">Thanks for the update — I’ll send the contract tomorrow — talk soon.</span><span class="qrx-after">Thanks for the update. I’ll send the contract tomorrow, talk soon.</span></div>' +
      '</div>',
  },
};

function docPage(d, keys) {
  const all = docs(), i = all.indexOf(d), prev = all[i - 1], next = all[i + 1];
  const key = d.shortcut ? keys[d.shortcut] : null;
  const keyLbl = { dictationShortcut: 'Hold to dictate', shortcut: 'Your shortcut', quickdot: 'First prompt' }[d.shortcut] || '';
  return (
    // The banner the QuickDot, Snippets and Dictionary pages open with: a soft
    // gradient in the guide's colours, two glow orbs, a pulse-dot eyebrow.
    `<header class="qm-doc-hero" data-tone="${d.tone || 'blue'}">` +
      '<span class="qm-doc-hero__orb qm-doc-hero__orb--a"></span><span class="qm-doc-hero__orb qm-doc-hero__orb--b"></span>' +
      `<span class="qm-doc-hero__icon">${docIcon(d.icon, 22)}</span>` +
      `<div class="qm-doc-hero__txt"><span class="qm-doc-hero__group"><i class="qm-doc-hero__pulse"></i>${esc(d.group || '')}</span><h3>${esc(d.title)}</h3><p>${esc(d.lede)}</p></div>` +
      (d.shortcut ? `<div class="qm-doc-hero__key"><span>${esc(keyLbl)}</span><div>${key ? caps(keycaps(key)) : '<em>Not set</em>'}</div></div>` : '') +
    '</header>' +
    (d.intro ? `<p class="qm-doc-intro">${esc(d.intro)}</p>` : '') +
    (d.demo && DEMOS[d.demo] ? `<figure class="qm-demo" data-demo="${esc(d.demo)}" aria-label="${esc(DEMOS[d.demo].label)}">${DEMOS[d.demo].html}<figcaption>${esc(DEMOS[d.demo].label)}</figcaption></figure>` : '') +
    (d.steps && d.steps.length ? `<section class="qm-doc-sec"><h4>How it works</h4><ol class="qm-doc-steps2">${d.steps.map((st, n) =>
      `<li><span class="qm-doc-num">${n + 1}</span><div><b>${esc(st.t)}</b><p>${esc(st.d)}</p></div></li>`).join('')}</ol></section>` : '') +
    (d.tryIt && d.tryIt.length ? `<section class="qm-doc-sec"><h4>Try saying</h4><div class="qm-doc-try">${d.tryIt.map((t) =>
      `<button type="button" class="qm-doc-chip" data-copy="${esc(t)}" title="Copy"><span>“${esc(t)}”</span>${I_COPY}</button>`).join('')}</div></section>` : '') +
    (d.examples && d.examples.length ? `<section class="qm-doc-sec"><h4>${esc(d.examplesTitle || 'Examples')}</h4><ul class="qm-doc-ex">${d.examples.map((x) =>
      `<li><button type="button" class="qm-doc-ex__row" data-copy="${esc(x.v)}" title="Copy"><span class="qm-doc-ex__k">${esc(x.k)}</span><span class="qm-doc-ex__v">${esc(x.v)}</span>${I_COPY}</button></li>`).join('')}</ul></section>` : '') +
    (d.good && d.good.length ? `<section class="qm-doc-sec"><h4>Good to know</h4><ul class="qm-doc-good">${d.good.map((t) =>
      `<li><span class="qm-doc-good__ic">${I_CHECK}</span><span>${esc(t)}</span></li>`).join('')}</ul></section>` : '') +
    (d.actions && d.actions.length ? `<div class="qm-doc-actions">${d.actions.map((a, n) => a.url
      ? `<button type="button" class="qm-res-btn" data-url="${esc(a.url)}">${esc(a.label)} ↗</button>`
      : `<button type="button" class="qm-res-btn${n === 0 ? ' qm-res-btn--pri' : ''}" data-doc-go="${esc(a.go)}">${esc(a.label)}</button>`).join('')}</div>` : '') +
    '<nav class="qm-doc-pager">' +
      (prev ? `<button type="button" data-doc="${prev.id}"><span>Previous</span><b>← ${esc(prev.title)}</b></button>` : '<span></span>') +
      (next ? `<button type="button" data-doc="${next.id}" class="is-next"><span>Next</span><b>${esc(next.title)} →</b></button>` : '<span></span>') +
    '</nav>' +
    '<div class="qm-doc-help">Still stuck? <button type="button" data-doc-go="support">Send us a message</button> and we’ll reply within a day.</div>'
  );
}

export async function openDocs(startAt) {
  const wrap = document.createElement('div');
  wrap.className = 'qm-docs';
  const groups = [];
  docs().forEach((d) => { if (!groups.includes(d.group)) groups.push(d.group); });
  wrap.innerHTML =
    '<aside class="qm-docs__side">' +
      `<label class="qm-docs__search">${I_SEARCH}<input type="search" placeholder="Search the guides" aria-label="Search the guides"></label>` +
      '<nav class="qm-docs__nav">' + groups.map((g) =>
        `<div class="qm-docs__grp" data-grp="${esc(g)}"><div class="qm-docs__grp-lbl">${esc(g)}</div>` +
        docs().filter((d) => d.group === g).map((d) =>
          `<button type="button" data-doc="${d.id}" data-tone="${d.tone || 'blue'}"><span class="qm-docs__ic">${docIcon(d.icon, 15)}</span><span class="qm-docs__t"><b>${esc(d.title)}</b><span>${esc(d.lede)}</span></span></button>`).join('') +
        '</div>').join('') +
        '<p class="qm-docs__empty" hidden>No guide mentions that. Try another word, or send us a message from the Help page.</p>' +
      '</nav>' +
      '<div class="qm-docs__web">More on the web: <a href="#" data-url="https://tryquickmind.com/features">Features</a> · <a href="#" data-url="https://tryquickmind.com/faq">FAQ</a></div>' +
    '</aside>' +
    '<article class="qm-docs__page" tabindex="-1"></article>';
  const page = wrap.querySelector('.qm-docs__page');
  let keys = {};
  const show = (id) => {
    const d = docs().find((x) => x.id === id) || docs()[0];
    wrap.querySelectorAll('.qm-docs__nav [data-doc]').forEach((b) => b.setAttribute('aria-current', String(b.dataset.doc === d.id)));
    page.classList.remove('is-in');
    page.innerHTML = docPage(d, keys);
    page.dataset.tone = d.tone || 'blue';
    page.scrollTop = 0;
    requestAnimationFrame(() => page.classList.add('is-in'));
    wrap.dataset.current = d.id;
  };
  wrap.addEventListener('click', async (e) => {
    const nav = e.target.closest('[data-doc]');
    if (nav) { show(nav.dataset.doc); return; }
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      try { await navigator.clipboard.writeText(copy.dataset.copy); } catch {}
      copy.classList.add('is-copied');
      const old = copy.querySelector('svg').outerHTML;
      copy.querySelector('svg').outerHTML = I_CHECK;
      setTimeout(() => { copy.classList.remove('is-copied'); const s2 = copy.querySelector('svg'); if (s2) s2.outerHTML = old; }, 1400);
      return;
    }
    const go = e.target.closest('[data-doc-go]');
    if (go) {
      const g = go.dataset.docGo;
      if (g === 'shortcuts') openShortcuts();
      else if (g === 'support') { try { sheet().close(); } catch {} setTimeout(() => { try { document.getElementById('qmTicketDesc')?.focus(); } catch {} }, 50); }
      else goSettings(g);
    }
  });
  const input = wrap.querySelector('.qm-docs__search input');
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    let any = false;
    wrap.querySelectorAll('.qm-docs__nav [data-doc]').forEach((b) => {
      const d = docs().find((x) => x.id === b.dataset.doc);
      const hit = !q || docText(d).includes(q);
      b.hidden = !hit; any = any || hit;
    });
    wrap.querySelectorAll('.qm-docs__grp').forEach((g) => { g.hidden = ![...g.querySelectorAll('[data-doc]')].some((b) => !b.hidden); });
    wrap.querySelector('.qm-docs__empty').hidden = any;
    if (q && any) { const first = wrap.querySelector('.qm-docs__nav [data-doc]:not([hidden])'); if (first && first.dataset.doc !== wrap.dataset.current) show(first.dataset.doc); }
  });
  open('docs', { icon: ICON.docs, title: 'Documentation', sub: 'Everything QuickMind does, and how to use it.' }, wrap);
  show(startAt || docs()[0].id);
  keys = await _myKeys();
  show(wrap.dataset.current);
}

// ── What's new ─────────────────────────────────────────────────────────────
export async function openChangelog() {
  let v = null;
  try { v = await api().getAppVersion(); } catch {}
  open('changelog', { icon: ICON.news, title: 'What’s new', sub: v && v.version ? `You’re on version ${v.version}.` : 'Recent changes to QuickMind.' },
    '<ol class="qm-cl">' + changelogFor(_off()).map((r, i) =>
      `<li class="qm-cl__rel${i === 0 ? ' is-latest' : ''}"><div class="qm-cl__date">${esc(r.date)}${i === 0 ? '<span class="qm-cl__new">Latest</span>' : ''}</div>` +
      `<div class="qm-cl__body"><h3>${esc(r.title)}</h3><ul>${r.items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div></li>`).join('') + '</ol>');
}

// ── System status ──────────────────────────────────────────────────────────
/** One status row's look: 'ok' | 'warn' | 'bad' | 'wait' | 'off'. Pure. */
export function permState(v) {
  if (v === true || v === 'granted' || v === 'authorized') return 'ok';
  if (v === 'not-determined' || v === 'unknown' || v == null) return 'warn';
  return 'bad';
}
export async function openStatus() {
  const mac = isMac();
  const CHECKS = [
    { id: 'api', label: 'QuickMind servers' },
    { id: 'account', label: 'Your account' },
    { id: 'google', label: 'Google' },
    { id: 'mic', label: 'Microphone' },
    ...(mac ? [{ id: 'screen', label: 'Screen recording' }, { id: 'ax', label: 'Accessibility' }] : []),
    { id: 'meetings', label: 'Meeting recording' },
    { id: 'version', label: 'QuickMind app' },
  ];
  const b = open('status', { icon: ICON.status, title: 'System status', sub: 'Checked just now, on this computer.' },
    '<div class="qm-st">' + CHECKS.map((c) => `<div class="qm-st__row" data-st="${c.id}" data-state="wait"><span class="qm-st__dot"></span><div class="qm-st__txt"><b>${esc(c.label)}</b><span>Checking…</span></div><div class="qm-st__act"></div></div>`).join('') + '</div>' +
    '<div class="qm-res-actions"><button type="button" class="qm-res-btn" data-recheck>Check again</button></div>');
  const set = (id, state, text, action) => {
    const r = b.querySelector(`[data-st="${id}"]`);
    if (!r) return;
    r.dataset.state = state;
    r.querySelector('.qm-st__txt span').textContent = text;
    const a = r.querySelector('.qm-st__act');
    a.innerHTML = '';
    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'qm-res-btn qm-res-btn--sm'; btn.textContent = action.label;
      btn.addEventListener('click', action.run);
      a.appendChild(btn);
    }
  };
  b.querySelector('[data-recheck]').addEventListener('click', () => openStatus());

  const jobs = [];
  jobs.push((async () => {
    try {
      const h = await api().getServerHealth();
      if (h && h.ok) set('api', 'ok', `Working normally · answered in ${h.ms} ms`);
      else if (h && h.status === 'degraded') set('api', 'warn', 'Up, but running slowly. Answers may take longer.');
      else set('api', 'bad', `Can’t reach QuickMind (${(h && (h.error || h.status)) || 'no answer'}). Check your internet connection.`);
    } catch { set('api', 'bad', 'Can’t reach QuickMind. Check your internet connection.'); }
  })());
  jobs.push((async () => {
    let user = null, sub = null;
    try { user = await api().getAuthUser(); } catch {}
    try { sub = await api().getSubscription(); } catch {}
    if (!user) return set('account', 'bad', 'Not signed in.');
    const plan = sub && sub.success && sub.subscription ? (sub.subscription.plan || sub.subscription.tier || '') : '';
    set('account', 'ok', `Signed in as ${user.email || user.name || 'you'}${plan ? ` · ${String(plan).charAt(0).toUpperCase() + String(plan).slice(1)} plan` : ''}`);
  })());
  jobs.push((async () => {
    let list = [];
    try { list = (await api().listIntegrations()) || []; } catch {}
    const g = Array.isArray(list) ? list.find((x) => x && x.provider === 'google') : null;
    if (!g) set('google', 'off', 'Not connected. Connect it to use your calendar, send email and save to Drive.', { label: 'Connect', run: () => goSettings('connect') });
    else if (g.needsReconnect) set('google', 'warn', 'Connected, but needs one more permission.', { label: 'Reconnect', run: () => goSettings('connect') });
    else set('google', 'ok', 'Connected: Calendar, sending Gmail, and saving to Drive.');
  })());
  jobs.push((async () => {
    let p = {};
    try { p = (await api().checkPermissions()) || {}; } catch {}
    const fix = (pane) => ({ label: 'Open settings', run: () => { try { api().openPrivacyPane(pane); } catch {} } });
    const mic = permState(p.mic);
    set('mic', mic, mic === 'ok' ? 'Allowed' : 'QuickMind can’t hear you. Allow the microphone to dictate and record meetings.', mic === 'ok' ? null : fix(mac ? 'Privacy_Microphone' : 'Win_Microphone'));
    if (mac) {
      const scr = permState(p.screen);
      set('screen', scr, scr === 'ok' ? 'Allowed' : 'Needed to read your screen and hear the other side of a call.', scr === 'ok' ? null : fix('Privacy_ScreenCapture'));
      const ax = permState(p.accessibility);
      set('ax', ax, ax === 'ok' ? 'Allowed' : 'Needed to type dictation into other apps and read selected text.', ax === 'ok' ? null : fix('Privacy_Accessibility'));
    }
  })());
  jobs.push((async () => {
    let m = null;
    try { m = await api().meetingCheckSupport(); } catch {}
    if (m && m.supported) set('meetings', 'ok', 'Ready. Meetings are transcribed on this computer.');
    else set('meetings', 'warn', (m && m.reason) || 'Couldn’t check meeting recording.');
  })());
  jobs.push((async () => {
    let v = null, u = null;
    try { v = await api().getAppVersion(); } catch {}
    try { u = await api().getUpdateState(); } catch {}
    const ver = v && v.version ? `Version ${v.version}` : 'Version unknown';
    const check = { label: 'Check for updates', run: async (e) => {
      const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Checking…';
      let r = null;
      try { r = await api().checkForUpdate(); } catch {}
      btn.disabled = false;
      btn.textContent = r && r.ok === false ? 'Not available here' : 'Checked';
    } };
    if (u && u.status === 'downloaded') set('version', 'warn', `${ver} · version ${u.version} is ready. Restart QuickMind to finish updating.`);
    else if (u && u.status === 'downloading') set('version', 'wait', `${ver} · downloading ${u.version}${u.percent ? ` (${Math.round(u.percent)}%)` : ''}`);
    else if (u && u.status === 'available') set('version', 'warn', `${ver} · version ${u.version} is available.`, check);
    else set('version', 'ok', `${ver}${v && v.packaged === false ? ' (development build)' : ' · up to date as far as we know'}`, check);
  })());
  await Promise.allSettled(jobs);
}

/** Wire the Resources links. */
export function wireResources(root = document) {
  root.querySelectorAll('.qm-quicklink').forEach((btn) => {
    btn.addEventListener('click', () => {
      const link = btn.dataset.link;
      if (link === 'shortcuts') openShortcuts();
      else if (link === 'docs') openDocs();
      else if (link === 'changelog') openChangelog();
      else if (link === 'status') openStatus();
    });
  });
}

// ── The guides, where people look ─────────────────────────────────────────
// The guides were one link in a side panel under "Share feedback", so
// finding them took Help → Resources → Documentation. Now they are the first
// thing on the Help page, a card each, and every feature page has a "How it
// works" link that opens its own guide.

/** Which guide each feature page links to. The title element it sits beside
 *  is static markup in overlay.html. Exported for the test. */
// Not Dictionary: its "?" was taken off by request. Its guide is the banner's
// "Read the full guide" (GUIDE_BANNERS below) and the Help page.
export const GUIDE_PAGES = [
  { view: 'quickDotView', sel: '.qd-page-title', doc: 'quickdot' },
  { view: 'snippetsView', sel: '.sn-title', doc: 'snippets' },
  { view: 'dictationsView', sel: '.dict-title', doc: 'dictation' },
  { view: 'meetingsView', sel: '.mtg-title', doc: 'meetings' },
  { view: 'tasksView', sel: '.sn-title', doc: 'tasks' },
  { view: 'memoryView', sel: '.atlas-hero__eyebrow', doc: 'memory' },
  { view: 'integrationsView', sel: 'h1', doc: 'google' },
  // Drawn by style.js after load, which calls wireGuideLinks() itself.
  { view: 'styleView', sel: '.sr-title', doc: 'rules', drawn: true },
];

const I_HELP = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.3"/><path d="M12 17h.01"/></svg>';

/** A quiet "?" beside each feature page's title that opens its guide. Idempotent. */
export function wireGuideLinks(root = document) {
  for (const g of GUIDE_PAGES) {
    const title = root.querySelector(`#${g.view} ${g.sel}`);
    if (!title || title.querySelector('.qm-guide-link')) continue;
    const d = docs().find((x) => x.id === g.doc);
    if (!d) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qm-guide-link';
    btn.dataset.tone = d.tone || 'blue';
    btn.dataset.guide = d.id;
    btn.title = `How ${d.title} works`;
    btn.setAttribute('aria-label', `How ${d.title} works`);
    // Guide entry option D: a quiet "?" beside the title, on every feature
    // page, including the ones whose welcome banner also carries the steps.
    btn.innerHTML = '?';
    btn.addEventListener('click', (e) => { e.stopPropagation(); openDocs(d.id); });
    title.appendChild(btn);
  }
}

// The welcome banners that carry their guide's three steps (option D). The
// Rules banner is drawn by style.js, which calls guideBannerHtml itself.
export const GUIDE_BANNERS = [
  { view: 'dictionaryView', banner: '#dvBanner', chips: '.qm-banner__chips', doc: 'dictionary' },
  { view: 'snippetsView', banner: '#snBanner', chips: '.qm-snip__chips', doc: 'snippets' },
  { view: 'tasksView', banner: '#qtBanner', chips: '.qm-snip__chips', doc: 'tasks' },
];

/** The steps row a welcome banner shows: each step's short form. Pure. */
export function guideBannerHtml(docId) {
  const d = docs().find((x) => x.id === docId);
  if (!d || !d.steps || !d.steps.length) return '';
  return `<ol class="qm-banner-steps" data-tone="${esc(d.tone || 'blue')}">${d.steps.slice(0, 3).map((st, n) =>
    `<li><span class="qm-banner-steps__n">${n + 1}</span><div><b>${esc(st.t)}</b>${st.s ? `<span>${esc(st.s)}</span>` : ''}</div></li>`).join('')}</ol>`;
}

/** The "Read the full guide" chip a welcome banner shows. Pure. */
export function guideChipHtml(docId) {
  const d = docs().find((x) => x.id === docId);
  if (!d) return '';
  return `<button type="button" class="qm-banner-guide" data-guide="${esc(d.id)}">${I_HELP}<span>Read the full guide</span></button>`;
}

/** Put the steps and the guide chip into each page's welcome banner. Idempotent. */
export function wireGuideBanners(root = document) {
  for (const g of GUIDE_BANNERS) {
    const banner = root.querySelector(`#${g.view} ${g.banner}`);
    if (!banner || banner.querySelector('.qm-banner-steps')) continue;
    const chips = banner.querySelector(g.chips);
    if (!chips) continue;
    chips.insertAdjacentHTML('beforebegin', guideBannerHtml(g.doc));
    chips.insertAdjacentHTML('beforeend', guideChipHtml(g.doc));
    chips.querySelector('.qm-banner-guide')?.addEventListener('click', (e) => { e.stopPropagation(); openDocs(g.doc); });
  }
}

/** The guide cards and the one search box at the top of the Help page. */
export function renderLearn(root = document) {
  const grid = root.getElementById ? root.getElementById('qmLearnGrid') : root.querySelector('#qmLearnGrid');
  if (!grid) return;
  grid.innerHTML = docs().map((d) =>
    `<button type="button" class="qm-learn__card${d.id === 'start' ? ' qm-learn__card--start' : ''}" data-tone="${d.tone || 'blue'}" data-doc="${d.id}">` +
      '<span class="qm-learn__orb"></span>' +
      `<span class="qm-learn__ic">${docIcon(d.icon, 17)}</span>` +
      `<span class="qm-learn__t"><b>${esc(d.title)}</b><span>${esc(d.lede)}</span></span>` +
    '</button>').join('');
  grid.addEventListener('click', (e) => {
    const card = e.target.closest('[data-doc]');
    if (card) openDocs(card.dataset.doc);
  });
  const all = document.getElementById('qmLearnAll');
  if (all) all.addEventListener('click', () => openDocs());

  // One search for both: the guides and the answers under "Frequently asked".
  const input = document.getElementById('qmHelpSearch');
  const empty = document.getElementById('qmLearnEmpty');
  if (!input) return;
  const filter = () => {
    const q = input.value.trim().toLowerCase();
    let guides = 0, answers = 0;
    grid.querySelectorAll('[data-doc]').forEach((c) => {
      const d = docs().find((x) => x.id === c.dataset.doc);
      const hit = !q || docText(d).includes(q);
      c.hidden = !hit; if (hit) guides++;
    });
    document.querySelectorAll('#qmFaqList .qm-faq-item').forEach((f) => {
      const hit = !q || f.textContent.toLowerCase().includes(q);
      f.hidden = !hit; if (hit) answers++;
      // Open a matching answer, so the search result is the answer itself.
      f.classList.toggle('is-open', !!q && hit);
    });
    // Only answers matched: step the empty guide section out of the way, so
    // the answer is what sits under the search box.
    const learn = document.getElementById('qmLearn');
    if (learn) learn.hidden = !!q && guides === 0 && answers > 0;
    if (empty) empty.hidden = !q || guides + answers > 0;
  };
  input.addEventListener('input', filter);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = grid.querySelector('[data-doc]:not([hidden])');
      if (first) openDocs(first.dataset.doc);
    } else if (e.key === 'Escape' && input.value) {
      input.value = ''; filter();
    }
  });
}
