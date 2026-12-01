// qm-backdrop — a Windows.UI.Composition backdrop hosted INSIDE an Electron
// BrowserWindow, behind the web content, with a real desktop-acrylic brush and
// a shape (rect + per-corner radii) that animates on the DWM compositor thread.
//
// This is the productionised form of desktop/native/acrylic-spike, which proved
// the approach on Windows 11 10.0.26200 / Electron 33 / DPI 100%. Every comment
// below marked "SPIKE FACT" records something that was verified the hard way in
// that spike. Do not "simplify" any of them away.
//
// WHY IT WORKS: Windows allows exactly TWO DirectComposition targets per HWND —
// one "topmost", one not. Chromium takes the topmost one
// (ui/gl/dc_layer_tree.cc: CreateTargetForHwnd(window_, TRUE, ...)). The
// non-topmost layer sits BELOW the web content and ABOVE anything painted
// directly to the HWND — exactly where a backdrop belongs.
//
// DESIGN RULES FOR THIS FILE
//   * Never throw across the N-API boundary for an expected condition. Every
//     entry point returns a plain object { ok, ... } and reports failure in it.
//     A backdrop that cannot be created must never take the window down.
//   * State is keyed by HWND, so several BrowserWindows (dashboard, pill/strip)
//     each get their own independent backdrop.
//   * Geometry is re-read from the window on every call. Never cache a client
//     rect or a DPI across calls — resize and monitor changes invalidate both.

#ifndef _WIN32

// Belt and braces. binding.gyp compiles nothing on non-Windows (the target
// becomes type:none) and scripts/build.js refuses to run there, so this branch
// should be unreachable. If some future toolchain change does compile it, it
// produces a harmless module that reports "unsupported" rather than a build
// failure on a mac/linux CI runner.
#include <napi.h>
Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("platformSupported", Napi::Boolean::New(env, false));
  return exports;
}
NODE_API_MODULE(qm_backdrop, Init)

#else  // _WIN32

#include <napi.h>

#include <windows.h>
// SPIKE FACT 1: <Unknwn.h> MUST precede every winrt/ header. C++/WinRT only
// switches on classic-COM interop when it sees IUnknown already declared;
// without it the ICompositorDesktopInterop QueryInterface below does not
// compile ("undeclared identifier"), which is the one call this module exists
// to make.
#include <Unknwn.h>
#include <inspectable.h>
#include <dwmapi.h>
#include <DispatcherQueue.h>

#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
// For IVector's methods: the edge's ShapeVisual.Shapes() is an
// IVector<CompositionShape>, and C++/WinRT defines a namespace's consume
// methods only in that namespace's header. Without it, Append fails with
// C3779 "a function that returns 'auto' cannot be used before it is defined".
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.Numerics.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.UI.h>
#include <winrt/Windows.UI.Composition.h>
#include <winrt/Windows.UI.Composition.Desktop.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <string>
#include <utility>
#include <vector>

// ── ICompositorDesktopInterop, declared HERE rather than included ────────────
// SPIKE FACT 2: do NOT include <windows.ui.composition.interop.h>. It gates
// this interface behind SDK version macros that node-gyp's defaults don't
// satisfy, so including it produces "not a member of global namespace" even
// with the include order correct. Rather than chase which macro (and have it
// break again on a different SDK), declare it directly: the UUID is stable and
// public, and the vtable is two methods. The target comes back as void** so no
// ABI header is needed either — winrt::put_abi already hands us a void**.
struct __declspec(uuid("29E691FA-4567-4DCA-B319-D0F207EB6807")) __declspec(novtable)
IQmCompositorDesktopInterop : public ::IUnknown {
  virtual HRESULT __stdcall CreateDesktopWindowTarget(HWND hwndTarget, BOOL isTopmost, void** result) = 0;
  virtual HRESULT __stdcall EnsureOnThread(DWORD threadId) = 0;
};

namespace wfn = winrt::Windows::Foundation::Numerics;
namespace wuc = winrt::Windows::UI::Composition;
namespace wucd = winrt::Windows::UI::Composition::Desktop;

namespace {

// ── DWM attribute numbers ────────────────────────────────────────────────────
// Documented but frequently missing from older SDK headers, so spelled out.
//
// SPIKE FACT 4: kUseHostBackdropBrush MUST be set on the top-level HWND or
// CreateHostBackdropBrush renders SOLID BLACK. This is the single most commonly
// reported failure when people try this and give up.
constexpr DWORD kUseHostBackdropBrush = 17;  // DWMWA_USE_HOSTBACKDROPBRUSH
constexpr DWORD kWindowCornerPref     = 33;  // DWMWA_WINDOW_CORNER_PREFERENCE
constexpr DWORD kSystemBackdropType   = 38;  // DWMWA_SYSTEMBACKDROP_TYPE
constexpr DWORD kCornerDoNotRound     = 1;   // DWMWCP_DONOTROUND
constexpr DWORD kBackdropNone         = 1;   // DWMSBT_NONE

// RectangleClip with per-corner radii is the load-bearing API. It landed in
// Windows 10 1903 (build 18362). Everything below that degrades rather than
// crashes, but we refuse early so the caller gets a clean reason string instead
// of a mid-attach HRESULT. Overridable at the JS layer.
constexpr DWORD kDefaultMinBuild = 18362;

// animateShape's `frames` form hands the compositor N key frames on each of
// EIGHT properties (4 edges + 4 radii). This cap is NOT a compositor limit — it
// is a guard so a generated array of 600 frames cannot cost 4800
// InsertKeyFrame calls on the main thread. Mercury, the richest character the
// app ships, needs five.
constexpr uint32_t kMaxKeyFrames = 16;

// Bumped whenever the spec animateShape accepts changes shape. Reported by
// capabilities() and by the shapeApiVersion() export so the JS layer can refuse
// to send a `frames` array to a binary that predates it — a pre-v2 binary would
// accept { frames }, ignore it entirely, find no `to`, and animate to a
// FULL-BLEED SQUARE. Silent, and the worst possible direction to fail in.
constexpr uint32_t kShapeApiVersion = 2;

// The edge's look (setEdge `style`): the light and dark rings' alphas, the
// glow's strength, and its blur and downward offset in DIPs. The defaults are
// the strip's recipe; windowManager sends the same numbers (STRIP_EDGE.style).
struct EdgeStyle {
  double light = 0.36;
  double dark = 0.22;
  double glow = 0.9;
  double glowRadius = 6.0;
  double glowOffset = 1.0;
};

// One ring of the edge: a stroke around the box pulled in (BuildEdge).
struct EdgeRing {
  wuc::CompositionRoundedRectangleGeometry geom{nullptr};
  wuc::CompositionSpriteShape              shape{nullptr};
  wuc::CompositionColorBrush               brush{nullptr};
};

// The glow's rings, one DIP apart from the light line inward. Six reach five
// DIPs in, where the recipe's glow has fallen to a quarter of its peak and
// three levels of 255.
constexpr int kGlowRings = 6;

// ── per-window state ─────────────────────────────────────────────────────────
struct Backdrop {
  wucd::DesktopWindowTarget target{nullptr};
  wuc::ContainerVisual      root{nullptr};
  wuc::SpriteVisual         backdropSprite{nullptr};
  wuc::SpriteVisual         tintSprite{nullptr};
  // SPIKE FACT 6: a CompositionClip can be attached to ONE visual only.
  // Assigning the same clip object to a second visual throws E_INVALIDARG. We
  // clip the ROOT and nothing else — the sprites are its children, so clipping
  // the root already shapes everything below it.
  wuc::RectangleClip        clip{nullptr};
  // ── THE CORNER CLIP ───────────────────────────────────────────────────────
  // The clip's radius cannot animate (SPIKE FACT 13) and a radius over half
  // the box folds it into a lens, so a morph rides one SAFE radius — the
  // smallest box's, ~4.5px — and the strip went near-square mid-morph ("the
  // borders are sharp and not rounded"). A second clip, on a container between
  // the root and everything it shapes, carries the full radius on frames
  // inflated so that radius is always legal (surfaceGeometry.cornerClipFrames);
  // the glass is where the two overlap. Outside a morph it is the box clip,
  // exactly, so nothing at rest changes.
  wuc::ContainerVisual      inner{nullptr};
  wuc::RectangleClip        cornerClip{nullptr};
  bool  acrylic   = true;
  bool  hostBrush = true;   // host backdrop (true) vs in-window backdrop (false)
  bool  hasTint   = false;
  uint8_t tintR = 0, tintG = 0, tintB = 0, tintA = 0;
  // Remembered so Reassert() can re-apply exactly what attach() applied. DWM
  // re-evaluates window attributes on every style refresh, and lib/windowManager.js
  // already learned that Mica creeps back after those.
  bool  killBackdrop = true;
  bool  noDwmRound   = true;
  // ── THE EDGE, drawn by the glass itself (setEdge) ─────────────────────────
  // The strip's white hairline used to be CSS on the page, and the page and
  // this compositor never land a frame together: mid-morph the line trailed
  // the glass by up to a frame or two, which at Mercury's speed is tens of
  // pixels — "janky and jittery". Here it is a stroked rounded rect INSIDE the
  // clipped root, its geometry bound to the clip by expression animations, so
  // every writer of the clip (setShape, the ladder stepper, animateShape's key
  // frames, a resize refresh) moves the line in the same compositor frame.
  // Built lazily on the first setEdge; a window that never asks has none.
  //
  // TWO TONES AND A GLOW, one recipe for the sliver and the open strip: a dark
  // hairline on the glass's outermost DIP (it is what outlines the glass on a
  // pale wallpaper, where a light line alone vanishes), a light one just
  // inside it, and the light one's soft glow inward, a little below it so the
  // edge reads lit from above. edgeRoot's opacity is the whole edge's
  // presence; the tones and the glow are the style (setEdge).
  wuc::ContainerVisual                     edgeRoot{nullptr};
  wuc::ShapeVisual                         edgeDarkVisual{nullptr};
  wuc::CompositionSpriteShape              edgeDarkShape{nullptr};
  wuc::CompositionRoundedRectangleGeometry edgeDarkGeom{nullptr};
  wuc::CompositionColorBrush               edgeDarkBrush{nullptr};
  wuc::ShapeVisual                         edgeVisual{nullptr};
  wuc::CompositionSpriteShape              edgeShape{nullptr};
  wuc::CompositionRoundedRectangleGeometry edgeGeom{nullptr};
  wuc::CompositionColorBrush               edgeLightBrush{nullptr};
  // The glow: rings of white, one DIP apart inward from the light line, each
  // as strong as a blur of that line is there (ApplyEdgeStyle). Strokes only,
  // never a fill — BuildEdge says what a DropShadow did instead. In edgeVisual,
  // under the light ring.
  std::vector<EdgeRing>                    edgeGlow;
  EdgeStyle                                edgeStyle;
  // Whether the rings read the clip snapped to whole pixels (BuildEdge).
  bool                                     edgeSnapped = false;
  // The CORNER clip's radius, as the edge reads it ("R", a Vector2), the
  // line's thickness ("T", physical px) and the glow's drop ("O", physical
  // px). R is not read off the clip: its radii refuse to animate (SPIKE FACT
  // 13), and an expression is not trusted to read what StartAnimation will
  // not touch. Kept in step by every write of the corner clip's radius
  // (SetEdgeRadius).
  wuc::CompositionPropertySet              edgeProps{nullptr};
};

winrt::Windows::System::DispatcherQueueController g_dqc{nullptr};
wuc::Compositor g_compositor{nullptr};
std::map<HWND, Backdrop> g_windows;

// ── small helpers ────────────────────────────────────────────────────────────
std::string HrToString(HRESULT hr) {
  char buf[64];
  snprintf(buf, sizeof(buf), "0x%08X", static_cast<unsigned>(hr));
  std::string s(buf);
  if (static_cast<unsigned>(hr) == 0x88000C06u) {
    s += " (DCOMPOSITION_ERROR_WINDOW_ALREADY_COMPOSED — the layer is taken)";
  } else if (hr == E_ACCESSDENIED) {
    s += " (E_ACCESSDENIED — not permitted on this HWND)";
  } else if (hr == E_INVALIDARG) {
    s += " (E_INVALIDARG)";
  } else if (hr == RPC_E_CHANGED_MODE) {
    s += " (RPC_E_CHANGED_MODE — COM apartment conflict)";
  }
  return s;
}

void SetS(Napi::Object& o, const char* k, const std::string& v) {
  o.Set(k, Napi::String::New(o.Env(), v));
}
void SetB(Napi::Object& o, const char* k, bool v) {
  o.Set(k, Napi::Boolean::New(o.Env(), v));
}
void SetN(Napi::Object& o, const char* k, double v) {
  o.Set(k, Napi::Number::New(o.Env(), v));
}

// Uniform failure shape: { ok:false, failedStep, reason, hr? }.
Napi::Object& Fail(Napi::Object& out, const char* step, const std::string& reason) {
  SetB(out, "ok", false);
  SetS(out, "failedStep", std::string(step));
  SetS(out, "reason", reason);
  return out;
}

HWND HwndFromBuffer(const Napi::Value& v) {
  if (!v.IsBuffer()) return nullptr;
  auto buf = v.As<Napi::Buffer<uint8_t>>();
  if (buf.Length() < sizeof(HWND)) return nullptr;
  HWND h = nullptr;
  memcpy(&h, buf.Data(), sizeof(HWND));
  return h;
}

// GetVersionEx lies to unmanifested processes; RtlGetVersion does not.
DWORD OsBuild() {
  static DWORD cached = 0;
  if (cached) return cached;
  using RtlGetVersionFn = LONG(WINAPI*)(OSVERSIONINFOW*);
  HMODULE nt = GetModuleHandleW(L"ntdll.dll");
  if (nt) {
    auto fn = reinterpret_cast<RtlGetVersionFn>(
        reinterpret_cast<void*>(GetProcAddress(nt, "RtlGetVersion")));
    if (fn) {
      OSVERSIONINFOW vi{};
      vi.dwOSVersionInfoSize = sizeof(vi);
      if (fn(&vi) == 0) cached = vi.dwBuildNumber;
    }
  }
  if (!cached) cached = 1;  // "unknown but non-zero" — never re-probe forever
  return cached;
}

// ── geometry ─────────────────────────────────────────────────────────────────
// SPIKE FACT 9: GetClientRect (physical px) and the compositor's coordinate
// space AGREE — Electron is DPI-aware, so do NOT "correct" the compositor
// numbers for DPI. But DO re-read the rect and the DPI on every call rather
// than caching them, because resize and monitor changes move both.
//
// SPIKE FACT 8: never derive geometry from Visual.Size. The root fills the
// window via RelativeSizeAdjustment{1,1} and that does NOT populate Size — it
// stays (0,0). Binding clip geometry to it collapses the clip to zero and the
// whole visual disappears.
struct Metrics {
  LONG clientW = 0, clientH = 0;
  UINT dpi = 96;
  double scale = 1.0;
  bool valid = false;
};

Metrics ReadMetrics(HWND hwnd) {
  Metrics m;
  if (!hwnd || !IsWindow(hwnd)) return m;
  RECT rc{};
  if (!GetClientRect(hwnd, &rc)) return m;
  m.clientW = rc.right - rc.left;
  m.clientH = rc.bottom - rc.top;
  m.dpi = GetDpiForWindow(hwnd);
  if (m.dpi == 0) m.dpi = 96;
  m.scale = static_cast<double>(m.dpi) / 96.0;
  m.valid = (m.clientW > 0 && m.clientH > 0);
  return m;
}

struct Shape {
  float left = 0, top = 0, right = 0, bottom = 0;
  float tl = 0, tr = 0, bl = 0, br = 0;
  float ceiling = 0;   // min(w,h)/2 — the radius clamp, reported back
  bool  clamped = false;
};

bool ReadNum(const Napi::Object& o, const char* k, double& outv) {
  if (!o.Has(k)) return false;
  Napi::Value v = o.Get(k);
  if (!v.IsNumber()) return false;
  double d = v.As<Napi::Number>().DoubleValue();
  if (!std::isfinite(d)) return false;
  outv = d;
  return true;
}

// ── radii, which may be a percentage of the box ─────────────────────────────
// A percentage is resolved HERE, natively, per shape — never in JS. Four
// reasons, in order of weight:
//   1. omitted w/h mean "full client area", resolved from the LIVE client rect
//      (SPIKE FACT 9). JS must never supply that size, so it cannot resolve a
//      percentage of it either without a metrics() round trip whose answer is
//      stale the instant a resize or monitor change lands mid-morph.
//   2. the caller's numbers are DIPs and the box is physical pixels. A
//      percentage is of the PHYSICAL box, so resolving it in JS resolves it
//      against the wrong units at 125/150% DPI.
//   3. 50% IS the clamp ceiling, and that constant lives in exactly one place
//      (sh.ceiling below). Duplicating the arithmetic in JS makes two sources
//      of truth for one clamp.
//   4. index.js re-applies the resting shape through setShape on every
//      resize/DPI tick. A stored '50%' re-resolves against the NEW rect; a
//      percentage pre-resolved in JS would be re-applied as a pixel value
//      computed against the OLD one — silent drift after every DPI change.
struct RadiusIn {
  double v = 0;       // pixels/DIPs when !pct, a 0..1 fraction when pct
  bool   pct = false;
};

// "50%" / " 42.5 % " -> 0.50 / 0.425. Anything else is refused.
bool ReadPct(const Napi::Value& v, double& frac) {
  if (!v.IsString()) return false;
  const std::string s = v.As<Napi::String>().Utf8Value();
  size_t i = 0;
  const size_t n = s.size();
  auto skipSpace = [&]() { while (i < n && (s[i] == ' ' || s[i] == '\t')) ++i; };
  skipSpace();
  const size_t start = i;
  while (i < n && ((s[i] >= '0' && s[i] <= '9') || s[i] == '.')) ++i;
  if (i == start) return false;
  const std::string num = s.substr(start, i - start);
  skipSpace();
  if (i >= n || s[i] != '%') return false;
  ++i;
  skipSpace();
  if (i != n) return false;
  double d = 0;
  size_t used = 0;
  try {
    d = std::stod(num, &used);
  } catch (...) {
    return false;   // std::stod throws on garbage and on out-of-range
  }
  if (used != num.size()) return false;   // rejects "1.2.3"
  if (!std::isfinite(d) || d < 0) return false;
  frac = d / 100.0;
  return true;
}

// A single radius value: a finite number, or a '50%'-style string.
bool ReadRadiusVal(const Napi::Value& v, RadiusIn& out) {
  if (v.IsNumber()) {
    const double d = v.As<Napi::Number>().DoubleValue();
    if (!std::isfinite(d)) return false;
    out.v = d;
    out.pct = false;
    return true;
  }
  double frac = 0;
  if (ReadPct(v, frac)) {
    out.v = frac;
    out.pct = true;
    return true;
  }
  return false;
}

// Strict geometry check for ONE key frame of animateShape's `frames` form.
//
// ParseShape is deliberately LENIENT: a missing or non-numeric `w` falls back
// to "full client area" (SPIKE FACT 9), which is the right degradation for a
// one-shot setShape. Inside a key frame it is the loudest possible artefact
// produced by the quietest possible typo — a NaN `w` at 26% progress is a
// full-window flash of acrylic and back out again, i.e. content revealed over a
// box that has just become the whole screen, which is exactly the direction the
// morph rules forbid.
//
// So, for frames only: ABSENT stays legal and keeps the documented default
// (omitted w/h = full client area, omitted x/y = 0 — the `to: { radius: 24 }`
// full-bleed idiom the harness already uses). PRESENT-BUT-NOT-A-FINITE-NUMBER
// is refused here, with a reason naming the key.
//
// Returns an empty string when the frame is usable, otherwise the reason.
std::string CheckFrameGeometry(const Napi::Object& fo) {
  const char* keys[4] = {"x", "y", "w", "h"};
  for (int i = 0; i < 4; ++i) {
    if (!fo.Has(keys[i])) continue;
    Napi::Value v = fo.Get(keys[i]);
    if (v.IsUndefined() || v.IsNull()) continue;   // "absent", spelled the other way
    if (!v.IsNumber()) return std::string("`") + keys[i] + "` is not a number";
    const double d = v.As<Napi::Number>().DoubleValue();
    if (!std::isfinite(d)) return std::string("`") + keys[i] + "` is not finite";
    if (i >= 2 && d < 0) return std::string("`") + keys[i] + "` is negative";
  }

  if (!fo.Has("radius")) {
    return "has no `radius` (an omitted radius parses as 0 — a square-corner pop mid-morph)";
  }
  Napi::Value rv = fo.Get("radius");
  if (rv.IsUndefined() || rv.IsNull()) return "has no `radius`";

  if (rv.IsObject()) {
    const char* corners[4] = {"tl", "tr", "bl", "br"};
    Napi::Object ro = rv.As<Napi::Object>();
    int seen = 0;
    for (int i = 0; i < 4; ++i) {
      if (!ro.Has(corners[i])) continue;
      Napi::Value cv = ro.Get(corners[i]);
      if (cv.IsUndefined() || cv.IsNull()) continue;
      RadiusIn one;
      if (!ReadRadiusVal(cv, one)) {
        return std::string("`radius.") + corners[i] + "` is not a number or a '50%' string";
      }
      if (one.v < 0) return std::string("`radius.") + corners[i] + "` is negative";
      ++seen;
    }
    if (seen == 0) return "`radius` object has none of tl/tr/bl/br";
    return std::string();
  }

  RadiusIn one;
  if (!ReadRadiusVal(rv, one)) {
    return "`radius` is not a number, a { tl, tr, bl, br }, or a '50%' string";
  }
  if (one.v < 0) return "`radius` is negative";
  return std::string();
}

// Parse { x, y, w, h, radius } into physical-pixel compositor coordinates.
//
// `logical` selects the unit of the incoming numbers:
//   true  (default) — DIPs, i.e. the units Electron's getBounds()/CSS use.
//                     Multiplied by the window's live DPI scale here.
//   false           — physical pixels, passed straight through.
// At 100% DPI the two are identical, which is the configuration the spike
// verified; the scaling exists so 125/150/200% displays don't silently clip
// short of the window edges.
//
// Omitted w/h mean "full client area" and are resolved from the LIVE client
// rect, never from a value supplied by JS (SPIKE FACT 9 again — the renderer
// knows its size in DIPs, the compositor works in physical pixels, and letting
// JS supply the full size is how those two quietly diverge).
Shape ParseShape(const Napi::Value& v, const Metrics& m, bool logical) {
  const double s = logical ? m.scale : 1.0;
  double x = 0, y = 0, w = -1, h = -1;
  RadiusIn rTL, rTR, rBL, rBR;

  if (v.IsObject()) {
    Napi::Object o = v.As<Napi::Object>();
    ReadNum(o, "x", x);
    ReadNum(o, "y", y);
    ReadNum(o, "w", w);
    ReadNum(o, "h", h);
    if (o.Has("radius")) {
      Napi::Value rv = o.Get("radius");
      // A string is not IsObject() in N-API, so the per-corner branch stays
      // exactly as narrow as it was; number AND '50%' both land in the uniform
      // branch below.
      if (rv.IsObject()) {
        Napi::Object ro = rv.As<Napi::Object>();
        if (ro.Has("tl")) ReadRadiusVal(ro.Get("tl"), rTL);
        if (ro.Has("tr")) ReadRadiusVal(ro.Get("tr"), rTR);
        if (ro.Has("bl")) ReadRadiusVal(ro.Get("bl"), rBL);
        if (ro.Has("br")) ReadRadiusVal(ro.Get("br"), rBR);
      } else {
        RadiusIn one;
        if (ReadRadiusVal(rv, one)) rTL = rTR = rBL = rBR = one;
      }
    }
  }

  Shape sh;
  sh.left = static_cast<float>(x * s);
  sh.top = static_cast<float>(y * s);
  sh.right = (w >= 0) ? static_cast<float>(x * s + w * s)
                      : static_cast<float>(m.clientW);
  sh.bottom = (h >= 0) ? static_cast<float>(y * s + h * s)
                       : static_cast<float>(m.clientH);
  if (sh.right < sh.left) sh.right = sh.left;
  if (sh.bottom < sh.top) sh.bottom = sh.top;

  // SPIKE FACT 11: radii clamp like CSS border-radius at min(w,h)/2. Anything
  // above that is a full stadium and larger values do nothing — so clamp here
  // and report the ceiling rather than leaving the caller to wonder why 200
  // looks like 120.
  const float cw = sh.right - sh.left;
  const float ch = sh.bottom - sh.top;
  sh.ceiling = (cw < ch ? cw : ch) / 2.0f;
  auto resolve = [&](const RadiusIn& r) {
    // A percentage is of the ALREADY-PHYSICAL box, so it must NOT be multiplied
    // by the DPI scale. 50% == min(w,h)/2 == sh.ceiling exactly, which is why
    // "50%" and "min(w,h)/2" are the same number and why an exact 50% never
    // trips the `clamped` flag.
    double px = r.pct ? r.v * static_cast<double>(cw < ch ? cw : ch) : r.v * s;
    if (px < 0) px = 0;
    if (px > sh.ceiling) { px = sh.ceiling; sh.clamped = true; }
    return static_cast<float>(px);
  };
  sh.tl = resolve(rTL);
  sh.tr = resolve(rTR);
  sh.bl = resolve(rBL);
  sh.br = resolve(rBR);
  return sh;
}

Napi::Object ShapeObject(Napi::Env env, const Shape& sh) {
  Napi::Object o = Napi::Object::New(env);
  SetN(o, "left", sh.left);
  SetN(o, "top", sh.top);
  SetN(o, "right", sh.right);
  SetN(o, "bottom", sh.bottom);
  SetN(o, "tl", sh.tl);
  SetN(o, "tr", sh.tr);
  SetN(o, "bl", sh.bl);
  SetN(o, "br", sh.br);
  // Reported PER SHAPE, deliberately. The ceiling is min(w,h)/2 of THAT box, so
  // a key frame that necks down to w*0.44 has a tiny ceiling and a flood frame
  // 2% larger than the target has almost none — which is why an overshoot like
  // `to.r + 8` reads on a panel and is invisible on a collapse to a pill. That
  // is not a bug, but it WILL be reported as one, so make it one log line.
  SetN(o, "ceiling", sh.ceiling);
  SetB(o, "clamped", sh.clamped);
  return o;
}

void PutShape(Napi::Object& out, const char* key, const Shape& sh) {
  out.Set(key, ShapeObject(out.Env(), sh));
}

// ── easing ───────────────────────────────────────────────────────────────────
// Default curve is the CSS the surfaces already use — cubic-bezier(.22,1,.36,1)
// — so a compositor animation and any CSS running alongside it stay on one
// curve.
struct Bezier { float x1 = 0.22f, y1 = 1.0f, x2 = 0.36f, y2 = 1.0f; };

// Reads a 4-number bezier array or one of the CSS keywords into `b`.
//
// Returns true when `ev` supplied a usable curve; false leaves `b` UNTOUCHED so
// the caller's default survives. Deliberately tolerant, and that tolerance now
// matters per frame as well: a typo in ONE key frame's curve name must not fail
// a 620ms morph. It is reported in the result instead.
bool ReadEasing(const Napi::Value& ev, Bezier& b) {
  if (ev.IsArray()) {
    Napi::Array a = ev.As<Napi::Array>();
    if (a.Length() < 4) return false;
    auto f = [&](uint32_t i, float d) {
      Napi::Value v = a.Get(i);
      if (!v.IsNumber()) return d;
      double n = v.As<Napi::Number>().DoubleValue();
      return std::isfinite(n) ? static_cast<float>(n) : d;
    };
    b.x1 = f(0, b.x1); b.y1 = f(1, b.y1); b.x2 = f(2, b.x2); b.y2 = f(3, b.y2);
    return true;
  }
  if (ev.IsString()) {
    const std::string name = ev.As<Napi::String>().Utf8Value();
    auto set = [&b](float x1, float y1, float x2, float y2) {
      b.x1 = x1; b.y1 = y1; b.x2 = x2; b.y2 = y2;
    };
    if (name == "linear")      { set(0.0f,  0.0f, 1.0f,  1.0f); return true; }
    if (name == "ease-in")     { set(0.42f, 0.0f, 1.0f,  1.0f); return true; }
    if (name == "ease-out")    { set(0.0f,  0.0f, 0.58f, 1.0f); return true; }
    if (name == "ease-in-out") { set(0.42f, 0.0f, 0.58f, 1.0f); return true; }
    return false;   // anything else keeps the caller's default expressive curve
  }
  return false;
}

// One entry of the ordered key-frame list animateShape builds. BOTH accepted
// spec forms normalise into a vector of these and run through one emit loop, so
// there is one set of bugs rather than two.
struct KeyFrame {
  float  at = 0.0f;          // normalised progress, 0..1, strictly ascending
  Shape  shape;
  Bezier ease;               // governs the segment ENDING at `at` — see AnimateShape
  bool   easeExplicit = false;   // an `easing` key was present on this frame
  bool   easeFallback = false;   // ...and it was not recognised
};

// SPIKE FACT 7: StopAnimation on a property with NO running animation THROWS
// E_INVALIDARG. Stopping is always best-effort; only the assignment after it
// matters. Getting this wrong made "set the radius before ever animating"
// abort the whole call before a single radius was written.
void SafeStop(const wuc::RectangleClip& clip, const wchar_t* prop) {
  try { clip.StopAnimation(prop); } catch (...) {}
}

// SPIKE FACT 11: CreateCubicBezierEasingFunction VALIDATES its control points,
// and it is stricter than CSS. A curve the web platform is perfectly happy with
// — Mercury's overshoot (y1 = 1.3), or the negative y a time-reversed curve
// produces (0.5, 0, 0.66, -0.3) — can be refused outright with E_INVALIDARG.
//
// That refusal used to take the WHOLE morph down: one bad curve threw inside the
// build loop, the catch relabelled it "compositor rejected the animation", and
// every key frame was discarded. The result was indistinguishable from "the
// native path was never selected", which is how it went unnoticed for so long.
//
// A curve is a preference; the key frames are the animation. So degrade the
// curve instead of losing the frames: exact, then clamped into the legal unit
// box, then linear. `clamped`/`linear` are reported back so a silently
// flattened Mercury is visible in the result rather than only on screen.
wuc::CompositionEasingFunction MakeEase(const Bezier& e, bool& clamped, bool& linear) {
  try {
    return g_compositor.CreateCubicBezierEasingFunction({e.x1, e.y1}, {e.x2, e.y2});
  } catch (...) {}
  auto unit = [](float v) { return v < 0.0f ? 0.0f : (v > 1.0f ? 1.0f : v); };
  try {
    auto ef = g_compositor.CreateCubicBezierEasingFunction(
        {unit(e.x1), unit(e.y1)}, {unit(e.x2), unit(e.y2)});
    clamped = true;
    return ef;
  } catch (...) {}
  linear = true;
  return g_compositor.CreateLinearEasingFunction();
}

const wchar_t* kEdgeProps[4] = {L"Left", L"Top", L"Right", L"Bottom"};
const wchar_t* kRadiusProps[4] = {L"TopLeftRadius", L"TopRightRadius",
                                  L"BottomLeftRadius", L"BottomRightRadius"};
// The edge line's geometry, each bound to the clip (BuildEdge).
const wchar_t* kEdgeGeomProps[3] = {L"Offset", L"Size", L"CornerRadius"};

// SPIKE FACT 12: a clip property that refuses StartAnimation still SETS fine,
// so one refusal must cost one property's motion — never the whole morph. The
// caller lands the destination value on whatever comes back false.
bool TryStart(const wuc::RectangleClip& clip, const wchar_t* prop,
              const wuc::CompositionAnimation& anim) {
  try { clip.StartAnimation(prop, anim); return true; } catch (...) { return false; }
}

// Appends a property name to a comma-separated list. Which of the eight refused
// IS the diagnosis, and it is not recoverable from an HRESULT.
void Name(std::string& list, const wchar_t* prop) {
  if (!list.empty()) list += ",";
  for (const wchar_t* p = prop; *p; ++p) list += static_cast<char>(*p);  // ASCII
}

// Keep the edge's corner on the clip's (see Backdrop::edgeProps). Best-effort:
// a window with no edge has no property set and this is a no-op.
void SetEdgeRadius(Backdrop& b, float r) {
  if (!b.edgeProps) return;
  try { b.edgeProps.StopAnimation(L"R"); } catch (...) {}   // SPIKE FACT 7
  try { b.edgeProps.InsertVector2(L"R", wfn::float2{r, r}); } catch (...) {}
}

// One clip, written instantly: any running animation on it stopped first.
void WriteClip(const wuc::RectangleClip& c, const Shape& sh) {
  for (const wchar_t* p : kEdgeProps) SafeStop(c, p);
  for (const wchar_t* p : kRadiusProps) SafeStop(c, p);
  c.Left(sh.left);
  c.Top(sh.top);
  c.Right(sh.right);
  c.Bottom(sh.bottom);
  c.TopLeftRadius({sh.tl, sh.tl});
  c.TopRightRadius({sh.tr, sh.tr});
  c.BottomLeftRadius({sh.bl, sh.bl});
  c.BottomRightRadius({sh.br, sh.br});
}

// Write a shape instantly. Assumes clip + root exist. The corner clip gets the
// SAME shape, so at rest the glass is exactly this box: it only differs from
// the box clip while a morph runs (AnimateShape).
void ApplyShapeNow(Backdrop& b, const Shape& sh) {
  WriteClip(b.clip, sh);
  // Re-assert every time. Cheap, idempotent, and it means the clip can never
  // end up detached from the visual it is supposed to be shaping.
  b.root.Clip(b.clip);
  if (b.cornerClip && b.inner) {
    WriteClip(b.cornerClip, sh);
    b.inner.Clip(b.cornerClip);
  }
  SetEdgeRadius(b, sh.tl);
}

// Stop the expressions binding one of the edge's rings to the clip. Never throws.
void StopEdgeGeom(const wuc::CompositionRoundedRectangleGeometry& g) {
  if (!g) return;
  for (const wchar_t* p : kEdgeGeomProps) {
    try { g.StopAnimation(p); } catch (...) {}
  }
}

// Release the edge (BuildEdge). Its expressions hold the clip, so they are
// stopped first. Idempotent; never throws.
void DropEdge(Backdrop& b) {
  StopEdgeGeom(b.edgeGeom);
  StopEdgeGeom(b.edgeDarkGeom);
  for (const EdgeRing& r : b.edgeGlow) StopEdgeGeom(r.geom);
  if (b.edgeVisual) { try { b.edgeVisual.StopAnimation(L"Size"); } catch (...) {} }
  if (b.edgeDarkVisual) { try { b.edgeDarkVisual.StopAnimation(L"Size"); } catch (...) {} }
  if (b.edgeRoot) { try { if (b.inner) b.inner.Children().Remove(b.edgeRoot); } catch (...) {} }
  b.edgeRoot = nullptr;
  b.edgeDarkVisual = nullptr;
  b.edgeDarkShape = nullptr;
  b.edgeDarkGeom = nullptr;
  b.edgeDarkBrush = nullptr;
  b.edgeVisual = nullptr;
  b.edgeShape = nullptr;
  b.edgeGeom = nullptr;
  b.edgeLightBrush = nullptr;
  b.edgeGlow.clear();
  b.edgeProps = nullptr;
}

// SPIKE FACT 10: re-attaching MUST tear the previous target/root/sprite/clip
// down first. Without it a second attach builds a fresh root while the old clip
// still belongs to the released one — the clip is orphaned and later animations
// fail with E_INVALIDARG, pointing at the animation rather than at the
// re-attach that actually caused it.
void Teardown(Backdrop& b) {
  // The edge's expressions hold the clip; stop them before the clip goes.
  DropEdge(b);
  try { if (b.inner) b.inner.Clip(nullptr); } catch (...) {}
  try { if (b.inner) b.inner.Children().RemoveAll(); } catch (...) {}
  try { if (b.root) b.root.Clip(nullptr); } catch (...) {}
  try { if (b.root) b.root.Children().RemoveAll(); } catch (...) {}
  try { if (b.target) b.target.Root(nullptr); } catch (...) {}
  b.cornerClip = nullptr;
  b.inner = nullptr;
  b.clip = nullptr;
  b.tintSprite = nullptr;
  b.backdropSprite = nullptr;
  b.root = nullptr;
  b.target = nullptr;
}

// Create (once) the thread's DispatcherQueue and the process Compositor.
//
// SPIKE FACT 5: a Compositor needs a DispatcherQueue on the CALLING thread, and
// CreateDispatcherQueueController with DQTAT_COM_NONE works on Electron's main
// thread. DQTAT_COM_NONE matters: anything else fights Electron's apartment.
bool EnsureCompositor(Napi::Object& out) {
  try {
    // Electron's main thread already initialised COM, so init_apartment throws
    // RPC_E_CHANGED_MODE. That is expected and fine, not a failure.
    try {
      winrt::init_apartment(winrt::apartment_type::single_threaded);
      SetS(out, "apartment", std::string("initialised STA"));
    } catch (const winrt::hresult_error& e) {
      SetS(out, "apartment", std::string("already initialised: ") + HrToString(e.code()));
    }

    if (!g_dqc) {
      DispatcherQueueOptions dqOpts{};
      dqOpts.dwSize = sizeof(DispatcherQueueOptions);
      dqOpts.threadType = DQTYPE_THREAD_CURRENT;
      dqOpts.apartmentType = DQTAT_COM_NONE;
      ABI::Windows::System::IDispatcherQueueController* raw = nullptr;
      HRESULT hr = CreateDispatcherQueueController(dqOpts, &raw);
      if (FAILED(hr)) {
        Fail(out, "CreateDispatcherQueueController", "no dispatcher queue on this thread");
        SetS(out, "hr", HrToString(hr));
        return false;
      }
      g_dqc = winrt::Windows::System::DispatcherQueueController{raw, winrt::take_ownership_from_abi};
    }

    if (!g_compositor) g_compositor = wuc::Compositor();
    return true;
  } catch (const winrt::hresult_error& e) {
    Fail(out, "Compositor()", "composition unavailable (GPU/OS)");
    SetS(out, "hr", HrToString(e.code()));
    return false;
  } catch (...) {
    Fail(out, "Compositor()", "composition unavailable (unknown failure)");
    return false;
  }
}

// Re-apply the three DWM window attributes this module depends on. Cheap
// (three kernel calls, no GPU resources), idempotent, and safe to run again
// after any window state transition — which is the point: DWM re-evaluates
// window attributes on every style refresh, so the system backdrop creeps back
// unless it is re-asserted.
void ApplyDwmAttributes(HWND hwnd, const Backdrop& b, Napi::Object& out) {
  if (!hwnd || !IsWindow(hwnd)) return;

  if (b.acrylic) {
    // SPIKE FACT 4 — without this the host-backdrop brush is solid black.
    BOOL enable = TRUE;
    HRESULT hr = DwmSetWindowAttribute(hwnd, kUseHostBackdropBrush, &enable, sizeof(enable));
    SetS(out, "DWMWA_USE_HOSTBACKDROPBRUSH", HrToString(hr));
  }
  if (b.killBackdrop) {
    // Windows 11 22H2+ gives windows a Mica system backdrop by default. Mica
    // paints across the WHOLE window rect, underneath our layer, so a clipped
    // pill shape shows up sitting in a big pale rectangle (the "white box" —
    // pink on a red-accent desktop). DWMSBT_NONE removes it. Attribute 38 does
    // not exist before Windows 11 and simply fails there, which is harmless.
    DWORD none = kBackdropNone;
    HRESULT hr = DwmSetWindowAttribute(hwnd, kSystemBackdropType, &none, sizeof(none));
    SetS(out, "DWMWA_SYSTEMBACKDROP_TYPE", HrToString(hr));
  }
  if (b.noDwmRound) {
    // We own the corner radius now, and ours is arbitrary, animatable and
    // anti-aliased. DWM's own rounding would clip and outline the WINDOW rect
    // on top of our shape. DWMWA_WINDOW_CORNER_PREFERENCE has four fixed
    // presets and cannot animate — that is precisely why this module exists.
    DWORD pref = kCornerDoNotRound;
    HRESULT hr = DwmSetWindowAttribute(hwnd, kWindowCornerPref, &pref, sizeof(pref));
    SetS(out, "DWMWA_WINDOW_CORNER_PREFERENCE", HrToString(hr));
  }
}

// Paint (or clear) the backdrop sprite. Returns false and fills `out` on
// failure. Never throws.
bool ApplyMaterial(HWND hwnd, Backdrop& b, Napi::Object& out) {
  try {
    ApplyDwmAttributes(hwnd, b, out);
    if (!b.backdropSprite) return true;
    if (!b.acrylic) {
      b.backdropSprite.IsVisible(false);
      // Drop the brush too — a host-backdrop brush is a live DWM resource and
      // there is no reason to keep sampling for a hidden visual.
      b.backdropSprite.Brush(nullptr);
      SetS(out, "material", std::string("none"));
      return true;
    }

    wuc::CompositionBrush brush{nullptr};
    if (b.hostBrush) {
      try {
        brush = g_compositor.CreateHostBackdropBrush();
      } catch (const winrt::hresult_error& e) {
        // Fall back to the in-window backdrop brush. On a fully transparent
        // window it samples much the same thing; it is sharper but is
        // documented as not rendering properly during window state
        // transitions, which is why host is tried first.
        SetS(out, "hostBackdropFallback", HrToString(e.code()));
        brush = g_compositor.CreateBackdropBrush();
      }
    } else {
      brush = g_compositor.CreateBackdropBrush();
    }
    b.backdropSprite.Brush(brush);
    b.backdropSprite.IsVisible(true);
    SetS(out, "material", std::string(b.hostBrush ? "acrylic (host backdrop)" : "acrylic (window backdrop)"));
    return true;
  } catch (const winrt::hresult_error& e) {
    Fail(out, "ApplyMaterial", "backdrop brush could not be created");
    SetS(out, "hr", HrToString(e.code()));
    return false;
  } catch (...) {
    Fail(out, "ApplyMaterial", "backdrop brush could not be created (unknown)");
    return false;
  }
}

// The tint is a second sprite ABOVE the backdrop holding a plain colour brush.
// Deliberately not a composition effect: effect brushes need Win2D /
// IGraphicsEffect, which would drag a whole dependency in for what a
// semi-transparent overlay already does.
void ApplyTint(Backdrop& b) {
  if (!b.tintSprite) return;
  if (!b.hasTint || !b.acrylic) {
    b.tintSprite.IsVisible(false);
    b.tintSprite.Brush(nullptr);
    return;
  }
  b.tintSprite.Brush(g_compositor.CreateColorBrush(
      winrt::Windows::UI::ColorHelper::FromArgb(b.tintA, b.tintR, b.tintG, b.tintB)));
  b.tintSprite.IsVisible(true);
}

// ── the edge ─────────────────────────────────────────────────────────────────
// A white stroked rounded rect on top of the tint, its geometry bound to the
// CLIP rather than written by us: every writer of the clip — setShape, the
// ladder's stepper, animateShape's key frames, a resize refresh, a renderer
// snapping it per frame — moves the line in the same compositor frame. It
// cannot trail the glass, because the compositor evaluates both together.
//
// The look (Backdrop::edgeStyle) applied to whatever exists: the rings' colours,
// the glow, and the line thickness — one DIP at the window's live scale.
void ApplyEdgeStyle(Backdrop& b, double scale) {
  const EdgeStyle& s = b.edgeStyle;
  auto byte = [](double a) {
    const double c = a < 0.0 ? 0.0 : (a > 1.0 ? 1.0 : a);
    return static_cast<uint8_t>(std::lround(c * 255.0));
  };
  if (b.edgeDarkBrush) {
    b.edgeDarkBrush.Color(winrt::Windows::UI::ColorHelper::FromArgb(byte(s.dark), 0, 0, 0));
  }
  if (b.edgeLightBrush) {
    b.edgeLightBrush.Color(winrt::Windows::UI::ColorHelper::FromArgb(byte(s.light), 255, 255, 255));
  }
  // The glow: ring k is k DIPs inward of the light line and carries what a
  // blur of that line puts there — a Gaussian of sigma glowRadius/2 (a CSS
  // blur of B is a sigma of B/2, as the macOS shadow takes it), one DIP of
  // it, times the line's alpha and the glow's strength. A sigma under 0.4 DIP
  // is no blur at all: ring 0 takes the lot.
  const double sigma = s.glowRadius * 0.5;
  for (size_t k = 0; k < b.edgeGlow.size(); ++k) {
    const EdgeRing& r = b.edgeGlow[k];
    const double kk = static_cast<double>(k);
    const double w = sigma < 0.4
        ? (k == 0 ? 1.0 : 0.0)
        : std::exp(-(kk * kk) / (2.0 * sigma * sigma)) / (sigma * 2.5066282746310002);  // sqrt(2 pi)
    if (r.brush) {
      r.brush.Color(winrt::Windows::UI::ColorHelper::FromArgb(byte(s.light * s.glow * w), 255, 255, 255));
    }
    if (r.shape) r.shape.StrokeThickness(static_cast<float>(scale));
  }
  if (b.edgeDarkShape) b.edgeDarkShape.StrokeThickness(static_cast<float>(scale));
  if (b.edgeShape) b.edgeShape.StrokeThickness(static_cast<float>(scale));
  if (b.edgeProps) {
    b.edgeProps.InsertScalar(L"T", static_cast<float>(scale));
    b.edgeProps.InsertScalar(L"O", static_cast<float>(s.glowOffset * scale));
  }
}

// TWO RINGS, INSET, NOT TRIMMED. Each is a stroke one line thick (T) around
// the box's outline pulled in: the dark one by T/2, so it is the glass's
// outermost DIP; the light one by 3T/2, the DIP just inside it. Both lie
// wholly inside the glass, corners included (an arc of radius r pulled in by
// k and stroked T wide spans radii r-k-T/2 to r-k+T/2), so nothing relies on
// a clip to trim them — mid-morph the corner clip and the box clip differ.
//
// THEIR CORNER IS THE CORNER CLIP'S. The radius is that clip's (edge.R),
// clamped to half the box exactly as the glass is, so wherever the corner
// clip is the box the rings' corners are the glass's, at every frame.
//
// THE VISUALS' SIZES ARE BOUND TOO, to the clip's far edges. Not
// RelativeSizeAdjustment: SPIKE FACT 8 says that leaves Size at (0,0), and a
// shape visual that clips to a zero box draws nothing.
//
// THE GLOW IS MORE RINGS, under the light one: kGlowRings strokes one DIP
// apart from it inward, each as strong as a blur of the light line is there
// (ApplyEdgeStyle), all dropped by the style's offset (edge.O) so the edge
// reads lit from above. A ring the box is too thin for stops at the centre
// line instead of crossing it, which is where a blur from both sides meets.
// Bound to the clip exactly as the two rings are, so it rides every morph.
//
// STROKES, NEVER A FILL. This glow was the light ring's DropShadow on a
// LayerVisual, and a DropShadow's default source on a layer is the layer's
// whole RECTANGLE, not what is drawn in it: a 0.9 white fill under the
// glass, and the strip and the silent pill came up solid white
// (README gotcha 20). InheritFromVisualContent would have followed the ring,
// but a layer resized on every frame of a morph is an offscreen surface and
// a blur pass on every frame; strokes are neither. Never fatal: a compositor
// that refuses a ring gets the two rings without a glow.
//
// WHOLE PIXELS, EVERY FRAME. "When the pill expands the white silhouette
// changes to a lighter border mid animation." At rest the glass sits on whole
// pixels (shapeForRung rounds it), so each ring is one crisp pixel. Mid-ease
// the clip is wherever the curve puts it, 10.37 say, and a one-pixel line
// there lands 63/37 across two pixels at a fraction of its alpha each, with the
// dark ring and the light one bleeding into the pixel they share: a paler,
// softer, single border for the length of every grow and morph. So the rings
// read the clip's edges pulled IN to the nearest whole pixel (`{L}` is
// Ceil(clip.Left), `{R}` Floor(clip.Right), …; the 0.01 keeps float noise on
// a whole number from moving a pixel). Every frame then draws the line exactly
// as the resting frame does. Inward, so a ring never hangs outside the glass
// that clips it. The glass itself still moves smoothly.
//
// Snapped is the default; the same expressions on the raw clip are the
// fallback should a compositor refuse Ceil or Floor.
std::wstring EdgeExpr(const wchar_t* tmpl, bool snap) {
  static const wchar_t* kTok[4] = {L"{L}", L"{T}", L"{R}", L"{B}"};
  static const wchar_t* kSnap[4] = {L"Ceil(clip.Left - 0.01)", L"Ceil(clip.Top - 0.01)",
                                    L"Floor(clip.Right + 0.01)", L"Floor(clip.Bottom + 0.01)"};
  static const wchar_t* kRaw[4] = {L"clip.Left", L"clip.Top", L"clip.Right", L"clip.Bottom"};
  std::wstring s(tmpl);
  for (int i = 0; i < 4; ++i) {
    const std::wstring tok(kTok[i]);
    const std::wstring rep(snap ? kSnap[i] : kRaw[i]);
    for (size_t at = s.find(tok); at != std::wstring::npos; at = s.find(tok, at + rep.size())) {
      s.replace(at, tok.size(), rep);
    }
  }
  return s;
}

// edgeRoot's Opacity is the edge's presence: setEdge animates it, and it starts
// at 0 — an edge nobody asked for is invisible. Never fatal as a whole either:
// a window without an edge is the window this module always drew.
bool BuildEdgeWith(Backdrop& b, double scale, bool snap) {
  try {
    b.edgeProps = g_compositor.CreatePropertySet();
    wfn::float2 r0{0.0f, 0.0f};
    try { r0 = (b.cornerClip ? b.cornerClip : b.clip).TopLeftRadius(); } catch (...) {}
    b.edgeProps.InsertVector2(L"R", r0);
    b.edgeProps.InsertScalar(L"T", static_cast<float>(scale));   // one DIP
    b.edgeProps.InsertScalar(L"O", static_cast<float>(b.edgeStyle.glowOffset * scale));

    // A template's {L}/{T}/{R}/{B} are the clip's edges, snapped or raw (EdgeExpr).
    auto expr = [&](const wchar_t* tmpl) {
      const std::wstring text = EdgeExpr(tmpl, snap);
      auto a = g_compositor.CreateExpressionAnimation(text.c_str());
      a.SetReferenceParameter(L"clip", b.clip);
      a.SetReferenceParameter(L"edge", b.edgeProps);
      return a;
    };
    auto sizeOf = [&](const wuc::Visual& v) {
      v.StartAnimation(L"Size", expr(L"Vector2(Max(clip.Right, 0.0) + 2.0, Max(clip.Bottom, 0.0) + 2.0)"));
    };
    b.edgeRoot = g_compositor.CreateContainerVisual();
    b.edgeRoot.Opacity(0.0f);

    // The dark ring: the outermost DIP.
    b.edgeDarkGeom = g_compositor.CreateRoundedRectangleGeometry();
    b.edgeDarkGeom.StartAnimation(L"Offset", expr(
        L"Vector2({L} + edge.T * 0.5, {T} + edge.T * 0.5)"));
    b.edgeDarkGeom.StartAnimation(L"Size", expr(
        L"Vector2(Max({R} - {L} - edge.T, 0.0), Max({B} - {T} - edge.T, 0.0))"));
    b.edgeDarkGeom.StartAnimation(L"CornerRadius", expr(
        L"Vector2(Max(Min(edge.R.X, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * 0.5, 0.0), "
        L"Max(Min(edge.R.Y, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * 0.5, 0.0))"));
    b.edgeDarkBrush = g_compositor.CreateColorBrush(winrt::Windows::UI::ColorHelper::FromArgb(0, 0, 0, 0));
    b.edgeDarkShape = g_compositor.CreateSpriteShape(b.edgeDarkGeom);
    b.edgeDarkShape.StrokeBrush(b.edgeDarkBrush);
    b.edgeDarkVisual = g_compositor.CreateShapeVisual();
    sizeOf(b.edgeDarkVisual);
    b.edgeDarkVisual.Shapes().Append(b.edgeDarkShape);
    b.edgeRoot.Children().InsertAtTop(b.edgeDarkVisual);

    // The light ring: the DIP just inside it.
    b.edgeGeom = g_compositor.CreateRoundedRectangleGeometry();
    b.edgeGeom.StartAnimation(L"Offset", expr(
        L"Vector2({L} + edge.T * 1.5, {T} + edge.T * 1.5)"));
    b.edgeGeom.StartAnimation(L"Size", expr(
        L"Vector2(Max({R} - {L} - edge.T * 3.0, 0.0), Max({B} - {T} - edge.T * 3.0, 0.0))"));
    b.edgeGeom.StartAnimation(L"CornerRadius", expr(
        L"Vector2(Max(Min(edge.R.X, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * 1.5, 0.0), "
        L"Max(Min(edge.R.Y, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * 1.5, 0.0))"));
    b.edgeLightBrush = g_compositor.CreateColorBrush(winrt::Windows::UI::ColorHelper::FromArgb(0, 255, 255, 255));
    b.edgeShape = g_compositor.CreateSpriteShape(b.edgeGeom);
    b.edgeShape.StrokeBrush(b.edgeLightBrush);
    b.edgeVisual = g_compositor.CreateShapeVisual();
    sizeOf(b.edgeVisual);

    // Its glow: ring k pulled in by (1.5 + k) lines, `inset` to its
    // expressions. All of it is asked for before anything is appended, so a
    // refusal leaves the light ring exactly as it would be without one.
    std::vector<EdgeRing> glow;
    glow.reserve(kGlowRings);
    try {
      auto ring = [&](const wchar_t* text, float inset) {
        auto a = expr(text);
        a.SetScalarParameter(L"inset", inset);
        return a;
      };
      for (int k = 0; k < kGlowRings; ++k) {
        const float inset = 1.5f + static_cast<float>(k);
        // In the list before its expressions start, so a refusal stops them.
        glow.emplace_back();
        EdgeRing& r = glow.back();
        r.geom = g_compositor.CreateRoundedRectangleGeometry();
        r.geom.StartAnimation(L"Offset", ring(
            L"Vector2({L} + Min(edge.T * inset, Max({R} - {L}, 0.0) * 0.5), "
            L"{T} + Min(edge.T * inset, Max({B} - {T}, 0.0) * 0.5) + edge.O)", inset));
        r.geom.StartAnimation(L"Size", ring(
            L"Vector2(Max({R} - {L} - edge.T * inset * 2.0, 0.0), "
            L"Max({B} - {T} - edge.T * inset * 2.0, 0.0))", inset));
        r.geom.StartAnimation(L"CornerRadius", ring(
            L"Vector2(Max(Min(edge.R.X, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * inset, 0.0), "
            L"Max(Min(edge.R.Y, Min({R} - {L}, {B} - {T}) * 0.5) - edge.T * inset, 0.0))", inset));
        r.brush = g_compositor.CreateColorBrush(winrt::Windows::UI::ColorHelper::FromArgb(0, 255, 255, 255));
        r.shape = g_compositor.CreateSpriteShape(r.geom);
        r.shape.StrokeBrush(r.brush);
      }
    } catch (...) {
      for (const EdgeRing& r : glow) StopEdgeGeom(r.geom);
      glow.clear();
    }
    b.edgeGlow = std::move(glow);
    // Shapes draw in order: the glow first, the light ring over it.
    for (const EdgeRing& r : b.edgeGlow) b.edgeVisual.Shapes().Append(r.shape);
    b.edgeVisual.Shapes().Append(b.edgeShape);
    b.edgeRoot.Children().InsertAtTop(b.edgeVisual);
    ApplyEdgeStyle(b, scale);
    // Inside the corner clip's container, above the backdrop and the tint:
    // cut by both clips, exactly as the glass is.
    b.inner.Children().InsertAtTop(b.edgeRoot);
    return true;
  } catch (...) {
    DropEdge(b);
    return false;
  }
}

bool BuildEdge(Backdrop& b, double scale) {
  if (b.edgeRoot) return true;
  if (!b.inner || !b.clip) return false;
  if (BuildEdgeWith(b, scale, true)) { b.edgeSnapped = true; return true; }
  if (BuildEdgeWith(b, scale, false)) { b.edgeSnapped = false; return true; }
  return false;
}

Backdrop* Find(HWND hwnd) {
  auto it = g_windows.find(hwnd);
  return it == g_windows.end() ? nullptr : &it->second;
}

// Shared prologue: pull the HWND out of arg 0 and look up its state.
// Returns nullptr and fills `out` when the window is unknown or already gone.
Backdrop* Resolve(const Napi::CallbackInfo& info, Napi::Object& out, HWND& hwnd) {
  hwnd = HwndFromBuffer(info.Length() > 0 ? info[0] : info.Env().Undefined());
  if (!hwnd) {
    Fail(out, "hwnd", "getNativeWindowHandle() buffer was missing or too small");
    return nullptr;
  }
  Backdrop* b = Find(hwnd);
  if (!b) {
    Fail(out, "lookup", "not attached");
    return nullptr;
  }
  if (!IsWindow(hwnd)) {
    // The window died without a detach. Release everything now rather than
    // operating on a dead HWND.
    Teardown(*b);
    g_windows.erase(hwnd);
    Fail(out, "window", "window has been destroyed");
    return nullptr;
  }
  if (!b->clip || !b->root) {
    Fail(out, "state", "backdrop is attached but has no visual tree");
    return nullptr;
  }
  return b;
}

bool OptBool(const Napi::Value& v, const char* key, bool dflt) {
  if (!v.IsObject()) return dflt;
  Napi::Object o = v.As<Napi::Object>();
  if (!o.Has(key)) return dflt;
  Napi::Value x = o.Get(key);
  if (x.IsUndefined() || x.IsNull()) return dflt;
  return x.ToBoolean().Value();
}

std::string OptStr(const Napi::Value& v, const char* key, const char* dflt) {
  if (!v.IsObject()) return dflt;
  Napi::Object o = v.As<Napi::Object>();
  if (!o.Has(key)) return dflt;
  Napi::Value x = o.Get(key);
  if (!x.IsString()) return dflt;
  return x.As<Napi::String>().Utf8Value();
}

// units: "logical" (DIPs, the default) | "physical" (raw pixels)
bool OptLogical(const Napi::Value& v) {
  return OptStr(v, "units", "logical") != "physical";
}

void ReadTint(const Napi::Value& optsV, Backdrop& b) {
  if (!optsV.IsObject()) return;
  Napi::Object opts = optsV.As<Napi::Object>();
  if (!opts.Has("tint")) return;
  Napi::Value tv = opts.Get("tint");
  if (tv.IsNull() || tv.IsUndefined() || (tv.IsBoolean() && !tv.ToBoolean().Value())) {
    b.hasTint = false;
    return;
  }
  if (!tv.IsObject()) return;
  Napi::Object t = tv.As<Napi::Object>();
  double r = 0, g = 0, bl = 0, a = 0;
  ReadNum(t, "r", r);
  ReadNum(t, "g", g);
  ReadNum(t, "b", bl);
  if (!ReadNum(t, "a", a)) a = 1.0;
  // alpha accepted as 0..1 (documented) or 0..255 (tolerated)
  double a255 = (a <= 1.0) ? a * 255.0 : a;
  auto byte = [](double d) {
    if (d < 0) d = 0;
    if (d > 255) d = 255;
    return static_cast<uint8_t>(d + 0.5);
  };
  b.tintR = byte(r);
  b.tintG = byte(g);
  b.tintB = byte(bl);
  b.tintA = byte(a255);
  b.hasTint = b.tintA > 0;
}

}  // namespace

// ── capabilities() ───────────────────────────────────────────────────────────
// Cheap and side-effect free: no compositor is created here. A `true` from this
// does NOT guarantee attach() will succeed (a GPU without composition support
// still fails at Compositor()); the caller must check attach()'s own `ok`.
Napi::Value Capabilities(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  const DWORD build = OsBuild();
  SetB(out, "platformSupported", true);
  SetN(out, "osBuild", static_cast<double>(build));
  SetN(out, "minBuild", static_cast<double>(kDefaultMinBuild));
  SetB(out, "buildOk", build >= kDefaultMinBuild);
  SetB(out, "compositorCreated", static_cast<bool>(g_compositor));
  SetN(out, "attachedWindows", static_cast<double>(g_windows.size()));
  SetN(out, "shapeApi", static_cast<double>(kShapeApiVersion));
  SetN(out, "maxKeyFrames", static_cast<double>(kMaxKeyFrames));
  // setEdge: the glass draws the strip's hairline itself (BuildEdge).
  SetB(out, "edge", true);
  // ...and its glow is strokes. The one binary without this flag drew it as a
  // DropShadow that filled the glass white, so index.js sends that one no glow.
  SetB(out, "glowRings", true);
  // animateShape takes `cornerFrames` for the corner clip (Backdrop::cornerClip).
  SetB(out, "cornerClip", true);
  return out;
}

// ── shapeApiVersion() ────────────────────────────────────────────────────────
// The version of the spec animateShape accepts. 2 = the `frames` key-frame
// array. It is a NAMED EXPORT on purpose: index.js's REQUIRED list turns a
// stale binary into "STALE BINARY — missing shapeApiVersion" at load time,
// which is the only way this module has ever caught a forgotten rebuild
// (gotcha 12). Without it a pre-v2 binary would take { frames }, ignore it,
// find no `to`, and animate to a full-bleed square — silently.
Napi::Value ShapeApiVersion(const Napi::CallbackInfo& info) {
  return Napi::Number::New(info.Env(), static_cast<double>(kShapeApiVersion));
}

// ── attach(hwndBuffer, opts) ────────────────────────────────────────────────
// opts: { material:'acrylic'|'none', hostBrush:bool, topmost:bool,
//         killSystemBackdrop:bool, disableDwmRounding:bool,
//         tint:{r,g,b,a}|null, shape:{...}, units:'logical'|'physical' }
Napi::Value Attach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  SetB(out, "ok", false);

  HWND hwnd = HwndFromBuffer(info.Length() > 0 ? info[0] : env.Undefined());
  if (!hwnd) return Fail(out, "hwnd", "getNativeWindowHandle() buffer was missing or too small");
  if (!IsWindow(hwnd)) return Fail(out, "hwnd", "not a live window");
  {
    char b[32];
    snprintf(b, sizeof(b), "0x%p", static_cast<void*>(hwnd));
    SetS(out, "hwnd", std::string(b));
  }

  const DWORD build = OsBuild();
  SetN(out, "osBuild", static_cast<double>(build));
  if (build < kDefaultMinBuild) {
    return Fail(out, "osBuild",
                "Windows build " + std::to_string(build) + " is below " +
                    std::to_string(kDefaultMinBuild) +
                    " (RectangleClip per-corner radii unavailable)");
  }

  Napi::Value optsV = info.Length() > 1 ? info[1] : env.Undefined();
  const bool topmost = OptBool(optsV, "topmost", false);
  const bool killBackdrop = OptBool(optsV, "killSystemBackdrop", true);
  const bool noDwmRound = OptBool(optsV, "disableDwmRounding", true);

  if (!EnsureCompositor(out)) return out;
  SetS(out, "dispatcherQueue", std::string("ok"));
  SetS(out, "compositor", std::string("ok"));

  // Tear down any previous attach for this HWND FIRST (SPIKE FACT 10).
  {
    Backdrop* prev = Find(hwnd);
    if (prev) {
      Teardown(*prev);
      SetB(out, "reattached", true);
    }
  }

  Backdrop b;
  b.acrylic = OptStr(optsV, "material", "acrylic") != "none";
  b.hostBrush = OptBool(optsV, "hostBrush", true);
  ReadTint(optsV, b);

  // ── the decisive call ──────────────────────────────────────────────────────
  // SPIKE FACT 3: CreateDesktopWindowTarget(hwnd, isTopmost=FALSE, ...).
  // topmost=TRUE also succeeds on Electron's HWND (contrary to expectation),
  // but NON-topmost is the one that renders BEHIND the web content, which is
  // the whole point. `topmost` stays exposed for diagnosis only.
  try {
    auto* unk = reinterpret_cast<::IUnknown*>(winrt::get_abi(g_compositor));
    IQmCompositorDesktopInterop* interop = nullptr;
    HRESULT hr = unk->QueryInterface(__uuidof(IQmCompositorDesktopInterop),
                                     reinterpret_cast<void**>(&interop));
    if (FAILED(hr) || !interop) {
      Fail(out, "QueryInterface(ICompositorDesktopInterop)", "interop unavailable");
      SetS(out, "hr", HrToString(hr));
      return out;
    }
    hr = interop->CreateDesktopWindowTarget(hwnd, topmost ? TRUE : FALSE, winrt::put_abi(b.target));
    interop->Release();
    if (FAILED(hr)) {
      Fail(out, "CreateDesktopWindowTarget", "could not claim the composition layer");
      SetS(out, "hr", HrToString(hr));
      return out;
    }
  } catch (const winrt::hresult_error& e) {
    Fail(out, "CreateDesktopWindowTarget", "threw");
    SetS(out, "hr", HrToString(e.code()));
    return out;
  } catch (...) {
    return Fail(out, "CreateDesktopWindowTarget", "threw (unknown)");
  }
  SetB(out, "topmost", topmost);
  SetS(out, "desktopWindowTarget", std::string("ok"));

  try {
    // The root fills the window via RelativeSizeAdjustment{1,1} — it tracks the
    // target's size with no per-frame work from us, so a window resize needs no
    // visual rebuild (only the CLIP has to be re-read; see SPIKE FACT 8/9).
    b.root = g_compositor.CreateContainerVisual();
    b.root.RelativeSizeAdjustment({1.0f, 1.0f});
    b.target.Root(b.root);

    // The corner clip's container (Backdrop::cornerClip): everything the glass
    // draws lives in it, so it is cut by BOTH clips. Fills the root exactly as
    // the sprites do.
    b.inner = g_compositor.CreateContainerVisual();
    b.inner.RelativeSizeAdjustment({1.0f, 1.0f});
    b.root.Children().InsertAtTop(b.inner);

    b.backdropSprite = g_compositor.CreateSpriteVisual();
    b.backdropSprite.RelativeSizeAdjustment({1.0f, 1.0f});
    b.inner.Children().InsertAtTop(b.backdropSprite);

    b.tintSprite = g_compositor.CreateSpriteVisual();
    b.tintSprite.RelativeSizeAdjustment({1.0f, 1.0f});
    b.tintSprite.IsVisible(false);
    b.inner.Children().InsertAtTop(b.tintSprite);

    b.clip = g_compositor.CreateRectangleClip();
    b.cornerClip = g_compositor.CreateRectangleClip();
  } catch (const winrt::hresult_error& e) {
    Teardown(b);
    Fail(out, "visual tree", "could not build the visual tree");
    SetS(out, "hr", HrToString(e.code()));
    return out;
  } catch (...) {
    Teardown(b);
    return Fail(out, "visual tree", "could not build the visual tree (unknown)");
  }

  // DWM housekeeping is applied inside ApplyMaterial (and re-applied by
  // Reassert after window state transitions) — see ApplyDwmAttributes.
  b.killBackdrop = killBackdrop;
  b.noDwmRound = noDwmRound;

  if (!ApplyMaterial(hwnd, b, out)) {
    Teardown(b);
    return out;
  }
  try { ApplyTint(b); } catch (...) {}

  // An initial shape is MANDATORY: a fresh RectangleClip is all zeroes, i.e.
  // Right=0/Bottom=0, which clips the visual away entirely. Default is full
  // bleed, square corners.
  const Metrics m = ReadMetrics(hwnd);
  SetN(out, "clientW", m.clientW);
  SetN(out, "clientH", m.clientH);
  SetN(out, "dpi", m.dpi);
  SetN(out, "scale", m.scale);
  SetB(out, "clientRectValid", m.valid);
  if (!m.valid) {
    // Attaching to a hidden or 0-sized window is legal (createOverlayWindow
    // creates windows HIDDEN and applies glass before showing, precisely so
    // there is no unglazed first frame). A full-bleed default resolves to an
    // empty rect here, so the backdrop is invisible until the JS layer's
    // show/resize refresh re-applies the shape against a real client rect.
    SetS(out, "note", std::string("client rect is empty — shape re-applies on the first show/resize"));
  }
  Napi::Value shapeV = env.Undefined();
  if (optsV.IsObject() && optsV.As<Napi::Object>().Has("shape")) {
    shapeV = optsV.As<Napi::Object>().Get("shape");
  }
  const Shape sh = ParseShape(shapeV, m, OptLogical(optsV));
  try {
    ApplyShapeNow(b, sh);
  } catch (const winrt::hresult_error& e) {
    Teardown(b);
    Fail(out, "initial shape", "RectangleClip could not be applied");
    SetS(out, "hr", HrToString(e.code()));
    return out;
  } catch (...) {
    Teardown(b);
    return Fail(out, "initial shape", "RectangleClip could not be applied (unknown)");
  }
  PutShape(out, "shape", sh);

  g_windows[hwnd] = std::move(b);
  SetB(out, "ok", true);
  return out;
}

// ── setMaterial(hwndBuffer, opts) ───────────────────────────────────────────
Napi::Value SetMaterial(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  SetB(out, "ok", false);
  HWND hwnd = nullptr;
  Backdrop* b = Resolve(info, out, hwnd);
  if (!b) return out;

  Napi::Value optsV = info.Length() > 1 ? info[1] : env.Undefined();
  b->acrylic = OptStr(optsV, "material", b->acrylic ? "acrylic" : "none") != "none";
  b->hostBrush = OptBool(optsV, "hostBrush", b->hostBrush);
  ReadTint(optsV, *b);

  if (!ApplyMaterial(hwnd, *b, out)) return out;
  try { ApplyTint(*b); } catch (...) {}
  SetB(out, "ok", true);
  return out;
}

// ── setShape(hwndBuffer, shape, opts) ───────────────────────────────────────
// Instant. Stops any in-flight animation on the properties it writes.
Napi::Value SetShape(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  SetB(out, "ok", false);
  HWND hwnd = nullptr;
  Backdrop* b = Resolve(info, out, hwnd);
  if (!b) return out;

  const Metrics m = ReadMetrics(hwnd);
  if (!m.valid) return Fail(out, "metrics", "client rect is empty (window minimised or 0-sized)");
  SetN(out, "clientW", m.clientW);
  SetN(out, "clientH", m.clientH);
  SetN(out, "dpi", m.dpi);
  SetN(out, "scale", m.scale);

  Napi::Value optsV = info.Length() > 2 ? info[2] : env.Undefined();
  const Shape sh = ParseShape(info.Length() > 1 ? info[1] : env.Undefined(), m, OptLogical(optsV));
  try {
    ApplyShapeNow(*b, sh);
  } catch (const winrt::hresult_error& e) {
    Fail(out, "ApplyShapeNow", "clip assignment failed");
    SetS(out, "hr", HrToString(e.code()));
    return out;
  } catch (...) {
    return Fail(out, "ApplyShapeNow", "clip assignment failed (unknown)");
  }
  PutShape(out, "shape", sh);
  SetB(out, "ok", true);
  return out;
}

// ── animateShape(hwndBuffer, spec) ──────────────────────────────────────────
// Hands eight key-frame animations to the DWM compositor thread and returns
// immediately. NOTHING runs per frame in this process — not in JS, not here.
//
// Two accepted forms. Both normalise into ONE ordered vector<KeyFrame> and run
// through one emit loop, so the legacy path cannot rot separately:
//
//   LEGACY  { from?, to, ms, easing?, units? }
//   FRAMES  { frames: [ { at, x?, y?, w?, h?, radius, easing? }, ... ],
//             ms, easing?, units? }
//
// In the frames form `at` is normalised progress in [0,1], STRICTLY ascending,
// and the last one must be exactly 1 (the compositor holds the final key frame
// for the rest of the duration, so a list ending at 0.82 would rest on the
// overshoot instead of the target). Two frames minimum — one frame IS the
// legacy `{ to }` form. `radius` is mandatory per frame; it is a number, a
// { tl, tr, bl, br }, or a '50%'-style string resolved against THAT frame's own
// box. `frames` wins if `from`/`to` are also supplied (reported as
// `ignoredFromTo`); the two are never merged.
//
// EASING DIRECTION — the one thing that silently desyncs a CSS twin. A
// composition easing function governs the segment that ENDS at the key frame it
// is attached to. CSS @keyframes timing governs the segment that STARTS at the
// key frame it is declared on. They are shifted by one. So a frame carrying
// `easing: 'ease-in'` at 0.26 eases the CLIMB INTO 0.26, and the CSS riding the
// same curve must declare that ease-in at 0%. A frame at 0.0 gets NO easing at
// all — there is no segment before 0. Every other frame gets one explicitly, so
// the curve is never the compositor's implementation default.
//
// `from` — and, equivalently, a first frame at 0.0 — is optional and usually
// SHOULD be omitted: with no key frame at 0.0 a composition animation starts
// from the property's CURRENT value, which is what makes an interrupted morph
// continue smoothly instead of snapping back to a stale start.
Napi::Value AnimateShape(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  SetB(out, "ok", false);
  HWND hwnd = nullptr;
  Backdrop* b = Resolve(info, out, hwnd);
  if (!b) return out;

  const Metrics m = ReadMetrics(hwnd);
  if (!m.valid) return Fail(out, "metrics", "client rect is empty (window minimised or 0-sized)");

  Napi::Value optsV = info.Length() > 1 ? info[1] : env.Undefined();
  if (!optsV.IsObject()) return Fail(out, "args", "animateShape needs an options object");
  Napi::Object opts = optsV.As<Napi::Object>();
  const bool logical = OptLogical(optsV);

  Bezier base;
  bool baseEaseFallback = false;
  if (opts.Has("easing")) baseEaseFallback = !ReadEasing(opts.Get("easing"), base);

  double ms = 300;
  ReadNum(opts, "ms", ms);
  if (ms < 0) ms = 0;
  if (ms > 60000) ms = 60000;

  // ── normalise BOTH spec forms into one ordered key-frame list ──────────────
  std::vector<KeyFrame> kfs;
  bool hasFrames = false;

  // Reading `frames` — and every element of it — can RUN JS: a Proxy trap, or
  // an accessor property. With /EHsc plus node-addon-api's C++ exception mode
  // that arrives here as a thrown Napi::Error. The animation try-block further
  // down would relabel it "compositor rejected the animation", which is a lie
  // about what is really a caller-side typo. So the whole read is owned here,
  // and `frames` is read EXACTLY ONCE.
  try {
    if (opts.Has("frames")) {
      Napi::Value fv = opts.Get("frames");
      if (!fv.IsUndefined() && !fv.IsNull()) {
        hasFrames = true;
        if (!fv.IsArray()) return Fail(out, "frames", "`frames` must be an array");
        Napi::Array fa = fv.As<Napi::Array>();
        // Length() is the `length` PROPERTY, not an element count: a sparse
        // [a, , c] reports 3 and index 1 reads as undefined, caught below.
        const uint32_t n = fa.Length();
        if (n < 2) {
          return Fail(out, "frames",
                      "need at least 2 key frames (one frame is the { to } form)");
        }
        if (n > kMaxKeyFrames) {
          return Fail(out, "frames", "too many key frames (" + std::to_string(n) + " > " +
                                         std::to_string(kMaxKeyFrames) + ")");
        }
        kfs.reserve(n);

        double prevAt = -1.0;
        for (uint32_t i = 0; i < n; ++i) {
          const std::string where = "frame " + std::to_string(i);
          Napi::Value elem = fa.Get(i);
          if (!elem.IsObject()) return Fail(out, "frames", where + " is not an object");
          Napi::Object fo = elem.As<Napi::Object>();

          double at = 0;
          if (!ReadNum(fo, "at", at)) return Fail(out, "frames", where + " has no finite `at`");
          if (at < 0.0 || at > 1.0) return Fail(out, "frames", where + " `at` is outside [0,1]");
          // The one failure the compositor will NEVER report. InsertKeyFrame is
          // a sorted insert keyed by normalised progress: a duplicate key
          // silently REPLACES the earlier entry (a five-frame Mercury quietly
          // becomes a four-frame one) and an out-of-order key silently re-sorts
          // into a curve nobody wrote. Both succeed. So it is caught here.
          if (at <= prevAt) {
            return Fail(out, "frames", where + " `at` is not strictly increasing");
          }
          prevAt = at;
          if (i + 1 == n && at < 1.0) {
            return Fail(out, "frames",
                        "the last frame's `at` must be exactly 1 (the compositor holds the "
                        "final key frame for the rest of the duration)");
          }

          const std::string geoErr = CheckFrameGeometry(fo);
          if (!geoErr.empty()) return Fail(out, "frames", where + " " + geoErr);

          KeyFrame k;
          k.at = static_cast<float>(at);
          // The SAME parser setShape uses — one code path for geometry. It
          // simply ignores the extra `at`/`easing` keys.
          k.shape = ParseShape(elem, m, logical);
          k.ease = base;
          if (fo.Has("easing")) {
            Napi::Value fev = fo.Get("easing");
            if (!fev.IsUndefined() && !fev.IsNull()) {
              k.easeExplicit = true;
              k.easeFallback = !ReadEasing(fev, k.ease);
            }
          }
          kfs.push_back(k);
        }
      }
    }
  } catch (...) {
    return Fail(out, "frames", "threw while reading the `frames` array");
  }

  if (hasFrames) {
    // `frames` wins outright. The two forms are never merged.
    if (opts.Has("to") || opts.Has("from")) SetB(out, "ignoredFromTo", true);
  } else {
    // Back-compat: {from?, to} normalises into the SAME vector rather than
    // living on a parallel path.
    const bool hasFrom = opts.Has("from") && opts.Get("from").IsObject();
    if (hasFrom) {
      KeyFrame k0;
      k0.at = 0.0f;
      k0.shape = ParseShape(opts.Get("from"), m, logical);
      k0.ease = base;
      kfs.push_back(k0);
    }
    KeyFrame k1;
    k1.at = 1.0f;
    k1.shape = ParseShape(opts.Has("to") ? opts.Get("to") : env.Undefined(), m, logical);
    k1.ease = base;
    kfs.push_back(k1);
  }

  // ── `cornerFrames` (optional, frames form only) ───────────────────────────
  // The corner clip's own key frames (Backdrop::cornerClip): one per frame, at
  // that frame's `at`, sharing its curve — surfaceGeometry.cornerClipFrames
  // builds them that way. Anything else is refused here and REPORTED, and the
  // corner clip then rides the box's own frames: today's glass, exactly.
  std::vector<Shape> corner;
  if (hasFrames && opts.Has("cornerFrames")) {
    std::string why;
    try {
      Napi::Value cv = opts.Get("cornerFrames");
      if (!cv.IsUndefined() && !cv.IsNull()) {
        if (!cv.IsArray()) {
          why = "`cornerFrames` is not an array";
        } else {
          Napi::Array ca = cv.As<Napi::Array>();
          if (ca.Length() != kfs.size()) why = "`cornerFrames` and `frames` differ in length";
          for (uint32_t i = 0; why.empty() && i < ca.Length(); ++i) {
            Napi::Value ev = ca.Get(i);
            if (!ev.IsObject()) { why = "a corner frame is not an object"; break; }
            Napi::Object co = ev.As<Napi::Object>();
            double at = -1;
            if (!ReadNum(co, "at", at) || std::fabs(at - static_cast<double>(kfs[i].at)) > 1e-4) {
              why = "corner frame " + std::to_string(i) + " is not at its frame's `at`";
              break;
            }
            const std::string geo = CheckFrameGeometry(co);
            if (!geo.empty()) { why = "corner frame " + std::to_string(i) + " " + geo; break; }
            corner.push_back(ParseShape(ev, m, logical));
          }
        }
      }
    } catch (...) {
      why = "threw while reading `cornerFrames`";
    }
    if (!why.empty()) {
      corner.clear();
      SetS(out, "cornerFramesIgnored", why);
    }
  }

  // A zero-length "animation" is just a write. Do it the cheap way — and it
  // also avoids handing the compositor a 0ms duration. The destination is the
  // LAST key frame in both forms.
  if (ms <= 0) {
    try {
      ApplyShapeNow(*b, kfs.back().shape);
    } catch (const winrt::hresult_error& e) {
      Fail(out, "ApplyShapeNow", "clip assignment failed");
      SetS(out, "hr", HrToString(e.code()));
      return out;
    } catch (...) {
      return Fail(out, "ApplyShapeNow", "clip assignment failed (unknown)");
    }
    PutShape(out, "to", kfs.back().shape);
    SetN(out, "ms", 0);
    SetB(out, "instant", true);
    SetB(out, "ok", true);
    return out;
  }

  // Names the call being made, so a throw reports WHICH step failed instead of
  // one undifferentiated "compositor rejected the animation" for five different
  // causes. That single opaque string cost several debugging rounds.
  const char* step = "clip";
  bool easeClamped = false, easeLinear = false;

  try {
    // Re-assert the clip→root binding before animating. If a previous teardown
    // left the clip detached, the animations would run against nothing visible.
    // ONE VISUAL ONLY (SPIKE FACT 6) — the root, never the sprites. Likewise
    // the corner clip and its own container.
    b->root.Clip(b->clip);
    if (b->cornerClip && b->inner) b->inner.Clip(b->cornerClip);

    // One easing object PER KEY FRAME, shared across all eight property
    // animations. A CompositionEasingFunction is immutable and freely
    // shareable: SPIKE FACT 6 restricts composition CLIPS to a single visual
    // and says nothing about easing functions. Five objects for Mercury, not
    // forty.
    step = "easing";
    std::vector<wuc::CompositionEasingFunction> eases;
    eases.reserve(kfs.size());
    for (size_t f = 0; f < kfs.size(); ++f) {
      eases.push_back(MakeEase(kfs[f].ease, easeClamped, easeLinear));
    }
    step = "build";

    const auto dur = std::chrono::milliseconds(static_cast<long long>(ms));

    // PHASE 1 — BUILD all eight animations, start none of them. The previous
    // shape of this code started the four edges before it built the four radii,
    // so a throw in between left the box animating to the new shape with the
    // corners stuck on the old one — a clip half-morphed forever. N key frames
    // multiply the number of calls that can fail, so build first, commit after.
    wuc::ScalarKeyFrameAnimation  edgeAnim[4]{nullptr, nullptr, nullptr, nullptr};
    wuc::Vector2KeyFrameAnimation radAnim[4]{nullptr, nullptr, nullptr, nullptr};

    for (int i = 0; i < 4; ++i) {
      auto a = g_compositor.CreateScalarKeyFrameAnimation();
      for (size_t f = 0; f < kfs.size(); ++f) {
        const Shape& s = kfs[f].shape;
        const float v = (i == 0) ? s.left : (i == 1) ? s.top : (i == 2) ? s.right : s.bottom;
        // A frame at 0.0 gets NO easing — the curve governs the segment ENDING
        // at the frame and there is no segment before 0.
        if (kfs[f].at <= 0.0f) a.InsertKeyFrame(0.0f, v);
        else                   a.InsertKeyFrame(kfs[f].at, v, eases[f]);
      }
      a.Duration(dur);
      edgeAnim[i] = a;
    }

    // Per-corner radii ride the same curve. This is the capability DWM's own
    // window rounding does not have at all.
    //
    // Edges and radii are separate animations, so between key frames the
    // interpolated radius can exceed min(w,h)/2 of the interpolated box.
    // RectangleClip clamps at render time, so that degrades to "a stadium for a
    // few frames", never to a corrupt shape. Do NOT try to fix it with an
    // ExpressionAnimation bound to the visual's size — SPIKE FACT 8: the root
    // uses RelativeSizeAdjustment{1,1}, Visual.Size stays (0,0), and the clip
    // collapses to nothing.
    for (int i = 0; i < 4; ++i) {
      auto a = g_compositor.CreateVector2KeyFrameAnimation();
      for (size_t f = 0; f < kfs.size(); ++f) {
        const Shape& s = kfs[f].shape;
        const float r = (i == 0) ? s.tl : (i == 1) ? s.tr : (i == 2) ? s.bl : s.br;
        const wfn::float2 v{r, r};
        if (kfs[f].at <= 0.0f) a.InsertKeyFrame(0.0f, v);
        else                   a.InsertKeyFrame(kfs[f].at, v, eases[f]);
      }
      a.Duration(dur);
      radAnim[i] = a;
    }

    // The corner clip's own edges, when it has frames of its own: the same key
    // times and the same curve objects as the box, its own boxes. Sharing the
    // curve is what keeps it containing the box between key frames.
    wuc::ScalarKeyFrameAnimation cornerAnim[4]{nullptr, nullptr, nullptr, nullptr};
    if (!corner.empty()) {
      for (int i = 0; i < 4; ++i) {
        auto a = g_compositor.CreateScalarKeyFrameAnimation();
        for (size_t f = 0; f < kfs.size(); ++f) {
          const Shape& s = corner[f];
          const float v = (i == 0) ? s.left : (i == 1) ? s.top : (i == 2) ? s.right : s.bottom;
          if (kfs[f].at <= 0.0f) a.InsertKeyFrame(0.0f, v);
          else                   a.InsertKeyFrame(kfs[f].at, v, eases[f]);
        }
        a.Duration(dur);
        cornerAnim[i] = a;
      }
    }

    // PHASE 2 — COMMIT. StartAnimation REPLACES any animation already running on
    // the property, so there is deliberately no StopAnimation here (which would
    // throw when nothing is running — SPIKE FACT 7).
    //
    // SPIKE FACT 12: these eight calls are NOT all-or-nothing, and treating them
    // that way lost the whole morph to one refusal. A property that will not
    // animate still SETS fine — so a refusal costs that one property's motion
    // and nothing else. Each call is therefore attempted on its own, and every
    // refusal is (a) landed on its destination value so it cannot sit stale
    // under seven animating neighbours, and (b) NAMED in the result, because
    // "which of the eight" is the entire diagnosis.
    step = "commit";
    const Shape& dest = kfs.back().shape;
    std::string refused;
    int started = 0;

    for (int i = 0; i < 4; ++i) {
      if (TryStart(b->clip, kEdgeProps[i], edgeAnim[i])) { ++started; continue; }
      Name(refused, kEdgeProps[i]);
      const float v = (i == 0) ? dest.left : (i == 1) ? dest.top
                    : (i == 2) ? dest.right : dest.bottom;
      try {
        if (i == 0) b->clip.Left(v);
        else if (i == 1) b->clip.Top(v);
        else if (i == 2) b->clip.Right(v);
        else b->clip.Bottom(v);
      } catch (...) {}
    }
    // SPIKE FACT 13: the corner radii are the four that refuse, on every build
    // tested — CompositionRectangleClip animates its EDGES and not its corners.
    // But it does not need to animate them, because RectangleClip already
    // clamps a radius to min(w, h) / 2 at RENDER time, against the box as the
    // edge animations are moving it. That clamp is the identical expression the
    // authored radius curve is built from (surfaceGeometry `radiusFor`), so a
    // single constant reproduces the whole curve for free:
    //
    //   pill 48×9 → 4.5   neck 21×22 → 10.6   sliver 34×643 → 17   panel → 24
    //
    // The constant is the ROUNDEST ENDPOINT, not the destination. Destination is
    // right for an expand (24) and badly wrong for a collapse (4.5 — a square
    // panel for the entire morph); the small end is stadium-clamped either way,
    // so the large end is the only one that carries information.
    const Shape& start = kfs.front().shape;
    for (int i = 0; i < 4; ++i) {
      if (TryStart(b->clip, kRadiusProps[i], radAnim[i])) { ++started; continue; }
      Name(refused, kRadiusProps[i]);
      const float r = (i == 0) ? (std::max)(start.tl, dest.tl)
                    : (i == 1) ? (std::max)(start.tr, dest.tr)
                    : (i == 2) ? (std::max)(start.bl, dest.bl)
                               : (std::max)(start.br, dest.br);
      const wfn::float2 v{r, r};
      try {
        if (i == 0) b->clip.TopLeftRadius(v);
        else if (i == 1) b->clip.TopRightRadius(v);
        else if (i == 2) b->clip.BottomLeftRadius(v);
        else b->clip.BottomRightRadius(v);
      } catch (...) {}
    }

    // ── THE CORNER CLIP (Backdrop::cornerClip) ────────────────────────────
    // With `cornerFrames`: its own edges — the box inflated to at least twice
    // the full radius, so that radius is legal at every instant — on the
    // box's key times and curves, and the full radius as one constant. It IS
    // the box wherever the box is big enough, so the glass (the overlap of the
    // two clips) is rounded by the full radius there, not by the box clip's
    // safe one. Without: the box's own animations and radius, so the glass is
    // exactly the box clip. The edge's corner follows this clip either way.
    if (b->cornerClip && b->inner) {
      const bool own = !corner.empty();
      const Shape& cdest = own ? corner.back() : dest;
      for (int i = 0; i < 4; ++i) {
        if (TryStart(b->cornerClip, kEdgeProps[i], own ? cornerAnim[i] : edgeAnim[i])) continue;
        const float v = (i == 0) ? cdest.left : (i == 1) ? cdest.top
                      : (i == 2) ? cdest.right : cdest.bottom;
        try {
          if (i == 0) b->cornerClip.Left(v);
          else if (i == 1) b->cornerClip.Top(v);
          else if (i == 2) b->cornerClip.Right(v);
          else b->cornerClip.Bottom(v);
        } catch (...) {}
      }
      if (own) {
        const float rc = (std::max)(corner.front().tl, corner.back().tl);
        const wfn::float2 v{rc, rc};
        for (const wchar_t* p : kRadiusProps) SafeStop(b->cornerClip, p);
        try {
          b->cornerClip.TopLeftRadius(v);
          b->cornerClip.TopRightRadius(v);
          b->cornerClip.BottomLeftRadius(v);
          b->cornerClip.BottomRightRadius(v);
        } catch (...) {}
        SetEdgeRadius(*b, rc);
        SetB(out, "cornerClip", true);
      } else {
        for (int i = 0; i < 4; ++i) {
          if (TryStart(b->cornerClip, kRadiusProps[i], radAnim[i])) {
            // A build where the corner DOES animate: the edge's corner rides
            // the same animation (an animation object may drive several targets).
            if (i == 0 && b->edgeProps) {
              try { b->edgeProps.StartAnimation(L"R", radAnim[0]); } catch (...) {}
            }
            continue;
          }
          const float r = (i == 0) ? (std::max)(start.tl, dest.tl)
                        : (i == 1) ? (std::max)(start.tr, dest.tr)
                        : (i == 2) ? (std::max)(start.bl, dest.bl)
                                   : (std::max)(start.br, dest.br);
          const wfn::float2 v{r, r};
          try {
            if (i == 0) b->cornerClip.TopLeftRadius(v);
            else if (i == 1) b->cornerClip.TopRightRadius(v);
            else if (i == 2) b->cornerClip.BottomLeftRadius(v);
            else b->cornerClip.BottomRightRadius(v);
          } catch (...) {}
          if (i == 0) SetEdgeRadius(*b, r);
        }
      }
    }

    if (!refused.empty()) SetS(out, "refusedProps", refused);
    SetN(out, "animatedProps", started);
    // Nothing moved at all — that is a failure, and it must not be dressed up
    // as a success just because no exception escaped.
    if (started == 0) {
      try { ApplyShapeNow(*b, dest); SetB(out, "settledToLastFrame", true); } catch (...) {}
      Fail(out, "commit", "the compositor refused to animate any clip property");
      SetS(out, "refusedProps", refused);
      return out;
    }
  } catch (const winrt::hresult_error& e) {
    // Land on the destination rather than freezing part-morphed. ApplyShapeNow
    // SafeStop()s first, so it is also correct after a partial commit.
    try { ApplyShapeNow(*b, kfs.back().shape); SetB(out, "settledToLastFrame", true); } catch (...) {}
    Fail(out, step, std::string("compositor rejected the animation at step `") + step + "`");
    SetS(out, "hr", HrToString(e.code()));
    return out;
  } catch (...) {
    try { ApplyShapeNow(*b, kfs.back().shape); SetB(out, "settledToLastFrame", true); } catch (...) {}
    return Fail(out, step,
                std::string("compositor rejected the animation at step `") + step + "` (unknown)");
  }

  if (easeClamped) SetB(out, "easingClamped", true);
  if (easeLinear) SetB(out, "easingLinearised", true);

  // `from` is reported when — and only when — there really is a key frame at
  // 0.0, which is the same condition in both spec forms.
  if (kfs.front().at <= 0.0f) PutShape(out, "from", kfs.front().shape);
  PutShape(out, "to", kfs.back().shape);
  if (hasFrames) {
    Napi::Array fout = Napi::Array::New(env, kfs.size());
    for (size_t f = 0; f < kfs.size(); ++f) {
      Napi::Object fo = ShapeObject(env, kfs[f].shape);
      SetN(fo, "at", kfs[f].at);
      if (kfs[f].easeExplicit && kfs[f].easeFallback) SetB(fo, "easingIgnored", true);
      fout.Set(static_cast<uint32_t>(f), fo);
    }
    out.Set("frames", fout);
    SetN(out, "frameCount", static_cast<double>(kfs.size()));
  }
  if (baseEaseFallback) SetB(out, "easingIgnored", true);
  SetN(out, "ms", ms);
  SetB(out, "ok", true);
  return out;
}

// ── reassert(hwndBuffer) ────────────────────────────────────────────────────
// Re-apply the DWM window attributes ONLY. No brush is recreated and no GPU
// resource is touched, so this is safe to call on every resize/restore/show
// tick — which is what the JS layer does. Recreating the backdrop brush that
// often would risk a visible flicker for no benefit; the attributes are the
// part that actually gets lost across window state transitions.
Napi::Value Reassert(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  SetB(out, "ok", false);
  HWND hwnd = nullptr;
  Backdrop* b = Resolve(info, out, hwnd);
  if (!b) return out;
  ApplyDwmAttributes(hwnd, *b, out);
  SetB(out, "ok", true);
  return out;
}

// ── setEdge(hwndBuffer, { opacity, ms?, delayMs?, from?, easing? }) ─────────
// The strip's white hairline, drawn by the glass itself (BuildEdge). `opacity`
// is the line's alpha, 0..1. With `ms` (or `delayMs`) it animates there on the
// compositor — from where it is now, or from `from`, which is then held through
// the delay — on a symmetric ease unless `easing` says otherwise; without, it
// is written at once. Built on first use. OPTIONAL in the facade: a binary
// without this export keeps the page's CSS line, exactly as before.
//
// DPI is re-read on every call (design rule above): the line is one DIP at the
// window's live scale, so a strip dragged to another monitor is corrected by
// its next edge change.
Napi::Value SetEdge(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  SetB(out, "ok", false);
  HWND hwnd = nullptr;
  Backdrop* b = Resolve(info, out, hwnd);
  if (!b) return out;

  Napi::Value optsV = info.Length() > 1 ? info[1] : env.Undefined();
  if (!optsV.IsObject()) return Fail(out, "args", "setEdge needs { opacity }");
  Napi::Object o = optsV.As<Napi::Object>();
  auto unit = [](double v) { return v < 0.0 ? 0.0 : (v > 1.0 ? 1.0 : v); };
  double to = 0;
  if (!ReadNum(o, "opacity", to)) return Fail(out, "args", "`opacity` must be a finite number");
  to = unit(to);
  double ms = 0, delay = 0, from = 0;
  ReadNum(o, "ms", ms);
  ReadNum(o, "delayMs", delay);
  const bool hasFrom = ReadNum(o, "from", from);
  from = unit(from);
  ms = (std::min)((std::max)(ms, 0.0), 10000.0);
  delay = (std::min)((std::max)(delay, 0.0), 10000.0);
  Bezier ease;
  ease.x1 = 0.4f; ease.y1 = 0.0f; ease.x2 = 0.2f; ease.y2 = 1.0f;
  if (o.Has("easing")) ReadEasing(o.Get("easing"), ease);
  // The look, when given: each field optional, alphas clamped to 0..1, the
  // glow's blur to 0..40 DIPs and its offset to ±10. Remembered on the window.
  if (o.Has("style") && o.Get("style").IsObject()) {
    Napi::Object so = o.Get("style").As<Napi::Object>();
    EdgeStyle& s = b->edgeStyle;
    double v = 0;
    if (ReadNum(so, "light", v)) s.light = unit(v);
    if (ReadNum(so, "dark", v)) s.dark = unit(v);
    if (ReadNum(so, "glow", v)) s.glow = unit(v);
    if (ReadNum(so, "glowRadius", v)) s.glowRadius = (std::min)((std::max)(v, 0.0), 40.0);
    if (ReadNum(so, "glowOffset", v)) s.glowOffset = (std::min)((std::max)(v, -10.0), 10.0);
  }

  const Metrics m = ReadMetrics(hwnd);
  const char* step = "build";
  try {
    if (!BuildEdge(*b, m.scale)) {
      return Fail(out, step, "the edge could not be built on this compositor");
    }
    step = "style";
    ApplyEdgeStyle(*b, m.scale);
    step = "opacity";
    if (ms <= 0 && delay <= 0) {
      try { b->edgeRoot.StopAnimation(L"Opacity"); } catch (...) {}   // SPIKE FACT 7
      b->edgeRoot.Opacity(static_cast<float>(to));
    } else {
      bool clamped = false, linear = false;
      auto a = g_compositor.CreateScalarKeyFrameAnimation();
      if (hasFrom) a.InsertKeyFrame(0.0f, static_cast<float>(from));
      a.InsertKeyFrame(1.0f, static_cast<float>(to), MakeEase(ease, clamped, linear));
      a.Duration(std::chrono::milliseconds(static_cast<long long>((std::max)(ms, 1.0))));
      if (delay > 0) {
        a.DelayTime(std::chrono::milliseconds(static_cast<long long>(delay)));
        if (hasFrom) a.DelayBehavior(wuc::AnimationDelayBehavior::SetInitialValueBeforeDelay);
      }
      // StartAnimation REPLACES a running one, so no StopAnimation here.
      b->edgeRoot.StartAnimation(L"Opacity", a);
    }
  } catch (const winrt::hresult_error& e) {
    Fail(out, step, std::string("compositor refused the edge at step `") + step + "`");
    SetS(out, "hr", HrToString(e.code()));
    return out;
  } catch (...) {
    return Fail(out, step, std::string("compositor refused the edge at step `") + step + "` (unknown)");
  }
  SetN(out, "opacity", to);
  SetN(out, "ms", ms);
  SetN(out, "scale", m.scale);
  // The glow is optional (BuildEdge): how many of its rings this compositor took.
  SetN(out, "glowRings", static_cast<double>(b->edgeGlow.size()));
  // ...and whether the rings ride whole pixels (false: the raw-clip fallback).
  SetB(out, "snapped", b->edgeSnapped);
  SetB(out, "ok", true);
  return out;
}

// ── metrics(hwndBuffer) ─────────────────────────────────────────────────────
// Live client rect + DPI. The JS layer polls this on resize/move to decide
// whether the cached shape has to be re-applied.
Napi::Value MetricsFn(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  HWND hwnd = HwndFromBuffer(info.Length() > 0 ? info[0] : env.Undefined());
  if (!hwnd || !IsWindow(hwnd)) {
    SetB(out, "ok", false);
    SetS(out, "reason", std::string("window has been destroyed"));
    return out;
  }
  const Metrics m = ReadMetrics(hwnd);
  // `ok` means THE WINDOW IS ALIVE — deliberately not "the rect is usable".
  // A minimised window reports a 0x0 client rect, and the JS layer treats
  // !ok as "the window is gone, release everything": conflating the two would
  // destroy the backdrop on every minimise. `valid` carries the rect quality.
  SetB(out, "ok", true);
  SetB(out, "valid", m.valid);
  SetN(out, "clientW", m.clientW);
  SetN(out, "clientH", m.clientH);
  SetN(out, "dpi", m.dpi);
  SetN(out, "scale", m.scale);
  SetB(out, "attached", Find(hwnd) != nullptr);
  return out;
}

// ── detach(hwndBuffer) ──────────────────────────────────────────────────────
// Safe to call on a window that is already gone: the composition objects are
// released whether or not the HWND still exists. Releasing a DesktopWindowTarget
// whose window has been destroyed is fine — it is just an inert COM object by
// then. Idempotent.
Napi::Value Detach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  HWND hwnd = HwndFromBuffer(info.Length() > 0 ? info[0] : env.Undefined());
  if (!hwnd) {
    SetB(out, "ok", false);
    SetS(out, "reason", std::string("bad hwnd buffer"));
    return out;
  }
  auto it = g_windows.find(hwnd);
  if (it == g_windows.end()) {
    SetB(out, "ok", true);
    SetB(out, "wasAttached", false);
    return out;
  }
  Teardown(it->second);
  g_windows.erase(it);
  SetB(out, "ok", true);
  SetB(out, "wasAttached", true);
  return out;
}

// Release every backdrop. Called on app quit so nothing is still holding a
// composition target while the process tears down.
Napi::Value DetachAll(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  const size_t n = g_windows.size();
  for (auto& kv : g_windows) Teardown(kv.second);
  g_windows.clear();
  Napi::Object out = Napi::Object::New(env);
  SetB(out, "ok", true);
  SetN(out, "detached", static_cast<double>(n));
  return out;
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("platformSupported", Napi::Boolean::New(env, true));
  exports.Set("capabilities", Napi::Function::New(env, Capabilities));
  exports.Set("shapeApiVersion", Napi::Function::New(env, ShapeApiVersion));
  exports.Set("attach", Napi::Function::New(env, Attach));
  exports.Set("setMaterial", Napi::Function::New(env, SetMaterial));
  exports.Set("setShape", Napi::Function::New(env, SetShape));
  exports.Set("animateShape", Napi::Function::New(env, AnimateShape));
  exports.Set("reassert", Napi::Function::New(env, Reassert));
  exports.Set("setEdge", Napi::Function::New(env, SetEdge));
  exports.Set("metrics", Napi::Function::New(env, MetricsFn));
  exports.Set("detach", Napi::Function::New(env, Detach));
  exports.Set("detachAll", Napi::Function::New(env, DetachAll));
  return exports;
}

NODE_API_MODULE(qm_backdrop, Init)

#endif  // _WIN32
