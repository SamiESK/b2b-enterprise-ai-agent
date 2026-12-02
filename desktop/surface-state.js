'use strict';
(function () {
  const SIZE_CLASS = {
    bar:        'is-bar',
    pill:       'is-pill',
    dictation:  'is-dictation',
    command:    'is-command',
    processing: 'is-processing',
    busy:       'is-busy',
    notify:     'is-notify',
    error:      'is-error',
    panel:      'is-panel',
  };

  const TALL = { dictation: 1, command: 1 };
  const WIDE = { pill: 1, processing: 1, busy: 1, notify: 1 };

  let surface = null;
  let layers = {};
  let cur = 'bar';
  let turnActive = false;
  let userPanel = null;
  let holdTimer = null;
  let rungMs = null;
  let convergeTimer = null;
  let _lastPainted = 0;
  const LADDER_MS = 400;
  const watchers = [];
  let _ladderLive = false;

  function _el(id) { return document.getElementById(id); }

  function init() {
    surface = _el('pill');
    if (!surface) return false;
    layers = {
      pill:   _el('regionIdle'),
      listen: _el('regionListening'),
      proc:   _el('regionProcessing'),
      busy:   _el('regionBusy'),
      error:  _el('regionError'),
      notify: _el('regionNotify'),
      panel:  _el('strip'),
    };
    return true;
  }

  function layerFor(next) {
    switch (next) {
      case 'pill':       return 'pill';
      case 'dictation':
      case 'command':    return 'listen';
      case 'processing': return 'proc';
      case 'busy':       return 'busy';
      case 'notify':     return 'notify';
      case 'panel':      return 'panel';
      case 'error':      return 'error';
      default:           return null;
    }
  }

  function setState(next, opts) {
    if (!surface && !init()) return;

    if ((next === 'pill' || next === 'bar') && turnActive) next = 'busy';

    const expandedNow = document.body.classList.contains('qm-expanded');
    if (expandedNow && next !== 'panel') return;

    const vertNow = document.body.classList.contains('qm-vertical');
    const flip = vertNow && ((TALL[cur] && WIDE[next]) || (WIDE[cur] && TALL[next]));
    if (flip) {
      _cutNext = true;
      surface.classList.add('qm-cut');
      const raf = (typeof requestAnimationFrame === 'function')
        ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      raf(() => raf(() => { try { surface.classList.remove('qm-cut'); } catch {} }));
    }

    Object.values(SIZE_CLASS).forEach(c => surface.classList.remove(c));
    surface.classList.add(SIZE_CLASS[next] || SIZE_CLASS.pill);
    surface.classList.toggle('collapsed', next === 'bar');

    const want = layerFor(next);
    Object.entries(layers).forEach(([k, el]) => {
      if (!el) return;
      el.classList.toggle('show',  k === want);
      el.classList.toggle('delay', k === want && next === 'panel');
    });

    if (next === 'panel') {
      if (userPanel) {
        surface.style.width  = userPanel.w + 'px';
        surface.style.height = userPanel.h + 'px';
      } else {
        surface.style.width = ''; surface.style.height = '';
      }
    } else if (next === 'busy') {
      _lastPainted = 0;
      surface.style.height = '';
    } else if (next === 'notify') {
    } else {
      surface.style.width = ''; surface.style.height = '';
    }

    try { console.log(`[surface] ${cur} → ${next} | classes="${surface.className}" | body="${document.body.className}"`); } catch {}
    cur = next;
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    rungMs = (opts && Number.isFinite(opts.glassMs) && opts.glassMs > 0) ? Math.round(opts.glassMs) : null;
    const hold = (opts && Number.isFinite(opts.holdGlass)) ? Math.max(0, opts.holdGlass) : 0;
    if (hold > 0) {
      holdTimer = setTimeout(() => {
        holdTimer = null;
        reportSize();
      }, hold);
    } else {
      reportSize();
    }
    if (convergeTimer) { clearTimeout(convergeTimer); convergeTimer = null; }
    let tries = 0;
    const converge = () => {
      convergeTimer = null;
      if (!reportSize() && ++tries < 6) {
        convergeTimer = setTimeout(converge, 240);
      }
    };
    convergeTimer = setTimeout(converge, Math.max(hold, LADDER_MS) + 60);
    if (turnActive) paintBusy();
    if (_ladderLive && next !== 'panel') _trackBoxToGlass();
    for (const fn of watchers) { try { fn(next); } catch {} }
  }

  let _cutNext = false;
  function reportSize() {
    if (!surface) return false;
    const b = document.body.classList;
    if (b.contains('qm-morphing') || b.contains('qm-expanded')) return false;
    const target = (v) => { const n = parseFloat(v); return n > 0 ? Math.round(n) : 0; };
    const w = target(surface.style.width) || surface.offsetWidth;
    const h = target(surface.style.height) || surface.offsetHeight;
    try {
      const cut = _cutNext; _cutNext = false;
      const mode = surface.classList.contains('mode-command') ? 'command' : null;
      window.floatAPI?.reportRung?.(cur, w, h, false, rungMs, cut, mode);
      if (cur === 'bar') {
        requestAnimationFrame(() => {
          try {
            const edge = surface.querySelector('.bar-edge');
            const sr = surface.getBoundingClientRect();
            const er = edge && edge.getBoundingClientRect();
            console.warn('[bar-edge] surface '
              + `${Math.round(sr.width)}x${Math.round(sr.height)} @${Math.round(sr.left)},${Math.round(sr.top)}`
              + ' · edge ' + (er ? `${Math.round(er.width)}x${Math.round(er.height)} @${Math.round(er.left)},${Math.round(er.top)}` : 'MISSING')
              + ` · reported ${w}x${h}`);
          } catch {}
        });
      }
      return true;
    } catch { return false; }
  }

  /** Subscribe to rung changes. Returns an unsubscribe. */
  function onState(fn) {
    if (typeof fn !== 'function') return () => {};
    watchers.push(fn);
    return () => {
      const i = watchers.indexOf(fn);
      if (i >= 0) watchers.splice(i, 1);
    };
  }

  function naturalWidth() {
    if (!surface) return 0;
    const pinned = surface.style.width;
    const pinnedMax = surface.style.maxWidth;
    surface.style.width = '';
    surface.style.maxWidth = 'none';
    const w = Math.ceil(surface.getBoundingClientRect().width) || 0;
    surface.style.maxWidth = pinnedMax;
    if (pinned) surface.style.width = pinned;
    return w;
  }

  function paintBusyWidth(px) {
    if (!surface) return;
    if (cur !== 'busy' && cur !== 'processing') return;
    if (!(px > 0)) return;
    const w = Math.max(Math.round(px), naturalWidth());
    if (w === _lastPainted) return;
    _lastPainted = w;
    surface.style.width = w + 'px';
    _trackBoxToGlass();
  }

  let _trackRaf = 0;
  let _trackUntil = 0;
  let _trackLastW = 0;
  let _trackLastH = 0;
  let _trackStable = 0;
  function _trackBoxToGlass() {
    const nowFn = (typeof performance !== 'undefined' && performance.now) ? () => performance.now() : () => Date.now();
    _trackUntil = nowFn() + LADDER_MS + 200;
    _trackStable = 0;
    if (_trackRaf) return;
    const raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    const tick = () => {
      _trackRaf = raf(() => {
        _trackRaf = 0;
        if (!surface) return;
        if (cur === 'panel') return;
        if (!_ladderLive && cur !== 'busy' && cur !== 'processing') return;
        const b = document.body.classList;
        if (b.contains('qm-morphing') || b.contains('qm-expanded')) return;
        const w = surface.offsetWidth, h = surface.offsetHeight;
        if (Math.abs(w - _trackLastW) >= 1 || Math.abs(h - _trackLastH) >= 1) {
          const dw = _trackLastW ? Math.max(0, w - _trackLastW) : 0;
          const dh = _trackLastH ? Math.max(0, h - _trackLastH) : 0;
          _trackLastW = w; _trackLastH = h;
          _trackStable = 0;
          try { window.floatAPI?.reportRung?.(cur, w + dw, h + dh, true); } catch {}
        } else if (++_trackStable >= 3) {
          const tw = Math.round(parseFloat(surface.style.width)) || w;
          try { window.floatAPI?.reportRung?.(cur, tw, h, true); } catch {}
          return;
        }
        if (nowFn() < _trackUntil) tick();
      });
    };
    tick();
  }


  /** Re-render the current phase into the visible shell (set by floating-btn). */
  let _repaint = null;
  function onRepaint(fn) { _repaint = fn; }
  function paintBusy() { try { _repaint && _repaint(); } catch {} }

  function setTurnActive(v) {
    turnActive = !!v;
    if (!turnActive && cur === 'busy') setState('bar');
  }

  function setUserPanel(w, h) { userPanel = (w && h) ? { w, h } : null; }

  function setLadderLive(v) { _ladderLive = !!v; }

  window.QMSurface = {
    init, setState, naturalWidth, paintBusyWidth, setTurnActive, setUserPanel, onRepaint, paintBusy,
    reportSize, onState, setLadderLive,
    get state() { return cur; },
    get ladderLive() { return _ladderLive; },
    get turnActive() { return turnActive; },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
