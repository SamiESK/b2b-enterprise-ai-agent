'use strict';
(function () {
  var SPEEDS = [3.2, 4.1, 2.6, 3.7, 2.3, 3.4, 2.8, 3.9, 2.5, 4.2, 3.0];

  var ENVELOPE = [0.2, 0.45, 0.7, 0.85, 0.95, 1.0, 0.95, 0.85, 0.7, 0.45, 0.2];

  function envelopeAt(i, n) {
    if (!(n > 1)) return 1;
    var last = ENVELOPE.length - 1;
    var x = (i / (n - 1)) * last;
    var lo = Math.floor(x);
    if (lo >= last) return ENVELOPE[last];
    return ENVELOPE[lo] + (ENVELOPE[lo + 1] - ENVELOPE[lo]) * (x - lo);
  }

  function speedAt(i) { return SPEEDS[i % SPEEDS.length]; }

  function heightFor(i, n, rms, t, min, span) {
    var wave = Math.sin(t * speedAt(i) + i * 2.0) * 0.5 + 0.5;
    return min + rms * envelopeAt(i, n) * (0.4 + wave * 0.6) * span;
  }

  function levelFrom(data) {
    if (!data || !data.length) return 0;
    var sum = 0;
    for (var i = 0; i < data.length; i++) {
      var v = (data[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(Math.sqrt(sum / data.length) * 14, 1);
  }

  function paint(nodes, rms, t, min, span) {
    if (!nodes) return;
    var n = nodes.length;
    for (var i = 0; i < n; i++) {
      nodes[i].style.height = heightFor(i, n, rms, t, min, span) + 'px';
    }
  }

  var groups = [];
  var analyser = null;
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
      s.animation = '';
      s.transform = '';
    }
  }

  function bind(nodes, opts) {
    if (!nodes || !nodes.length || _indexOf(nodes) >= 0) return;
    var o = opts || {};
    for (var i = 0; i < nodes.length; i++) {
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
    if (_levelCb) { try { _levelCb(rms); } catch (e) {} }
  }
  var _levelCb = null;

  function drive(a) {
    if (!a) return;
    analyser = a;
    try { buf = new Uint8Array(a.fftSize); } catch (e) { buf = null; }
    if (raf == null && typeof requestAnimationFrame === 'function') frame();
  }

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
    PILL: { min: 4, span: 22 },
    STRIP: { min: 3, span: 15 },
  };

  if (typeof window !== 'undefined') window.QMWave = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
