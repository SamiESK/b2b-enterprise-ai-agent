'use strict';
/**
 * surface-state.js — the ONE state switch for the unified pill/strip surface.
 *
 * Loaded as a classic script BEFORE floating-btn.js and the strip bundle, so
 * both drive the same engine (the pill is a classic script and can't import
 * the ES modules the strip uses). Exposed as window.QMSurface.
 *
 * Everything visual is CSS (css/surface-morph.css). This file only swaps
 * exactly one size class, picks exactly one layer, and manages the two things
 * CSS can't: the busy width (set per phase label) and the user-resized panel.
 *
 * THE RULE: #pill is never destroyed, rebuilt or re-parented. Every transition
 * depends on it staying the same DOM node with a class swapped.
 */
(function () {
  const SIZE_CLASS = {
    bar:        'is-bar',
    pill:       'is-pill',
    dictation:  'is-dictation',
    command:    'is-command',
    processing: 'is-processing',
    busy:       'is-busy',
    // NOTIFY — the pill-hosted toast. A rung, not an overlay: the pill IS the
    // toast, so a notification with text to read takes the surface the same way
    // dictation or the busy narration does. Like `busy` it has NO declared
    // width — lib/pillNotify.js measures the card's own text and sets the box
    // inline (see the inline-size exception below).
    notify:     'is-notify',
    // ERROR — see surfaceGeometry.RUNGS. Without an entry here the fallback is
    // `SIZE_CLASS.pill`, so the surface wore `is-pill` (132x46) while
    // `.pill.state-error` sized it 135x44 and the glass was clipped to the bar:
    // three different answers to how big the pill is.
    error:      'is-error',
    panel:      'is-panel',
  };

  // ── WHICH RUNG CHANGES NEED A CUT AT A SIDE-CENTRE ANCHOR ─────────────────
  //
  // The cut exists for ONE failure: a box tweened between a TALL rung (46x150,
  // standing on end) and a WIDE one (~330x46) passes through a large near-
  // square, which border-radius 999 paints as a blob (the filmed bug).
  //
  // It is NOT simply "the orientation flipped". The resting BAR is 7x46 and the
  // hovered PILL is 132x46 — that crossing flips orientation but keeps the
  // height, so it is a pure width ease: the sliver widening out of the screen
  // edge, which is exactly the motion the side dock is supposed to have. Cutting
  // it would throw away the nicest transition in the app.
  //
  // So the rule is TALL ⇄ WIDE, not vertical ⇄ horizontal. `bar` is in neither
  // set: at 7x46 it is small enough that a tween to anything reads as a capsule
  // growing, never a blob. (surfaceGeometry.VERTICAL_RUNGS answers a different
  // question — which rungs ROTATE — so the lists deliberately differ.)
  const TALL = { dictation: 1, command: 1 };                       // 46 x 150
  const WIDE = { pill: 1, processing: 1, busy: 1, notify: 1 };     // ~132+ x 46

  let surface = null;
  let layers = {};
  let cur = 'bar';
  let turnActive = false;      // a command is running (drives the collapse reroute)
  let userPanel = null;        // { w, h } once the user has resized the panel
  let holdTimer = null;        // a deferred rung report — see reportRung/holdGlass
  // How long the glass may take to reach the CURRENT rung, set by setState and
  // reused by every follow-up report for that rung (the converge retry, a
  // mid-flight resize). null = the ladder's own duration.
  let rungMs = null;
  // The trailing convergence report — see setState. Separate from holdTimer
  // because the hold is a DELAY (shrink protection) and this is a GUARANTEE.
  let convergeTimer = null;
  // Last width paintBusyWidth actually wrote — it now reports on change, and a
  // report per identical repaint would be a rung message per phase tick.
  let _lastPainted = 0;
  // Longest box transition on the collapsed ladder: the notify rung's own
  // .384s (collapsed-pill.css `.pill.is-notify`; `.surface` itself eases in
  // .30s, surface-morph.css). The convergence report waits this out so it
  // measures the SETTLED box, not one mid-ease.
  const LADDER_MS = 400;
  const watchers = [];         // setState subscribers (pillNotify)
  // Main's word (glass:ladder-live) that its glass engine cannot animate the
  // clip's corner and wants the box reported frame by frame on EVERY collapsed
  // rung, not only the measured ones — see _trackBoxToGlass.
  let _ladderLive = false;

  function _el(id) { return document.getElementById(id); }

  function init() {
    surface = _el('pill');
    if (!surface) return false;
    // The pill's existing regions ARE the layers (already absolute + inset:0).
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

  /** Which layer belongs to a state. */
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
      default:           return null;   // 'bar' — resting sliver, no content
    }
  }

  /**
   * The state switch. Swaps exactly one size class, shows exactly one layer.
   *
   * @param {string} next  bar|pill|dictation|command|processing|busy|notify|panel|error
   * @param {{holdGlass?:number}} [opts]
   *   `holdGlass` — DELAY the rung report by N ms.
   *
   *   THE GLASS MUST LEAD THE CONTENT. The rung report is what re-shapes the
   *   composition backdrop (ipc/pill.js `pill-rung` → windowManager
   *   `refreshPillGlass` → an INSTANT `setShape`), while the CSS box eases to
   *   its new size over the ladder's transition. Growing, that ordering is
   *   already right: the glass jumps to the target and the box catches up
   *   inside it, so any disagreement is a hairline of extra acrylic — the
   *   frosted rim every native Windows surface has.
   *
   *   SHRINKING, the same ordering is exactly wrong: the capsule would snap
   *   small while the box is still wide, and the outermost pixels of a toast —
   *   its text and its border — would paint onto the BARE DESKTOP for the whole
   *   half-second return. `holdGlass` keeps the outgoing (larger) capsule until
   *   the box has finished narrowing, then reports the settled size. It is the
   *   collapsed-ladder twin of `surfaceGeometry.inflate`'s argument, and the
   *   reason it lives here rather than at a call site is that this is the only
   *   place a rung is ever reported.
   */
  function setState(next, opts) {
    if (!surface && !init()) return;

    // Collapsing while a turn is running lands in the BUSY pill, not the
    // resting pill — otherwise the narration vanishes and the turn looks
    // dropped. (No equivalent before the busy states existed.)
    if ((next === 'pill' || next === 'bar') && turnActive) next = 'busy';

    // ORDERING GUARD: the pill's own idle/hover path can ask for a collapsed
    // rung while the strip is still expanded (observed live: "panel → bar"
    // logged with body still qm-expanded). Honouring it there swaps the panel
    // out from under an open strip. The view mode is the authority for
    // panel-vs-pill, so ignore collapsed rungs until it says collapsed.
    const expandedNow = document.body.classList.contains('qm-expanded');
    if (expandedNow && next !== 'panel') return;

    // ── AN ORIENTATION FLIP IS A CUT, NEVER A TWEEN ──────────────────────────
    // At a side-centre anchor (body.qm-vertical) the geometry rungs stand on
    // end (surfaceGeometry.VERTICAL_RUNGS) while the text rungs stay
    // horizontal. Easing BOTH axes between the two — 46x150 dictation →
    // ~330x46 processing — drags the box through a giant rounded square, and
    // with radius 999 that paints as a huge circle-ish blob for the whole
    // half-second ladder ease, glass and window chasing it out of phase (the
    // field video: "Transcribing…" floating inside a giant ring). Unlike
    // shapes don't morph; they CUT: suppress the transition for this one swap
    // so box, glass report and window request land in the same frame. The
    // class comes off two frames later, so every same-orientation change
    // (the measured label width landing a beat after this) keeps the ladder.
    const vertNow = document.body.classList.contains('qm-vertical');
    const flip = vertNow && ((TALL[cur] && WIDE[next]) || (WIDE[cur] && TALL[next]));
    if (flip) {
      // The GLASS must cut with us. Main's own flip test is a geometric proxy
      // (both axes > 8px) and misses the vertical dock's bar⇄pill — height
      // moves ~6px there — so the box landed in one frame while the mask eased
      // for half a second: a wide slab of acrylic sweeping behind an
      // already-settled capsule ("there's like 2 things animating"). The
      // renderer is the authority on what is a cut, so the decision rides the
      // next rung report instead of being re-derived worse on the other side.
      _cutNext = true;
      surface.classList.add('qm-cut');
      const raf = (typeof requestAnimationFrame === 'function')
        ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      raf(() => raf(() => { try { surface.classList.remove('qm-cut'); } catch {} }));
    }

    // Swap exactly one size class.
    Object.values(SIZE_CLASS).forEach(c => surface.classList.remove(c));
    surface.classList.add(SIZE_CLASS[next] || SIZE_CLASS.pill);
    // Legacy hook: some CSS/JS still keys off `.collapsed` for the resting bar.
    surface.classList.toggle('collapsed', next === 'bar');

    // Pick the layer for this state.
    const want = layerFor(next);
    Object.entries(layers).forEach(([k, el]) => {
      if (!el) return;
      el.classList.toggle('show',  k === want);
      // .delay only when expanding to panel — the box gets a head start before
      // the dense content appears.
      el.classList.toggle('delay', k === want && next === 'panel');
    });

    // Let the class own the size — EXCEPT the two states that don't have a
    // declared width. A stale inline size is the usual cause of a morph that
    // half-works.
    if (next === 'panel') {
      if (userPanel) {
        surface.style.width  = userPanel.w + 'px';
        surface.style.height = userPanel.h + 'px';
      } else {
        surface.style.width = ''; surface.style.height = '';
      }
    } else if (next === 'busy') {
      _lastPainted = 0;            // a new turn re-reports even at the same width
      surface.style.height = '';   // class owns height…
      // …but LEAVE width — the label owns it (paintBusyWidth). PROCESSING used
      // to share this branch, but by request it is now a FIXED 132px rung — the
      // same capsule as the active recording pill — so it falls through to the
      // default clear below and its declared CSS width owns the box, exactly
      // like dictation and command. surfaceGeometry.MEASURED_RUNGS is busy +
      // notify now.
    } else if (next === 'notify') {
      // LEAVE BOTH. The toast is sized to its own text, measured by
      // lib/pillNotify.js BEFORE the shell grows and written as an inline box.
      // Clearing either here would drop the toast back to the ladder's
      // undeclared width (i.e. shrink-to-fit against a 46px bar) for one frame,
      // which is the same class of bug the busy exception above exists for.
    } else {
      surface.style.width = ''; surface.style.height = '';
    }

    // One line per transition — the fastest way to tell a missed signal from a
    // CSS fight when something doesn't appear.
    try { console.log(`[surface] ${cur} → ${next} | classes="${surface.className}" | body="${document.body.className}"`); } catch {}
    cur = next;
    // Tell main which rung we're on. The expand morph has to START from the
    // shape actually on screen — the user almost never opens from the resting
    // 46x7 bar, they open from the 132x46 pill (hovered, command, dictation). Main assuming the bar snapped the window down to
    // a 7px sliver before animating, which destroyed the very pill that was
    // just clicked. Mirrors the existing pill-busy-width report.
    //
    // A NEW setState ALWAYS CANCELS A PENDING HOLD. Two rungs in flight with a
    // stale deferred report between them would shape the glass for a rung that
    // is no longer on screen — the exact failure the hold exists to prevent,
    // one beat later.
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    // The glass's clock for this rung. It travels with every report of it, so
    // the converge retry and any mid-flight re-report ease on the same curve
    // rather than reverting to the ladder's.
    rungMs = (opts && Number.isFinite(opts.glassMs) && opts.glassMs > 0) ? Math.round(opts.glassMs) : null;
    const hold = (opts && Number.isFinite(opts.holdGlass)) ? Math.max(0, opts.holdGlass) : 0;
    if (hold > 0) {
      holdTimer = setTimeout(() => {
        holdTimer = null;
        // NO `if (cur !== next) return` HERE. That guard read as "don't report a
        // rung we have already left", which is the right INTENT and was the
        // wrong CODE: reportSize() sends `cur` — the LIVE rung and the LIVE
        // measured box — never `next`. So it is always safe to call, and
        // returning instead threw away the one message that would have corrected
        // main's stale rung.
        reportSize();
      }, hold);
    } else {
      reportSize();
    }
    // ── THE REPORT MUST CONVERGE, NOT MERELY BE ATTEMPTED ────────────────────
    //
    // main shapes the composition glass from the LAST rung it heard about
    // (windowManager `_collapsedGlassShape`). One dropped report therefore does
    // not degrade — it STICKS: the glass keeps the previous rung's size forever
    // while the CSS renders the new one, which is a 134x48 glass capsule around a
    // 46x7 bar. Two pills, one inside the other, "sometimes".
    //
    // A single attempt has several ways to be lost: a superseded hold (above), an
    // exception inside reportRung, or an IPC that lands before main is listening.
    // So a trailing report always runs once the ladder transition has finished —
    // AFTER any hold, so the shrink protection the hold exists for is preserved.
    //
    // Idempotent by construction: reportSize() measures the DOM at call time, so
    // re-reporting the same rung costs one IPC and cannot be wrong.
    if (convergeTimer) { clearTimeout(convergeTimer); convergeTimer = null; }
    let tries = 0;
    const converge = () => {
      convergeTimer = null;
      // reportSize() refuses mid-morph (the measurement would be the panel's).
      // RETRY rather than give up — a lost report is what makes a stale rung
      // stick, which is the whole failure this convergence exists to close.
      // Bounded: ~6 attempts over ~1.4s, then stop. A morph is 620ms.
      if (!reportSize() && ++tries < 6) {
        convergeTimer = setTimeout(converge, 240);
      }
    };
    convergeTimer = setTimeout(converge, Math.max(hold, LADDER_MS) + 60);
    // A running turn repaints into whichever shell just became visible.
    if (turnActive) paintBusy();
    // THE GLASS RIDES THE BOX where main asked for it (setLadderLive). On the
    // engine that cannot animate its clip's corner the rung ease used to be a
    // 16ms main-process stepper, which is not aligned to the display and
    // drifts whenever main is busy — the hover's 52→132 widen juddered and the
    // acrylic trailed the box. Reported a frame ahead from the renderer's own
    // rAF (the way the measured rungs always were), the glass is the exact
    // stadium of each frame's box, on the display's clock. The panel is the
    // morph engines' and never tracked.
    if (_ladderLive && next !== 'panel') _trackBoxToGlass();
    // Anything that cares which rung is live (pillNotify) hears it here, so
    // there is one broadcast rather than a second state machine guessing.
    for (const fn of watchers) { try { fn(next); } catch {} }
  }

  /**
   * Report the CURRENT rung and its measured box to main.
   *
   * Split out of setState because two rungs are sized by JS rather than by the
   * ladder — `busy` (the phase label) and `notify` (the toast's own text) — and
   * both can change width WITHOUT changing rung. Without a way to re-report,
   * `state.pillRung.w` in main freezes at whatever the first paint measured and
   * the glass capsule freezes with it.
   */
  // One-shot: set by the flip branch above, consumed by the report it precedes.
  let _cutNext = false;
  function reportSize() {
    if (!surface) return false;
    // NEVER MID-MORPH. This measures the LIVE DOM, and during the pill⇄strip morph
    // the box is somewhere between the pill and the panel. At the collapse settle
    // it is still PANEL-sized while `cur` has already flipped to 'bar', so main
    // shapes the collapsed capsule from panel dimensions — observed in the field
    // as rung "bar" reported [397,723], painted as a 294x132 glass slab in a
    // 300x130 window.
    //
    // Returns false so the caller can retry rather than lose the report: dropping
    // it is what made a stale rung STICK in the first place.
    const b = document.body.classList;
    if (b.contains('qm-morphing') || b.contains('qm-expanded')) return false;
    // ── THE TARGET, NOT THE TWEEN ────────────────────────────────────────────
    //
    // `offsetWidth` on a transitioning box is its value AT THIS FRAME, and this
    // runs synchronously after the class swap — so every report is the OLD box
    // under the NEW rung's name:
    //     {"rung":"pill","reported":[46,7]}     <- the bar's box
    //     {"rung":"notify","reported":[50,8]}   <- the bar's box, under a toast
    //
    // For the declared rungs main ignores the numbers (the ladder is
    // authoritative), which is why this stayed invisible. But `busy` and
    // `notify` are the two rungs main MEASURES — it sizes the pill window from
    // them — and there the frame-zero value is a 300px window under a 442px
    // toast, whose card then gets clipped at both ends.
    //
    // The inline width/height IS the target: it is set by the same code that
    // computed it (`paintBusyWidth`, pillNotify's `sizeShell`), one statement
    // before the swap, and it is exactly the pair of rungs that has one.
    // Falling back to the rect keeps every CSS-sized rung reporting what it
    // always did.
    const target = (v) => { const n = parseFloat(v); return n > 0 ? Math.round(n) : 0; };
    const w = target(surface.style.width) || surface.offsetWidth;
    const h = target(surface.style.height) || surface.offsetHeight;
    try {
      const cut = _cutNext; _cutNext = false;
      // The MODE rides along for the one rung both modes share: main draws the
      // glass's white edge on dictation's "Transcribing…" capsule, never on
      // command's, whose blue rim is its edge (windowManager STRIP_EDGE). The
      // class is on the pill from the moment listening starts until it idles.
      const mode = surface.classList.contains('mode-command') ? 'command' : null;
      window.floatAPI?.reportRung?.(cur, w, h, false, rungMs, cut, mode);
      // MEASURE THE EDGE, don't infer it. `.bar-edge` draws the silent sliver's
      // white silhouette at inset:0 of the surface, so if the two disagree the
      // glow outlines something other than the pill — and the only way to know
      // is to read both rects after layout has settled. One line, at rest only.
      if (cur === 'bar') {
        requestAnimationFrame(() => {
          try {
            const edge = surface.querySelector('.bar-edge');
            const sr = surface.getBoundingClientRect();
            const er = edge && edge.getBoundingClientRect();
            // Edge should now be 2px LARGER than the surface on each axis and
            // offset -2,-2 from it — i.e. flush with the glass mask. Anything
            // else means the border or the mask inset moved.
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

  /**
   * THE BROWSER'S OWN ANSWER to "how wide does this pill want to be".
   *
   * `.pill.state-busy` and `.pill.state-processing` are `width: max-content` —
   * the CSS already sizes them exactly to their content. The ONLY reason JS
   * writes an inline width at all is so the box can TRANSITION between phase
   * labels (you cannot animate to or from an intrinsic size) and so main can be
   * told a number for the window and the glass.
   *
   * So do not model the layout in arithmetic. Every version of that sum has
   * been wrong in a different way — glyph + gap + label + padding + slack, with
   * the label read off an inline span whose scrollWidth is 0 — and each fix
   * traded one wrong number for another. Clear the inline width, let
   * `max-content` answer, and put it back. One forced reflow per phase change,
   * and the number is right by construction because it IS the layout.
   */
  function naturalWidth() {
    if (!surface) return 0;
    const pinned = surface.style.width;
    const pinnedMax = surface.style.maxWidth;
    surface.style.width = '';
    // LIFT THE VIEWPORT CAP FOR THE MEASUREMENT. `.pill.state-busy` (and
    // `.state-processing`) are `max-width: calc(100vw - 8px)`, so measured
    // inside a window that has not grown yet, a long label reports AT MOST
    // `innerWidth - 8` — never its true width. The window was then asked for
    // that plus the 16px margin, i.e. 8px more than it currently has: the busy
    // pill converged on a long label in +8px stair-steps, one rAF + IPC + OS
    // resize + resize event per step — the "width crawls after the label"
    // field bug. Unclamped, the first measurement is the real content width
    // and the window is asked for the right size ONCE. (pillNotify's
    // measureCard lifts the same cap for the same reason.) Rendering stays
    // clamped throughout: this is synchronous, no frame paints while the cap
    // is off, and the inline width written back by paintBusyWidth is itself
    // still subject to max-width until the window makes room.
    surface.style.maxWidth = 'none';
    const w = Math.ceil(surface.getBoundingClientRect().width) || 0;
    surface.style.maxWidth = pinnedMax;
    if (pinned) surface.style.width = pinned;
    return w;
  }

  /**
   * Width for the busy pill, measured from the rendered phase row. Transitions
   * at .5s like every other box change because it's the same CSS transition.
   */
  function paintBusyWidth(px) {
    if (!surface) return;
    if (cur !== 'busy' && cur !== 'processing') return;
    if (!(px > 0)) return;
    // NEVER PIN THE BOX NARROWER THAN ITS OWN CONTENT.
    //
    // This inline width BEATS `.pill.state-busy { width: max-content }` — an
    // inline style always does — so one bad measurement does not degrade, it
    // CLAMPS. That is exactly what happened: the caller measured an inline
    // <span> with scrollWidth (0 on inline elements), asked for ~70px, and the
    // pill ellipsised "Using Gemini…" down to "Usi" inside a window with room
    // to spare.
    //
    // `.surface` is `overflow: hidden`, so its own scrollWidth is the unclipped
    // width of its content — the layout engine's answer to the same question
    // the caller was computing. Taking the larger of the two means a caller can
    // be wrong low and the label still reads. Same principle as pillNotify's
    // `fitToContent`, and the reason that bug could not have survived here.
    const w = Math.max(Math.round(px), naturalWidth());
    if (w === _lastPainted) return;
    _lastPainted = w;
    surface.style.width = w + 'px';
    // AND TELL MAIN. This is a rung RESIZE, and the glass capsule is shaped
    // from the last rung report — so changing the box here without reporting
    // leaves the glass at whatever width the box had when the rung was entered,
    // which for busy/processing is BEFORE the label was painted and measured.
    // The pill then paints its glyph outside its own acrylic: the icon floating
    // to the left of the capsule, on bare desktop.
    //
    // It has never been correct to skip this. It was survivable only because
    // the width being painted was garbage (0-width inline span → ~70px) and got
    // clamped to the window minimum, so the two wrong numbers agreed.
    //
    // AND THE GLASS IS SLAVED TO THE BOX, FRAME BY FRAME.
    //
    // Every earlier attempt animated the mask SEPARATELY (same duration, same
    // curve) and the two clocks — Blink's transition vs the compositor's mask
    // — drifted anyway: the field videos show the acrylic edge up to ~30px
    // from the box edge mid-ease, and the luminosity veil (7-18% white,
    // painted BY the box) makes that gap read as "two things being rendered".
    // Two systems animating one edge can never be pixel-locked. So only the
    // BOX animates now: a rAF tracker reads the box's real rendered width each
    // frame for the transition's duration and reports it LIVE — main snaps the
    // mask to each sample (no ease). The mask is then never more than one
    // frame behind the box, which at peak ease velocity is a hairline of
    // acrylic that reads as a motion rim, not a second object.
    _trackBoxToGlass();
  }

  /** rAF mask-tracker for the measured rungs — see paintBusyWidth. Bounded to
   *  the ladder ease + margin; stops early once the box holds still; restarted
   *  (deadline extended) by every new paint. Same morph guard as reportSize:
   *  mid-morph the mercury animation owns the glass, so tracking pauses. */
  let _trackRaf = 0;
  let _trackUntil = 0;
  let _trackLastW = 0;
  let _trackLastH = 0;
  let _trackStable = 0;
  function _trackBoxToGlass() {
    const nowFn = (typeof performance !== 'undefined' && performance.now) ? () => performance.now() : () => Date.now();
    _trackUntil = nowFn() + LADDER_MS + 200;
    _trackStable = 0;
    if (_trackRaf) return;   // already running — the new deadline extends it
    const raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
    const tick = () => {
      _trackRaf = raf(() => {
        _trackRaf = 0;
        if (!surface) return;
        // The measured rungs always tracked; every collapsed rung does once
        // main asks for it (setLadderLive). The panel is the morph's.
        if (cur === 'panel') return;
        if (!_ladderLive && cur !== 'busy' && cur !== 'processing') return;   // rung left — its own setState reported
        const b = document.body.classList;
        if (b.contains('qm-morphing') || b.contains('qm-expanded')) return;
        const w = surface.offsetWidth, h = surface.offsetHeight;
        if (Math.abs(w - _trackLastW) >= 1 || Math.abs(h - _trackLastH) >= 1) {
          // ONE FRAME AHEAD WHILE GROWING. A sample reaches the mask a frame
          // after the box painted it, and on the way up that frame is the box
          // (and the icons in it) standing a step outside the glass. Reporting
          // this frame's size plus the step it just took puts the glass where
          // the box will be when the mask is drawn: the glass leads, which is
          // the frosted rim every native surface has (surfaceGeometry.inflate).
          // Shrinking, the lagging mask is already the larger one, so no lead.
          // Main clamps a lead to the rung's declared size, so it never
          // overshoots the landing.
          const dw = _trackLastW ? Math.max(0, w - _trackLastW) : 0;
          const dh = _trackLastH ? Math.max(0, h - _trackLastH) : 0;
          _trackLastW = w; _trackLastH = h;
          _trackStable = 0;
          try { window.floatAPI?.reportRung?.(cur, w + dw, h + dh, true); } catch {}
        } else if (++_trackStable >= 3) {
          // Settled: one true-up at the pinned TARGET (the rendered width can
          // sit a fraction off it), then stop.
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

  /** A turn started/ended — drives the collapse reroute above. */
  function setTurnActive(v) {
    turnActive = !!v;
    if (!turnActive && cur === 'busy') setState('bar');
  }

  /** Remember a user-resized panel so the class doesn't override it. */
  function setUserPanel(w, h) { userPanel = (w && h) ? { w, h } : null; }

  /** Main's word that the glass wants the box frame by frame on every
   *  collapsed rung (glass:ladder-live) — see _trackBoxToGlass. */
  function setLadderLive(v) { _ladderLive = !!v; }

  window.QMSurface = {
    // naturalWidth IS EXPORTED, and the word matters. floating-btn's
    // _syncBusyWidth/_syncProcWidth call `window.QMSurface?.naturalWidth?.()`
    // — an optional CALL, so when this export was missing the whole measured-
    // width pipeline (pin the box → report the rung → ask for a window)
    // silently evaluated to undefined → want=0 → early return, on every phase
    // of every turn. The box rode raw max-content, the glass only heard a
    // width at state swaps plus the one converge tick, and froze at whatever
    // label was live then — the stale wide capsule beside a shorter label
    // ("the empty space on the left"). The regression test requires this
    // function on the export because the call sites cannot fail loudly.
    init, setState, naturalWidth, paintBusyWidth, setTurnActive, setUserPanel, onRepaint, paintBusy,
    reportSize, onState, setLadderLive,
    get state() { return cur; },
    get ladderLive() { return _ladderLive; },
    get turnActive() { return turnActive; },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
