'use strict';
/**
 * stripShade — the band at the bottom of the strip, and the clock that grows
 * the window around it.
 *
 * ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
 * It is not a toast, a capsule, or a companion window. Four earlier versions
 * were: a capsule below the strip, a capsule on a liquid neck, a lip glued to
 * the strip's edge, and finally two squared edges overlapping by a pixel. Every
 * one of them was read the same way — "it looks like something is coming" —
 * because every one of them WAS a second thing arriving. Two windows means two
 * NSVisualEffectViews, each blurring its own backdrop, so a tone step crossed
 * the seam that no amount of geometry could close.
 *
 * So the band is INSIDE THE PANEL. It shares the panel's glass because it IS
 * the panel; there is no seam to hide because there is no second surface.
 *
 * ── THE ROW IS DERIVED; THE CLOCK ONLY REPORTS ──────────────────────────────
 * One rAF loop owns one number and reports it to main every frame. It does NOT
 * size anything in the DOM: the reserved row is `100vh - --qm-shade-base-h` in
 * CSS, so it tracks the window itself and can never be a frame out of step with
 * it. The composer is `margin-top: auto`, so a single such frame would move it
 * 56px and back — at both ends of every notification.
 *
 * What main does with the number depends on whether there is glass:
 *
 *   ON GLASS the window jumps to its full extent on the first reported frame,
 *   and the number then slides the MATERIAL'S BOTTOM EDGE down inside it. That
 *   is the whole animation. The extra 56px is invisible until the clip reaches
 *   it, because on glass the panel paints nothing — the acrylic IS the surface.
 *
 *   WITHOUT GLASS there is no clip to slide, so the window's own bottom edge is
 *   the only thing that can uncover the row and main walks it frame by frame.
 *
 * The split exists because a window resize is not synchronised with the
 * renderer's paint: walking `setBounds` at 60fps races the DOM by a frame in
 * each direction, which is exactly the jitter — and the same reason Mercury
 * sizes the strip to its whole stage once and animates the clip inside it.
 *
 * A CSS transition on the height would be a second animator racing that, which
 * is why the travel is solved here rather than declared in the stylesheet.
 */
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

  /** MUST equal `SHADE_H` in ipc/notifyBud.js. Main sizes the window from the
   *  number this file reports, and clamps it to its own copy — so a disagreement
   *  is a sentence clipped by the window edge. */
  var SHADE_H = 56;

  var OUT_MS = (CORE && CORE.TIMING && CORE.TIMING.swellMs) || 384;
  var IN_MS = 420;
  var SWAP_MS = (CORE && CORE.TIMING && CORE.TIMING.swapMs) || 150;

  var reduced = false;
  try {
    reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) { /* no matchMedia — full motion */ }

  // ── Mercury, sampled ────────────────────────────────────────────────────
  // The panel open's curve, solved rather than approximated, so the band and
  // the CSS ladder are demonstrably the same easing.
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

  /** Where in the swell a given extension sits. Only used to CATCH a band that
   *  is already on its way back down: restarting that from t=0 would snap the
   *  panel shut and re-open it, which is the stutter the swap path exists to
   *  avoid. Mercury is monotonic, so a bisection is exact enough for one frame. */
  function mercuryInv(y) {
    var lo = 0, hi = 1, mid = 0;
    for (var i = 0; i < 16; i++) {
      mid = (lo + hi) / 2;
      if (mercury(mid) < y) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }

  // ── state ───────────────────────────────────────────────────────────────
  var phase = 'idle';       // idle | out | hold | in
  var phaseT0 = 0;
  var holdMs = null;        // null = ACTIONABLE, waits for an answer
  var hovered = false;
  var raf = null;
  var lastH = -1;

  function now() { return Date.now(); }

  function holdFor(it) {
    if (CORE && typeof CORE.holdMsFor === 'function') {
      try { return CORE.holdMsFor(it); } catch (e) { /* fall through */ }
    }
    return (it && it.actions && it.actions.length) ? null : 2600;
  }

  /** Report the live height, once per real change. */
  function pushH(h) {
    var hh = Math.round(h);
    if (hh === lastH) return;
    lastH = hh;
    // REPORTING ONLY. The reserved row is NOT written from here — it is
    // `100vh - baseH` in CSS, so it tracks the window itself and can never be a
    // frame out of step with it. See `open`.
    try { API.shadeHeight(hh); } catch (e) { /* a dropped frame is not fatal */ }
  }

  /**
   * Swap the tone class WITHOUT rewriting className.
   *
   * The band also carries `qm-shade` and `in`; `el.className = 'tone-x'` would
   * wipe both — the exact hazard `pillNotify._clearToneClasses` documents, and
   * the bug that shipped a glassless bud for four revisions.
   */
  function setTone(el, tone) {
    if (!el) return;
    var keep = 'tone-' + (tone || 'neutral');
    var list = Array.prototype.slice.call(el.classList);
    for (var i = 0; i < list.length; i++) {
      if (list[i].indexOf('tone-') === 0 && list[i] !== keep) el.classList.remove(list[i]);
    }
    el.classList.add(keep);
  }

  /**
   * Paint `title` with `em` bolded, WITHOUT innerHTML.
   *
   * The emphasised word is routinely the one part of a notification that comes
   * from outside — a dictated word, a filename, the name of the app you are in.
   * Text nodes mean there is no point in the pipeline where a title becomes
   * markup. Same rule as `pillNotify.paintTitle`.
   */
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

  /**
   * Say it out loud.
   *
   * THE SHADE OWNS ITS OWN VOICE, and that is the fix rather than a nicety.
   * The sound used to be played by `pillNotify`'s driver, on the theory that
   * the voice belongs to the ITEM and so should sit in the one funnel every
   * notification passes through. Sound reasoning — except main shows the shade
   * DIRECTLY now (ipc/pill.js), so for the one surface you actually see while
   * the strip is open, that funnel is a different code path from the thing on
   * screen. The band appeared and nothing was heard.
   *
   * A notification is displayed by exactly one surface. That surface speaks.
   * Then "it appeared" and "it was announced" cannot come apart.
   *
   * The outcome is reported alongside the route, because a silent notification
   * is otherwise indistinguishable from a notification that never arrived —
   * which is how this went unnoticed in the first place.
   */
  function speak(it) {
    if (!it) return 'no-item';
    if (it.silent) return 'off';          // main's veto, read from the store
    var snd = window.QMSound;
    if (!snd || typeof snd.notify !== 'function') return 'no-voice';
    var id = it.tier;
    try {
      if (CORE && typeof CORE.tierFor === 'function') id = CORE.tierFor(it.tier).id;
    } catch (e) { /* fall back to the raw tier */ }
    try { return snd.notify(id) ? 'ok' : 'tier-is-silent'; } catch (e) { return 'threw'; }
  }

  function trace(it, how) {
    try {
      if (API.notifyTrace) API.notifyTrace({ id: it && it.id, tier: it && it.tier, route: 'shade · sound:' + how });
    } catch (e) { /* a missing channel must never cost the notification */ }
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
          // Through the driver where possible: a renderer-local handler (the
          // dictionary Undo) must run even though main pushed this item, and
          // `notifyAction` alone only reaches callbacks MAIN registered.
          try {
            var drv = window.QMNotify;
            if (drv && typeof drv.relay === 'function') drv.relay(it.id, a.id);
            else API.notifyAction(it.id, a.id);
          } catch (err) { /* still retract */ }
          // Answered, so it retires immediately — an ACTIONABLE band has no
          // hold and would otherwise sit out for the rest of the session.
          retract();
        });
        actsEl.appendChild(b);
      });
    }
  }

  // ── the frame ───────────────────────────────────────────────────────────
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

    // THE REVEAL CONTRACT: the sentence waits until 88% of the swell — the box
    // has to be able to contain it — and is gone before the box closes again.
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

  /** Reduced motion: the band is simply THERE, at full extent, with no travel. */
  function renderStatic() {
    pushH(SHADE_H);
    band.classList.add('in');
  }

  // ── lifecycle ───────────────────────────────────────────────────────────
  var holdTimer = null;
  var swapTimer = null;
  function clearHold() { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } }

  function armHold() {
    clearHold();
    if (hovered) return;               // an unread sentence under the cursor is being read
    if (holdMs == null) return;        // ACTIONABLE waits for an answer
    holdTimer = setTimeout(retract, holdMs);
  }

  function open(it, fromTravel) {
    holdMs = holdFor(it);
    paint(it);
    trace(it, speak(it));
    try { D.body.classList.add('qm-shade'); } catch (e) { /* ignore */ }
    phase = 'out';
    // Resume from wherever the band actually is, not from closed.
    phaseT0 = now() - (fromTravel > 0 ? Math.round(mercuryInv(cl01(fromTravel)) * OUT_MS) : 0);
    if (reduced) { renderStatic(); armHold(); return; }
    start();
  }

  /** A second notification into an OPEN band: fade the sentence and repaint.
   *  The band never closes and re-opens — that flicker is what makes a run of
   *  notifications read as a stutter, and here it would be the whole panel
   *  bobbing down and back up. */
  function swap(it) {
    holdMs = holdFor(it);
    clearHold();
    if (swapTimer) clearTimeout(swapTimer);
    // A swap is a NEW notification arriving, not a re-render of the old one —
    // so it speaks too. Only the box is spared the close-and-reopen.
    trace(it, speak(it));
    band.classList.add('swapping');
    swapTimer = setTimeout(function () {
      swapTimer = null;
      paint(it);
      band.classList.remove('swapping');
      armHold();
    }, SWAP_MS);
  }

  /** Retract, then tell main there is nothing left — which is what puts the
   *  window's size lock back on. */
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
    try { API.shadeDone(); } catch (e) { /* main aborts it on the next view change */ }
  }

  /** Everything back to zero WITHOUT telling main — used by `finish` (which
   *  reports separately) and by main's own close, where the bounds are already
   *  restored and one more `shade:height` would be a stale number arriving after
   *  the lock went back on. */
  function reset() {
    stop();
    clearHold();
    if (swapTimer) { clearTimeout(swapTimer); swapTimer = null; }
    phase = 'idle';
    band.classList.remove('in');
    band.classList.remove('swapping');
    lastH = -1;
    // Safe in any order: main has already put the window back, and the row is
    // `100vh - baseH`, so it is 0 before either of these runs.
    try { D.documentElement.style.removeProperty('--qm-shade-base-h'); } catch (e) { /* ignore */ }
    try { D.body.classList.remove('qm-shade'); } catch (e) { /* ignore */ }
  }

  API.onShade(function (msg) {
    var m = msg || {};
    if (!m.open) { reset(); return; }
    var it = m.item;
    if (!it || !it.title) return;
    // THE ROW IS DERIVED, NOT DRIVEN. `baseH` is the window's height before the
    // shade; the CSS row is `100vh - baseH`, so it is exactly the growth on
    // every frame — 0 before main grows the window, 56 after, and correct at
    // every intermediate size on the no-glass walk. There is no message to keep
    // in step and therefore no frame where the composer can jump.
    if (m.baseH > 0) {
      try {
        D.documentElement.style.setProperty('--qm-shade-base-h', Math.round(m.baseH) + 'px');
      } catch (e) { /* ignore */ }
    }
    if (phase === 'idle') open(it, 0);
    else if (phase === 'in') open(it, lastH / SHADE_H);  // caught on the way back down
    else swap(it);
  });

  // Hover pauses the hold — the same affordance the pill toast has.
  band.addEventListener('mouseover', function () { hovered = true; clearHold(); });
  band.addEventListener('mouseout', function () { hovered = false; armHold(); });
})();
