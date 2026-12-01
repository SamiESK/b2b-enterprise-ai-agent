/* ══ STRIP INIT ══ */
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

/* ── Empty-state greeting ────────────────────────────────────────────────────
 * Re-rolled each time the empty state appears, so a new chat does not always
 * open on the same words. The name comes from settings and is cached after the
 * first read: this runs on every idle transition and must not become a settings
 * round-trip per state change. */
let _greetName = null;      // cached first name (null = not fetched yet)
let _greetLast = '';        // last line shown, so a re-roll actually changes it

window._qm_refreshGreeting = function () {
  const el = document.getElementById('stripGreeting');
  if (!el) return;
  const write = () => {
    let line = pickGreeting(_greetName);
    // One retry when the pool hands back what is already on screen — cheap, and
    // without it the variety is invisible a good fraction of the time.
    if (line === _greetLast) line = pickGreeting(_greetName);
    _greetLast = line;
    el.textContent = line;
  };
  if (_greetName !== null) { write(); return; }
  write();  // paint immediately; the name only refines it
  window.stripAPI.getSettings()
    .then((s) => { _greetName = (s && s.userName) || ''; write(); })
    .catch(() => { _greetName = ''; });
};

async function init() {
  // Step 1: Load theme from store (defaults to light if unavailable)
  loadThemeFromStore().catch(() => {});

  // Step 2: Load VAD settings. The strip's own mic is clicked, never held, so
  // it is always hands-free: the Voice input mode setting is gone, and the
  // voice keys tell a hold from a double-tap themselves (lib/voiceGesture.js).
  let vadSilMs = 1800;
  window._qm_voiceMode = 'hands-free';
  try {
    const settings = await window.stripAPI.getSettings();
    vadSilMs = settings.vadSilenceMs || 1800;
  } catch {}
  window._vadSilMs = vadSilMs;

  // Step 3: Load strip settings
  try {
    const stripSettings = await window.stripAPI.getStripSettings();
    applySettings(stripSettings);
  } catch {}

  // Step 4: Restore active conversation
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

  // Step 5: Set initial state
  if (conversation.length > 0 && convThread.children.length > 0) {
    setStripMode(STRIP_MODE.OPEN);
  }
  if (typeof window._qm_setState === 'function') window._qm_setState('transcribed');
  applyStripMode();
  setTimeout(() => { applyStripMode(); adjustHeight(); }, 100);
  // Don't auto-focus — prevents stealing focus from user's active app

  // Step 6: Pre-load history cache
  loadHistoryList().catch(() => {});
  setTimeout(() => loadHistoryList().catch(() => {}), 600);

  // Step 7: Keep history fresh
  try {
    window.stripAPI.onChatHistoryUpdated(() => loadHistoryList().catch(() => {}));
  } catch {}

  // Step 8: Keep history fresh from localStorage
  window.addEventListener('storage', e => {
    if (e.key === 'qm_stats') loadHistoryList().catch(() => {});
  });

  // Step 9: Always render the context bar
  renderAppContext();

  // Suppress auto-resize after the user manually drags the window edges
  window.addEventListener('resize', () => {
    // A morph resizes the window 30-60 times; none of those are the user
    // dragging an edge, which is the only thing this lock is for. Without the
    // guard it also re-armed the 800ms lock on every frame, suppressing the
    // legitimate post-settle adjustHeight() long after the morph ended.
    if (document.body.classList.contains('qm-morphing')) return;
    import('./fade.js').then(m => m.lockHeight(800));
  });

  // Step 10: Click-through on transparent areas — EXPANDED view only. While
  // collapsed, the window's click-through/interactive toggling is owned
  // entirely by the pill's own main-process hover tracker (see
  // windowManager.js startFloatingPillDisplayTracking + floating-btn.js
  // setInteractive) — that mechanism predates this merge and already works
  // for the pill's tiny hit-zone. Letting THIS handler also run while
  // collapsed would fight it: elementFromPoint would never find anything
  // under '.strip' (it's display:none), so every mousemove over the visible
  // pill content would call setIgnoreMouse(true, true) right as the pill's
  // own tracker calls setInteractive(true) — same window, opposite requests,
  // same tick.
  document.addEventListener('mousemove', (e) => {
    if (viewMode !== 'expanded') return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    // Any overlay the strip shows outside .strip must count as "on strip" or
    // the window turns click-through over it and its buttons stop responding
    // (the photo gallery, a new email's ▾ menu, the screen-context menu): the
    // list is takes-mouse.js.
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

// Set platform attribute for CSS targeting (macOS needs different background values)
if (/Macintosh|Mac OS/.test(navigator.userAgent)) {
  document.documentElement.setAttribute('data-platform', 'darwin');

  // ── GLASS SHADE, DRIVEN FROM THE OVERLAY'S SLIDER ────────────────────────
  // On Windows the strip's glass is repainted at the compositor and none of
  // this runs. On macOS the shade is CSS, so main pushes ready-made rgba()s.
  //
  // THREE VARIABLES, NOT ONE, and the first cut of this shipped with one —
  // which is why the slider moved the app and left the strip alone. The panel's
  // ground depends on `body.qm-glass`, a runtime flag main owns:
  //
  //   qm-glass OFF → `body:not(.qm-glass) .surface > .strip.layer` paints
  //                  --bg-solid (0.88), out-specifying `.strip`'s --bg
  //   qm-glass ON  → the panel paints NOTHING; the shade rides the shared
  //                  surface node as --qm-glass-shade (surface-morph.css)
  //
  // Setting all three means the strip is right on whichever path it is on,
  // without a round trip to ask. Main derives them from ONE alpha
  // (backdrop.macStripVars), each at its own documented ratio.
  //
  // The values are NOT the overlay's: 01-tokens.css argues at length that the
  // same transmission is a material on a 300px capsule and a wallpaper-average
  // across a full window. One slider, two surfaces, the gap preserved.
  const _applyVars = (vars) => {
    if (!vars) return;
    for (const [k, v] of Object.entries(vars)) {
      if (v) document.documentElement.style.setProperty(k, v);
    }
  };
  try { window.stripAPI.onGlassTintCss(({ vars } = {}) => _applyVars(vars)); } catch {}
  // Seed on open: the strip can be created long after the slider last moved,
  // and main only pushes on change. get-settings returns THIS platform's key.
  //
  // The ratios are restated here rather than imported because this is the
  // renderer bundle and backdrop.js is main-process CommonJS. A test asserts
  // the two agree, so a change to one fails loudly instead of drifting.
  (async () => {
    try {
      const s = await window.stripAPI.getSettings();
      const a = Number(s && s.glassTint);
      if (!Number.isFinite(a)) return;
      const rgba = (x) => `rgba(18,18,18,${Math.round(Math.max(0, Math.min(1, x)) * 1000) / 1000})`;
      // Identity, matching backdrop.macStripAlpha: the strip wears the SAME
      // alpha as the main app now (the 0.52/0.86 ratio is gone — "they both
      // need to match"). glass-tint-slider.test.js holds the two files equal.
      const strip = a;
      // NO --qm-glass-shade HERE, and that is the fix for the double tint.
      // Main is the only side that knows whether the shade lives in CSS or as
      // a native layer inside the glass — when it is native, main pushes the
      // var DEFINED-as-transparent. This seed used to set the shade too, and
      // because main's boot push raced the renderer's listener (pushed at
      // window-create, listener registered when this bundle ran — the push was
      // already gone), the seed's value WON: the CSS shade re-armed on top of
      // the native tint, and both eased on their own clocks — "there's like 2
      // things animating". Main re-pushes on the strip:get-glass handshake
      // below, which the renderer sends only once it is alive to hear the
      // answer. The two no-glass grounds stay seeded: they have no native twin.
      _applyVars({
        '--bg':             rgba(strip),
        '--bg-solid':       rgba(a * (0.88 / 0.86)),
      });
    } catch {}
  })();
}

// ── Custom styled tooltips ────────────────────────────────────────────────────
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
    // Position centered above the element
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
    // Check the root itself
    if (root.getAttribute && root.getAttribute('title')) {
      root.setAttribute('data-tip', root.getAttribute('title'));
      root.removeAttribute('title');
    }
    // Check descendants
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

  // A streaming answer appends thousands of word nodes; with subtree:true this
  // observer fires for EVERY one (running querySelectorAll per node), which made
  // the strip unresponsive during long responses. Stream text never carries
  // `title` attrs, so pause the observer while streaming and do a single sweep on
  // resume. Both calls are idempotent — safe to over-call from finalize/cancel/error.
  window._qm_pauseTitleObserver = () => { try { _titleObserver.disconnect(); } catch {} };
  window._qm_resumeTitleObserver = () => {
    try { convertTitles(document.body); _titleObserver.observe(document.body, _titleObserverOpts); } catch {}
  };
})();

init();


/* ── PANEL-OPEN REPORTER ──────────────────────────────────────────────────────
 * Main must know when a full-height settings panel (notes/settings/history)
 * covers the strip, so the notification shade does not grow the window behind
 * it — that grow/shrink is the dictation-end jitter in the notes editor. A
 * MutationObserver on the .settings-panel `open` class catches every path that
 * opens or closes one, so no individual call site has to remember to report. */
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
    report();  // initial state
  } catch {}
})();
