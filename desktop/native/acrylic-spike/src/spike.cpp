
#include <napi.h>

#include <windows.h>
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

struct __declspec(uuid("29E691FA-4567-4DCA-B319-D0F207EB6807")) __declspec(novtable)
IQmCompositorDesktopInterop : public ::IUnknown {
  virtual HRESULT __stdcall CreateDesktopWindowTarget(HWND hwndTarget, BOOL isTopmost, void** result) = 0;
  virtual HRESULT __stdcall EnsureOnThread(DWORD threadId) = 0;
};

namespace wuc = winrt::Windows::UI::Composition;
namespace wucd = winrt::Windows::UI::Composition::Desktop;

namespace {

constexpr DWORD kUseHostBackdropBrush = 17;

winrt::Windows::System::DispatcherQueueController g_dqc{ nullptr };
wuc::Compositor        g_compositor{ nullptr };
wucd::DesktopWindowTarget g_target{ nullptr };
wuc::ContainerVisual   g_root{ nullptr };
wuc::SpriteVisual      g_sprite{ nullptr };
wuc::RectangleClip     g_clip{ nullptr };
HWND                   g_hwnd = nullptr;
float                  g_radius = 24.0f;

std::string HrToString(HRESULT hr) {
  char buf[64];
  snprintf(buf, sizeof(buf), "0x%08X", static_cast<unsigned>(hr));
  std::string s(buf);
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

}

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

  if (g_target) { try { g_target.Root(nullptr); } catch (...) {} }
  g_clip = nullptr;
  g_sprite = nullptr;
  g_root = nullptr;
  g_target = nullptr;

  try {
    winrt::init_apartment(winrt::apartment_type::single_threaded);
    Set(out, "apartment", std::string("initialised STA"));
  } catch (const winrt::hresult_error& e) {
    Set(out, "apartment", std::string("already initialised: ") + HrToString(e.code()));
  }

  if (!g_dqc) {
    DispatcherQueueOptions dqOpts{};
    dqOpts.dwSize = sizeof(DispatcherQueueOptions);
    dqOpts.threadType = DQTYPE_THREAD_CURRENT;
    dqOpts.apartmentType = DQTAT_COM_NONE;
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

  try {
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

  g_root = g_compositor.CreateContainerVisual();
  g_root.RelativeSizeAdjustment({ 1.0f, 1.0f });
  g_target.Root(g_root);

  g_sprite = g_compositor.CreateSpriteVisual();
  g_sprite.RelativeSizeAdjustment({ 1.0f, 1.0f });
  g_sprite.Brush(g_compositor.CreateColorBrush(
      winrt::Windows::UI::ColorHelper::FromArgb(255, 255, 0, 0)));
  g_root.Children().InsertAtTop(g_sprite);

  Set(out, "ok", true);
  Set(out, "phase", std::string("1 — solid red sprite attached"));
  return out;
}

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

Napi::Value AnimateClip(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object out = Napi::Object::New(env);
  Set(out, "ok", false);
  if (!g_root || !g_compositor) {
    Set(out, "failedStep", std::string("not attached — run attach() first"));
    return out;
  }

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
    pillW = num("pillW", pillW); pillH = num("pillH", pillH);
    radius = num("radius", radius); ms = num("ms", ms);
    if (o.Has("expand")) expand = o.Get("expand").ToBoolean().Value();
  }

  try {
    if (!g_clip) g_clip = g_compositor.CreateRectangleClip();
    g_root.Clip(g_clip);

    const float pillLeft   = static_cast<float>((w - pillW) / 2.0);
    const float pillRight  = static_cast<float>((w + pillW) / 2.0);
    const float pillTop    = static_cast<float>(h - pillH);
    const float fullRadius = static_cast<float>(radius);
    const float pillRadius = static_cast<float>(pillH / 2.0);

    struct Leg { const wchar_t* prop; float from, to; };
    const Leg legs[] = {
      { L"Left",   expand ? pillLeft  : 0.0f,              expand ? 0.0f              : pillLeft  },
      { L"Top",    expand ? pillTop   : 0.0f,              expand ? 0.0f              : pillTop   },
      { L"Right",  expand ? pillRight : (float)w,          expand ? (float)w          : pillRight },
      { L"Bottom", (float)h,                               (float)h                              },
    };

    auto ease = g_compositor.CreateCubicBezierEasingFunction({ 0.22f, 1.0f }, { 0.36f, 1.0f });
    const auto dur = std::chrono::milliseconds(static_cast<long long>(ms));

    for (const auto& leg : legs) {
      auto a = g_compositor.CreateScalarKeyFrameAnimation();
      a.InsertKeyFrame(0.0f, leg.from);
      a.InsertKeyFrame(1.0f, leg.to, ease);
      a.Duration(dur);
      g_clip.StartAnimation(leg.prop, a);
    }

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

  const char* step = "CreateRectangleClip";
  try {
    if (!g_clip) g_clip = g_compositor.CreateRectangleClip();
    auto safeStop = [&](const wchar_t* p) {
      try { g_clip.StopAnimation(p); } catch (...) {}
    };
    step = "StopAnimation(edges)";
    safeStop(L"Left"); safeStop(L"Top"); safeStop(L"Right"); safeStop(L"Bottom");
    step = "set edges";
    g_clip.Left(0); g_clip.Top(0); g_clip.Right(cw); g_clip.Bottom(ch);
    step = "Visual.Clip = clip";
    g_root.Clip(g_clip);
    for (const wchar_t* p : { L"TopLeftRadius", L"TopRightRadius",
                              L"BottomLeftRadius", L"BottomRightRadius" }) {
      safeStop(p);
    }
    step = "set radii";
    g_clip.TopLeftRadius({ tl, tl });
    g_clip.TopRightRadius({ tr, tr });
    g_clip.BottomLeftRadius({ bl, bl });
    g_clip.BottomRightRadius({ br, br });

    g_radius = tl;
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
