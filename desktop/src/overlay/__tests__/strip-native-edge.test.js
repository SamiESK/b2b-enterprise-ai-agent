/**
 * THE STRIP'S WHITE EDGE IS DRAWN BY THE GLASS. Field reports, in order: "while
 * it is expanding there is no border", then, of a page-drawn line that rode the
 * morph, "janky and jittery". The line was CSS and the glass is the OS
 * compositor's; the two never land a frame together, and at Mercury's speed a
 * frame is tens of pixels. So the glass draws the edge itself (setEdge): on
 * Windows stroked shapes bound to the clip by expressions, on macOS bordered
 * layers handed the mask's own animations. Then "make the border of the mini
 * strip and the silent pill more consistent": one recipe for both — a dark
 * outer hairline, a light one inside it, the light one's glow — and the page
 * draws none of it where the glass can. Then "the whole strip is white and
 * silent pill is white": the Windows glow was a DropShadow on a layer, whose
 * default source is the layer's whole rectangle. It is strokes now.
 *
 * The native halves cannot run here, so they are pinned by source shape; the
 * pure decision (which alpha for which state) is executed for real.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const D = resolve(__dirname, '../../..');
const read = (p) => readFileSync(join(D, p), 'utf8');
const between = (s, a, b) => s.slice(s.indexOf(a), b ? s.indexOf(b, s.indexOf(a)) : undefined);

const WM = read('lib/windowManager.js');
const CPP = read('native/qm-backdrop/src/backdrop.cpp');
const MM = read('native/qm-backdrop/src/vibrancy.mm');
const IDX = read('native/qm-backdrop/index.js');
const BD = read('lib/backdrop.js');
const CSS = read('css/collapsed-pill.css');

// The pure part, executed: STRIP_EDGE and _stripEdgeTarget are self-contained.
const pure = between(WM, 'const STRIP_EDGE = Object.freeze({', '/**\n * Set the glass\'s own edge');
const { STRIP_EDGE, _stripEdgeTarget } = new Function(`${pure}; return { STRIP_EDGE, _stripEdgeTarget };`)();

describe('which edge, where', () => {
  it('ONE recipe for the silent pill, the pill it opens into and the open strip: two tones and a glow', () => {
    // The same presence for all three: the edge is on, or it is not.
    expect(STRIP_EDGE.bar).toBe(STRIP_EDGE.panel);
    expect(STRIP_EDGE.pill).toBe(STRIP_EDGE.bar);
    expect(STRIP_EDGE.notify).toBe(STRIP_EDGE.bar);
    expect(STRIP_EDGE.dictation).toBe(STRIP_EDGE.bar);
    expect(STRIP_EDGE.bar).toBe(1);
    expect(STRIP_EDGE.style).toEqual({ light: 0.36, dark: 0.22, glow: 0.9, glowRadius: 6, glowOffset: 1 });
    // …the native defaults are the same numbers, so an edge built before the
    // first style arrives already looks right.
    const def = between(CPP, 'struct EdgeStyle {', '};');
    for (const [k, v] of Object.entries({ light: '0.36', dark: '0.22', glow: '0.9', glowRadius: '6.0', glowOffset: '1.0' })) {
      expect(def).toContain(`double ${k} = ${v};`);
    }
    for (const [k, v] of Object.entries({ rimLight: '0.36', rimDarkA: '0.22', rimGlow: '0.9', rimGlowRadius: '6.0', rimGlowOffset: '1.0' })) {
      expect(MM).toMatch(new RegExp(`double +${k} += ${v.replace('.', '\\.')};`));
    }
  });

  it('the sliver, the pill it opens into on hover, its toast and the open strip wear it', () => {
    expect(_stripEdgeTarget('collapsed', 'bar')).toBe(1);
    // "Can we add that same silhouette here when the pill is opened?"
    expect(_stripEdgeTarget('collapsed', 'pill')).toBe(1);
    // "Make sure notifications from the pill … also have this white border."
    expect(_stripEdgeTarget('collapsed', 'notify')).toBe(1);
    // "We also need that border here for when dictation is in active mode":
    // the recording capsule, and the "Transcribing…" one after it, so the edge
    // does not blink off the moment the user stops talking…
    expect(_stripEdgeTarget('collapsed', 'dictation')).toBe(1);
    expect(_stripEdgeTarget('collapsed', 'processing')).toBe(1);
    expect(_stripEdgeTarget('collapsed', 'processing', null)).toBe(1);
    // …but never command's, listening or processing: its blue rim is its edge.
    expect(_stripEdgeTarget('collapsed', 'command')).toBe(0);
    expect(_stripEdgeTarget('collapsed', 'processing', 'command')).toBe(0);
    // Every other rung with a look of its own keeps it: busy, the error's red.
    for (const rung of ['busy', 'error', undefined]) {
      expect(_stripEdgeTarget('collapsed', rung), String(rung)).toBe(0);
    }
    expect(_stripEdgeTarget('expanded', null)).toBe(1);
  });

  it('the open strip keeps it on fitted Liquid Glass: "changes to be lighter when it is fully expanded"', () => {
    // Settled open on macOS 26 the glass is fitted to the panel, and the edge
    // used to stand down there for the system's rim: a faint grey hairline,
    // so the white edge went pale the moment the strip landed.
    expect(_stripEdgeTarget.length).toBe(3);                      // (view, rung, mode): no `fitted` input
    expect(WM).toContain('function _stripEdgeTarget(view, rung, mode) {');
    const morph = between(WM, 'function _runSurfaceMorph(', '\nfunction _deliverPendingStripUserMessage(');
    const settle = between(morph, 'const _settled = (engine) => {', '_sendWhenLoaded(win, \'surface-morph\', { phase: \'end\', mode });');
    expect(settle).toContain('fitted = backdrop.setGlassFit(win, true);');
    expect(settle).not.toContain('_setStripEdge(');
    // The page's CSS panel edge still stands down for it: that one is only
    // what a window without the glass-drawn edge wears.
    expect(settle).toContain("{ vars: { '--qm-panel-edge-on': fitted ? '0' : '1' } }");
  });

  it('the rung report carries the mode, from the pill that owns it to the main process', () => {
    const ss = read('surface-state.js');
    expect(ss).toContain("const mode = surface.classList.contains('mode-command') ? 'command' : null;");
    expect(ss).toContain('window.floatAPI?.reportRung?.(cur, w, h, false, rungMs, cut, mode);');
    expect(read('preload-strip.js')).toContain("mode: mode === 'command' ? 'command' : null }");
    // ipc/pill.js stores the whole report, so the mode lands on state.pillRung.
    expect(read('ipc/pill.js')).toContain('if (r && r.rung) state.pillRung = r;');
  });

  it('sliver ⇄ pill keeps the edge on: the same target, so the hover never re-fades it', () => {
    // _setStripEdge skips an unchanged target, and the edge is bound to the
    // glass, so it rides the hover's grow and shrink as one line.
    expect(_stripEdgeTarget('collapsed', 'bar')).toBe(_stripEdgeTarget('collapsed', 'pill'));
    const set = between(WM, 'function _setStripEdge(', '/**\n * Put acrylic on the COLLAPSED pill');
    expect(set).toContain('if (!first && !restart && state._stripEdge === target) return true;');
  });

  it('fades as the CSS rim did: out fast leaving the sliver, in gently arriving', () => {
    expect(STRIP_EDGE.fadeOutMs).toBe(120);
    expect(STRIP_EDGE.fadeInMs).toBe(400);
  });
});

describe('main drives it', () => {
  const set = between(WM, 'function _setStripEdge(', '/**\n * Put acrylic on the COLLAPSED pill');

  it('only on the native glass, skipping an unchanged target unless restarted `from` a value', () => {
    expect(set).toContain('if (!win || win.isDestroyed() || !backdrop.isNativeShape(win)) return false;');
    expect(set).toContain('if (!first && !restart && state._stripEdge === target) return true;');
    // A fresh glass gets its edge at once rather than fading in at boot, and
    // every call carries the recipe.
    expect(set).toMatch(/backdrop\.setEdge\(win, \{\s*opacity: target, ms: first \? 0 : ms, style: STRIP_EDGE\.style, \.\.\.\(extra \|\| \{\}\),\s*\}\);/);
  });

  it('tells the page the glass draws the line (every change, so a reloaded page heals), and takes it back with the glass', () => {
    expect(set).toContain("_sendWhenLoaded(win, 'glass:tint-css', { vars: { '--qm-css-edge': '0' } });");
    expect(set).not.toMatch(/if \(!state\._stripEdgeCss\) \{\s*state\._stripEdgeCss = true;\s*_sendWhenLoaded/);
    const clear = between(WM, 'function _clearGlassFlag(win) {', '\n}\n');
    expect(clear).toContain("_sendWhenLoaded(win, 'glass:tint-css', { vars: { '--qm-css-edge': '1' } });");
    expect(clear).toContain('state._stripEdge = null;');
    // A re-attached glass has no line yet: forget the last target.
    const attach = between(WM, 'const _attachBackdrop = () => {', 'win.once("ready-to-show"');
    expect(attach).toMatch(/const native = backdrop\.isNativeShape\(win\);[\s\S]{0,260}state\._stripEdge = null;/);
  });

  it('every rung change sets it, before the live tracker returns early', () => {
    const fn = between(WM, 'function _setCollapsedGlass(win, boundsOverride, opts) {', '\nfunction _applyCollapsedGlass(');
    expect(fn).toContain("const _edge = _stripEdgeTarget('collapsed', state.pillRung && state.pillRung.rung, state.pillRung && state.pillRung.mode);");
    expect(fn).toContain('_setStripEdge(win, _edge, _edge > (state._stripEdge || 0) ? STRIP_EDGE.fadeInMs : STRIP_EDGE.fadeOutMs);');
    expect(fn.indexOf('_setStripEdge(win, _edge')).toBeLessThan(fn.indexOf('if (opts && opts.snapLive) {'));
  });

  it('through the morph: set once at the begin, after the unfit, before the key frames', () => {
    const morph = between(WM, 'function _runSurfaceMorph(', '\nfunction _deliverPendingStripUserMessage(');
    expect(morph).toContain('_setStripEdge(win, STRIP_EDGE.panel, STRIP_EDGE.openMs);');
    expect(morph).toContain("const _land = _stripEdgeTarget('collapsed', state.pillRung && state.pillRung.rung, state.pillRung && state.pillRung.mode);");
    expect(morph).toContain('const _ms = _land > 0 && mercury ? mercury.ms : STRIP_EDGE.closeMs;');
    expect(morph).toContain('_setStripEdge(win, _land, _ms, { from: STRIP_EDGE.panel });');
    const at = morph.indexOf('_setStripEdge(win, STRIP_EDGE.panel');
    expect(morph.indexOf('backdrop.setGlassFit(win, false)')).toBeLessThan(at);
    expect(at).toBeLessThan(morph.indexOf('_runMercury(win, mercury'));
  });
});

describe('the facade', () => {
  it('index.js: OPTIONAL — an older binary keeps the CSS line instead of losing the glass', () => {
    const required = between(IDX, 'const REQUIRED = [', '];');
    expect(required).not.toContain('setEdge');
    const fn = between(IDX, 'function setEdge(win, spec) {', '\n}\n');
    expect(fn).toContain("if (typeof addon.setEdge !== 'function') return _fail('unsupported-binary');");
    expect(fn).toContain('if (!Number.isFinite(s.opacity))');
    // The recipe goes through as numbers only.
    expect(fn).toContain("for (const k of ['light', 'dark', 'glow', 'glowRadius', 'glowOffset']) {");
    expect(IDX).toMatch(/module\.exports = \{[\s\S]*\bsetEdge,/);
  });

  it('index.js: a Windows binary whose glow is not strokes gets no glow (it filled the glass white)', () => {
    const fn = between(IDX, 'function setEdge(win, spec) {', '\n}\n');
    const guard = 'if (IS_WIN && !_glowIsStrokes()) out.style = { ...(out.style || {}), glow: 0 };';
    expect(fn).toContain(guard);
    // After the caller's style, so it wins; before the binary sees any of it.
    expect(fn.indexOf("for (const k of ['light', 'dark', 'glow', 'glowRadius', 'glowOffset']) {")).toBeLessThan(fn.indexOf(guard));
    expect(fn.indexOf(guard)).toBeLessThan(fn.indexOf('return addon.setEdge(entry.hwndBuf, out);'));
    // The verdict, executed against the capabilities each binary reports.
    const src = between(IDX, 'let _glowStrokes = null;', 'function _unsupported() {');
    const verdict = (capabilities) => new Function('addon', `${src}; return _glowIsStrokes;`)({ capabilities })();
    expect(verdict(() => ({ edge: true, cornerClip: true }))).toBe(false);                 // the DropShadow build
    expect(verdict(() => ({ edge: true, cornerClip: true, glowRings: true }))).toBe(true);
    expect(verdict(() => { throw new Error('gone'); })).toBe(false);                       // unread is a no
    // …and the binary that draws strokes says so.
    expect(between(CPP, 'Napi::Value Capabilities(const Napi::CallbackInfo& info) {', '\n}\n')).toContain('SetB(out, "glowRings", true);');
  });

  it('lib/backdrop.js: a yes/no, through the guarded _call', () => {
    const fn = between(BD, 'function setEdge(win, spec) {', '\n}\n');
    expect(fn).toContain("if (!bd || typeof bd.setEdge !== 'function') return false;");
    expect(fn).toContain("const res = _call('setEdge', win, spec);");
    expect(fn).toContain('return !!(res && res.ok);');
    expect(BD).toMatch(/module\.exports = \{[\s\S]*\bsetEdge,/);
  });
});

describe('Windows: a stroke bound to the clip', () => {
  const build = between(CPP, 'bool BuildEdgeWith(Backdrop& b, double scale, bool snap) {', '\n}\n');

  it("includes the header IVector's methods live in (the first build died on C3779 without it)", () => {
    expect(build).toContain('b.edgeVisual.Shapes().Append(b.edgeShape);');
    expect(CPP).toContain('#include <winrt/Windows.Foundation.Collections.h>');
    expect(CPP.indexOf('#include <winrt/Windows.Foundation.Collections.h>'))
      .toBeLessThan(CPP.indexOf('#include <winrt/Windows.UI.Composition.h>'));
  });

  it('two rings, each the box clip pulled in, every frame, by expression: dark outermost, light inside it', () => {
    // The dark ring: the outermost DIP.
    expect(build).toContain('b.edgeDarkGeom.StartAnimation(L"Offset", expr(\n        L"Vector2({L} + edge.T * 0.5, {T} + edge.T * 0.5)"));');
    expect(build).toContain('L"Vector2(Max({R} - {L} - edge.T, 0.0), Max({B} - {T} - edge.T, 0.0))"');
    // The light ring: the DIP just inside it.
    expect(build).toContain('b.edgeGeom.StartAnimation(L"Offset", expr(\n        L"Vector2({L} + edge.T * 1.5, {T} + edge.T * 1.5)"));');
    expect(build).toContain('L"Vector2(Max({R} - {L} - edge.T * 3.0, 0.0), Max({B} - {T} - edge.T * 3.0, 0.0))"');
    expect(build).toContain('a.SetReferenceParameter(L"clip", b.clip);');
    // The visuals' own sizes too: RelativeSizeAdjustment leaves Size at (0,0) (SPIKE FACT 8).
    expect(build).toContain('sizeOf(b.edgeDarkVisual);');
    expect(build).toContain('sizeOf(b.edgeVisual);');
    expect(build).not.toContain('RelativeSizeAdjustment');
  });

  it("their corners are the corner clip's radius, clamped to half the box, kept in a property set", () => {
    expect(build).toContain('Max(Min(edge.R.X, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * 0.5, 0.0)');
    expect(build).toContain('Max(Min(edge.R.X, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * 1.5, 0.0)');
    expect(build).not.toContain('clip.TopLeftRadius.X');   // not read off a property that will not animate
    expect(build).toContain('try { r0 = (b.cornerClip ? b.cornerClip : b.clip).TopLeftRadius(); } catch (...) {}');
    expect(between(CPP, 'void ApplyShapeNow(Backdrop& b, const Shape& sh) {', '\n}\n')).toContain('SetEdgeRadius(b, sh.tl);');
    const anim = between(CPP, 'Napi::Value AnimateShape(', 'Napi::Value Reassert(');
    const corner = between(anim, '// ── THE CORNER CLIP (Backdrop::cornerClip)', 'if (!refused.empty())');
    expect(corner).toContain('SetEdgeRadius(*b, rc);');
    expect(corner).toContain('try { b->edgeProps.StartAnimation(L"R", radAnim[0]); } catch (...) {}');
    expect(corner).toContain('if (i == 0) SetEdgeRadius(*b, r);');
    // …and no longer from the box clip, whose radius is only the safe one mid-morph.
    const boxRadius = between(anim, 'const Shape& start = kfs.front().shape;', '// ── THE CORNER CLIP (Backdrop::cornerClip)');
    expect(boxRadius).not.toContain('SetEdgeRadius');
  });

  it('the glow is STROKES, never a shadow: a DropShadow on a layer cast its whole rectangle and filled the glass white', () => {
    expect(CPP).not.toMatch(/CreateDropShadow\(|CreateLayerVisual\(|\.Shadow\(/);
    expect(CPP).not.toContain('edgeLayer');
    expect(CPP).toContain('constexpr int kGlowRings = 6;');
    expect(build).toContain('for (int k = 0; k < kGlowRings; ++k) {');
    expect(build).toContain('const float inset = 1.5f + static_cast<float>(k);');   // inward from the light line
    expect(build).toContain('a.SetScalarParameter(L"inset", inset);');
    // Each the box pulled in, every frame, by expression — and dropped by the
    // style's offset, so the edge reads lit from above.
    expect(build).toContain('L"{T} + Min(edge.T * inset, Max({B} - {T}, 0.0) * 0.5) + edge.O)", inset));');
    expect(build).toContain('L"Max({B} - {T} - edge.T * inset * 2.0, 0.0))", inset));');
    expect(build).toContain('Max(Min(edge.R.X, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * inset, 0.0)');
    // A ring the box is too thin for stops at the centre line, never crosses it.
    expect(build).toContain('L"Vector2({L} + Min(edge.T * inset, Max({R} - {L}, 0.0) * 0.5), "');
    expect(build).toContain('b.edgeProps.InsertScalar(L"O", static_cast<float>(b.edgeStyle.glowOffset * scale));');
  });

  it('every ring reads the clip snapped IN to whole pixels, so mid-animation draws exactly what rest does', () => {
    // "When the pill expands the white silhouette changes to a lighter border
    // mid animation": at rest the glass is on whole pixels, mid-ease it is not,
    // and a one-pixel line between two pixels is two pale ones.
    const ex = between(CPP, 'std::wstring EdgeExpr(const wchar_t* tmpl, bool snap) {', '\n}\n');
    expect(ex).toContain('static const wchar_t* kTok[4] = {L"{L}", L"{T}", L"{R}", L"{B}"};');
    expect(ex).toContain('L"Ceil(clip.Left - 0.01)", L"Ceil(clip.Top - 0.01)"');      // left/top: inward is up
    expect(ex).toContain('L"Floor(clip.Right + 0.01)", L"Floor(clip.Bottom + 0.01)"'); // right/bottom: inward is down
    expect(ex).toContain('static const wchar_t* kRaw[4] = {L"clip.Left", L"clip.Top", L"clip.Right", L"clip.Bottom"};');
    expect(build).toContain('const std::wstring text = EdgeExpr(tmpl, snap);');
    // Every ring template reads the clip through a token, never raw; only the
    // visuals' own size (which just has to cover) reads it directly.
    const templates = build.match(/L"[^"]*"/g).join('\n');
    const raw = templates.match(/clip\.(Left|Top|Right|Bottom)/g) || [];
    expect(raw).toEqual(['clip.Right', 'clip.Bottom']);
    expect(build).toContain('expr(L"Vector2(Max(clip.Right, 0.0) + 2.0, Max(clip.Bottom, 0.0) + 2.0)")');
  });

  it('snapped first; the raw clip is the fallback, and setEdge says which', () => {
    const wrap = between(CPP, 'bool BuildEdge(Backdrop& b, double scale) {', '\n}\n');
    expect(wrap).toContain('if (b.edgeRoot) return true;');
    expect(wrap.indexOf('BuildEdgeWith(b, scale, true)')).toBeLessThan(wrap.indexOf('BuildEdgeWith(b, scale, false)'));
    expect(wrap).toContain('if (BuildEdgeWith(b, scale, true)) { b.edgeSnapped = true; return true; }');
    expect(wrap).toContain('if (BuildEdgeWith(b, scale, false)) { b.edgeSnapped = false; return true; }');
    // A failed attempt is dropped whole before the next (BuildEdgeWith's catch).
    expect(build).toMatch(/\} catch \(\.\.\.\) \{\s*DropEdge\(b\);\s*return false;\s*\}\s*$/);
    const set = between(CPP, 'Napi::Value SetEdge(const Napi::CallbackInfo& info) {', '\n}\n');
    expect(set).toContain('SetB(out, "snapped", b->edgeSnapped);');
  });

  it('under the light ring, and optional: a refused ring leaves the two rings exactly as they were', () => {
    const glowAt = build.indexOf('for (const EdgeRing& r : b.edgeGlow) b.edgeVisual.Shapes().Append(r.shape);');
    expect(glowAt).toBeGreaterThan(-1);
    expect(glowAt).toBeLessThan(build.indexOf('b.edgeVisual.Shapes().Append(b.edgeShape);'));
    expect(build).toMatch(/\} catch \(\.\.\.\) \{\s*for \(const EdgeRing& r : glow\) StopEdgeGeom\(r\.geom\);\s*glow\.clear\(\);\s*\}/);
    // Listed before its expressions start, so a refusal mid-ring stops them too.
    expect(build.indexOf('glow.emplace_back();')).toBeLessThan(build.indexOf('r.geom.StartAnimation(L"Offset"'));
    const drop = between(CPP, 'void DropEdge(Backdrop& b) {', '\n}\n');
    expect(drop).toContain('for (const EdgeRing& r : b.edgeGlow) StopEdgeGeom(r.geom);');
    expect(drop).toContain('b.edgeGlow.clear();');
  });

  it('each glow ring is what a blur of the light line puts there — faint, falling, and nowhere near a fill', () => {
    const style = between(CPP, 'void ApplyEdgeStyle(Backdrop& b, double scale) {', '\n}\n');
    expect(style).toContain('const double sigma = s.glowRadius * 0.5;');
    expect(style).toContain('? (k == 0 ? 1.0 : 0.0)');
    expect(style).toContain(': std::exp(-(kk * kk) / (2.0 * sigma * sigma)) / (sigma * 2.5066282746310002);');
    expect(style).toContain('r.brush.Color(winrt::Windows::UI::ColorHelper::FromArgb(byte(s.light * s.glow * w), 255, 255, 255));');
    expect(style).toContain('if (r.shape) r.shape.StrokeThickness(static_cast<float>(scale));');
    expect(style).toContain('b.edgeDarkBrush.Color(winrt::Windows::UI::ColorHelper::FromArgb(byte(s.dark), 0, 0, 0));');
    expect(style).toContain('b.edgeLightBrush.Color(winrt::Windows::UI::ColorHelper::FromArgb(byte(s.light), 255, 255, 255));');
    // The same arithmetic, run on the recipe.
    const { light, glow, glowRadius } = STRIP_EDGE.style;
    const sigma = glowRadius * 0.5;
    const alpha = [0, 1, 2, 3, 4, 5].map((kk) => light * glow
      * (sigma < 0.4 ? (kk === 0 ? 1 : 0) : Math.exp(-(kk * kk) / (2 * sigma * sigma)) / (sigma * 2.5066282746310002)));
    const bytes = alpha.map((a) => Math.round(a * 255));
    expect(bytes).toEqual([11, 10, 9, 7, 5, 3]);
    for (let k = 1; k < bytes.length; k++) expect(bytes[k]).toBeLessThan(bytes[k - 1]);
    // Together, less than the light line itself: a glow, not a coat of white.
    expect(alpha.reduce((s, a) => s + a, 0)).toBeLessThan(light);
  });

  it('each ring one line thick and inset, so it is even where the two clips differ; DPI live', () => {
    const style = between(CPP, 'void ApplyEdgeStyle(Backdrop& b, double scale) {', '\n}\n');
    expect(style).toContain('if (b.edgeDarkShape) b.edgeDarkShape.StrokeThickness(static_cast<float>(scale));');
    expect(style).toContain('if (b.edgeShape) b.edgeShape.StrokeThickness(static_cast<float>(scale));');
    expect(style).toMatch(/if \(b\.edgeProps\) \{\s*b\.edgeProps\.InsertScalar\(L"T", static_cast<float>\(scale\)\);\s*b\.edgeProps\.InsertScalar\(L"O", static_cast<float>\(s\.glowOffset \* scale\)\);/);
    const set = between(CPP, 'Napi::Value SetEdge(const Napi::CallbackInfo& info) {', '\n}\n');
    expect(set).toContain('const Metrics m = ReadMetrics(hwnd);');                  // live DPI every call
    expect(set).toContain('ApplyEdgeStyle(*b, m.scale);');
  });

  it('invisible until asked, inside the corner clip with the glass, released before the clip it reads', () => {
    expect(build).toContain('b.edgeRoot.Opacity(0.0f);');
    expect(build).toContain('b.inner.Children().InsertAtTop(b.edgeRoot);');
    const td = between(CPP, 'void Teardown(Backdrop& b) {', '\n}\n');
    expect(td.indexOf('DropEdge(b);')).toBeLessThan(td.indexOf('b.root.Clip(nullptr)'));
    expect(CPP.indexOf('void DropEdge(Backdrop& b) {')).toBeLessThan(CPP.indexOf('void Teardown(Backdrop& b) {'));
  });

  it("setEdge animates the whole edge's presence on the compositor, and takes the style", () => {
    const set = between(CPP, 'Napi::Value SetEdge(const Napi::CallbackInfo& info) {', '\n}\n');
    expect(set).toContain('b->edgeRoot.StartAnimation(L"Opacity", a);');
    expect(set).toContain('try { b->edgeRoot.StopAnimation(L"Opacity"); } catch (...) {}');
    expect(set).toContain('a.DelayBehavior(wuc::AnimationDelayBehavior::SetInitialValueBeforeDelay);');
    expect(set).toContain('if (o.Has("style") && o.Get("style").IsObject()) {');
    expect(set).toContain('if (ReadNum(so, "glowRadius", v)) s.glowRadius = (std::min)((std::max)(v, 0.0), 40.0);');
    expect(set).toContain('SetN(out, "glowRings", static_cast<double>(b->edgeGlow.size()));');
    expect(CPP).toContain('exports.Set("setEdge", Napi::Function::New(env, SetEdge));');
    expect(CPP).toContain('SetB(out, "edge", true);');
  });
});

describe('Windows: a corner clip keeps the corners round mid-morph', () => {
  it('everything the glass draws sits in a container the corner clip cuts', () => {
    const attach = between(CPP, 'Napi::Value Attach(const Napi::CallbackInfo& info) {', 'Napi::Value SetMaterial(');
    expect(attach).toContain('b.inner = g_compositor.CreateContainerVisual();');
    expect(attach).toContain('b.root.Children().InsertAtTop(b.inner);');
    expect(attach).toContain('b.inner.Children().InsertAtTop(b.backdropSprite);');
    expect(attach).toContain('b.inner.Children().InsertAtTop(b.tintSprite);');
    expect(attach).toContain('b.cornerClip = g_compositor.CreateRectangleClip();');
  });

  it('at rest it IS the box clip, written with it', () => {
    const apply = between(CPP, 'void ApplyShapeNow(Backdrop& b, const Shape& sh) {', '\n}\n');
    expect(apply).toContain('WriteClip(b.clip, sh);');
    expect(apply).toContain('WriteClip(b.cornerClip, sh);');
    expect(apply).toContain('b.inner.Clip(b.cornerClip);');
  });

  it('animateShape takes `cornerFrames`: same key times and curves, its own boxes, the full radius as one constant', () => {
    const anim = between(CPP, 'Napi::Value AnimateShape(', 'Napi::Value Reassert(');
    expect(anim).toContain('if (hasFrames && opts.Has("cornerFrames")) {');
    expect(anim).toContain('std::fabs(at - static_cast<double>(kfs[i].at)) > 1e-4');
    expect(anim).toContain('SetS(out, "cornerFramesIgnored", why);');
    expect(anim).toMatch(/const Shape& s = corner\[f\];[\s\S]{0,200}else +a\.InsertKeyFrame\(kfs\[f\]\.at, v, eases\[f\]\);/);
    expect(anim).toContain('TryStart(b->cornerClip, kEdgeProps[i], own ? cornerAnim[i] : edgeAnim[i])');
    expect(anim).toContain('const float rc = (std::max)(corner.front().tl, corner.back().tl);');
    expect(CPP).toContain('SetB(out, "cornerClip", true);');
  });

  it('released with the rest of the tree', () => {
    const td = between(CPP, 'void Teardown(Backdrop& b) {', '\n}\n');
    expect(td).toContain('try { if (b.inner) b.inner.Clip(nullptr); } catch (...) {}');
    expect(td).toContain('b.cornerClip = nullptr;');
  });

  it('the facade forwards a well-formed list and drops anything else', () => {
    const fn = between(IDX, 'function animateShape(win, spec) {', '\n}\n');
    expect(fn).toContain('if (!_absent(spec.cornerFrames)) {');
    expect(fn).toContain('cf.every((f, i) => f && f.at === spec.frames[i].at)');
    // Forwarded at the window's own scale, like the box's frames
    // (backdrop-window-scale.test.js: Windows' Text size).
    expect(fn).toContain('if (ok) payload.cornerFrames = cf.map((f) => _scaleShape(f, k));');
  });

  it('main sends them where the corner cannot animate, built by surfaceGeometry, dropped with frame 0 on a resume', () => {
    const run = between(WM, 'function _runMercury(', '\nfunction ');
    expect(run).toContain('const _cc = surfaceGeometry.cornerClipFrames(spec.glass, _R);');
    expect(run).toContain('_corner = _dropZero ? _cc.corner.slice(1) : _cc.corner;');
    expect(run).toContain('return _box.map((f) => ({ ...f, radius: Math.min(f.radius, safe) }));');
    expect(run).toContain('...(_corner ? { cornerFrames: _corner } : {}),');
  });
});

describe('macOS: two bordered layers handed the mask\'s own animations', () => {
  const ensure = between(MM, 'static void EnsureRimLayer(Backdrop& b, NSWindow* win) {', '\n}\n');
  const make = between(MM, 'static CALayer* NewRimLayer(Backdrop& b, CALayer* host) {', '\n}\n');
  const style = between(MM, 'static void ApplyRimStyle(Backdrop& b) {', '\n}\n');

  it('they live in the host the mask clips, 1pt borders: the dark one outermost, the light one over it', () => {
    expect(MM).toMatch(/static CALayer\* RimHost\(Backdrop& b\) \{\n {2}if \(b\.maskOnContainer\) return b\.container \? b\.container\.layer : nil;\n {2}return b\.vev \? b\.vev\.layer : nil;/);
    expect(make).toContain('l.borderWidth = 1.0;');
    expect(make).toContain('l.anchorPoint = CGPointMake(0.5, 0.5);');
    expect(ensure).toContain('b.rimDark.zPosition = 10001;');
    expect(ensure).toContain('b.rim.zPosition = 10002;');
    expect(style).toContain('b.rimDark.borderColor = [NSColor colorWithSRGBRed:0 green:0 blue:0 alpha:b.rimDarkA].CGColor;');
    expect(style).toContain('b.rim.borderColor = [NSColor colorWithSRGBRed:1 green:1 blue:1 alpha:b.rimLight].CGColor;');
    // Grown mid-morph: the dark rim takes the mask's clock, not a fresh one.
    expect(ensure).toMatch(/for \(NSString\* key in \[b\.mask animationKeys\] \?: @\[\]\) \{\s*CAAnimation\* a = \[b\.mask animationForKey:key\];\s*if \(a\) \[b\.rimDark addAnimation:a forKey:key\];/);
  });

  it("the glow is the light rim's own white shadow, CSS blur halved, a point below it", () => {
    expect(style).toContain('b.rim.shadowColor = [NSColor whiteColor].CGColor;');
    expect(style).toContain('b.rim.shadowOpacity = (float)b.rimGlow;');
    expect(style).toContain('b.rim.shadowRadius = b.rimGlowRadius / 2.0;');
    expect(style).toContain('b.rim.shadowOffset = CGSizeMake(0, -b.rimGlowOffset);');
  });

  it('every write of the mask is a write of both rims, the light one a point inside, in the same transaction', () => {
    expect(MM).toMatch(/b\.mask\.cornerRadius = rad;\n[^\n]*\n {4}SyncRimToMask\(b\);/);
    const sync = between(MM, 'static void SyncRimToMask(Backdrop& b) {', '\n}\n');
    expect(sync).toContain('b.rimDark.bounds = b.mask.bounds;');
    expect(sync).toContain('b.rim.cornerRadius = RimInsetRadius(b.mask.cornerRadius);');
    const bm = between(MM, 'static void BuildMask(', '\n}\n');
    expect(bm).toContain('EnsureRimLayer(b, win);');
    const anim = between(MM, 'static Napi::Value AnimateShape(', '// ── reassert');
    expect(anim).toContain('if (b.rimDark) { @try { [b.rimDark addAnimation:a forKey:keys[i]]; } @catch (NSException*) {} }');
    expect(anim).toContain('CAKeyframeAnimation* ai = (CAKeyframeAnimation*)[a copy];');
    expect(anim).toContain('ai.values = valsIn[i];');
    expect(anim).toContain('[vBoundsIn addObject:[NSValue valueWithSize:RimInsetSize(r.size)]];');
    expect(anim).toContain('if (b.rim) { @try { [b.rim setValue:destsIn[i] forKeyPath:keys[i]]; } @catch (NSException*) {} }');
    // Added between the same begin/commit as the mask's.
    const commit = between(anim, '[CATransaction begin];', '[CATransaction commit];');
    expect(commit).toContain('[b.rim addAnimation:ai forKey:keys[i]]');
  });

  it('setEdge fades both from what is on screen, the model holding the destination, and takes the style', () => {
    const set = between(MM, 'static Napi::Value SetEdge(const Napi::CallbackInfo& info) {', '\n}\n');
    expect(set).toContain('CALayer* shown = rim.presentationLayer;');
    expect(set).toContain('for (CALayer* l in @[ rim, b.rimDark ?: rim ]) {');
    expect(set).toContain('[l removeAnimationForKey:@"qmEdge"];');
    expect(set).toContain('l.opacity = (float)to;');
    expect(set).toContain('a.fillMode = kCAFillModeBackwards;');
    expect(set).toContain('if (snum("glowOffset", &v)) b.rimGlowOffset = MIN(MAX(v, -10.0), 10.0);');
    expect(set).toContain('ApplyRimStyle(b);');
    expect(MM).toContain('exports.Set("setEdge",         Napi::Function::New(env, SetEdge));');
    expect(MM).toContain('SetB(o, "edge", true);');
  });

  it('the repair pass re-seats them, and teardown drops them', () => {
    expect(MM).toMatch(/if \(b\.rimWanted && \(!b\.rim \|\| !b\.rimDark \|\| b\.rim\.superlayer != RimHost\(b\)\s*\|\| b\.rimDark\.superlayer != RimHost\(b\)\)\) \{\s*EnsureRimLayer\(b, win\);\s*\[repaired addObject:@"edge"\];/);
    expect(between(MM, 'static void DropRim(Backdrop& b) {', '\n}\n')).toContain('if (b.rimDark) { [b.rimDark removeFromSuperlayer]; b.rimDark = nil; }');
    expect(between(MM, 'static void TeardownInternal(Backdrop& b) {', '\n}\n')).toContain('DropRim(b);');
  });
});

describe('the page', () => {
  it('draws none of the edge where the glass does: every opacity it takes × --qm-css-edge', () => {
    expect(CSS).toMatch(/\.surface\.is-bar > \.bar-edge \{\s*opacity: var\(--qm-css-edge, 1\);/);
    const kf = between(CSS, '@keyframes qm-bar-edge-in {', '@media');
    expect((kf.match(/opacity: var\(--qm-css-edge, 1\);/g) || []).length).toBe(3);   // 45%, 70%, 100%
    expect(CSS).toContain('opacity: calc(var(--qm-panel-edge-on, 1) * var(--qm-css-edge, 1));');
    expect(CSS).toContain('to   { opacity: calc(var(--qm-panel-edge-on, 1) * var(--qm-css-edge, 1)); }');
    // Its own rims stay exactly as they were, for a window without the engine.
    expect(CSS).toContain('inset 0 0 0 1px rgba(255, 255, 255, 0.40),\n    inset 0 0 7px rgba(255, 255, 255, 0.15);');
    expect(CSS).toContain('inset 0 0 0 1px rgba(255, 255, 255, 0.30),\n    inset 0 1px 0 rgba(255, 255, 255, 0.16),');
    expect(CSS).not.toContain('--qm-css-line');
  });

  it("the pill's toast wears the same white edge: its tier rim and failure rim step aside where the glass draws one", () => {
    // Both sat exactly on the light line, tinting it per tier.
    expect(CSS).toMatch(/\.surface\.is-notify\[class\*="qn-tone-"\] \{\s*border-color: rgba\(var\(--qn, var\(--qn-neutral\)\), calc\(0\.40 \* var\(--qm-css-edge, 1\)\)\) !important;/);
    const res = between(CSS, '.qn-res {', '.qn-res.on');
    expect(res).toContain('inset 0 0 0 1px rgba(var(--qn, var(--qn-failure)), calc(0.30 * var(--qm-css-edge, 1))),');
    // The failure's inner bloom stays: the red is still there, inside the edge.
    expect(res).toContain('inset 0 0 10px rgba(var(--qn, var(--qn-failure)), 0.10);');
  });

  it("the dictation capsules' hairline steps aside where the glass draws the edge, and only theirs", () => {
    const SM = read('css/surface-morph.css');
    const base = 'body.qm-glass:not(.qm-expanded):not(.qm-morphing) .pill.surface:not(.is-panel):not(.is-bar):not(.mode-command)';
    // The page's hairline for every capsule rung without a look of its own…
    expect(SM).toContain(`${base} {\n  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.16) !important;\n}`);
    // …and its dictation twin, one class more specific, multiplied out where
    // the glass draws the edge on those two capsules (busy and error keep theirs).
    expect(SM).toContain(`${base}.state-listening,\n${base}.state-processing {\n  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, calc(0.16 * var(--qm-css-edge, 1))) !important;\n}`);
  });

  it('is gone the frame a Mercury morph begins: no stage-sized ghost fading out', () => {
    expect(CSS).toMatch(/body\.qm-mercury\.qm-morphing \.surface > \.bar-edge \{\s*opacity: 0 !important;\s*transition: none !important;\s*animation: none !important;\s*\}/);
  });

  it("the strip's own notification: the band grows the open strip's GLASS, so the panel's edge goes down with it", () => {
    // "Notification from the strip (when it expands downwards) also has this
    // white border." The shade moves the material's bottom edge with setShape;
    // the edge is bound to that clip, and the open strip wears it.
    const bud = read('ipc/notifyBud.js');
    expect(bud).toContain('backdrop.setShape(sw, { x: 0, y: 0, h: _baseH + d, radius: PANEL_RADIUS });');
    expect(_stripEdgeTarget('expanded', null)).toBe(1);
    // …and the band paints nothing over the bottom of it: a hairline on top, no fill.
    const band = between(read('css/surface-morph.css'), '.qm-shade-band {', '\n}\n');
    expect(band).not.toMatch(/background|box-shadow|border-bottom|border:/);
    expect(band).toContain('border-top: 1px solid rgba(255, 255, 255, 0.07);');
  });

  it('the page-drawn rider is gone for good', () => {
    expect(existsSync(join(D, 'src/strip/merc-edge.js'))).toBe(false);
    expect(read('src/strip/ipc-handlers.js')).not.toMatch(/mercEdge|qm-edge-rides/);
    expect(CSS).not.toMatch(/\.merc-edge|qm-edge-rides/);
    expect(read('lib/surfaceGeometry.js')).not.toMatch(/edgeRide|EDGE_RIDE/);
  });
});
