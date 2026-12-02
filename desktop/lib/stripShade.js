'use strict';
(function () {
  var D = typeof document !== 'undefined' ? document : null;
  if (!D) return;

  var band = D.getElementById('qmShade');
  var dotEl = D.getElementById('qmShadeDot');
  var titleEl = D.getElementById('qmShadeTitle');
  var subEl = D.getElementById('qmShadeSub');
  var actsEl = D.getElementById('qmShadeActs');
  var API = typeof window !== 'undefined' ? window.floatAPI : null;
  if (!band || !titleEl || !API || typeof API.onShade !== 'function') return;

  var CORE = window.QMNotifyCore || null;

  var SHADE_H = 56;

  var OUT_MS = (CORE && CORE.TIMING && CORE.TIMING.swellMs) || 384;
  var IN_MS = 420;
  var SWAP_MS = (CORE && CORE.TIMING && CORE.TIMING.swapMs) || 150;

  var reduced = false;
  try {
    reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) { }

  function bezier(x1, y1, x2, y2) {
    var cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    var cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    function fx(t) { return ((ax * t + bx) * t + cx) * t; }
    function fy(t) { return ((ay * t + by) * t + cy) * t; }
    function dx(t) { return (3 * ax * t + 2 * bx) * t + cx; }
    return function (x) {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      var t = x;
      for (var i = 0; i < 6; i++) {
        var e = fx(t) - x;
        if (Math.abs(e) < 1e-5) break;
        var d = dx(t);
        if (Math.abs(d) < 1e-6) break;
        t -= e / d;
      }
      return fy(t);
    };
  }
  var mercury = bezier(0.30, 0.88, 0.28, 1);
  function cl01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  function mercuryInv(y) {
    var lo = 0, hi = 1, mid = 0;
    for (var i = 0; i < 16; i++) {
      mid = (lo + hi) / 2;
      if (mercury(mid) < y) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }

  var phase = 'idle';
  var phaseT0 = 0;
  var holdMs = null;
  var hovered = false;
  var raf = null;
  var lastH = -1;

  function now() { return Date.now(); }

  function holdFor(it) {
    if (CORE && typeof CORE.holdMsFor === 'function') {
      try { return CORE.holdMsFor(it); } catch (e) { }
    }
    return (it && it.actions && it.actions.length) ? null : 2600;
  }

  function pushH(h) {
    var hh = Math.round(h);
    if (hh === lastH) return;
    lastH = hh;
    try { API.shadeHeight(hh); } catch (e) { }
  }

  function setTone(el, tone) {
    if (!el) return;
    var keep = 'tone-' + (tone || 'neutral');
    var list = Array.prototype.slice.call(el.classList);
    for (var i = 0; i < list.length; i++) {
      if (list[i].indexOf('tone-') === 0 && list[i] !== keep) el.classList.remove(list[i]);
    }
    el.classList.add(keep);
  }

  function paintTitle(el, it) {
    el.textContent = '';
    var t = String((it && it.title) || '');
    var em = String((it && it.em) || '');
    var at = em ? t.indexOf(em) : -1;
    if (at < 0) { el.textContent = t; return; }
    if (at > 0) el.appendChild(D.createTextNode(t.slice(0, at)));
    var b = D.createElement('b');
    b.textContent = em;
    el.appendChild(b);
    var tail = t.slice(at + em.length);
    if (tail) el.appendChild(D.createTextNode(tail));
  }

  function speak(it) {
    if (!it) return 'no-item';
    if (it.silent) return 'off';
    var snd = window.QMSound;
    if (!snd || typeof snd.notify !== 'function') return 'no-voice';
    var id = it.tier;
    try {
      if (CORE && typeof CORE.tierFor === 'function') id = CORE.tierFor(it.tier).id;
    } catch (e) { }
    try { return snd.notify(id) ? 'ok' : 'tier-is-silent'; } catch (e) { return 'threw'; }
  }

  function trace(it, how) {
    try {
      if (API.notifyTrace) API.notifyTrace({ id: it && it.id, tier: it && it.tier, route: 'shade · sound:' + how });
    } catch (e) { }
  }

  function paint(it) {
    setTone(band, it.tone);
    setTone(dotEl, it.tone);
    paintTitle(titleEl, it);
    if (subEl) {
      subEl.textContent = it.sub || '';
      subEl.style.display = it.sub ? '' : 'none';
    }
    if (actsEl) {
      actsEl.textContent = '';
      var acts = (it.actions && it.actions.length) ? it.actions : [];
      acts.forEach(function (a) {
        var b = D.createElement('button');
        b.type = 'button';
        b.className = 'qn-btn' + (a.primary ? ' primary' : '');
        b.textContent = a.label;
        b.addEventListener('click', function (e) {
          e.stopPropagation();
          try {
            var drv = window.QMNotify;
            if (drv && typeof drv.relay === 'function') drv.relay(it.id, a.id);
            else API.notifyAction(it.id, a.id);
          } catch (err) { }
          retract();
        });
        actsEl.appendChild(b);
      });
    }
  }

  function render() {
    var t = now() - phaseT0;
    var travel = 1;

    if (phase === 'out') {
      travel = mercury(cl01(t / OUT_MS));
      if (t >= OUT_MS) { phase = 'hold'; phaseT0 = now(); travel = 1; armHold(); }
    } else if (phase === 'in') {
      travel = 1 - mercury(cl01(t / IN_MS));
    }

    pushH(SHADE_H * travel);

    if (phase === 'hold' || (phase === 'out' && t >= OUT_MS * 0.88)) band.classList.add('in');
    else band.classList.remove('in');

    if (phase === 'in' && t >= IN_MS) { finish(); return; }
    raf = window.requestAnimationFrame(render);
  }

  function start() {
    if (raf != null) return;
    if (reduced) { renderStatic(); return; }
    raf = window.requestAnimationFrame(render);
  }
  function stop() {
    if (raf != null) { window.cancelAnimationFrame(raf); raf = null; }
  }

  function renderStatic() {
    pushH(SHADE_H);
    band.classList.add('in');
  }

  var holdTimer = null;
  var swapTimer = null;
  function clearHold() { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } }

  function armHold() {
    clearHold();
    if (hovered) return;
    if (holdMs == null) return;
    holdTimer = setTimeout(retract, holdMs);
  }

  function open(it, fromTravel) {
    holdMs = holdFor(it);
    paint(it);
    trace(it, speak(it));
    try { D.body.classList.add('qm-shade'); } catch (e) { }
    phase = 'out';
    phaseT0 = now() - (fromTravel > 0 ? Math.round(mercuryInv(cl01(fromTravel)) * OUT_MS) : 0);
    if (reduced) { renderStatic(); armHold(); return; }
    start();
  }

  function swap(it) {
    holdMs = holdFor(it);
    clearHold();
    if (swapTimer) clearTimeout(swapTimer);
    trace(it, speak(it));
    band.classList.add('swapping');
    swapTimer = setTimeout(function () {
      swapTimer = null;
      paint(it);
      band.classList.remove('swapping');
      armHold();
    }, SWAP_MS);
  }

  function retract() {
    clearHold();
    if (swapTimer) { clearTimeout(swapTimer); swapTimer = null; }
    if (phase === 'in' || phase === 'idle') return;
    if (reduced) { finish(); return; }
    phase = 'in';
    phaseT0 = now();
    start();
  }

  function finish() {
    reset();
    try { API.shadeDone(); } catch (e) { }
  }

  function reset() {
    stop();
    clearHold();
    if (swapTimer) { clearTimeout(swapTimer); swapTimer = null; }
    phase = 'idle';
    band.classList.remove('in');
    band.classList.remove('swapping');
    lastH = -1;
    try { D.documentElement.style.removeProperty('--qm-shade-base-h'); } catch (e) { }
    try { D.body.classList.remove('qm-shade'); } catch (e) { }
  }

  API.onShade(function (msg) {
    var m = msg || {};
    if (!m.open) { reset(); return; }
    var it = m.item;
    if (!it || !it.title) return;
    if (m.baseH > 0) {
      try {
        D.documentElement.style.setProperty('--qm-shade-base-h', Math.round(m.baseH) + 'px');
      } catch (e) { }
    }
    if (phase === 'idle') open(it, 0);
    else if (phase === 'in') open(it, lastH / SHADE_H);
    else swap(it);
  });

  band.addEventListener('mouseover', function () { hovered = true; clearHold(); });
  band.addEventListener('mouseout', function () { hovered = false; armHold(); });
})();
