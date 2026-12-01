'use strict';
/**
 * waveform — the app's ONE live-audio look, and the single loop that drives it.
 *
 * ── WHY THIS IS SHARED ──────────────────────────────────────────────────────
 * There were two waveforms and they did not agree. The pill's eleven bars were
 * driven by TIME-DOMAIN RMS through a fixed envelope, so they moved as one
 * shape breathing with the voice. The strip's four bars were driven by four
 * FREQUENCY BANDS, so they moved independently — a tiny spectrum analyser — and
 * a third case, the dictation relay, was driven by nothing at all and just ran
 * the CSS keyframes whether or not anyone was speaking.
 *
 * Three surfaces, three answers, one microphone. This is the one answer.
 *
 * ── THE CHARACTER ───────────────────────────────────────────────────────────
 * · LEVEL is RMS over the time domain, ×14 and clamped — speech sits around
 *   0.05–0.15 raw, so the gain is what makes ordinary talking reach full scale.
 * · The ENVELOPE makes the row a shape rather than a row: tall in the middle,
 *   short at the ends. It is the pill's own hand-drawn table, RESAMPLED rather
 *   than replaced: read straight, a fixed-length table cannot serve four bars
 *   (bar 3 of 4 would take index 3 — 0.85, near the peak — instead of its own
 *   position in the shape, and the row would come out lopsided). Sampling it by
 *   normalised position with linear interpolation is exact at eleven bars, so
 *   the pill is untouched, and correct at any other count.
 *
 *   It is close to `0.2 + 0.8·sin(πp)` but not equal — the table is drawn by
 *   hand and wanders up to 0.03 off that curve. The table is what shipped and
 *   what the pill looks like, so the table is what generalises.
 * · The WOBBLE is a per-bar sine at an irregular speed. Without it a bar row
 *   reads as a level meter; with it, it reads as something alive. The speeds
 *   are deliberately non-harmonic so the bars never march in step, and they are
 *   indexed modulo the table so four bars get four different ones.
 *
 * ── ONE LOOP, MANY ROWS ─────────────────────────────────────────────────────
 * Whoever owns the microphone calls `drive(analyser)`. Any number of bar rows
 * `bind()` themselves and are painted from the SAME rms on the SAME frame, so
 * the pill behind the strip and the strip's own capsule cannot drift apart.
 * That matters for the dictation relay in particular: the pill layer owns the
 * mic and the strip's capsule is what you can actually see, and they live in
 * one document (mini-strip.html), so this needs no IPC at all.
 */
(function () {
  /** Non-harmonic on purpose — see the header. Indexed modulo its length, so a
   *  four-bar row gets four different speeds rather than the first four. */
  var SPEEDS = [3.2, 4.1, 2.6, 3.7, 2.3, 3.4, 2.8, 3.9, 2.5, 4.2, 3.0];

  /** The pill's shipped envelope. Read directly for an eleven-bar row; sampled
   *  by position for any other. */
  var ENVELOPE = [0.2, 0.45, 0.7, 0.85, 0.95, 1.0, 0.95, 0.85, 0.7, 0.45, 0.2];

  /** Tall in the middle, short at the ends — the table above, resampled to `n`
   *  bars. At n = 11 the interpolation lands exactly on the stored points, so
   *  the pill's row is bit-for-bit what it always was. */
  function envelopeAt(i, n) {
    if (!(n > 1)) return 1;
    var last = ENVELOPE.length - 1;
    var x = (i / (n - 1)) * last;
    var lo = Math.floor(x);
    if (lo >= last) return ENVELOPE[last];
    return ENVELOPE[lo] + (ENVELOPE[lo + 1] - ENVELOPE[lo]) * (x - lo);
  }

  function speedAt(i) { return SPEEDS[i % SPEEDS.length]; }

  /**
   * The height of bar `i` of `n`, in px.
   *
   * `min` is the resting height — a row of dots, never nothing, because bars
   * that vanish in a silent moment read as a broken mic rather than a quiet
   * one. `span` is how far the loudest bar travels above it.
   */
  function heightFor(i, n, rms, t, min, span) {
    var wave = Math.sin(t * speedAt(i) + i * 2.0) * 0.5 + 0.5;
    return min + rms * envelopeAt(i, n) * (0.4 + wave * 0.6) * span;
  }

  /** RMS of a byte time-domain buffer, gained and clamped to 0..1. */
  function levelFrom(data) {
    if (!data || !data.length) return 0;
    var sum = 0;
    for (var i = 0; i < data.length; i++) {
      var v = (data[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(Math.sqrt(sum / data.length) * 14, 1);
  }

  /** Paint one row. Exported so a caller with its own clock can still get the
   *  house look without joining the shared loop. */
  function paint(nodes, rms, t, min, span) {
    if (!nodes) return;
    var n = nodes.length;
    for (var i = 0; i < n; i++) {
      nodes[i].style.height = heightFor(i, n, rms, t, min, span) + 'px';
    }
  }

  // ── the shared loop ─────────────────────────────────────────────────────
  var groups = [];          // { nodes, min, span }
  var analyser = null;      // whoever currently owns the microphone
  var buf = null;
  var raf = null;

  function _indexOf(nodes) {
    for (var i = 0; i < groups.length; i++) if (groups[i].nodes === nodes) return i;
    return -1;
  }

  function _rest(g) {
    for (var i = 0; i < g.nodes.length; i++) {
      var s = g.nodes[i].style;
      s.height = '';
      // The row's own CSS keyframes were suppressed while it was live (they
      // would fight the loop for the same property). Handing them back is what
      // restores the resting shimmer and the `.processing` animation.
      s.animation = '';
      s.transform = '';
    }
  }

  /**
   * Take over a bar row.
   *
   * `nodes` is used as the identity, so pass the same list to `unbind`. Binding
   * a row twice is a no-op rather than a second entry painting over the first.
   */
  function bind(nodes, opts) {
    if (!nodes || !nodes.length || _indexOf(nodes) >= 0) return;
    var o = opts || {};
    for (var i = 0; i < nodes.length; i++) {
      // The CSS keyframes animate the same bars. Two animators, one property.
      nodes[i].style.animation = 'none';
      nodes[i].style.transform = '';
    }
    groups.push({
      nodes: nodes,
      min: typeof o.min === 'number' ? o.min : 4,
      span: typeof o.span === 'number' ? o.span : 22,
    });
  }

  function unbind(nodes) {
    var at = _indexOf(nodes);
    if (at < 0) return;
    _rest(groups[at]);
    groups.splice(at, 1);
  }

  function frame() {
    raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame(frame) : null;
    if (!analyser) return;
    try { analyser.getByteTimeDomainData(buf); } catch (e) { return; }
    var rms = levelFrom(buf);
    var t = Date.now() * 0.001;
    for (var i = 0; i < groups.length; i++) {
      paint(groups[i].nodes, rms, t, groups[i].min, groups[i].span);
    }
    // Hand the raw level to anyone listening (the strip forwards it to the
    // overlay so its notes waveform can react to the same voice, over IPC —
    // the overlay has no microphone analyser of its own).
    if (_levelCb) { try { _levelCb(rms); } catch (e) {} }
  }
  var _levelCb = null;

  /** Whoever owns the microphone. The buffer is sized from the analyser rather
   *  than assumed, because the pill's is 512 and the strip's VAD one is 2048. */
  function drive(a) {
    if (!a) return;
    analyser = a;
    try { buf = new Uint8Array(a.fftSize); } catch (e) { buf = null; }
    if (raf == null && typeof requestAnimationFrame === 'function') frame();
  }

  /** Only the CURRENT driver can stop the loop — a stale teardown must not
   *  silence a row someone else is already driving. */
  function release(a) {
    if (a && analyser !== a) return;
    analyser = null;
    buf = null;
    if (raf != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    raf = null;
    for (var i = 0; i < groups.length; i++) _rest(groups[i]);
  }

  var API = {
    SPEEDS: SPEEDS,
    ENVELOPE: ENVELOPE,
    envelopeAt: envelopeAt,
    speedAt: speedAt,
    heightFor: heightFor,
    levelFrom: levelFrom,
    paint: paint,
    bind: bind,
    unbind: unbind,
    drive: drive,
    onLevel: function (cb) { _levelCb = (typeof cb === 'function') ? cb : null; },
    release: release,
    /** The two rows the app actually has, so neither caller invents a range. */
    PILL: { min: 4, span: 22 },     // .wave-bar — 4→26px inside the pill
    STRIP: { min: 3, span: 15 },    // .listen-bars span — 3→18px inside a 20px row
  };

  // Dual life, same as lib/uiSound.js: a classic script in the strip window and
  // a plain module under vitest.
  if (typeof window !== 'undefined') window.QMWave = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
