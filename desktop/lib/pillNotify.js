'use strict';


const TIERS = Object.freeze({
  ambient: Object.freeze({
    id: 'ambient', grows: false, holdMs: 1400, waits: false,
    hoverPauses: false, sticky: false, tint: false, tone: 'success',
  }),
  informational: Object.freeze({
    id: 'informational', grows: true, holdMs: 2600, waits: false,
    hoverPauses: true, sticky: false, tint: false, tone: 'info',
  }),
  actionable: Object.freeze({
    id: 'actionable', grows: true, holdMs: null, waits: true,
    hoverPauses: true, sticky: true, tint: false, tone: 'amber',
  }),
  failure: Object.freeze({
    id: 'failure', grows: true, holdMs: 4200, waits: false,
    hoverPauses: true, sticky: true, tint: true, tone: 'failure',
  }),
});

const TIER_NAMES = Object.freeze(Object.keys(TIERS));

const TIER_ALIAS = Object.freeze({
  error: 'failure', err: 'failure', fail: 'failure',
  info: 'informational', ok: 'ambient', success: 'ambient',
  action: 'actionable', ask: 'actionable',
});

const TIMING = Object.freeze({
  swellMs: 384,
  settleMs: 320,
  revealAt: 0.88,
  fadeInMs: 160,
  fadeOutMs: 110,
  swapMs: 150,
  ambientMs: 1400,
  ladderMs: 300,
});

const BOX = Object.freeze({
  minW: 170,
  minH: 46,
  cardMax: 430,
  maxH: 116,
  windowMax: 560,
  windowMargin: 16,
  padX: 0,
  padY: 0,
});

const _num = (v, d = 0) => (Number.isFinite(v) ? v : d);
const _clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
const _str = (v) => (typeof v === 'string' ? v : (v == null ? '' : String(v)));

function tierFor(name) {
  const k = _str(name).toLowerCase();
  if (TIERS[k]) return TIERS[k];
  const alias = TIER_ALIAS[k];
  return TIERS[alias] || TIERS.informational;
}

let _idSeq = 0;

function normalize(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const tier = tierFor(o.tier);
  const title = _str(o.title || o.message || o.text).trim();
  const sub = _str(o.sub || o.detail).trim();
  const actions = Array.isArray(o.actions)
    ? o.actions.slice(0, 2).map((a, i) => ({
      id: _str((a && a.id) || `a${i}`),
      label: _str(a && a.label).trim() || 'OK',
      primary: !!(a && a.primary),
    })).filter((a) => a.label)
    : [];
  const effTier = (tier.id === 'actionable' && !actions.length) ? TIERS.informational : tier;
  const expiresIn = Number.isFinite(o.expiresIn) && o.expiresIn > 0 ? Math.round(o.expiresIn) : null;
  const em = _str(o.em).trim();
  return {
    id: _str(o.id) || `qn${++_idSeq}`,
    key: _str(o.key) || null,
    tier: effTier.id,
    title,
    em: em && title.indexOf(em) >= 0 ? em : '',
    sub,
    icon: _str(o.icon) || null,
    tone: _str(o.tone) || effTier.tone,
    actions,
    expiresIn: effTier.waits ? expiresIn : null,
    silent: !!o.silent,
    shownBy: _str(o.shownBy) || null,
    at: _num(o.at, 0),
  };
}

function holdMsFor(item) {
  const t = tierFor(item && item.tier);
  if (t.waits) return item && item.expiresIn ? item.expiresIn : null;
  return t.holdMs;
}


function estimateCardWidth(item, opts) {
  const o = opts || {};
  const perChar = _num(o.perChar, 6.9);
  const subPerChar = _num(o.subPerChar, 6.6);
  const it = item || {};
  let w = _str(it.title).length * perChar;
  const sub = _str(it.sub);
  if (sub) w += 7 + sub.length * subPerChar;
  w += 15 + 15;
  w += 7 + 11;
  for (const a of (it.actions || [])) w += 22 + _str(a.label).length * 6.4 + 6;
  return Math.ceil(w);
}

function shellBox(card, limits) {
  const c = card && typeof card === 'object' ? card : {};
  const l = limits && typeof limits === 'object' ? limits : {};
  const capW = _num(l.capW, contentCapWidth(BOX.windowMax));
  const wantW = _num(c.w, 0) + BOX.padX * 2;
  const wantH = _num(c.h, 0) + BOX.padY * 2;
  const w = _clamp(Math.ceil(wantW), BOX.minW, Math.max(BOX.minW, Math.floor(capW)));
  const h = _clamp(Math.ceil(wantH), BOX.minH, BOX.maxH);
  return { w, h, capped: Math.ceil(wantW) > w || Math.ceil(wantH) > h };
}

function windowWidthFor(w) {
  return _clamp(Math.ceil(_num(w, 0)) + BOX.windowMargin, BOX.minW + BOX.windowMargin, BOX.windowMax);
}

function contentCapWidth(windowW) {
  const byWindow = Math.floor(_num(windowW, 0)) - BOX.windowMargin;
  return Math.max(BOX.minW, Math.min(byWindow, BOX.cardMax));
}

function canReveal(shell, card, tol) {
  const s = shell && typeof shell === 'object' ? shell : {};
  const c = card && typeof card === 'object' ? card : {};
  const t = _num(tol, 0.5);
  return _num(s.w, 0) + t >= _num(c.w, 0) && _num(s.h, 0) + t >= _num(c.h, 0);
}

function revealDelayMs(swellMs, at) {
  const ms = _num(swellMs, TIMING.swellMs);
  const frac = _clamp(_num(at, TIMING.revealAt), 0, 1);
  return Math.round(ms * frac);
}

function plan(item, opts) {
  const o = opts || {};
  const swap = !!o.swap;
  const fadeOutFirstMs = swap ? TIMING.fadeOutMs : 0;
  const swellMs = (!swap || o.boxMoved) ? _num(o.swellMs, TIMING.swellMs) : 0;
  const hold = holdMsFor(item);
  return {
    tier: tierFor(item && item.tier).id,
    grows: tierFor(item && item.tier).grows,
    swellMs,
    fadeOutFirstMs,
    revealDelayMs: fadeOutFirstMs + (swellMs > 0 ? revealDelayMs(swellMs, o.revealAt) : TIMING.swapMs),
    fadeInMs: TIMING.fadeInMs,
    holdMs: hold,
    waits: hold == null,
    close: {
      fadeOutMs: TIMING.fadeOutMs,
      settleMs: _num(o.settleMs, TIMING.settleMs),
      tint: tierFor(item && item.tier).tint,
    },
  };
}


const MAX_QUEUE = 8;

function createQueue(opts) {
  const o = opts || {};
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const max = Number.isFinite(o.max) ? Math.max(1, Math.floor(o.max)) : MAX_QUEUE;

  const pending = [];
  let current = null;
  let available = true;
  const ops = [];

  const _emit = (op, item, extra) => { ops.push(Object.assign({ op }, item ? { item } : null, extra || null)); };

  function drain() { return ops.splice(0, ops.length); }

  function setAvailable(v) {
    const was = available;
    available = !!v;
    if (available && !was) _pump();
    return available;
  }

  function isAvailable() { return available; }

  function _replace(list, item) {
    if (!item.key) return false;
    for (let i = 0; i < list.length; i++) {
      if (list[i].key === item.key) { list[i] = item; return true; }
    }
    return false;
  }

  function _trim() {
    while (pending.length > max) {
      let idx = pending.findIndex((it) => !tierFor(it.tier).sticky);
      if (idx < 0) idx = 0;
      const [dropped] = pending.splice(idx, 1);
      _emit('drop', dropped);
    }
  }

  function push(raw) {
    const item = normalize(raw);
    const t = tierFor(item.tier);

    if (!t.grows) { _emit('ambient', item); return { route: 'ambient', item }; }

    if (item.key && current && current.item.key === item.key) {
      current.item = item;
      const hold = holdMsFor(item);
      current.deadline = hold == null ? null : now() + hold;
      current.remaining = hold;
      _emit('update', item);
      return { route: 'swapped', item };
    }
    if (_replace(pending, item)) return { route: 'queued', item };

    pending.push(item);
    _trim();
    const opened = _pump();
    return { route: opened === item ? 'opened' : 'queued', item };
  }

  function _pump() {
    if (current || !available || !pending.length) return null;
    const item = pending.shift();
    const hold = holdMsFor(item);
    const t = now();
    current = { item, openedAt: t, deadline: hold == null ? null : t + hold, paused: false, remaining: hold };
    _emit('open', item);
    return item;
  }

  function _advance() {
    if (!current) return null;
    const done = current.item;
    current = null;
    _emit('done', done);
    if (!available || !pending.length) { _emit('close'); return null; }
    const item = pending.shift();
    const hold = holdMsFor(item);
    const t = now();
    current = { item, openedAt: t, deadline: hold == null ? null : t + hold, paused: false, remaining: hold };
    _emit('swap', item);
    return item;
  }

  function dismiss() { return _advance(); }

  function act(actionId) {
    if (!current) return null;
    _emit('act', current.item, { action: _str(actionId) });
    return _advance();
  }

  function pause() {
    if (!current || current.paused || current.deadline == null) return false;
    if (!tierFor(current.item.tier).hoverPauses) return false;
    current.remaining = Math.max(0, current.deadline - now());
    current.paused = true;
    current.deadline = null;
    return true;
  }

  function resume() {
    if (!current || !current.paused) return false;
    current.paused = false;
    current.deadline = now() + _num(current.remaining, 0);
    return true;
  }

  function tick(t) {
    const at = Number.isFinite(t) ? t : now();
    if (current && current.deadline != null && at >= current.deadline) { _advance(); return true; }
    if (!current && available && pending.length) { _pump(); return true; }
    return false;
  }

  function size() { return pending.length + (current ? 1 : 0); }
  function waiting() { return pending.length; }
  function peek() { return current ? current.item : null; }
  function isOpen() { return !!current; }
  function deadlineOf() { return current ? current.deadline : null; }

  function clear() {
    pending.length = 0;
    if (current) { current = null; _emit('close'); }
  }

  function standDown() {
    if (!current) return null;
    const it = current.item;
    current = null;
    if (holdMsFor(it) == null) pending.unshift(it);
    else _emit('done', it);
    return it;
  }

  return {
    push, tick, dismiss, act, pause, resume, drain, clear, standDown,
    setAvailable, isAvailable, size, waiting, peek, isOpen, deadlineOf,
  };
}

const API = {
  TIERS, TIER_NAMES, TIER_ALIAS, TIMING, BOX, MAX_QUEUE,
  tierFor, normalize, holdMsFor, plan,
  estimateCardWidth, shellBox, windowWidthFor, contentCapWidth, canReveal, revealDelayMs,
  createQueue,
};


function installPillDriver(doc, host) {
  const D = doc || globalThis.document || null;
  if (!D) return null;
  const surface = D.getElementById('pill');
  if (!surface) return null;

  const region = D.getElementById('regionNotify');
  const card = D.getElementById('qnCard');
  const tile = D.getElementById('qnTile');
  const textEl = card ? card.querySelector('.qn-text') : null;
  const titleEl = D.getElementById('qnTitle');
  const subEl = D.getElementById('qnSub');
  const actsEl = D.getElementById('qnActs');
  const barEl = D.getElementById('qnBar');
  const ambEl = D.getElementById('qnAmbient');
  const resEl = D.getElementById('qnResidual');
  const railEl = D.getElementById('qnRail');
  if (!region || !card) return null;

  const H = host || globalThis.window || {};
  const floatAPI = () => (H.floatAPI || null);
  const surf = () => (H.QMSurface || null);

  const ICONS = {
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><polyline points="9 11 11 13 15 9"/></svg>',
    micOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
    indent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 8 7 12 3 16"/><line x1="11" y1="6" x2="21" y2="6"/><line x1="11" y1="12" x2="21" y2="12"/><line x1="11" y1="18" x2="21" y2="18"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  };
  const ICON_FOR_TIER = { ambient: 'info', informational: 'info', actionable: 'alert', failure: 'alert' };

  function playNotifySound(item) {
    if (!item || item.silent) return false;
    if (item.shownBy) return false;
    try {
      const snd = H.QMSound;
      if (!snd || typeof snd.notify !== 'function') return false;
      return !!snd.notify(tierFor(item.tier).id);
    } catch { return false; }
  }

  function _trace(id, tier, route) {
    try { floatAPI() && floatAPI().notifyTrace && floatAPI().notifyTrace({ id, tier, route }); } catch { }
  }

  const q = createQueue();
  let ownsSurface = false;
  let revealTimer = null;
  let tickTimer = null;
  let closeTimer = null;
  let settleTimer = null;
  let fitTimer = null;
  let fitTries = 0;
  let swapTimer = null;
  let swapPending = null;
  let blankGuard = null;
  let hovered = false;
  let tint = null;
  let lastShell = { w: BOX.minW, h: BOX.minH };
  let lastCard = { w: 0, h: 0 };
  let ambientTimer = null;
  const localActions = new Map();

  const _clearTimer = (t) => { if (t) clearTimeout(t); return null; };

  const _raf = (fn) => {
    const raf = H.requestAnimationFrame;
    if (typeof raf === 'function') raf(fn); else setTimeout(fn, 16);
  };

  function _clearToneClasses() {
    try {
      Array.from(surface.classList).forEach((c) => {
        if (c.indexOf('qn-tone-') === 0) surface.classList.remove(c);
      });
    } catch { }
  }

  const RESTING = { bar: true, pill: true, notify: true };
  function expanded() {
    try { return D.body.classList.contains('qm-expanded'); } catch { return false; }
  }
  function surfaceFree() {
    const s = surf();
    if (!s) return false;
    if (expanded()) return false;
    if (s.turnActive) return false;
    return !!RESTING[s.state];
  }
  function syncAvailable() { q.setAvailable(surfaceFree()); }

  function _positionRail() {
    if (!railEl || !railEl.parentNode) return;
    let topMost = Infinity;
    ['appContextBar', 'commandSection'].forEach((id) => {
      const el = D.getElementById(id);
      if (!el) return;
      let r;
      try { r = el.getBoundingClientRect(); } catch { return; }
      if (r.height > 0 && r.top < topMost) topMost = r.top;
    });
    if (!Number.isFinite(topMost)) return;
    let host;
    try { host = railEl.parentNode.getBoundingClientRect(); } catch { return; }
    const bottom = Math.max(8, Math.round(host.bottom - topMost + 8));
    railEl.style.bottom = bottom + 'px';
  }

  function railNotify(item) {
    if (!railEl) return false;
    const row = D.createElement('div');
    row.className = `qn-row qn-${item.tier} tone-${item.tone}`;

    const dot = D.createElement('span');
    dot.className = 'qn-row-dot';

    const body = D.createElement('span');
    body.className = 'qn-row-body';
    const ti = D.createElement('span');
    ti.className = 'qn-row-title';
    paintTitle(ti, item);
    body.appendChild(ti);
    if (item.sub) {
      const sb = D.createElement('span');
      sb.className = 'qn-row-sub';
      sb.textContent = item.sub;
      body.appendChild(sb);
    }
    row.appendChild(dot);
    row.appendChild(body);
    if (item.actions.length) {
      const acts = D.createElement('span');
      acts.className = 'qn-row-acts';
      item.actions.forEach((a) => {
        const b = D.createElement('button');
        b.className = 'qn-btn' + (a.primary ? ' primary' : '');
        b.textContent = a.label;
        b.addEventListener('click', () => { _relayAction(item, a.id); _retractRow(row); });
        acts.appendChild(b);
      });
      row.appendChild(acts);
    }

    _positionRail();
    railEl.appendChild(row);

    let target = 0;
    try {
      const prev = row.style.transition;
      row.style.transition = 'none';
      row.style.width = 'auto';
      target = Math.ceil(row.getBoundingClientRect().width) || 0;
      row.style.width = '';
      void row.getBoundingClientRect().width;
      row.style.transition = prev;
    } catch { }

    if (target > 0) {
      let cap = target;
      try {
        const avail = railEl.getBoundingClientRect().width;
        if (avail > 40) cap = Math.min(target, Math.round(avail));
      } catch {}
      row.style.width = cap + 'px';
    }

    _raf(() => row.classList.add('in'));

    const hold = holdMsFor(item);
    if (hold != null) setTimeout(() => _retractRow(row), hold);
    return true;
  }

  function _retractRow(row) {
    if (!row || !row.parentNode) return;
    row.style.width = '46px';
    row.classList.remove('in');
    setTimeout(() => { try { row.remove(); } catch {} }, 420);
  }

  function _relayAction(item, actionId) {
    const local = localActions.get(item.id);
    if (local) {
      localActions.delete(item.id);
      try { local(actionId, item); } catch { }
    }
    try { floatAPI() && floatAPI().notifyAction && floatAPI().notifyAction(item.id, actionId); } catch { }
  }

  function playAmbient(item) {
    if (expanded()) { railNotify(item); return; }
    if (!ambEl) return;
    ambEl.className = 'qn-amb tone-' + item.tone;
    void ambEl.offsetWidth;
    ambEl.classList.add('on');
    ambientTimer = _clearTimer(ambientTimer);
    ambientTimer = setTimeout(() => {
      ambEl.classList.remove('on');
      ambientTimer = null;
    }, TIMING.ambientMs);
  }


  function paintTitle(el, item) {
    if (!el) return;
    el.textContent = '';
    const t = item.title;
    const at = item.em ? t.indexOf(item.em) : -1;
    if (at < 0) { el.textContent = t; return; }
    if (at > 0) el.appendChild(D.createTextNode(t.slice(0, at)));
    const b = D.createElement('b');
    b.textContent = item.em;
    el.appendChild(b);
    const tail = t.slice(at + item.em.length);
    if (tail) el.appendChild(D.createTextNode(tail));
  }

  function paintCard(item) {
    if (tile) tile.className = 'qn-dot tone-' + item.tone;
    paintTitle(titleEl, item);
    if (subEl) {
      subEl.textContent = item.sub || '';
      subEl.style.display = item.sub ? '' : 'none';
    }
    if (actsEl) {
      actsEl.innerHTML = '';
      item.actions.forEach((a) => {
        const b = D.createElement('button');
        b.className = 'qn-btn' + (a.primary ? ' primary' : '');
        b.type = 'button';
        b.textContent = a.label;
        b.addEventListener('click', (e) => { e.stopPropagation(); onAction(a.id); });
        actsEl.appendChild(b);
      });
      actsEl.style.display = item.actions.length ? '' : 'none';
    }
    card.className = 'qn-card qn-' + item.tier + ' tone-' + item.tone;
    _clearToneClasses();
    surface.classList.add('qn-tone-' + item.tone);
    const waiting = q.waiting();
    card.setAttribute('data-more', waiting > 0 ? `+${waiting}` : '');
  }

  function measureCard(item, capW) {
    region.classList.add('qn-measure');
    card.classList.remove('qn-wrap');
    card.style.width = 'max-content';
    card.style.maxWidth = 'none';
    let w = 0, h = 0;
    try {
      const r = card.getBoundingClientRect();
      w = r.width; h = r.height;
    } catch { }
    if (!(w > 0)) w = estimateCardWidth(item);
    if (w > capW) {
      card.classList.add('qn-wrap');
      card.style.width = 'max-content';
      card.style.maxWidth = capW + 'px';
      try {
        const r2 = card.getBoundingClientRect();
        if (r2.width > 0) w = Math.min(capW, r2.width);
        if (r2.height > 0) h = r2.height;
      } catch { }
      if (!(w > 0)) w = capW;
      if (!(h > 0)) h = item.sub ? 78 : 64;
    }
    if (!(h > 0)) h = BOX.minH;
    card.style.width = '';
    card.style.maxWidth = '';
    region.classList.remove('qn-measure');
    return { w: Math.ceil(w), h: Math.ceil(h) };
  }

  function sizeShell(item, opts) {
    const swap = !!(opts && opts.swap);
    const capW = contentCapWidth(BOX.windowMax);
    const measured = measureCard(item, capW);
    lastCard = measured;
    const shell = shellBox(measured, { capW });
    lastShell = shell;
    try { floatAPI() && floatAPI().setBusyWidth && floatAPI().setBusyWidth(windowWidthFor(shell.w)); } catch { }
    surface.style.width = shell.w + 'px';
    surface.style.height = shell.h + 'px';
    card.style.width = shell.w + 'px';
    if (!swap) {
      try { surf() && surf().setState('notify', { glassMs: TIMING.swellMs }); } catch { }
    } else {
      try { surf() && surf().reportSize && surf().reportSize(); } catch { }
    }
    try {
      D.querySelectorAll('#pill > .region').forEach((r) => {
        if (r !== region) r.classList.remove('visible');
      });
    } catch { }
    region.classList.add('visible');
    ensureFits();
    return shell;
  }

  function fitToContent() {
    if (!ownsSurface || !lastShell) return;
    if (card.classList.contains('qn-wrap')) return;
    const over = (el) => (el ? Math.max(0, Math.ceil(el.scrollWidth) - Math.ceil(el.clientWidth)) : 0);
    let short = 0;
    try {
      short = Math.max(over(textEl), over(titleEl), over(subEl), over(card));
    } catch { return; }
    if (short <= 0) return;
    const capW = contentCapWidth(BOX.windowMax);
    const want = Math.min(lastShell.w + short + 2, capW);
    if (want <= lastShell.w) return;
    lastShell = { w: want, h: lastShell.h };
    surface.style.width = want + 'px';
    card.style.width = want + 'px';
    try { surf() && surf().reportSize && surf().reportSize(); } catch { }
    ensureFits();
  }

  function ensureFits() {
    fitTimer = _clearTimer(fitTimer);
    if (!ownsSurface || !lastShell) { fitTries = 0; return; }
    const room = contentCapWidth(_num(H.innerWidth, 0));
    if (lastShell.w <= room) { fitTries = 0; return; }
    try { floatAPI() && floatAPI().setBusyWidth && floatAPI().setBusyWidth(windowWidthFor(lastShell.w)); } catch { }
    if (++fitTries < 8) fitTimer = setTimeout(ensureFits, 120);
  }

  function reveal(item, delayMs) {
    revealTimer = _clearTimer(revealTimer);
    revealTimer = setTimeout(() => {
      revealTimer = null;
      if (!canReveal(lastShell, lastCard)) {
        const fixed = shellBox(lastCard, { capW: contentCapWidth(BOX.windowMax) });
        lastShell = fixed;
        surface.style.width = fixed.w + 'px';
        surface.style.height = fixed.h + 'px';
      }
      card.classList.add('in');
      if (barEl) {
        const hold = holdMsFor(item);
        if (hold != null && tierFor(item.tier).waits) {
          barEl.style.display = 'block';
          barEl.style.animation = 'none';
          void barEl.offsetWidth;
          barEl.style.animation = `qn-countbar ${hold}ms linear forwards`;
        } else {
          barEl.style.display = 'none';
          barEl.style.animation = 'none';
        }
      }
      fitToContent();
    }, delayMs);
  }

  function openToast(item, swap) {
    closeTimer = _clearTimer(closeTimer);
    settleTimer = _clearTimer(settleTimer);
    fitTries = 0;
    if (!swap) {
      paintCard(item);
      card.classList.remove('in');
      sizeShell(item, { swap: false });
      ownsSurface = true;
      _armTint(item);
      _holdInteractive(item);
      reveal(item, plan(item, {}).revealDelayMs);
      _armTick();
      return;
    }

    card.classList.remove('in');
    revealTimer = _clearTimer(revealTimer);

    swapPending = item;
    if (swapTimer) { _armTick(); _armBlankGuard(); return; }

    swapTimer = setTimeout(() => {
      swapTimer = null;
      const item = swapPending;
      swapPending = null;
      if (!item) return;
      const before = lastShell;
      paintCard(item);
      const after = sizeShell(item, { swap: true });
      _armTint(item);
      _holdInteractive(item);
      if (!item.actions.length) _releaseInteractive();
      const moved = Math.abs(after.w - before.w) > 2 || Math.abs(after.h - before.h) > 2;
      const p = plan(item, { swap: true, boxMoved: moved });
      reveal(item, Math.max(0, p.revealDelayMs - p.fadeOutFirstMs));
    }, TIMING.fadeOutMs);
    _armTick();
    _armBlankGuard();
  }

  function _armBlankGuard() {
    blankGuard = _clearTimer(blankGuard);
    blankGuard = setTimeout(() => {
      blankGuard = null;
      if (!ownsSurface) return;
      if (card.classList.contains('in')) return;
      console.warn('[qn] card was on screen with no text — revealing it');
      card.classList.add('in');
    }, TIMING.swellMs + TIMING.fadeOutMs + 260);
  }

  function _holdInteractive(item) {
    const needs = item.actions.length > 0;
    if (needs) { try { floatAPI() && floatAPI().setInteractive(true); } catch { } }
  }

  function _releaseInteractive() {
    if (H.__qmPillHovered) return;
    try { floatAPI() && floatAPI().setInteractive(false); } catch { }
  }

  function closeToast() {
    revealTimer = _clearTimer(revealTimer);
    swapTimer = _clearTimer(swapTimer);
    swapPending = null;
    blankGuard = _clearTimer(blankGuard);
    fitTimer = _clearTimer(fitTimer);
    fitTries = 0;
    card.classList.remove('in');
    _clearTint();
    if (barEl) { barEl.style.display = 'none'; barEl.style.animation = 'none'; }
    closeTimer = _clearTimer(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = null;
      region.classList.remove('visible');
      surface.style.width = '';
      surface.style.height = '';
      card.style.width = '';
      _clearToneClasses();
      const s = surf();
      const next = H.__qmPillHovered ? 'pill' : 'bar';
      try { s && s.setState(next, { glassMs: TIMING.ladderMs }); } catch { }
      ownsSurface = false;
      settleTimer = _clearTimer(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (ownsSurface) return;
        try { floatAPI() && floatAPI().setBusyWidth && floatAPI().setBusyWidth(0); } catch { }
        _releaseInteractive();
        try { H._qm_repaintPillRegion && H._qm_repaintPillRegion(); } catch { }
      }, TIMING.settleMs + 20);
    }, TIMING.fadeOutMs);
  }

  // ── timers ────────────────────────────────────────────────────────────────
  function _armTick() {
    tickTimer = _clearTimer(tickTimer);
    const dl = q.deadlineOf();
    if (dl == null) return;
    const wait = Math.max(16, dl - Date.now());
    tickTimer = setTimeout(() => { tickTimer = null; q.tick(); pump(); }, wait);
  }

  function onAction(actionId) {
    const item = q.peek();
    if (!item) return;
    _relayAction(item, actionId);
    q.act(actionId);
    pump();
  }

  function pump() {
    syncAvailable();
    const ops = q.drain();
    for (const o of ops) {
      switch (o.op) {
        case 'ambient':
          if (expanded()) { railNotify(o.item); break; }
          playAmbient(o.item);
          break;
        case 'open':
          if (expanded()) { railNotify(o.item); q.dismiss(); break; }
          openToast(o.item, false);
          break;
        case 'swap':
          if (expanded()) { railNotify(o.item); q.dismiss(); break; }
          openToast(o.item, true);
          break;
        case 'update':
          if (!ownsSurface) break;
          paintCard(o.item);
          sizeShell(o.item, { swap: true });
          _armTint(o.item);
          card.classList.add('in');
          _holdInteractive(o.item);
          _armTick();
          break;
        case 'done':
          localActions.delete(o.item.id);
          break;
        case 'drop':
          localActions.delete(o.item.id);
          break;
        case 'close': closeToast(); break;
        default: break;
      }
    }
    if (q.isOpen()) _armTick();
    return ops;
  }

  function _armTint(item) {
    if (!tierFor(item.tier).tint) { _clearTint(); return; }
    tint = item.tone || 'failure';
    if (!resEl) return;
    resEl.className = 'qn-res tone-' + tint;
    resEl.classList.add('on');
  }

  function _clearTint() {
    tint = null;
    if (resEl) { resEl.classList.remove('on'); resEl.className = 'qn-res'; }
  }

  const driver = {
    push(raw) {
      const item = normalize(raw);
      if (raw && typeof raw.onAction === 'function' && item.actions.length) {
        localActions.set(item.id, raw.onAction);
      }
      playNotifySound(item);
      if (tierFor(item.tier).id === 'failure') {
        try { H.__qmClearPillError && H.__qmClearPillError(); } catch { }
      }
      if (item.shownBy) {
        _trace(item.id, item.tier, item.shownBy + ' (main)');
        return { route: item.shownBy, item };
      }
      if (expanded() && tierFor(item.tier).grows) {
        const api = floatAPI();
        if (api && api.showInShade) {
          try {
            api.showInShade(item)
              .then((ok) => { if (!ok) { railNotify(item); _trace(item.id, item.tier, 'rail (shade declined)'); } })
              .catch(() => { railNotify(item); });
            _trace(item.id, item.tier, 'shade');
            return { route: 'shade', item };
          } catch { }
        }
        railNotify(item);
        _trace(item.id, item.tier, 'rail');
        return { route: 'rail', item };
      }
      syncAvailable();
      const r = q.push(item);
      pump();
      let why = r.route;
      if (r.route === 'queued') {
        const s = surf();
        why = 'queued behind ' + ((s && (s.turnActive ? 'a running turn' : s.state)) || 'unknown');
      }
      _trace(item.id, item.tier, why);
      return r;
    },
    dismiss() { q.dismiss(); pump(); },
    act: onAction,
    relay(id, actionId) { if (id) _relayAction({ id }, actionId); },
    clearTint: _clearTint,
    holdsInteractive() {
      const it = q.peek();
      return !!(it && it.actions.length);
    },
    owns() { return ownsSurface; },
    setHovered(v) {
      hovered = !!v;
      if (hovered) q.pause(); else q.resume();
      _armTick();
    },
    onSurfaceState(next) {
      if (ownsSurface && next !== 'notify') {
        ownsSurface = false;
        revealTimer = _clearTimer(revealTimer);
        swapTimer = _clearTimer(swapTimer);
        closeTimer = _clearTimer(closeTimer);
        settleTimer = _clearTimer(settleTimer);
        fitTimer = _clearTimer(fitTimer);
        card.classList.remove('in');
        region.classList.remove('visible');
        card.style.width = '';
        surface.style.width = '';
        surface.style.height = '';
        try { floatAPI() && floatAPI().setBusyWidth && floatAPI().setBusyWidth(0); } catch { }
        _releaseInteractive();
        _clearToneClasses();
        tickTimer = _clearTimer(tickTimer);
        swapPending = null;
        _clearTint();
        q.standDown();
      }
      syncAvailable();
      pump();
    },
    queue: q,
    _els: { surface, region, card, ambEl, resEl, railEl },
  };

  card.addEventListener('mouseenter', () => driver.setHovered(true));
  card.addEventListener('mouseleave', () => driver.setHovered(false));

  try { H.addEventListener('resize', () => ensureFits()); } catch { }

  try {
    const mo = new H.MutationObserver(() => {
      syncAvailable();
      pump();
    });
    mo.observe(D.body, { attributes: true, attributeFilter: ['class'] });
  } catch { }

  try {
    const api = floatAPI();
    if (api && api.onPillNotify) api.onPillNotify((data) => {
      try { driver.push(data); }
      catch (e) { try { console.error('[qn] push failed', e); _trace(data && data.id, data && data.tier, 'threw:' + (e && e.message)); } catch { } }
    });
  } catch { }

  try { surf() && surf().onState && surf().onState((next) => driver.onSurfaceState(next)); } catch { }

  H.QMNotify = driver;
  return driver;
}

API.installPillDriver = installPillDriver;

const _win = globalThis.window;
const _doc = globalThis.document;
if (_win && _doc) {
  _win.QMNotifyCore = API;
  const boot = () => {
    let d = null;
    let why = '';
    try { d = installPillDriver(_doc, _win); }
    catch (e) {
      why = (e && e.message) || String(e);
      try { console.error('[qn] the notifier failed to install', e); } catch { }
    }
    const trace = (route) => {
      try {
        const api = _win.floatAPI;
        if (api && api.notifyTrace) api.notifyTrace({ id: 'boot', tier: '-', route });
      } catch { }
    };
    if (d) { trace('driver installed'); return; }
    if (!why) {
      const missing = ['pill', 'regionNotify', 'qnCard'].filter((id) => {
        try { return !_doc.getElementById(id); } catch { return true; }
      });
      why = missing.length ? 'missing #' + missing.join(', #') : 'no DOM';
    }
    try { console.error('[qn] NO NOTIFIER — the pill will show nothing this session:', why); } catch { }
    trace('driver failed to install — ' + why);
  };
  if (_doc.readyState === 'loading') _doc.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
}

if (typeof module !== 'undefined' && module.exports) module.exports = API;
