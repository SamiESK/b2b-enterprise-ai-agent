
#ifndef _WIN32

#include <napi.h>
Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("platformSupported", Napi::Boolean::New(env, false));
  return exports;
}
NODE_API_MODULE(qm_backdrop, Init)

#else

#include <napi.h>

#include <windows.h>
#include <Unknwn.h>
#include <inspectable.h>
#include <dwmapi.h>
#include <DispatcherQueue.h>

#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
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

struct __declspec(uuid("29E691FA-4567-4DCA-B319-D0F207EB6807")) __declspec(novtable)
IQmCompositorDesktopInterop : public ::IUnknown {
  virtual HRESULT __stdcall CreateDesktopWindowTarget(HWND hwndTarget, BOOL isTopmost, void** result) = 0;
  virtual HRESULT __stdcall EnsureOnThread(DWORD threadId) = 0;
};

namespace wfn = winrt::Windows::Foundation::Numerics;
namespace wuc = winrt::Windows::UI::Composition;
namespace wucd = winrt::Windows::UI::Composition::Desktop;

namespace {

constexpr DWORD kUseHostBackdropBrush = 17;
constexpr DWORD kWindowCornerPref     = 33;
constexpr DWORD kSystemBackdropType   = 38;
constexpr DWORD kCornerDoNotRound     = 1;
constexpr DWORD kBackdropNone         = 1;

constexpr DWORD kDefaultMinBuild = 18362;

constexpr uint32_t kMaxKeyFrames = 16;

constexpr uint32_t kShapeApiVersion = 2;

struct EdgeStyle {
  double light = 0.36;
  double dark = 0.22;
  double glow = 0.9;
  double glowRadius = 6.0;
  double glowOffset = 1.0;
};

struct EdgeRing {
  wuc::CompositionRoundedRectangleGeometry geom{nullptr};
  wuc::CompositionSpriteShape              shape{nullptr};
  wuc::CompositionColorBrush               brush{nullptr};
};

constexpr int kGlowRings = 6;

struct Backdrop {
  wucd::DesktopWindowTarget target{nullptr};
  wuc::ContainerVisual      root{nullptr};
  wuc::SpriteVisual         backdropSprite{nullptr};
  wuc::SpriteVisual         tintSprite{nullptr};
  wuc::RectangleClip        clip{nullptr};
  wuc::ContainerVisual      inner{nullptr};
  wuc::RectangleClip        cornerClip{nullptr};
  bool  acrylic   = true;
  bool  hostBrush = true;
  bool  hasTint   = false;
  uint8_t tintR = 0, tintG = 0, tintB = 0, tintA = 0;
  bool  killBackdrop = true;
  bool  noDwmRound   = true;
  wuc::ContainerVisual                     edgeRoot{nullptr};
  wuc::ShapeVisual                         edgeDarkVisual{nullptr};
  wuc::CompositionSpriteShape              edgeDarkShape{nullptr};
  wuc::CompositionRoundedRectangleGeometry edgeDarkGeom{nullptr};
  wuc::CompositionColorBrush               edgeDarkBrush{nullptr};
  wuc::ShapeVisual                         edgeVisual{nullptr};
  wuc::CompositionSpriteShape              edgeShape{nullptr};
  wuc::CompositionRoundedRectangleGeometry edgeGeom{nullptr};
  wuc::CompositionColorBrush               edgeLightBrush{nullptr};
  std::vector<EdgeRing>                    edgeGlow;
  EdgeStyle                                edgeStyle;
  bool                                     edgeSnapped = false;
  wuc::CompositionPropertySet              edgeProps{nullptr};
};

winrt::Windows::System::DispatcherQueueController g_dqc{nullptr};
wuc::Compositor g_compositor{nullptr};
std::map<HWND, Backdrop> g_windows;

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
  if (!cached) cached = 1;
  return cached;
}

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
  float ceiling = 0;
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

struct RadiusIn {
  double v = 0;
  bool   pct = false;
};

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
    return false;
  }
  if (used != num.size()) return false;
  if (!std::isfinite(d) || d < 0) return false;
  frac = d / 100.0;
  return true;
}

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

std::string CheckFrameGeometry(const Napi::Object& fo) {
  const char* keys[4] = {"x", "y", "w", "h"};
  for (int i = 0; i < 4; ++i) {
    if (!fo.Has(keys[i])) continue;
    Napi::Value v = fo.Get(keys[i]);
    if (v.IsUndefined() || v.IsNull()) continue;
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

  const float cw = sh.right - sh.left;
  const float ch = sh.bottom - sh.top;
  sh.ceiling = (cw < ch ? cw : ch) / 2.0f;
  auto resolve = [&](const RadiusIn& r) {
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
  SetN(o, "ceiling", sh.ceiling);
  SetB(o, "clamped", sh.clamped);
  return o;
}

void PutShape(Napi::Object& out, const char* key, const Shape& sh) {
  out.Set(key, ShapeObject(out.Env(), sh));
}

struct Bezier { float x1 = 0.22f, y1 = 1.0f, x2 = 0.36f, y2 = 1.0f; };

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
    return false;
  }
  return false;
}

struct KeyFrame {
  float  at = 0.0f;
  Shape  shape;
  Bezier ease;
  bool   easeExplicit = false;
  bool   easeFallback = false;
};

void SafeStop(const wuc::RectangleClip& clip, const wchar_t* prop) {
  try { clip.StopAnimation(prop); } catch (...) {}
}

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
const wchar_t* kEdgeGeomProps[3] = {L"Offset", L"Size", L"CornerRadius"};

bool TryStart(const wuc::RectangleClip& clip, const wchar_t* prop,
              const wuc::CompositionAnimation& anim) {
  try { clip.StartAnimation(prop, anim); return true; } catch (...) { return false; }
}

void Name(std::string& list, const wchar_t* prop) {
  if (!list.empty()) list += ",";
  for (const wchar_t* p = prop; *p; ++p) list += static_cast<char>(*p);
}

void SetEdgeRadius(Backdrop& b, float r) {
  if (!b.edgeProps) return;
  try { b.edgeProps.StopAnimation(L"R"); } catch (...) {}
  try { b.edgeProps.InsertVector2(L"R", wfn::float2{r, r}); } catch (...) {}
}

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

void ApplyShapeNow(Backdrop& b, const Shape& sh) {
  WriteClip(b.clip, sh);
  b.root.Clip(b.clip);
  if (b.cornerClip && b.inner) {
    WriteClip(b.cornerClip, sh);
    b.inner.Clip(b.cornerClip);
  }
  SetEdgeRadius(b, sh.tl);
}

void StopEdgeGeom(const wuc::CompositionRoundedRectangleGeometry& g) {
  if (!g) return;
  for (const wchar_t* p : kEdgeGeomProps) {
    try { g.StopAnimation(p); } catch (...) {}
  }
}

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

void Teardown(Backdrop& b) {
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

bool EnsureCompositor(Napi::Object& out) {
  try {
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

void ApplyDwmAttributes(HWND hwnd, const Backdrop& b, Napi::Object& out) {
  if (!hwnd || !IsWindow(hwnd)) return;

  if (b.acrylic) {
    BOOL enable = TRUE;
    HRESULT hr = DwmSetWindowAttribute(hwnd, kUseHostBackdropBrush, &enable, sizeof(enable));
    SetS(out, "DWMWA_USE_HOSTBACKDROPBRUSH", HrToString(hr));
  }
  if (b.killBackdrop) {
    DWORD none = kBackdropNone;
    HRESULT hr = DwmSetWindowAttribute(hwnd, kSystemBackdropType, &none, sizeof(none));
    SetS(out, "DWMWA_SYSTEMBACKDROP_TYPE", HrToString(hr));
  }
  if (b.noDwmRound) {
    DWORD pref = kCornerDoNotRound;
    HRESULT hr = DwmSetWindowAttribute(hwnd, kWindowCornerPref, &pref, sizeof(pref));
    SetS(out, "DWMWA_WINDOW_CORNER_PREFERENCE", HrToString(hr));
  }
}

bool ApplyMaterial(HWND hwnd, Backdrop& b, Napi::Object& out) {
  try {
    ApplyDwmAttributes(hwnd, b, out);
    if (!b.backdropSprite) return true;
    if (!b.acrylic) {
      b.backdropSprite.IsVisible(false);
      b.backdropSprite.Brush(nullptr);
      SetS(out, "material", std::string("none"));
      return true;
    }

    wuc::CompositionBrush brush{nullptr};
    if (b.hostBrush) {
      try {
        brush = g_compositor.CreateHostBackdropBrush();
      } catch (const winrt::hresult_error& e) {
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
  const double sigma = s.glowRadius * 0.5;
  for (size_t k = 0; k < b.edgeGlow.size(); ++k) {
    const EdgeRing& r = b.edgeGlow[k];
    const double kk = static_cast<double>(k);
    const double w = sigma < 0.4
        ? (k == 0 ? 1.0 : 0.0)
        : std::exp(-(kk * kk) / (2.0 * sigma * sigma)) / (sigma * 2.5066282746310002);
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

bool BuildEdgeWith(Backdrop& b, double scale, bool snap) {
  try {
    b.edgeProps = g_compositor.CreatePropertySet();
    wfn::float2 r0{0.0f, 0.0f};
    try { r0 = (b.cornerClip ? b.cornerClip : b.clip).TopLeftRadius(); } catch (...) {}
    b.edgeProps.InsertVector2(L"R", r0);
    b.edgeProps.InsertScalar(L"T", static_cast<float>(scale));
    b.edgeProps.InsertScalar(L"O", static_cast<float>(b.edgeStyle.glowOffset * scale));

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
    for (const EdgeRing& r : b.edgeGlow) b.edgeVisual.Shapes().Append(r.shape);
    b.edgeVisual.Shapes().Append(b.edgeShape);
    b.edgeRoot.Children().InsertAtTop(b.edgeVisual);
    ApplyEdgeStyle(b, scale);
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

}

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
  SetB(out, "edge", true);
  SetB(out, "glowRings", true);
  SetB(out, "cornerClip", true);
  return out;
}

Napi::Value ShapeApiVersion(const Napi::CallbackInfo& info) {
  return Napi::Number::New(info.Env(), static_cast<double>(kShapeApiVersion));
}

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
    b.root = g_compositor.CreateContainerVisual();
    b.root.RelativeSizeAdjustment({1.0f, 1.0f});
    b.target.Root(b.root);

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

  b.killBackdrop = killBackdrop;
  b.noDwmRound = noDwmRound;

  if (!ApplyMaterial(hwnd, b, out)) {
    Teardown(b);
    return out;
  }
  try { ApplyTint(b); } catch (...) {}

  const Metrics m = ReadMetrics(hwnd);
  SetN(out, "clientW", m.clientW);
  SetN(out, "clientH", m.clientH);
  SetN(out, "dpi", m.dpi);
  SetN(out, "scale", m.scale);
  SetB(out, "clientRectValid", m.valid);
  if (!m.valid) {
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

  std::vector<KeyFrame> kfs;
  bool hasFrames = false;

  try {
    if (opts.Has("frames")) {
      Napi::Value fv = opts.Get("frames");
      if (!fv.IsUndefined() && !fv.IsNull()) {
        hasFrames = true;
        if (!fv.IsArray()) return Fail(out, "frames", "`frames` must be an array");
        Napi::Array fa = fv.As<Napi::Array>();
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
    if (opts.Has("to") || opts.Has("from")) SetB(out, "ignoredFromTo", true);
  } else {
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

  const char* step = "clip";
  bool easeClamped = false, easeLinear = false;

  try {
    b->root.Clip(b->clip);
    if (b->cornerClip && b->inner) b->inner.Clip(b->cornerClip);

    step = "easing";
    std::vector<wuc::CompositionEasingFunction> eases;
    eases.reserve(kfs.size());
    for (size_t f = 0; f < kfs.size(); ++f) {
      eases.push_back(MakeEase(kfs[f].ease, easeClamped, easeLinear));
    }
    step = "build";

    const auto dur = std::chrono::milliseconds(static_cast<long long>(ms));

    wuc::ScalarKeyFrameAnimation  edgeAnim[4]{nullptr, nullptr, nullptr, nullptr};
    wuc::Vector2KeyFrameAnimation radAnim[4]{nullptr, nullptr, nullptr, nullptr};

    for (int i = 0; i < 4; ++i) {
      auto a = g_compositor.CreateScalarKeyFrameAnimation();
      for (size_t f = 0; f < kfs.size(); ++f) {
        const Shape& s = kfs[f].shape;
        const float v = (i == 0) ? s.left : (i == 1) ? s.top : (i == 2) ? s.right : s.bottom;
        if (kfs[f].at <= 0.0f) a.InsertKeyFrame(0.0f, v);
        else                   a.InsertKeyFrame(kfs[f].at, v, eases[f]);
      }
      a.Duration(dur);
      edgeAnim[i] = a;
    }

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
    if (started == 0) {
      try { ApplyShapeNow(*b, dest); SetB(out, "settledToLastFrame", true); } catch (...) {}
      Fail(out, "commit", "the compositor refused to animate any clip property");
      SetS(out, "refusedProps", refused);
      return out;
    }
  } catch (const winrt::hresult_error& e) {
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
      try { b->edgeRoot.StopAnimation(L"Opacity"); } catch (...) {}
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
  SetN(out, "glowRings", static_cast<double>(b->edgeGlow.size()));
  SetB(out, "snapped", b->edgeSnapped);
  SetB(out, "ok", true);
  return out;
}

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
  SetB(out, "ok", true);
  SetB(out, "valid", m.valid);
  SetN(out, "clientW", m.clientW);
  SetN(out, "clientH", m.clientH);
  SetN(out, "dpi", m.dpi);
  SetN(out, "scale", m.scale);
  SetB(out, "attached", Find(hwnd) != nullptr);
  return out;
}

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

#endif
