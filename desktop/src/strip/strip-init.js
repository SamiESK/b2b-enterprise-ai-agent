import { applySettings, setCFG, DEFAULT_SETTINGS, setActiveConversationId, setConversation, setActiveImportedId, setActiveImportedTitle, setActiveImportedSource, conversation, viewMode } from './state.js';
import { convThread, cmdInput } from './elements.js';
import { STRIP_MODE, setStripMode, applyStripMode, adjustHeight } from './fade.js';
import { renderConvThread } from './conv-renderer.js';
import { renderAppContext } from './app-context.js';
import { loadHistoryList, updateThreadIndicator } from './history.js';
import { updateActiveConvoBar } from './conversation-viewer.js';
import { loadThemeFromStore } from './theme.js';
import { pickGreeting } from './greeting.js';
import { takesMouse } from './takes-mouse.js';

let _greetName = null;
let _greetLast = '';

window._qm_refreshGreeting = function () {
  const el = document.getElementById('stripGreeting');
  if (!el) return;
  const write = () => {
    let line = pickGreeting(_greetName);
    if (line === _greetLast) line = pickGreeting(_greetName);
    _greetLast = line;
    el.textContent = line;
  };
  if (_greetName !== null) { write(); return; }
  write();
  window.stripAPI.getSettings()
    .then((s) => { _greetName = (s && s.userName) || ''; write(); })
    .catch(() => { _greetName = ''; });
};

async function init() {
  loadThemeFromStore().catch(() => {});

  let vadSilMs = 1800;
  window._qm_voiceMode = 'hands-free';
  try {
    const settings = await window.stripAPI.getSettings();
    vadSilMs = settings.vadSilenceMs || 1800;
  } catch {}
  window._vadSilMs = vadSilMs;

  try {
    const stripSettings = await window.stripAPI.getStripSettings();
    applySettings(stripSettings);
  } catch {}

  try {
    const dbActive = await window.stripAPI.getConvActive();
    if (dbActive && dbActive.conversationId) {
      setActiveConversationId(dbActive.conversationId);
      if (Array.isArray(dbActive.messages) && dbActive.messages.length > 0) {
        setConversation(dbActive.messages);
        updateThreadIndicator();
        renderConvThread();
      }
    } else {
      const active = await window.stripAPI.getActiveConversation();
      if (active && active.id) {
        setConversation(active.conversationHistory || []);
        setActiveImportedId(active.id);
        setActiveImportedTitle(active.title || '');
        setActiveImportedSource(active.source || '');
        updateActiveConvoBar();
        renderConvThread();
      }
    }
  } catch {}

  if (conversation.length > 0 && convThread.children.length > 0) {
    setStripMode(STRIP_MODE.OPEN);
  }
  if (typeof window._qm_setState === 'function') window._qm_setState('transcribed');
  applyStripMode();
  setTimeout(() => { applyStripMode(); adjustHeight(); }, 100);

  loadHistoryList().catch(() => {});
  setTimeout(() => loadHistoryList().catch(() => {}), 600);

  try {
    window.stripAPI.onChatHistoryUpdated(() => loadHistoryList().catch(() => {}));
  } catch {}

  window.addEventListener('storage', e => {
    if (e.key === 'qm_stats') loadHistoryList().catch(() => {});
  });

  renderAppContext();

  window.addEventListener('resize', () => {
    if (document.body.classList.contains('qm-morphing')) return;
    import('./fade.js').then(m => m.lockHeight(800));
  });

  document.addEventListener('mousemove', (e) => {
    if (viewMode !== 'expanded') return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const onStrip = takesMouse(el);
    try {
      if (onStrip) {
        window.stripAPI.setIgnoreMouse(false);
      } else {
        window.stripAPI.setIgnoreMouse(true, true);
      }
    } catch {}
  });
}

if (document.documentElement.getAttribute('data-platform') === 'win32') {
  try {
    window.stripAPI.onGlassTintCss(({ vars } = {}) => {
      const v = vars && vars['--bg-solid'];
      if (v) document.documentElement.style.setProperty('--bg-solid', v);
    });
  } catch {}
}

if (/Macintosh|Mac OS/.test(navigator.userAgent)) {
  document.documentElement.setAttribute('data-platform', 'darwin');

  const _applyVars = (vars) => {
    if (!vars) return;
    for (const [k, v] of Object.entries(vars)) {
      if (v) document.documentElement.style.setProperty(k, v);
    }
  };
  try { window.stripAPI.onGlassTintCss(({ vars } = {}) => _applyVars(vars)); } catch {}
  (async () => {
    try {
      const s = await window.stripAPI.getSettings();
      const a = Number(s && s.glassTint);
      if (!Number.isFinite(a)) return;
      const rgba = (x) => `rgba(18,18,18,${Math.round(Math.max(0, Math.min(1, x)) * 1000) / 1000})`;
      const strip = a;
      _applyVars({
        '--bg':             rgba(strip),
        '--bg-solid':       rgba(a * (0.88 / 0.86)),
      });
    } catch {}
  })();
}

(function initTooltips() {
  let tipEl = null;
  let tipTarget = null;
  let showTimer = null;

  function showTip(target) {
    hideTip();
    const text = target.dataset.tip;
    if (!text) return;
    tipEl = document.createElement('div');
    tipEl.className = 'qm-tooltip';
    tipEl.textContent = text;
    document.body.appendChild(tipEl);
    const r = target.getBoundingClientRect();
    const w = tipEl.offsetWidth;
    const h = tipEl.offsetHeight;
    let left = r.left + r.width / 2 - w / 2;
    let top  = r.top - h - 8;
    if (left < 4) left = 4;
    if (left + w > window.innerWidth - 4) left = window.innerWidth - w - 4;
    if (top < 4) top = r.bottom + 8;
    tipEl.style.left = left + 'px';
    tipEl.style.top  = top  + 'px';
    tipTarget = target;
  }

  function hideTip() {
    clearTimeout(showTimer);
    showTimer = null;
    if (tipEl) { tipEl.remove(); tipEl = null; }
    tipTarget = null;
  }

  function convertTitles(root) {
    if (root.getAttribute && root.getAttribute('title')) {
      root.setAttribute('data-tip', root.getAttribute('title'));
      root.removeAttribute('title');
    }
    (root.querySelectorAll ? root.querySelectorAll('[title]') : []).forEach(el => {
      const t = el.getAttribute('title');
      if (t) { el.setAttribute('data-tip', t); el.removeAttribute('title'); }
    });
  }

  document.addEventListener('mouseover', e => {
    const el = e.target.closest('[data-tip]');
    if (!el || el === tipTarget) return;
    hideTip();
    showTimer = setTimeout(() => showTip(el), 500);
  });
  document.addEventListener('mouseout', e => {
    if (tipTarget && (!e.relatedTarget || !tipTarget.contains(e.relatedTarget))) hideTip();
    else if (!tipTarget) { clearTimeout(showTimer); showTimer = null; }
  });
  document.addEventListener('mousedown', hideTip);

  convertTitles(document);
  const _titleObserver = new MutationObserver(mutations => {
    for (const m of mutations) {
      m.addedNodes.forEach(n => { if (n.nodeType === 1) convertTitles(n); });
      if (m.type === 'attributes' && m.target.getAttribute('title')) {
        const el = m.target;
        el.setAttribute('data-tip', el.getAttribute('title'));
        el.removeAttribute('title');
      }
    }
  });
  const _titleObserverOpts = { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] };
  _titleObserver.observe(document.body, _titleObserverOpts);

  window._qm_pauseTitleObserver = () => { try { _titleObserver.disconnect(); } catch {} };
  window._qm_resumeTitleObserver = () => {
    try { convertTitles(document.body); _titleObserver.observe(document.body, _titleObserverOpts); } catch {}
  };
})();

init();


(() => {
  const anyOpen = () => !!document.querySelector('.settings-panel.open');
  let last = null;
  const report = () => {
    const now = anyOpen();
    if (now === last) return;
    last = now;
    try { window.stripAPI.reportPanelOpen(now); } catch {}
  };
  try {
    const mo = new MutationObserver(report);
    for (const el of document.querySelectorAll('.settings-panel')) {
      mo.observe(el, { attributes: true, attributeFilter: ['class'] });
    }
    report();
  } catch {}
})();
