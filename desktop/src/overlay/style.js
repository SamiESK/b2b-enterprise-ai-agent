/* ══ STYLE & RULES VIEW ══
 * Two tabs under one nav item ("Styles & Rules"):
 *   • Styles — per-context tone presets (unchanged).
 *   • Rules  — plain-language writing instructions QuickMind follows everywhere.
 * Both persist via saveSettings (synced across devices like styleSettings).
 */
import { $, showOk, toastName } from './utils.js';
import { setNavCount } from './nav-counts.js';
import { guideBannerHtml, guideChipHtml, openDocs, wireGuideLinks } from './help-resources.js';

// ── Plan gate: custom rules are Pro/Max only ─────────────────────────────────
// Mirrors the Import banner. Reads window.__qmPlan (cached by other screens);
// fetches once if unknown. Fails OPEN — unknown plan shows the normal UI.
function _rulesLocked() {
  return !!(window.__qmPlan && window.__qmPlan.rules === false);
}
function _ensurePlan(cb) {
  if (window.__qmPlan !== undefined) { cb(); return; }
  window.electronAPI.getSubscription()
    .then(r => { window.__qmPlan = (r && (r.subscription || r)) || null; })
    .catch(() => { window.__qmPlan = window.__qmPlan || null; })
    .finally(cb);
}
const RULES_LOCK_HTML =
  '<div style="padding:16px 18px;border:1px solid var(--ac-bdr);background:var(--ac-bg);border-radius:12px;font-size:13px;line-height:1.55;color:var(--t1);">'
  + '<strong>Custom rules are a Pro feature.</strong><br>'
  + 'Teach QuickMind how to respond and write for you &mdash; your tone, punctuation, sign-offs, what to call you &mdash; and it follows them on every response, in every app. Available on Pro and Max. Upgrade in Account &rarr; Subscription.'
  + '</div>';

// ── Context definitions ──
const CONTEXTS = [
  {
    id: 'personal',
    label: 'Personal messages',
    grad: 'grad-personal',
    orbTR: 'rgba(110,231,183,0.32)',
    orbBL: 'rgba(244,114,182,0.22)',
    title: 'Speak the way you <em>text</em>.',
    body: 'How QuickMind sounds when you message friends and family. Set how casual you want to be in WhatsApp, iMessage, Telegram, and other personal apps — once, and it sticks.',
    preview: 'bubble',
    presets: [
      { id: 'formal',      name: 'Formal',      rule: 'Caps + Punctuation' },
      { id: 'casual',      name: 'Casual',      rule: 'Caps + Less punctuation' },
      { id: 'very_casual', name: 'very casual',  rule: 'No caps + Less punctuation' },
    ],
  },
  {
    id: 'work',
    label: 'Work messages',
    grad: 'grad-work',
    orbTR: 'rgba(37,99,235,0.32)',
    orbBL: 'rgba(167,139,250,0.22)',
    title: 'Sound the way you <em>work</em>.',
    body: 'How QuickMind writes when you’re in Slack, Teams, Discord, or any other workplace messenger. Pick a tone that matches your team’s culture.',
    preview: 'work',
    presets: [
      { id: 'formal',   name: 'Formal',    rule: 'Caps + Punctuation' },
      { id: 'casual',   name: 'Casual',    rule: 'Caps + Less punctuation' },
      { id: 'excited',  name: 'Excited!',  rule: 'More exclamations' },
    ],
  },
  {
    id: 'email',
    label: 'Email',
    grad: 'grad-email',
    orbTR: 'rgba(251,146,60,0.30)',
    orbBL: 'rgba(37,99,235,0.22)',
    title: 'Write email the way <em>you</em> write.',
    body: 'How QuickMind composes in Gmail, Outlook, and Apple Mail — from formal greetings to easy signoffs. Greetings, line breaks, and signoff style stay consistent.',
    preview: 'email',
    presets: [
      { id: 'formal',   name: 'Formal',    rule: 'Caps + Punctuation' },
      { id: 'casual',   name: 'Casual',    rule: 'Caps + Less punctuation' },
      { id: 'excited',  name: 'Excited!',  rule: 'More exclamations' },
    ],
  },
  {
    id: 'other',
    label: 'Other apps',
    grad: 'grad-other',
    orbTR: 'rgba(110,231,183,0.30)',
    orbBL: 'rgba(167,139,250,0.22)',
    title: 'Everywhere <em>else</em> QuickMind shows up.',
    body: 'The fallback style — applies in notes, docs, prompts, and anywhere that isn’t email or chat. Default tone for the rest of your day.',
    preview: 'note',
    presets: [
      { id: 'formal',   name: 'Formal',    rule: 'Caps + Punctuation' },
      { id: 'casual',   name: 'Casual',    rule: 'Caps + Less punctuation' },
      { id: 'excited',  name: 'Excited!',  rule: 'More exclamations' },
    ],
  },
  {
    id: 'cleanup',
    label: 'Auto Cleanup',
    grad: 'grad-cleanup',
    orbTR: 'rgba(167,139,250,0.34)',
    orbBL: 'rgba(110,231,183,0.24)',
    title: 'Tidy your dictation <em>before</em> it lands.',
    body: 'How much QuickMind cleans up what you say — from leaving every “um” in place to rewriting for brevity. Your original is always one click away.',
    preview: 'cleanup',
    presetLabel: 'Cleanup level',
    presets: [
      { id: 'none',   name: 'None',   rule: 'Word-for-word, keeps every “um”.' },
      { id: 'light',  name: 'Light',  rule: 'Fillers, stutters & sentence breaks — instant, no AI.' },
      { id: 'medium', name: 'Medium', rule: 'AI formatting — paragraphs, lists, emails & structure.' },
      { id: 'high',   name: 'High',   rule: 'Rewrites for brevity and polish.' },
    ],
  },
];

// ── Preview content per context × preset ──
const _esc = s => { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML; };
const _escAttr = s => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const PREVIEW_VARIANTS = {
  personal: {
    formal:      "Hey, are you free for lunch tomorrow? Let's do 12 if that works for you.",
    casual:      "Hey, are you free for lunch tomorrow? Let's do 12 if that works for you",
    very_casual: "hey, are you free for lunch tomorrow? let's do 12 if that works for you",
  },
  work: {
    formal:  "Hey, if you're free, let's chat about the great results.",
    casual:  "Hey, if you're free, let's chat about the great results",
    excited: "Hey, if you're free, let's chat about the great results!",
  },
  email: {
    formal:  { greet: 'Hi Alex,', body: 'It was great talking with you today. Looking forward to our next chat.', sign: 'Best,\nMary' },
    casual:  { greet: 'Hi Alex,', body: 'It was great talking with you today. Looking forward to our next chat',  sign: 'Best,\nMary' },
    excited: { greet: 'Hi Alex,', body: 'It was great talking with you today! Looking forward to our next chat!', sign: 'Best,\nMary' },
  },
  other: {
    formal:  "So far, I'm enjoying the new workout routine. Excited for tomorrow's workout, especially after a full night of rest.",
    casual:  "So far, I'm enjoying the new workout routine. Excited for tomorrow's workout, especially after a full night of rest",
    excited: "So far, I'm enjoying the new workout routine! Excited for tomorrow's workout, especially after a full night of rest!",
  },
  cleanup: {
    none:   "um so there's like three things i need to grab, uh, milk eggs and then bread, oh and we should leave earlier you know, there might be traffic",
    light:  "So there's three things I need to grab — milk, eggs, and bread. Oh, and we should leave earlier, there might be traffic.",
    medium: "There are three things I need to grab:\n\n1. Milk\n2. Eggs\n3. Bread\n\nAlso, we should leave earlier — there might be traffic.",
    high:   "Three things to grab: milk, eggs, bread. Let's leave early to beat traffic.",
  },
};

function _renderPreview(ctxId, presetId) {
  const variants = PREVIEW_VARIANTS[ctxId] || {};
  const data = variants[presetId] ?? variants[Object.keys(variants)[0]] ?? '';

  if (ctxId === 'work') {
    return `<div class="pv-work"><div class="pv-work__avatar">S</div><div class="pv-work__col"><div class="pv-work__head"><span class="pv-work__name">Sami Khan</span><span class="pv-work__time">9:45 AM</span></div><div class="pv-work__text">${_esc(data)}</div></div></div>`;
  }
  if (ctxId === 'email') {
    const subject = 'Quick chat';
    const body = `${data.greet}\n\n${data.body}\n\n${data.sign}`;
    return `<div class="pv-email"><div class="pv-email__head"><span>Subject: <span class="pv-email__subject">${_esc(subject)}</span></span></div><p class="pv-email__body">${_esc(body)}</p></div>`;
  }
  const cls = presetId === 'none' ? 'pv-note pv-note--raw' : 'pv-note';
  return `<p class="${cls}">${_esc(data)}</p>`;
}

// ── Inline icons ──
const ICON_SPARKLE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M12 3l1.6 4.8L18 9.4l-4.4 1.6L12 16l-1.6-4.9L6 9.4l4.4-1.6L12 3z" fill="currentColor"/><path d="M19 14l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2z" fill="currentColor" opacity="0.7"/></svg>';
const ICON_SEARCH  = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>';
const ICON_PLUS    = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
// Same paths as Dictionary/Snippets' edit + delete icons (dv-word-act-edit/del,
// sn-item-act-edit/del) — Rules used its own custom icons before; matching them
// exactly keeps every list in Settings visually consistent.
const ICON_EDIT    = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>';
const ICON_TRASH   = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/></svg>';
const ICON_X       = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

// Example rules used in the explainer banner chips (click → prefill the Add modal).
// A mix of the two kinds: how the AI RESPONDS to you, and how it WRITES for you.
const RULE_EXAMPLES = [
  { name: 'Always be concise', instructions: 'Keep your responses short and direct. Answer first, explain only if asked. No preamble, no filler, no restating my question back to me.' },
  { name: 'Match my tone', instructions: 'Mirror how casual or formal I am in the moment. Do not default to a stiff, professional register when I am being relaxed, and do not get chummy when I am being serious.' },
  { name: 'Don’t sound like AI', instructions: 'Write like a real person, not an assistant. Drop the hedging and filler phrases (“it’s worth noting”, “I hope this helps”, “great question”), skip the buzzwords, and never open with a summary of what I just asked.' },
  { name: 'No em dashes', instructions: 'Never use em dashes or en dashes. Use a comma, a period, or parentheses instead. They read as AI-written, and I want it to sound like me.' },
  { name: 'Use British spelling', instructions: 'Always write in British English, spelling and vocabulary (colour, organise, whilst). Never use American spellings.' },
  { name: 'Sign off with my name', instructions: 'End emails with a short, friendly closing line followed by my first name. Never use stiff signoffs like “Best regards” or “Sincerely”.' },
];

// ── State ──
let _activeTab = 'styles';   // 'styles' | 'rules'
let _activeCtx = 'personal';
const _selections = {};
let _loaded = false;

let _rules = [];
let _rulesLoaded = false;
let _ruleSearch = '';
let _bannerDismissed = false;

function _uid() { return 'rule_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

function _relTime(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 45) return 'Added just now';
  const m = Math.floor(s / 60); if (m < 60) return `Added ${m}m ago`;
  const h = Math.floor(m / 60); if (h < 24) return `Added ${h}h ago`;
  const d = Math.floor(h / 24); if (d === 1) return 'Added 1 day ago'; if (d < 7) return `Added ${d} days ago`;
  const w = Math.floor(d / 7); if (w === 1) return 'Added 1 week ago'; if (w < 5) return `Added ${w} weeks ago`;
  const mo = Math.floor(d / 30); return mo <= 1 ? 'Added 1 month ago' : `Added ${mo} months ago`;
}

// ── Styles persistence ──
function _initSelections() {
  for (const ctx of CONTEXTS) {
    if (!_selections[ctx.id]) {
      _selections[ctx.id] = ctx.id === 'cleanup' ? 'medium' : 'formal';
    }
  }
}
async function _loadSelections() {
  if (_loaded) return;
  try {
    const settings = await window.electronAPI.getSettings();
    const saved = settings?.styleSettings || {};
    let missing = false;
    for (const ctx of CONTEXTS) {
      if (saved[ctx.id] && ctx.presets.some(p => p.id === saved[ctx.id])) {
        _selections[ctx.id] = saved[ctx.id];
      } else {
        missing = true;   // no saved value for this category → its UI default stands
      }
    }
    // Persist the defaults so "what you see is what applies": an unset category
    // showed its default ("Formal") but resolved to null server-side (→ neutral),
    // so the shown preset never took effect until explicitly clicked.
    if (missing) _saveSelections();
    _loaded = true;
  } catch { /* defaults stand */ }
}
function _saveSelections() {
  try { window.electronAPI.saveSettings({ styleSettings: { ..._selections } }); } catch {}
}
function _getPresetLabel(ctxId) {
  const ctx = CONTEXTS.find(c => c.id === ctxId);
  if (!ctx) return '';
  const preset = ctx.presets.find(p => p.id === _selections[ctxId]);
  return preset ? preset.name : '';
}

// ── Rules persistence ──
async function _loadRules() {
  // Re-read every time the view opens (no early-return on _rulesLoaded): rules can
  // be changed from the Memory map too (forgetting a rule card removes it there),
  // so the tab must reflect the latest settings.writingRules, not a stale snapshot.
  try {
    const settings = await window.electronAPI.getSettings();
    const saved = settings?.writingRules;
    if (Array.isArray(saved)) {
      _rules = saved
        .filter(r => r && r.name && r.instructions)
        .map(r => ({ id: r.id || _uid(), name: String(r.name), instructions: String(r.instructions), addedAt: Number(r.addedAt) || Date.now() }));
    } else {
      _rules = [];
    }
    _rulesLoaded = true;
    // A save moves the sidebar count through main (nav-counts.js); a load
    // that finds something else changed them moves it here.
    setNavCount('navCountRules', _rules.length);
  } catch { /* defaults stand */ }
}
function _saveRules() {
  try { window.electronAPI.saveSettings({ writingRules: _rules.map(r => ({ ...r })) }); } catch {}
}

// ════════════════════════════════════════════════════════════════════════════
// Render — header + tabs, then the active tab's panel
// ════════════════════════════════════════════════════════════════════════════
function _render() {
  const container = $('styleViewContent');
  if (!container) return;

  // Header row (title + Add Rule) and tabs row (Styles/Rules + search) mirror
  // Dictionary/Snippets: the "Add" action sits beside the page title, and the
  // search box sits beside the tabs — not stacked as its own full-width row.
  const addBtnHtml = _activeTab === 'rules'
    ? `<button class="rl-add" id="rlAdd">${ICON_PLUS}<span>Add Rule</span></button>`
    : '';
  const searchHtml = _activeTab === 'rules'
    ? `<div class="rl-search">
        ${ICON_SEARCH}
        <input id="rlSearch" type="text" placeholder="Search rules…" value="${_escAttr(_ruleSearch)}" spellcheck="false">
      </div>`
    : '';

  container.innerHTML = `
    <div class="style-page">
      <div class="sr-head-row">
        <div class="style-head">
          <span class="style-head__eyebrow sr-eyebrow">Personalize</span>
          <h1 class="style-head__title sr-title">Styles &amp; Rules</h1>
        </div>
        ${addBtnHtml}
      </div>
      <div class="sr-tabs-row">
        <div class="sr-tabs" role="tablist">
          <button class="sr-tab" role="tab" data-tab="styles" aria-selected="${_activeTab === 'styles'}">Styles</button>
          <button class="sr-tab" role="tab" data-tab="rules" aria-selected="${_activeTab === 'rules'}">Rules</button>
        </div>
        ${searchHtml}
      </div>
      <div id="srTabPanel"></div>
    </div>`;
  // The quiet "?" beside the title (help-resources.js GUIDE_PAGES): this page
  // draws its own title, so it puts the "?" back each time it does.
  try { wireGuideLinks(container.ownerDocument || document); } catch {}

  container.querySelectorAll('.sr-tab[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (_activeTab === btn.dataset.tab) return;
      _activeTab = btn.dataset.tab;
      _render();
    });
  });

  const panel = container.querySelector('#srTabPanel');
  if (_activeTab === 'rules') {
    container.querySelector('#rlAdd')?.addEventListener('click', () => _openRuleModal(null));
    const search = container.querySelector('#rlSearch');
    if (search) {
      search.addEventListener('input', () => {
        _ruleSearch = search.value;
        _renderRulesTab(panel);
      });
    }
    _renderRulesTab(panel);
  } else {
    _renderStylesTab(panel);
  }
}

// ── Styles tab (rail + detail) ──
function _renderStylesTab(panel) {
  const ctx = CONTEXTS.find(c => c.id === _activeCtx) || CONTEXTS[0];

  let railHtml = '<div class="style-rail__group">';
  for (const c of CONTEXTS) {
    if (c.id === 'cleanup') railHtml += '</div><div class="style-rail__divider"></div>';
    const active = c.id === _activeCtx ? ' is-active' : '';
    railHtml += `
      <button class="rail-item${active}" data-ctx="${c.id}">
        <div class="rail-item__row">
          <span class="rail-item__label">${c.label}</span>
        </div>
        <span class="rail-item__current">Currently · ${_getPresetLabel(c.id)}</span>
      </button>`;
  }

  const bannerHtml = `
    <div class="style-banner ${ctx.grad}">
      <span class="style-banner__orb style-banner__orb--tr" style="background: radial-gradient(circle, ${ctx.orbTR}, transparent 70%);"></span>
      <span class="style-banner__orb style-banner__orb--bl" style="background: radial-gradient(circle, ${ctx.orbBL}, transparent 70%);"></span>
      <div class="style-banner__copy">
        <div class="style-banner__titlerow"><h2 class="style-banner__title">${ctx.title}</h2></div>
        <p class="style-banner__body">${ctx.body}</p>
      </div>
    </div>`;

  const previewHtml = `<div class="preview-surface"><div class="inner">${_renderPreview(ctx.id, _selections[ctx.id])}</div></div>`;

  const presetLabel = ctx.presetLabel || 'Style preset';
  let presetsHtml = `<div class="preset-group"><span class="preset-group__label">${presetLabel}</span><div class="preset-list">`;
  for (const p of ctx.presets) {
    const active = _selections[ctx.id] === p.id ? ' is-active' : '';
    presetsHtml += `
        <button class="preset-row${active}" data-preset="${p.id}">
          <span class="preset-row__radio"></span>
          <span class="preset-row__main">
            <span class="preset-row__name">${p.name}</span>
            <span class="preset-row__rule">${p.rule}</span>
          </span>
        </button>`;
  }
  presetsHtml += '</div></div>';

  panel.innerHTML = `
    <div class="style-body">
      <aside class="style-rail">${railHtml}</aside>
      <main class="style-detail">
        <div class="style-detail__inner">${bannerHtml}${previewHtml}${presetsHtml}</div>
      </main>
    </div>`;

  panel.querySelectorAll('.rail-item[data-ctx]').forEach(btn => {
    btn.addEventListener('click', () => { _activeCtx = btn.dataset.ctx; _renderStylesTab(panel); });
  });
  panel.querySelectorAll('.preset-row[data-preset]').forEach(btn => {
    btn.addEventListener('click', () => { _selections[_activeCtx] = btn.dataset.preset; _saveSelections(); _renderStylesTab(panel); });
  });
}

// ── Rules tab ──
function _renderRulesTab(panel) {
  // Plan gate — Free sees the lock banner instead of the rules UI. If the plan
  // isn't known yet, fetch it once and re-render (optimistically shows normal UI
  // until confirmed Free, so a Pro user never flashes a lock).
  if (window.__qmPlan === undefined) { _ensurePlan(() => _renderRulesTab(panel)); }
  if (_rulesLocked()) {
    // Keep the intro banner the user likes, then the Pro lock banner under it.
    const lchips = RULE_EXAMPLES.map((ex, i) =>
      `<button class="rl-chip" data-example="${i}">${_esc(ex.name)}</button>`).join('');
    panel.innerHTML = `
      <div class="rl-banner">
        <span class="rl-banner__orb rl-banner__orb--1"></span>
        <span class="rl-banner__orb rl-banner__orb--2"></span>
        <div class="rl-banner__head">
          <h2 class="rl-banner__title">${ICON_SPARKLE} The rules QuickMind follows.</h2>
          <p class="rl-banner__body">Plain-language instructions you give once — <b>QuickMind follows them every time</b>, both in how it <b>responds to you</b> (be concise, your tone, what to call you) and how it <b>writes for you</b> (style, punctuation, signoffs), in every app it can reach.</p>
        </div>
        ${guideBannerHtml('rules')}
        <div class="rl-banner__chips">
          <button class="rl-banner__add" id="rlBannerAdd">${ICON_PLUS}<span>Add new rule</span></button>
          ${lchips}
          ${guideChipHtml('rules')}
        </div>
      </div>
      <div style="margin-top:14px;">${RULES_LOCK_HTML}</div>`;
    // The banner's add/chips route through the guarded modal → upgrade prompt.
    panel.querySelector('#rlBannerAdd')?.addEventListener('click', () => _openRuleModal(null));
    panel.querySelector('.qm-banner-guide')?.addEventListener('click', () => openDocs('rules'));
    panel.querySelectorAll('.rl-chip[data-example]').forEach(btn =>
      btn.addEventListener('click', () => _openRuleModal({ ...RULE_EXAMPLES[+btn.dataset.example] })));
    const add = document.getElementById('rlAdd');
    if (add) { add.style.pointerEvents = 'none'; add.style.opacity = '0.4'; add.title = 'Custom rules are a Pro feature'; }
    return;
  }
  const q = _ruleSearch.trim().toLowerCase();
  const filtered = q
    ? _rules.filter(r => (r.name + ' ' + r.instructions).toLowerCase().includes(q))
    : _rules.slice();

  // Search box + Add Rule button now live in the shared header (see _render()),
  // beside the title and tabs — matching Dictionary/Snippets. Only the list
  // itself (banner, rows) is re-rendered here on search input / row actions.
  let html = '';

  if (!q && !_bannerDismissed) {
    const chips = RULE_EXAMPLES.map((ex, i) =>
      `<button class="rl-chip" data-example="${i}">${_esc(ex.name)}</button>`).join('');
    html += `
    <div class="rl-banner">
      <span class="rl-banner__orb rl-banner__orb--1"></span>
      <span class="rl-banner__orb rl-banner__orb--2"></span>
      <button class="rl-banner__dismiss" id="rlBannerDismiss" title="Dismiss">${ICON_X}</button>
      <div class="rl-banner__head">
        <h2 class="rl-banner__title">${ICON_SPARKLE} The rules QuickMind follows.</h2>
        <p class="rl-banner__body">Plain-language instructions you give once — <b>QuickMind follows them every time</b>, both in how it <b>responds to you</b> (be concise, your tone, what to call you) and how it <b>writes for you</b> (style, punctuation, signoffs), in every app it can reach.</p>
      </div>
      ${guideBannerHtml('rules')}
      <div class="rl-banner__chips">
        <button class="rl-banner__add" id="rlBannerAdd">${ICON_PLUS}<span>Add new rule</span></button>
        ${chips}
        ${guideChipHtml('rules')}
      </div>
    </div>`;
  }

  if (filtered.length === 0) {
    html += q
      ? `<div class="rl-noresults">No rules match “${_esc(_ruleSearch.trim())}”.</div>`
      : `<div class="rl-noresults">No rules yet. Add one and QuickMind will follow it every time it writes for you.</div>`;
  } else {
    const rows = filtered.map((r, i) => {
      const divider = i < filtered.length - 1 ? '<div class="rl-list__divider"></div>' : '';
      return `
        <div class="rl-row" data-id="${r.id}">
          <span class="rl-row__icon">${ICON_SPARKLE}</span>
          <div class="rl-row__text">
            <span class="rl-row__name">${_esc(r.name)}${r.appScope ? `<span class="rl-row__scope">${_esc(r.appScope.charAt(0).toUpperCase() + r.appScope.slice(1))} only</span>` : ''}</span>
            <span class="rl-row__instructions">${_esc(r.instructions)}</span>
          </div>
          <span class="rl-row__time">${_relTime(r.addedAt)}</span>
          <div class="rl-row__actions">
            <button class="rl-row__btn" data-edit="${r.id}" title="Edit">${ICON_EDIT}</button>
            <button class="rl-row__btn rl-row__btn--danger" data-del="${r.id}" title="Delete">${ICON_TRASH}</button>
          </div>
        </div>${divider}`;
    }).join('');
    html += `<div class="rl-list">${rows}</div>`;
  }

  panel.innerHTML = html;

  panel.querySelector('#rlBannerAdd')?.addEventListener('click', () => _openRuleModal(null));
  panel.querySelector('.qm-banner-guide')?.addEventListener('click', () => openDocs('rules'));
  panel.querySelector('#rlBannerDismiss')?.addEventListener('click', () => { _bannerDismissed = true; _renderRulesTab(panel); });
  panel.querySelectorAll('.rl-chip[data-example]').forEach(btn => {
    btn.addEventListener('click', () => _openRuleModal({ ...RULE_EXAMPLES[+btn.dataset.example] }));
  });

  // No whole-row click-to-edit — matches Dictionary/Snippets, where only the
  // explicit Edit/Delete icon buttons are clickable. A whole-row handler here
  // used to compete with the small delete button: a click that missed the
  // button by a pixel or two fell through to the row and opened Edit instead
  // of deleting, which is what made delete feel "hard to click".
  panel.querySelectorAll('[data-edit]').forEach(btn => {
    btn.addEventListener('click', (e) => { e.stopPropagation(); const r = _rules.find(x => x.id === btn.dataset.edit); if (r) _openRuleModal(r); });
  });
  panel.querySelectorAll('[data-del]').forEach(btn => {
    btn.addEventListener('click', (e) => { e.stopPropagation(); const r = _rules.find(x => x.id === btn.dataset.del); if (r) _openDeleteModal(r); });
  });
}

// ── Modals ──
// Blur the app behind the modal — same mechanism as the Snippets / Dictionary /
// QuickDot create dialogs (a `qd-blurred` class on .main + .sidebar).
function _setAppBlur(on) {
  ['.main', '.sidebar'].forEach(sel => {
    const el = document.querySelector(sel);
    if (el) el.classList.toggle('qd-blurred', on);
  });
}
function _closeModal() {
  document.querySelectorAll('.rl-modal-backdrop').forEach(el => el.remove());
  document.removeEventListener('keydown', _onModalKey);
  _setAppBlur(false);
}
function _onModalKey(e) {
  if (e.key === 'Escape') { _closeModal(); }
}

// Add (rule=null), prefill from an example, or Edit (rule has an id).
function _openRuleModal(rule) {
  if (_rulesLocked()) {
    showOk('Custom rules are a Pro feature. Upgrade to Pro or Max in Account → Subscription.');
    return;
  }
  _closeModal();
  const isEdit = !!(rule && rule.id);
  const name = rule?.name || '';
  const instructions = rule?.instructions || '';

  const backdrop = document.createElement('div');
  backdrop.className = 'rl-modal-backdrop';
  backdrop.innerHTML = `
    <div class="rl-modal rl-modal--edit" role="dialog" aria-modal="true">
      <div class="rl-modal__head">
        <h3 class="rl-modal__title">${isEdit ? 'Edit rule' : 'Add rule'}</h3>
        <button class="rl-modal__close" data-close>${ICON_X}</button>
      </div>
      <div class="rl-field">
        <label class="rl-field__label">Name</label>
        <input class="rl-field__input" id="rlName" type="text" placeholder="e.g. Use British spelling" value="${_escAttr(name)}" maxlength="80">
      </div>
      <div class="rl-field">
        <label class="rl-field__label">Instructions</label>
        <textarea class="rl-field__textarea" id="rlInstr" placeholder="Describe the rule in plain language — e.g. “Always be concise,” “Match my tone,” or “Use British spelling.”">${_esc(instructions)}</textarea>
        <span class="rl-field__hint">${ICON_SPARKLE} QuickMind follows this every time it responds to you and writes for you.</span>
      </div>
      <div class="rl-modal__actions">
        <button class="rl-btn rl-btn--ghost" data-close>Cancel</button>
        <button class="rl-btn rl-btn--primary" id="rlSave" disabled>${isEdit ? 'Save changes' : 'Add rule'}</button>
      </div>
    </div>`;
  document.body.appendChild(backdrop);
  _setAppBlur(true);
  document.addEventListener('keydown', _onModalKey);

  const nameEl = backdrop.querySelector('#rlName');
  const instrEl = backdrop.querySelector('#rlInstr');
  const saveEl = backdrop.querySelector('#rlSave');
  const sync = () => { saveEl.disabled = !(nameEl.value.trim() && instrEl.value.trim()); };
  nameEl.addEventListener('input', sync);
  instrEl.addEventListener('input', sync);
  sync();

  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) _closeModal(); });
  backdrop.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', _closeModal));

  const commit = () => {
    const n = nameEl.value.trim(), instr = instrEl.value.trim();
    if (!n || !instr) return;
    if (isEdit) {
      const r = _rules.find(x => x.id === rule.id);
      if (r) { r.name = n; r.instructions = instr; }
    } else {
      _rules.unshift({ id: _uid(), name: n, instructions: instr, addedAt: Date.now() });
    }
    _saveRules();
    _closeModal();
    _render();
  };
  saveEl.addEventListener('click', commit);
  // Cmd/Ctrl+Enter to save from the textarea.
  instrEl.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); if (!saveEl.disabled) commit(); } });

  setTimeout(() => nameEl.focus(), 30);
}

function _openDeleteModal(rule) {
  _closeModal();
  const backdrop = document.createElement('div');
  backdrop.className = 'rl-modal-backdrop';
  backdrop.innerHTML = `
    <div class="rl-modal rl-modal--delete" role="dialog" aria-modal="true">
      <div class="rl-modal__head">
        <h3 class="rl-modal__title">Delete rule</h3>
        <button class="rl-modal__close" data-close>${ICON_X}</button>
      </div>
      <p class="rl-modal__body">Delete <b>${_esc(rule.name)}</b>? QuickMind will stop following this rule. This can’t be undone.</p>
      <div class="rl-modal__actions">
        <button class="rl-btn rl-btn--ghost" data-close>Cancel</button>
        <button class="rl-btn rl-btn--danger" id="rlConfirmDel">Delete</button>
      </div>
    </div>`;
  document.body.appendChild(backdrop);
  _setAppBlur(true);
  document.addEventListener('keydown', _onModalKey);

  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) _closeModal(); });
  backdrop.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', _closeModal));
  backdrop.querySelector('#rlConfirmDel').addEventListener('click', () => {
    _rules = _rules.filter(x => x.id !== rule.id);
    _saveRules();
    _closeModal();
    _render();
    showOk(rule.name ? `Deleted "${toastName(rule.name)}"` : 'Rule deleted');
  });
}

// ── Public init ──
// tab: optional 'styles' | 'rules' — forces which sub-tab is active on open
// (used when a chat rule-action card is clicked, so the user lands on Rules
// instead of the default Styles tab).
window._qm_loadStyleView = function (tab) {
  if (tab === 'rules' || tab === 'styles') _activeTab = tab;
  _initSelections();
  _render();
  _loadSelections().then(() => _render());
  _loadRules().then(() => _render());
};

// Jump straight to the Rules tab, whether or not Styles & Rules is already the
// active view — re-renders and re-reads settings.writingRules either way, so a
// rule just created/updated/deleted via chat shows up without a manual re-visit.
window._qm_openRulesTab = function () {
  window._qm_loadStyleView('rules');
};
