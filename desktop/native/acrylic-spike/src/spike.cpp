// QuickMind — animated-acrylic spike
//
// PURPOSE: answer one question, cheaply and decisively.
//
//   Can we host our OWN Windows.UI.Composition visual tree inside the Electron
//   window, BEHIND the web content, and animate real desktop acrylic on it
//   without ever resizing the HWND?
//
// If yes, the pill→panel morph becomes a compositor animation running on the
// DWM thread at vsync (no setBounds, no WM_SIZE, no renderer round-trip), with
// real desktop blur and per-corner animatable radii — everything the current
// window-bounds tween cannot give us.
//
// WHY IT MIGHT WORK: Windows allows exactly TWO DirectComposition targets per
// HWND — one "topmost", one not. Chromium takes the topmost one
// (ui/gl/dc_layer_tree.cc: CreateTargetForHwnd(window_, TRUE, ...)). The
// non-topmost layer sits BELOW child windows / web content and ABOVE anything
// painted directly to the HWND, which is exactly where a backdrop belongs.
// Nobody has published this for Electron, so it is unverified — hence a spike.
//
// The three phases are deliberately ordered so each one only runs if the
// previous answered yes:
//   1  attach + solid RED sprite   → is the layer visible at all?
//   2  host-backdrop acrylic brush → is it REAL desktop blur?
//   3  animated RectangleClip      → does the shape animate on the compositor?
//
// Every step reports its HRESULT rather than throwing, because a failure code
// here is the actual result of the experiment, not an error to be swallowed.

#include <napi.h>

#include <windows.h>
// Unknwn.h MUST come before any winrt/ header. C++/WinRT only switches on its
// classic-COM interop support when it sees IUnknown already declared; without
// it, windows.ui.composition.interop.h below silently fails to declare
// ICompositorDesktopInterop and you get "undeclared identifier" on the one
// call this whole spike exists to make.
#include <Unknwn.h>
#include <inspectable.h>
#include <dwmapi.h>
#include <DispatcherQueue.h>

#include <winrt/base.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Numerics.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.UI.h>
#include <winrt/Windows.UI.Composition.h>
#include <winrt/Windows.UI.Composition.Desktop.h>

#include <chrono>
#include <string>

// ── ICompositorDesktopInterop, declared HERE rather than included ────────────
// windows.ui.composition.interop.h gates this interface behind SDK version
// macros that node-gyp's defaults don't satisfy, so including it produced
// "not a member of global namespace" even with the include order correct.
// Rather than chase which macro (and have it break again on a different SDK),
// declare it directly: the UUID is stable and public, and the vtable is two
// methods. We ask for the target back as void** so no ABI header is needed
// either — winrt::put_abi already hands us a void**.
struct __declspec(uuid("29E691FA-4567-4DCA-B319-D0F207EB6807")) __declspec(novtable)
IQmCompositorDesktopInterop : public ::IUnknown {
  virtual HRESULT __stdcall CreateDesktopWindowTarget(HWND hwndTarget, BOOL isTopmost, void** result) = 0;
  virtual HRESULT __stdcall EnsureOnThread(DWORD threadId) = 0;
};

namespace wuc = winrt::Windows::UI::Composition;
namespace wucd = winrt::Windows::UI::Composition::Desktop;

namespace {

// Documented in the DWM header set but frequently missing from older SDKs.
// 17 = DWMWA_USE_HOSTBACKDROPBRUSH. Win32 apps MUST set this before a
// host-backdrop brush will sample anything — without it the brush renders
// solid black, which is the single most commonly reported symptom when people
// try this and give up.
constexpr DWORD kUseHostBackdropBrush = 17;

winrt::Windows::System::DispatcherQueueController g_dqc{ nullptr };
wuc::Compositor        g_compositor{ nullptr };
wucd::DesktopWindowTarget g_target{ nullptr };
wuc::ContainerVisual   g_root{ nullptr };
wuc::SpriteVisual      g_sprite{ nullptr };
wuc::RectangleClip     g_clip{ nullptr };
HWND                   g_hwnd = nullptr;
float                  g_radius = 24.0f;   // panel radius the morph animates to

std::string HrToString(HRESULT hr) {
  char buf[64];
  snprintf(buf, sizeof(buf), "0x%08X", static_cast<unsigned>(hr));
  std::string s(buf);
  // The one code that would be a definitive "no" for this whole approach:
  // the window already has a composition target on the layer we asked for.
  if (static_cast<unsigned>(hr) == 0x88000C06u) {
    s += "  (DCOMPOSITION_ERROR_WINDOW_ALREADY_COMPOSED — the layer is taken)";
  } else if (hr == E_ACCESSDENIED) {
    s += "  (E_ACCESSDENIED — not permitted on this HWND)";
  } else if (hr == E_INVALIDARG) {
    s += "  (E_INVALIDARG — bad HWND?)";
  } else if (hr == RPC_E_CHANGED_MODE) {
    s += "  (RPC_E_CHANGED_MODE — COM apartment conflict)";
  }
  return s;
}

HWND HwndFromBuffer(const Napi::Value& v) {
  if (!v.IsBuffer()) return nullptr;
  auto buf = v.As<Napi::Buffer<uint8_t>>();
  if (buf.Length() < sizeof(HWND)) return nullptr;
  HWND h = nullptr;
  memcpy(&h, buf.Data(), sizeof(HWND));
  return h;
}

void Set(Napi::Object& o, const char* k, const std::string& v) {
  o.Set(k, Napi::String::New(o.Env(), v));
}
void Set(Napi::Object& o, const char* k, bool v) {
  o.Set(k, Napi::Boolean::New(o.Env(), v));
}

}  // namespace

// ── Phase 1 ──────────────────────────────────────────────────────────────────
// attach(hwndBuffer, { topmost }) → diagnostics
//
// `topmost` is exposed so the experiment can be run BOTH ways. false is the
// interesting one (the layer we believe is free). true should fail if Chromium
// really has claimed it — and that failure is itself a useful confirmation of
// the model, so run both and report both.
Napi::Value Attach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  Set(out, "ok", false);

  g_hwnd = HwndFromBuffer(info.Length() > 0 ? info[0] : env.Undefined());
  if (!g_hwnd) {
    Set(out, "failedStep", std::string("hwnd"));
    Set(out, "detail", std::string("getNativeWindowHandle() buffer was missing or too small"));
    return out;
  }
  {
    char b[32];
    snprintf(b, sizeof(b), "0x%p", (void*)g_hwnd);
    Set(out, "hwnd", std::string(b));
  }

  bool topmost = false;
  if (info.Length() > 1 && info[1].IsObject()) {
    auto opts = info[1].As<Napi::Object>();
    if (opts.Has("topmost")) topmost = opts.Get("topmost").ToBoolean().Value();
  }
  Set(out, "topmost", topmost);

  // TEAR DOWN ANY PREVIOUS ATTACH FIRST.
  // Without this, a second attach built a fresh root/sprite while g_clip still
  // belonged to the previous root — which had just been released. Animating
  // that orphaned clip failed with E_INVALIDARG, so the morph worked exactly
  // once per launch and then broke, with an error pointing at the animation
  // rather than at the re-attach that actually caused it.
  if (g_target) { try { g_target.Root(nullptr); } catch (...) {} }
  g_clip = nullptr;
  g_sprite = nullptr;
  g_root = nullptr;
  g_target = nullptr;

  // COM: Electron's main thread already initialised COM. init_apartment would
  // throw RPC_E_CHANGED_MODE — which is fine and expected, not a failure.
  try {
    winrt::init_apartment(winrt::apartment_type::single_threaded);
    Set(out, "apartment", std::string("initialised STA"));
  } catch (const winrt::hresult_error& e) {
    Set(out, "apartment", std::string("already initialised: ") + HrToString(e.code()));
  }

  // A Compositor requires a DispatcherQueue on the calling thread. Whether one
  // can be created on Electron's main thread is itself unverified — if this is
  // where it fails, the fallback is to own the compositor on a dedicated
  // thread with its own message pump (composition objects are agile and the
  // animations run on the DWM thread regardless).
  if (!g_dqc) {
    DispatcherQueueOptions dqOpts{};
    dqOpts.dwSize = sizeof(DispatcherQueueOptions);
    dqOpts.threadType = DQTYPE_THREAD_CURRENT;
    dqOpts.apartmentType = DQTAT_COM_NONE;   // don't fight Electron's apartment
    ABI::Windows::System::IDispatcherQueueController* raw = nullptr;
    HRESULT hr = CreateDispatcherQueueController(dqOpts, &raw);
    if (FAILED(hr)) {
      Set(out, "failedStep", std::string("CreateDispatcherQueueController"));
      Set(out, "hr", HrToString(hr));
      return out;
    }
    g_dqc = winrt::Windows::System::DispatcherQueueController{ raw, winrt::take_ownership_from_abi };
  }
  Set(out, "dispatcherQueue", std::string("ok"));

  try {
    if (!g_compositor) g_compositor = wuc::Compositor();
    Set(out, "compositor", std::string("ok"));
  } catch (const winrt::hresult_error& e) {
    Set(out, "failedStep", std::string("Compositor()"));
    Set(out, "hr", HrToString(e.code()));
    return out;
  }

  // THE DECISIVE CALL.
  try {
    // QueryInterface by hand off the Compositor's ABI pointer — no dependency
    // on the SDK's interop header (see the declaration above).
    auto* unk = reinterpret_cast<::IUnknown*>(winrt::get_abi(g_compositor));
    IQmCompositorDesktopInterop* interop = nullptr;
    HRESULT hr = unk->QueryInterface(__uuidof(IQmCompositorDesktopInterop),
                                     reinterpret_cast<void**>(&interop));
    if (FAILED(hr) || !interop) {
      Set(out, "failedStep", std::string("QueryInterface(ICompositorDesktopInterop)"));
      Set(out, "hr", HrToString(hr));
      return out;
    }
    hr = interop->CreateDesktopWindowTarget(g_hwnd, topmost, winrt::put_abi(g_target));
    interop->Release();
    if (FAILED(hr)) {
      Set(out, "failedStep", std::string("CreateDesktopWindowTarget"));
      Set(out, "hr", HrToString(hr));
      return out;
    }
    Set(out, "desktopWindowTarget", std::string("ok"));
  } catch (const winrt::hresult_error& e) {
    Set(out, "failedStep", std::string("CreateDesktopWindowTarget (threw)"));
    Set(out, "hr", HrToString(e.code()));
    return out;
  }

  // Root fills the window and is what we later clip. RelativeSizeAdjustment
  // {1,1} means "track the target's size" — so the visual keeps filling the
  // window with no per-frame work from us, even if the window is resized.
  g_root = g_compositor.CreateContainerVisual();
  g_root.RelativeSizeAdjustment({ 1.0f, 1.0f });
  g_target.Root(g_root);

  // Phase 1 paint: flat opaque RED. Deliberately garish — the only question is
  // "can you see it through the page", and red leaves no room for doubt.
  g_sprite = g_compositor.CreateSpriteVisual();
  g_sprite.RelativeSizeAdjustment({ 1.0f, 1.0f });
  g_sprite.Brush(g_compositor.CreateColorBrush(
      winrt::Windows::UI::ColorHelper::FromArgb(255, 255, 0, 0)));
  g_root.Children().InsertAtTop(g_sprite);

  Set(out, "ok", true);
  Set(out, "phase", std::string("1 — solid red sprite attached"));
  return out;
}

// ── Phase 2 ──────────────────────────────────────────────────────────────────
// Swap the red for REAL desktop blur.
//
// CreateHostBackdropBrush samples the area behind the visual *before the window
// is drawn* — genuine acrylic, not in-app blur. CreateBackdropBrush samples only
// what is behind the visual within the window, which on a fully transparent
// window amounts to the same thing; it has better fidelity but is documented as
// not rendering properly during window state transitions. Try host first.
Napi::Value UseAcrylic(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  Set(out, "ok", false);
  if (!g_sprite || !g_compositor) {
    Set(out, "failedStep", std::string("not attached — run attach() first"));
    return out;
  }

  bool useHost = true;
  if (info.Length() > 0 && info[0].IsObject()) {
    auto o = info[0].As<Napi::Object>();
    if (o.Has("host")) useHost = o.Get("host").ToBoolean().Value();
  }
  Set(out, "brush", std::string(useHost ? "HostBackdrop" : "Backdrop"));

  // REQUIRED for host backdrop in a Win32 app. Skipping this is why people
  // report "the acrylic is just black".
  BOOL enable = TRUE;
  HRESULT hr = DwmSetWindowAttribute(g_hwnd, kUseHostBackdropBrush, &enable, sizeof(enable));
  Set(out, "DWMWA_USE_HOSTBACKDROPBRUSH", HrToString(hr));

  try {
    wuc::CompositionBrush brush{ nullptr };
    if (useHost) brush = g_compositor.CreateHostBackdropBrush();
    else         brush = g_compositor.CreateBackdropBrush();
    g_sprite.Brush(brush);
    Set(out, "ok", true);
    Set(out, "phase", std::string("2 — backdrop brush applied"));
  } catch (const winrt::hresult_error& e) {
    Set(out, "failedStep", std::string("CreateBackdropBrush"));
    Set(out, "hr", HrToString(e.code()));
  }
  return out;
}

// ── Phase 3 ──────────────────────────────────────────────────────────────────
// The actual point of the exercise: animate the SHAPE on the compositor.
//
// RectangleClip gives four independently animatable edges AND four
// independently animatable corner radii — a superset of width/height +
// border-radius. StartAnimation hands the whole thing to the DWM compositor
// thread; nothing below runs per frame, and the JS side is idle throughout.
Napi::Value AnimateClip(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  Set(out, "ok", false);
  if (!g_root || !g_compositor) {
    Set(out, "failedStep", std::string("not attached — run attach() first"));
    return out;
  }

  // Geometry: collapse to a pill at the bottom centre, or expand to fill.
  // Defaults mirror the real ladder (132x46 pill → full panel, 24px radius).
  // Full size comes from the WINDOW, not from JS. The renderer knows its size
  // in DIPs; the compositor works in physical pixels. Those are equal at 100%
  // scale and silently diverge above it, which would leave the expanded clip
  // short of the window edges on any scaled display.
  RECT rc{};
  GetClientRect(g_hwnd, &rc);
  double w = rc.right - rc.left;
  double h = rc.bottom - rc.top;
  if (!(w > 0) || !(h > 0)) { w = 900; h = 640; }

  double pillW = 132, pillH = 46, radius = g_radius, ms = 500;
  bool expand = true;
  if (info.Length() > 0 && info[0].IsObject()) {
    auto o = info[0].As<Napi::Object>();
    auto num = [&](const char* k, double d) {
      return o.Has(k) ? o.Get(k).ToNumber().DoubleValue() : d;
    };
    // w/h deliberately NOT read from JS — see the GetClientRect note above.
    pillW = num("pillW", pillW); pillH = num("pillH", pillH);
    radius = num("radius", radius); ms = num("ms", ms);
    if (o.Has("expand")) expand = o.Get("expand").ToBoolean().Value();
  }

  try {
    if (!g_clip) g_clip = g_compositor.CreateRectangleClip();
    // Re-assert every time, not just on creation. Cheap, idempotent, and it
    // means the clip can never end up detached from the visual it is supposed
    // to be shaping.
    g_root.Clip(g_clip);
    // ONE VISUAL ONLY. A CompositionClip cannot be attached to more than one
    // visual — assigning the same clip object to a second throws E_INVALIDARG,
    // which is exactly what broke setRadius and animate after an earlier
    // "belt and braces" change set it on the sprite as well. The root contains
    // the sprite, so clipping the root already shapes everything below it.

    // The pill sits bottom-centre, exactly like the real surface.
    const float pillLeft   = static_cast<float>((w - pillW) / 2.0);
    const float pillRight  = static_cast<float>((w + pillW) / 2.0);
    const float pillTop    = static_cast<float>(h - pillH);
    const float fullRadius = static_cast<float>(radius);
    const float pillRadius = static_cast<float>(pillH / 2.0);   // stadium

    struct Leg { const wchar_t* prop; float from, to; };
    const Leg legs[] = {
      { L"Left",   expand ? pillLeft  : 0.0f,              expand ? 0.0f              : pillLeft  },
      { L"Top",    expand ? pillTop   : 0.0f,              expand ? 0.0f              : pillTop   },
      { L"Right",  expand ? pillRight : (float)w,          expand ? (float)w          : pillRight },
      { L"Bottom", (float)h,                               (float)h                              },
    };

    // The spec's easing, so the compositor animation and any CSS running
    // alongside it stay on the same curve.
    auto ease = g_compositor.CreateCubicBezierEasingFunction({ 0.22f, 1.0f }, { 0.36f, 1.0f });
    const auto dur = std::chrono::milliseconds(static_cast<long long>(ms));

    for (const auto& leg : legs) {
      auto a = g_compositor.CreateScalarKeyFrameAnimation();
      a.InsertKeyFrame(0.0f, leg.from);
      a.InsertKeyFrame(1.0f, leg.to, ease);
      a.Duration(dur);
      g_clip.StartAnimation(leg.prop, a);
    }

    // Corner radii ride the same curve — this is the part DWM's
    // DWMWA_WINDOW_CORNER_PREFERENCE cannot do at all (it has four fixed
    // presets and no animation).
    const winrt::Windows::Foundation::Numerics::float2 rFrom =
        expand ? winrt::Windows::Foundation::Numerics::float2{ pillRadius, pillRadius }
               : winrt::Windows::Foundation::Numerics::float2{ fullRadius, fullRadius };
    const winrt::Windows::Foundation::Numerics::float2 rTo =
        expand ? winrt::Windows::Foundation::Numerics::float2{ fullRadius, fullRadius }
               : winrt::Windows::Foundation::Numerics::float2{ pillRadius, pillRadius };
    for (const wchar_t* prop : { L"TopLeftRadius", L"TopRightRadius",
                                 L"BottomLeftRadius", L"BottomRightRadius" }) {
      auto a = g_compositor.CreateVector2KeyFrameAnimation();
      a.InsertKeyFrame(0.0f, rFrom);
      a.InsertKeyFrame(1.0f, rTo, ease);
      a.Duration(dur);
      g_clip.StartAnimation(prop, a);
    }

    Set(out, "ok", true);
    Set(out, "phase", std::string(expand ? "3 — expanding" : "3 — collapsing"));
  } catch (const winrt::hresult_error& e) {
    Set(out, "failedStep", std::string("RectangleClip / StartAnimation"));
    Set(out, "hr", HrToString(e.code()));
  }
  return out;
}

// ── Corner radius ────────────────────────────────────────────────────────────
// setRadius(r)                     — all four corners
// setRadius({tl, tr, bl, br})      — per corner, independently
//
// This is a capability DWM's own window rounding simply does not have:
// DWMWA_WINDOW_CORNER_PREFERENCE offers four fixed presets (default, none,
// round ≈8px, round-small ≈4px), identical on all four corners, not animatable.
// A composition RectangleClip takes an arbitrary float per corner, animates
// them, and — unlike a GDI window region — is anti-aliased by the compositor.
//
// Radii clamp the same way CSS border-radius does: nothing above half the
// shorter side has any effect, so min(w,h)/2 is a full stadium/capsule. The
// clamped value is reported back so the ceiling is visible rather than
// something you discover by wondering why 200 looks like 120.
Napi::Value SetRadius(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  Set(out, "ok", false);
  if (!g_root || !g_compositor) {
    Set(out, "failedStep", std::string("not attached — run attach() first"));
    return out;
  }

  RECT rc{};
  GetClientRect(g_hwnd, &rc);
  const float cw = static_cast<float>(rc.right - rc.left);
  const float ch = static_cast<float>(rc.bottom - rc.top);
  const float ceiling = (cw < ch ? cw : ch) / 2.0f;

  float tl = 0, tr = 0, bl = 0, br = 0;
  if (info.Length() > 0 && info[0].IsObject()) {
    auto o = info[0].As<Napi::Object>();
    auto num = [&](const char* k) {
      return o.Has(k) ? static_cast<float>(o.Get(k).ToNumber().DoubleValue()) : 0.0f;
    };
    tl = num("tl"); tr = num("tr"); bl = num("bl"); br = num("br");
  } else if (info.Length() > 0 && info[0].IsNumber()) {
    tl = tr = bl = br = static_cast<float>(info[0].ToNumber().DoubleValue());
  }

  // Diagnostics. If the clip rect and the visual disagree — which they will on
  // a scaled display, since GetClientRect is in physical pixels while
  // composition coordinates are not necessarily — the rounded corners land
  // outside the visible window and the whole thing just looks square.
  {
    RECT wr{}; GetWindowRect(g_hwnd, &wr);
    UINT dpi = GetDpiForWindow(g_hwnd);
    char b[192];
    snprintf(b, sizeof(b), "client %ldx%ld · window %ldx%ld · dpi %u (scale %.2f)",
             rc.right - rc.left, rc.bottom - rc.top,
             wr.right - wr.left, wr.bottom - wr.top,
             dpi, dpi / 96.0);
    Set(out, "geometry", std::string(b));
  }

  // Narrates which composition call is executing, so a failure names the exact
  // operation instead of just the function. This one took several rounds to
  // pin down precisely because "SetRadius threw" covered six different calls.
  const char* step = "CreateRectangleClip";
  try {
    if (!g_clip) g_clip = g_compositor.CreateRectangleClip();
    // Straight from GetClientRect — do NOT bind these to the visual's Size.
    // The root fills the window via RelativeSizeAdjustment{1,1}, and that does
    // NOT populate Size: the property stays (0,0). An expression bound to it
    // collapsed the clip to zero and made the whole visual disappear, which
    // looked like the acrylic breaking and the radius doing nothing at once.
    // The two spaces already agree: Electron is DPI-aware so GetClientRect is
    // in physical pixels, and a desktop window target composites in physical
    // pixels too.
    // StopAnimation THROWS E_INVALIDARG when nothing is animating that
    // property — and it was the first thing this function did, so dragging the
    // slider before ever clicking expand aborted the whole call before a single
    // radius was set. That's the bug: the property names were always valid
    // (animate() uses the same ones and works), it was stopping animations that
    // didn't exist. Stop is best-effort; only the assignment after it matters.
    auto safeStop = [&](const wchar_t* p) {
      try { g_clip.StopAnimation(p); } catch (...) {}
    };
    step = "StopAnimation(edges)";
    safeStop(L"Left"); safeStop(L"Top"); safeStop(L"Right"); safeStop(L"Bottom");
    step = "set edges";
    g_clip.Left(0); g_clip.Top(0); g_clip.Right(cw); g_clip.Bottom(ch);
    step = "Visual.Clip = clip";
    g_root.Clip(g_clip);
    // ONE VISUAL ONLY. A CompositionClip cannot be attached to more than one
    // visual — assigning the same clip object to a second throws E_INVALIDARG,
    // which is exactly what broke setRadius and animate after an earlier
    // "belt and braces" change set it on the sprite as well. The root contains
    // the sprite, so clipping the root already shapes everything below it.
    // Same best-effort stop for the radii: an in-flight animation would keep
    // driving the property and overwrite the assignment on the next frame, but
    // there usually isn't one, and throwing in that case is what broke this.
    for (const wchar_t* p : { L"TopLeftRadius", L"TopRightRadius",
                              L"BottomLeftRadius", L"BottomRightRadius" }) {
      safeStop(p);
    }
    step = "set radii";
    g_clip.TopLeftRadius({ tl, tl });
    g_clip.TopRightRadius({ tr, tr });
    g_clip.BottomLeftRadius({ bl, bl });
    g_clip.BottomRightRadius({ br, br });

    g_radius = tl;   // remembered so expand/collapse animates to this shape
    Set(out, "ok", true);
    out.Set("requested", Napi::Number::New(env, tl));
    out.Set("ceiling", Napi::Number::New(env, ceiling));
    Set(out, "note", tl >= ceiling
        ? std::string("at or above the ceiling — this is a full stadium; larger values do nothing")
        : std::string("under the ceiling"));
  } catch (const winrt::hresult_error& e) {
    Set(out, "failedStep", std::string("SetRadius @ ") + step);
    Set(out, "hr", HrToString(e.code()));
  }
  return out;
}

// Put the flat red back. Blur can be mistaken for "the desktop showing
// through the transparent window" — a solid colour cannot, so this is the
// cleaner probe when judging z-order.
Napi::Value SolidRed(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  Set(out, "ok", false);
  if (!g_sprite || !g_compositor) {
    Set(out, "failedStep", std::string("not attached — run attach() first"));
    return out;
  }
  g_sprite.Brush(g_compositor.CreateColorBrush(
      winrt::Windows::UI::ColorHelper::FromArgb(255, 255, 0, 0)));
  Set(out, "ok", true);
  return out;
}

Napi::Value Detach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (g_target) g_target.Root(nullptr);
  g_clip = nullptr; g_sprite = nullptr; g_root = nullptr; g_target = nullptr;
  return Napi::Boolean::New(env, true);
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("attach",     Napi::Function::New(env, Attach));
  exports.Set("useAcrylic", Napi::Function::New(env, UseAcrylic));
  exports.Set("solidRed",   Napi::Function::New(env, SolidRed));
  exports.Set("setRadius",  Napi::Function::New(env, SetRadius));
  exports.Set("animate",    Napi::Function::New(env, AnimateClip));
  exports.Set("detach",     Napi::Function::New(env, Detach));
  return exports;
}

NODE_API_MODULE(acrylic_spike, Init)
