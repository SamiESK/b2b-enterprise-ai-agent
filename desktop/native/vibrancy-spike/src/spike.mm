
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>

#include <napi.h>

#include <cmath>
#include <cstring>
#include <string>
#include <vector>

@interface QMMaskHost : NSView
@end

@implementation QMMaskHost
- (NSView*)hitTest:(NSPoint)point { return nil; }
- (BOOL)acceptsFirstMouse:(NSEvent*)event { return NO; }
- (BOOL)isFlipped { return NO; }
@end

static QMMaskHost*         g_container = nil;
static NSVisualEffectView* g_vev       = nil;
static CALayer*            g_mask      = nil;
static NSString*           g_maskMode  = @"layerMask";
static NSString*           g_maskFallback = nil;
static CGFloat             g_radius    = 24.0;
static CGRect              g_shape     = CGRectNull;
static BOOL                g_attachedAbove = NO;
static long                g_generation    = 0;

static Napi::Object Fail(Napi::Env env, const char* step, NSString* reason) {
  Napi::Object o = Napi::Object::New(env);
  o.Set("ok", Napi::Boolean::New(env, false));
  o.Set("failedStep", Napi::String::New(env, step ? step : "?"));
  o.Set("reason", Napi::String::New(env, reason ? reason.UTF8String : "(none)"));
  return o;
}

static void SetS(Napi::Object& o, const char* k, NSString* v) {
  o.Set(k, Napi::String::New(o.Env(), v ? v.UTF8String : ""));
}
static void SetN(Napi::Object& o, const char* k, double v) {
  o.Set(k, Napi::Number::New(o.Env(), v));
}
static void SetB(Napi::Object& o, const char* k, bool v) {
  o.Set(k, Napi::Boolean::New(o.Env(), v));
}

static NSView* ViewFromBuffer(const Napi::Value& v, NSString** why) {
  if (!v.IsBuffer()) { *why = @"argument is not a Buffer"; return nil; }
  Napi::Buffer<char> buf = v.As<Napi::Buffer<char>>();
  if (buf.Length() < sizeof(void*)) { *why = @"buffer too small for a pointer"; return nil; }
  void* p = nullptr;
  memcpy(&p, buf.Data(), sizeof(void*));
  if (!p) { *why = @"null pointer in buffer"; return nil; }
  return (__bridge NSView*)p;
}

static inline CGRect ToAppKit(double x, double y, double w, double h, CGFloat containerH) {
  return CGRectMake(x, containerH - y - h, w, h);
}

static inline CGFloat ClampRadius(CGFloat radius, CGSize size) {
  const CGFloat ceiling = MIN(size.width, size.height) / 2.0;
  if (!(radius > 0)) return 0;
  return MIN(radius, ceiling);
}

static CALayer* NewMaskLayer(NSWindow* win, CGRect r, CGFloat radius) {
  CALayer* m = [CALayer layer];
  m.backgroundColor = [NSColor blackColor].CGColor;
  m.frame = r;
  m.cornerRadius = ClampRadius(radius, r.size);
  m.masksToBounds = YES;
  m.anchorPoint = CGPointMake(0.5, 0.5);
  m.contentsScale = win ? win.backingScaleFactor : 1.0;
  return m;
}

static NSImage* RoundedMaskImage(CGFloat radius) {
  const CGFloat d = MAX(1.0, radius * 2.0 + 1.0);
  NSImage* img = [NSImage imageWithSize:NSMakeSize(d, d)
                                flipped:NO
                         drawingHandler:^BOOL(NSRect rect) {
    [[NSColor blackColor] set];
    [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:radius yRadius:radius] fill];
    return YES;
  }];
  img.capInsets = NSEdgeInsetsMake(radius, radius, radius, radius);
  img.resizingMode = NSImageResizingModeStretch;
  return img;
}

static void ClearAllMasks(void) {
  if (g_vev) {
    g_vev.layer.mask = nil;
    g_vev.layer.cornerRadius = 0;
    g_vev.layer.masksToBounds = NO;
    g_vev.maskImage = nil;
  }
  if (g_container) g_container.layer.mask = nil;
  g_mask = nil;
}

static void BuildMask(NSWindow* win, CGRect r, CGFloat radius) {
  ClearAllMasks();
  g_maskFallback = nil;

  if ([g_maskMode isEqualToString:@"layerMask"] && g_vev) {
    g_mask = NewMaskLayer(win, r, radius);
    g_vev.layer.mask = g_mask;

  } else if ([g_maskMode isEqualToString:@"cornerRadius"] && g_vev) {
    g_vev.layer.cornerRadius = ClampRadius(radius, g_vev.bounds.size);
    g_vev.layer.masksToBounds = YES;

  } else if ([g_maskMode isEqualToString:@"containerMask"] && g_container) {
    g_mask = NewMaskLayer(win, r, radius);
    g_container.layer.mask = g_mask;

  } else if ([g_maskMode isEqualToString:@"maskImage"] && g_vev) {
    g_vev.maskImage = RoundedMaskImage(ClampRadius(radius, r.size));
    g_vev.frame = r;
  }

  if (!g_mask && g_container && ![g_maskMode isEqualToString:@"none"]
      && ![g_maskMode isEqualToString:@"maskImage"]
      && !(g_vev && [g_maskMode isEqualToString:@"cornerRadius"])) {
    g_mask = NewMaskLayer(win, r, radius);
    g_container.layer.mask = g_mask;
    g_maskFallback = [NSString stringWithFormat:
        @"mask is on the CONTAINER, not the effect view — mode `%@` needs an effect view and there isn't one yet. "
         "Click a material button (row 2) for the real `%@` test. Shape and morph still work meanwhile.",
        g_maskMode, g_maskMode];
  }

  g_shape = r;
  g_radius = radius;
}

static NSString* GeometryLine(NSWindow* win, NSView* content) {
  NSScreen* scr = win.screen ?: NSScreen.mainScreen;
  double hz = 0;
  if (@available(macOS 12.0, *)) hz = scr ? scr.maximumFramesPerSecond : 0;
  return [NSString stringWithFormat:
      @"content %.0fx%.0f pt · window %.0fx%.0f pt · backingScale %.2f · screen %.0fHz",
      content ? content.bounds.size.width : 0,
      content ? content.bounds.size.height : 0,
      win.frame.size.width, win.frame.size.height,
      win.backingScaleFactor, hz];
}

static NSString* MaterialName(NSVisualEffectMaterial m) {
  switch (m) {
    case NSVisualEffectMaterialHUDWindow:           return @"HUDWindow";
    case NSVisualEffectMaterialUnderWindowBackground: return @"underWindowBackground";
    case NSVisualEffectMaterialSidebar:             return @"sidebar";
    case NSVisualEffectMaterialPopover:             return @"popover";
    case NSVisualEffectMaterialMenu:                return @"menu";
    case NSVisualEffectMaterialWindowBackground:    return @"windowBackground";
    case NSVisualEffectMaterialFullScreenUI:        return @"fullScreenUI";
    case NSVisualEffectMaterialToolTip:             return @"toolTip";
    case NSVisualEffectMaterialContentBackground:   return @"contentBackground";
    default:                                        return @"(other)";
  }
}

static BOOL ReduceTransparency(void) {
  return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceTransparency;
}
static BOOL ReduceMotion(void) {
  return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
}

static void AddCommon(Napi::Object& o, NSWindow* win, NSView* content) {
  if (win) SetS(o, "geometry", GeometryLine(win, content));
  SetS(o, "maskMode", g_maskMode);
  if (g_maskFallback) SetS(o, "maskFallback", g_maskFallback);
  SetB(o, "hasAnyMask", g_mask != nil);
  SetB(o, "hasMask", g_vev ? (g_vev.layer.mask != nil) : false);
  SetB(o, "hasContainerMask", g_container ? (g_container.layer.mask != nil) : false);
  SetB(o, "hasMaskImage", g_vev ? (g_vev.maskImage != nil) : false);
  SetB(o, "reduceTransparency", ReduceTransparency());
  SetB(o, "reduceMotion", ReduceMotion());
  if (content && g_container) {
    NSUInteger idx = [content.subviews indexOfObject:g_container];
    SetN(o, "subviewIndex", idx == NSNotFound ? -1 : (double)idx);
    SetN(o, "subviewCount", (double)content.subviews.count);
  }
  SetB(o, "attachedAbove", g_attachedAbove);
  if (!CGRectIsNull(g_shape)) {
    Napi::Object s = Napi::Object::New(o.Env());
    SetN(s, "x", g_shape.origin.x);
    SetN(s, "yAppKit", g_shape.origin.y);
    SetN(s, "w", g_shape.size.width);
    SetN(s, "h", g_shape.size.height);
    SetN(s, "radius", g_radius);
    SetN(s, "ceiling", MIN(g_shape.size.width, g_shape.size.height) / 2.0);
    o.Set("shape", s);
  }
}

static void DetachInternal(void) {
  g_generation++;
  if (g_vev) {
    g_vev.maskImage = nil;
    g_vev.layer.mask = nil;
    [g_vev removeFromSuperview];
  }
  if (g_container) {
    g_container.layer.mask = nil;
    [g_container removeFromSuperview];
  }
  g_vev = nil;
  g_container = nil;
  g_mask = nil;
  g_shape = CGRectNull;
  g_attachedAbove = NO;
}

static Napi::Value Attach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  const char* step = "thread";
  if (![NSThread isMainThread]) return Fail(env, step, @"not on the macOS main thread");

  @autoreleasepool {
    @try {
      step = "handle";
      NSString* why = nil;
      NSView* borrowed = ViewFromBuffer(info[0], &why);
      if (!borrowed) return Fail(env, step, why);

      const BOOL above = info.Length() > 1 && info[1].IsObject()
          ? info[1].As<Napi::Object>().Get("above").ToBoolean().Value() : false;

      step = "window";
      NSWindow* win = borrowed.window;
      if (!win) return Fail(env, step, @"NSView has no window (attach before the window was shown?)");

      step = "contentView";
      NSView* content = win.contentView;
      if (!content) return Fail(env, step, @"window has no contentView");

      step = "teardown";
      DetachInternal();

      step = "build";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];

      g_container = [[QMMaskHost alloc] initWithFrame:content.bounds];
      g_container.hidden = YES;
      g_container.wantsLayer = YES;
      g_container.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      g_container.layer.backgroundColor =
          [NSColor colorWithSRGBRed:0.847 green:0.106 blue:0.376 alpha:1.0].CGColor;

      [content addSubview:g_container
              positioned:(above ? NSWindowAbove : NSWindowBelow)
              relativeTo:nil];
      g_attachedAbove = above;
      g_container.frame = content.bounds;

      BuildMask(win, g_container.bounds, g_radius);
      g_container.hidden = NO;

      [CATransaction commit];

      step = "result";
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetS(o, "contentViewClass", NSStringFromClass(content.class));
      SetB(o, "contentViewIsVisualEffect", [content isKindOfClass:NSVisualEffectView.class]);
      SetS(o, "effectiveAppearance", win.effectiveAppearance.name);
      AddCommon(o, win, content);
      return o;

    } @catch (NSException* e) {
      return Fail(env, step, [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"(no reason)"]);
    } @catch (...) {
      return Fail(env, step, @"C++ exception");
    }
  }
}

static Napi::Value PaintMagenta(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  @autoreleasepool {
    @try {
      if (!g_container) return Fail(env, "attach", @"run attach() first");
      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      if (g_vev) { [g_vev removeFromSuperview]; g_vev = nil; }
      ClearAllMasks();
      g_container.layer.backgroundColor =
          [NSColor colorWithSRGBRed:0.847 green:0.106 blue:0.376 alpha:1.0].CGColor;
      BuildMask(g_container.window, g_shape.size.width > 0 ? g_shape : g_container.bounds, g_radius);
      [CATransaction commit];
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetS(o, "note", @"solid magenta — no material. If this is invisible, the transparency chain is shut, not the material.");
      AddCommon(o, g_container.window, g_container.superview);
      return o;
    } @catch (NSException* e) {
      return Fail(env, "paint", [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, "paint", @"C++ exception"); }
  }
}

static Napi::Value UseVibrancy(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  const char* step = "thread";
  if (![NSThread isMainThread]) return Fail(env, step, @"not on the macOS main thread");

  @autoreleasepool {
    @try {
      step = "attach";
      if (!g_container) return Fail(env, step, @"run attach() first");

      Napi::Object opts = info.Length() > 0 && info[0].IsObject()
          ? info[0].As<Napi::Object>() : Napi::Object::New(env);

      std::string matS = opts.Has("material") ? opts.Get("material").ToString().Utf8Value() : "hud";
      std::string blendS = opts.Has("blending") ? opts.Get("blending").ToString().Utf8Value() : "behindWindow";
      std::string stateS = opts.Has("state") ? opts.Get("state").ToString().Utf8Value() : "active";
      std::string appS = opts.Has("appearance") ? opts.Get("appearance").ToString().Utf8Value() : "dark";

      // Never a DEPRECATED member. .dark / .light / .appearanceBased still
      NSVisualEffectMaterial mat = NSVisualEffectMaterialHUDWindow;
      if (matS == "underWindowBackground") mat = NSVisualEffectMaterialUnderWindowBackground;
      else if (matS == "sidebar")          mat = NSVisualEffectMaterialSidebar;
      else if (matS == "popover")          mat = NSVisualEffectMaterialPopover;
      else if (matS == "menu")             mat = NSVisualEffectMaterialMenu;
      else if (matS == "fullScreenUI")     mat = NSVisualEffectMaterialFullScreenUI;

      step = "effectView";
      if (g_vev) { [g_vev removeFromSuperview]; g_vev = nil; }
      g_vev = [[NSVisualEffectView alloc] initWithFrame:g_container.bounds];

      g_vev.blendingMode = (blendS == "withinWindow")
          ? NSVisualEffectBlendingModeWithinWindow
          : NSVisualEffectBlendingModeBehindWindow;
      g_vev.material = mat;
      g_vev.state = (stateS == "follows") ? NSVisualEffectStateFollowsWindowActiveState
                  : (stateS == "inactive") ? NSVisualEffectStateInactive
                                           : NSVisualEffectStateActive;
      if (appS == "dark")       g_vev.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
      else if (appS == "light") g_vev.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
      else                      g_vev.appearance = nil;
      g_vev.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      g_vev.wantsLayer = YES;

      step = "insert";
      [g_container addSubview:g_vev];
      g_vev.frame = g_container.bounds;

      step = "mask";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      g_container.layer.backgroundColor = NSColor.clearColor.CGColor;
      BuildMask(g_container.window, g_shape.size.width > 0 ? g_shape : g_container.bounds, g_radius);
      [CATransaction commit];

      step = "result";
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetN(o, "material", (double)g_vev.material);
      SetS(o, "materialName", MaterialName(g_vev.material));
      SetN(o, "blendingMode", (double)g_vev.blendingMode);
      SetS(o, "blendingName", g_vev.blendingMode == NSVisualEffectBlendingModeBehindWindow
                                  ? @"behindWindow" : @"withinWindow");
      SetN(o, "state", (double)g_vev.state);
      SetS(o, "stateName", g_vev.state == NSVisualEffectStateActive ? @"active"
                         : g_vev.state == NSVisualEffectStateInactive ? @"inactive" : @"follows");
      SetS(o, "appearance", g_vev.effectiveAppearance.name);
      if (ReduceTransparency()) {
        SetS(o, "warning", @"Reduce Transparency is ON in System Settings — the material renders as a SOLID fill. Right shape, no blur. This is not a bug.");
      }
      AddCommon(o, g_container.window, g_container.superview);
      return o;

    } @catch (NSException* e) {
      return Fail(env, step, [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"(no reason)"]);
    } @catch (...) {
      return Fail(env, step, @"C++ exception");
    }
  }
}

static Napi::Value MaskMode(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  @autoreleasepool {
    @try {
      if (!g_container) return Fail(env, "attach", @"run attach() first");
      std::string m = info.Length() > 0 ? info[0].ToString().Utf8Value() : "layerMask";
      NSString* mode = [NSString stringWithUTF8String:m.c_str()];
      NSArray* valid = @[@"layerMask", @"cornerRadius", @"containerMask", @"maskImage", @"none"];
      if (![valid containsObject:mode]) {
        return Fail(env, "mode", [NSString stringWithFormat:@"unknown maskMode `%@` (want one of %@)",
                                  mode, [valid componentsJoinedByString:@", "]]);
      }
      g_maskMode = mode;
      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      BuildMask(g_container.window, g_shape.size.width > 0 ? g_shape : g_container.bounds, g_radius);
      [CATransaction commit];

      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      if ([mode isEqualToString:@"cornerRadius"]) {
        SetS(o, "note", @"CONTROL, not a candidate: rounds the view's whole rect only. If this rounds the vibrancy, the subtree IS clippable.");
      } else if ([mode isEqualToString:@"maskImage"]) {
        SetS(o, "note", @"Apple's documented API, but it shapes the view FRAME and cannot be interpolated by CA. Works, loses the payoff.");
      } else if ([mode isEqualToString:@"layerMask"]) {
        SetS(o, "note", @"THE ONE THAT MATTERS. Three outcomes: material clips (win) / material still full-rect (mask is cosmetic, try containerMask) / material collapses to flat fill (masking defeats the backdrop).");
      }
      AddCommon(o, g_container.window, g_container.superview);
      return o;
    } @catch (NSException* e) {
      return Fail(env, "maskMode", [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, "maskMode", @"C++ exception"); }
  }
}

static NSString* ApplyShapeNow(CGRect r, CGFloat radius) {
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  const CGFloat rad = ClampRadius(radius, r.size);
  NSString* wroteTo = nil;
  if (g_mask) {
    g_mask.bounds   = CGRectMake(0, 0, r.size.width, r.size.height);
    g_mask.position = CGPointMake(CGRectGetMidX(r), CGRectGetMidY(r));
    g_mask.cornerRadius = rad;
    wroteTo = @"mask layer (bounds + position + cornerRadius)";
  } else if ([g_maskMode isEqualToString:@"cornerRadius"] && g_vev) {
    g_vev.layer.cornerRadius = rad;
    g_vev.layer.masksToBounds = YES;
    wroteTo = @"effect view layer cornerRadius (whole rect — sub-rect not expressible in this mode)";
  } else if ([g_maskMode isEqualToString:@"maskImage"] && g_vev) {
    g_vev.maskImage = RoundedMaskImage(rad);
    g_vev.frame = r;
    wroteTo = @"effect view maskImage + frame";
  }
  [CATransaction commit];
  g_shape = r;
  g_radius = rad;
  return wroteTo;
}

static Napi::Value SetShape(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  const char* step = "thread";
  if (![NSThread isMainThread]) return Fail(env, step, @"not on the macOS main thread");
  @autoreleasepool {
    @try {
      step = "attach";
      if (!g_container) return Fail(env, step, @"run attach() first");
      step = "args";
      if (info.Length() < 1 || !info[0].IsObject()) return Fail(env, step, @"setShape needs an object");
      Napi::Object s = info[0].As<Napi::Object>();

      const CGRect cb = g_container.bounds;
      const double x = s.Has("x") ? s.Get("x").ToNumber().DoubleValue() : 0;
      const double y = s.Has("y") ? s.Get("y").ToNumber().DoubleValue() : 0;
      const double w = s.Has("w") ? s.Get("w").ToNumber().DoubleValue() : cb.size.width;
      const double h = s.Has("h") ? s.Get("h").ToNumber().DoubleValue() : cb.size.height;
      const double rr = s.Has("radius") ? s.Get("radius").ToNumber().DoubleValue() : g_radius;
      if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(w) || !std::isfinite(h) || !std::isfinite(rr)) {
        return Fail(env, "args", @"non-finite number in shape");
      }
      if (!(w > 0) || !(h > 0)) return Fail(env, "args", @"width and height must be > 0");

      step = "apply";
      CGRect r = ToAppKit(x, y, w, h, cb.size.height);
      NSString* wroteTo = ApplyShapeNow(r, rr);

      Napi::Object o = Napi::Object::New(env);
      if (!wroteTo) {
        o = Fail(env, "apply", [NSString stringWithFormat:
            @"nothing was written — mode `%@` has no target (no mask layer, and no effect view to fall back on). "
             "The shape was recorded but NOT applied to anything.", g_maskMode]);
        AddCommon(o, g_container.window, g_container.superview);
        return o;
      }
      SetB(o, "ok", true);
      SetS(o, "wroteTo", wroteTo);
      const CGFloat ceiling = MIN(w, h) / 2.0;
      SetN(o, "ceiling", ceiling);
      if (rr >= ceiling) {
        SetS(o, "note", @"at or above the ceiling — this is a full stadium; larger values do nothing");
      }
      AddCommon(o, g_container.window, g_container.superview);
      return o;
    } @catch (NSException* e) {
      return Fail(env, step, [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, step, @"C++ exception"); }
  }
}

static const float kMercury[4] = { 0.34f, 1.3f, 0.5f, 1.0f };

struct Frame {
  double at = 0, x = 0, y = 0, w = 0, h = 0, radius = 0;
  std::string easingName;
  float bezier[4] = { 0.34f, 1.3f, 0.5f, 1.0f };
  bool hasBezier = false;
  bool hasEasing = false;
};

static CAMediaTimingFunction* TimingFor(const Frame& f) {
  if (f.hasBezier) {
    return [CAMediaTimingFunction functionWithControlPoints:f.bezier[0] :f.bezier[1]
                                                          :f.bezier[2] :f.bezier[3]];
  }
  if (!f.hasEasing) {
    return [CAMediaTimingFunction functionWithControlPoints:kMercury[0] :kMercury[1]
                                                          :kMercury[2] :kMercury[3]];
  }
  const std::string& name = f.easingName;
  if (name == "linear")      return [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionLinear];
  if (name == "ease-in")     return [CAMediaTimingFunction functionWithControlPoints:0.42f :0.0f :1.0f :1.0f];
  if (name == "ease-out")    return [CAMediaTimingFunction functionWithControlPoints:0.0f :0.0f :0.58f :1.0f];
  if (name == "ease-in-out") return [CAMediaTimingFunction functionWithControlPoints:0.42f :0.0f :0.58f :1.0f];
  return [CAMediaTimingFunction functionWithControlPoints:kMercury[0] :kMercury[1]
                                                        :kMercury[2] :kMercury[3]];
}

static NSString* EasingLabel(const Frame& f) {
  if (f.hasBezier) {
    return [NSString stringWithFormat:@"[%g,%g,%g,%g]", f.bezier[0], f.bezier[1], f.bezier[2], f.bezier[3]];
  }
  if (f.hasEasing) return [NSString stringWithUTF8String:f.easingName.c_str()];
  return @"default(mercury)";
}

static const int kMaxFrames = 16;

static Napi::Value AnimateShape(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  const char* step = "thread";
  if (![NSThread isMainThread]) return Fail(env, step, @"not on the macOS main thread");

  @autoreleasepool {
    @try {
      step = "attach";
      if (!g_container) return Fail(env, step, @"run attach() first");
      step = "args";
      if (info.Length() < 1 || !info[0].IsObject()) return Fail(env, step, @"animateShape needs an object");
      Napi::Object opts = info[0].As<Napi::Object>();

      double ms = opts.Has("ms") ? opts.Get("ms").ToNumber().DoubleValue() : 620;
      if (!std::isfinite(ms) || ms < 0) ms = 0;
      if (ms > 60000) ms = 60000;

      step = "frames";
      if (!opts.Has("frames") || !opts.Get("frames").IsArray()) {
        return Fail(env, step, @"`frames` must be an array");
      }
      Napi::Array fa = opts.Get("frames").As<Napi::Array>();
      const uint32_t n = fa.Length();
      if (n < 2) return Fail(env, step, @"need at least 2 key frames");
      if (n > kMaxFrames) {
        return Fail(env, step, [NSString stringWithFormat:@"too many key frames (%u > %d)", n, kMaxFrames]);
      }

      std::vector<Frame> frames;
      frames.reserve(n);
      double prevAt = -1.0;
      for (uint32_t i = 0; i < n; i++) {
        Napi::Value ev = fa.Get(i);
        if (!ev.IsObject()) {
          return Fail(env, step, [NSString stringWithFormat:@"frame %u is not an object", i]);
        }
        Napi::Object fo = ev.As<Napi::Object>();
        Frame f;
        f.at = fo.Has("at") ? fo.Get("at").ToNumber().DoubleValue() : 0;
        if (!std::isfinite(f.at) || f.at < 0 || f.at > 1) {
          return Fail(env, step, [NSString stringWithFormat:@"frame %u `at` is not in [0,1]", i]);
        }
        if (f.at <= prevAt) {
          return Fail(env, step, [NSString stringWithFormat:@"frame %u `at` is not strictly increasing", i]);
        }
        prevAt = f.at;
        if (i == 0 && f.at != 0.0) {
          return Fail(env, step, @"first frame `at` must be exactly 0 (CA requires keyTimes[0]==0 — unlike Windows, which uses an ABSENT frame 0 to resume from the live value)");
        }
        if (i + 1 == n && f.at != 1.0) {
          return Fail(env, step, @"last frame `at` must be exactly 1");
        }
        f.x = fo.Has("x") ? fo.Get("x").ToNumber().DoubleValue() : 0;
        f.y = fo.Has("y") ? fo.Get("y").ToNumber().DoubleValue() : 0;
        f.w = fo.Has("w") ? fo.Get("w").ToNumber().DoubleValue() : 0;
        f.h = fo.Has("h") ? fo.Get("h").ToNumber().DoubleValue() : 0;
        if (fo.Has("radius") && fo.Get("radius").IsObject()) {
          return Fail(env, "radius", [NSString stringWithFormat:
              @"frame %u has a per-corner radius object — CALayer.cornerRadius is UNIFORM. "
               "Per-corner radii need a CAShapeLayer path, which CA cannot interpolate safely "
               "(see the README's ruled-out list).", i]);
        }
        f.radius = fo.Has("radius") ? fo.Get("radius").ToNumber().DoubleValue() : 0;
        if (!std::isfinite(f.x) || !std::isfinite(f.y) || !std::isfinite(f.w) ||
            !std::isfinite(f.h) || !std::isfinite(f.radius)) {
          return Fail(env, step, [NSString stringWithFormat:@"frame %u has a non-finite number", i]);
        }
        if (!(f.w > 0) || !(f.h > 0)) {
          return Fail(env, step, [NSString stringWithFormat:@"frame %u has a zero/negative size", i]);
        }
        if (fo.Has("easing")) {
          Napi::Value evv = fo.Get("easing");
          if (evv.IsString()) {
            f.easingName = evv.ToString().Utf8Value();
            f.hasEasing = true;
          } else if (evv.IsArray()) {
            Napi::Array ea = evv.As<Napi::Array>();
            if (ea.Length() >= 4) {
              bool good = true;
              float cp[4];
              for (uint32_t j = 0; j < 4; j++) {
                Napi::Value nv = ea.Get(j);
                if (!nv.IsNumber()) { good = false; break; }
                double d = nv.ToNumber().DoubleValue();
                if (!std::isfinite(d)) { good = false; break; }
                cp[j] = (float)d;
              }
              if (good) {
                for (int j = 0; j < 4; j++) f.bezier[j] = cp[j];
                f.hasBezier = true;
                f.hasEasing = true;
              }
            }
          }
        }
        frames.push_back(f);
      }

      step = "build";
      const size_t N = frames.size();
      const CGFloat containerH = g_container.bounds.size.height;

      NSMutableArray<NSValue*>*  vBounds   = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<NSValue*>*  vPos      = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<NSNumber*>* vRad      = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<NSNumber*>* keyTimes  = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<CAMediaTimingFunction*>* timing = [NSMutableArray arrayWithCapacity:N - 1];
      NSMutableArray<NSString*>* easeNames = [NSMutableArray arrayWithCapacity:N - 1];

      CGRect last = CGRectZero;
      CGFloat lastRad = 0;
      for (size_t i = 0; i < N; i++) {
        const Frame& f = frames[i];
        CGRect r = ToAppKit(f.x, f.y, f.w, f.h, containerH);
        CGFloat rad = ClampRadius(f.radius, r.size);
        [vBounds addObject:[NSValue valueWithSize:r.size]];
        [vPos addObject:[NSValue valueWithPoint:NSMakePoint(CGRectGetMidX(r), CGRectGetMidY(r))]];
        [vRad addObject:@(rad)];
        [keyTimes addObject:@(f.at)];
        last = r;
        lastRad = rad;
      }

      for (size_t i = 0; i + 1 < N; i++) {
        [timing addObject:TimingFor(frames[i + 1])];
        [easeNames addObject:EasingLabel(frames[i + 1])];
      }

      NSString* keys[3] = { @"bounds.size", @"position", @"cornerRadius" };
      NSArray* vals[3]  = { vBounds, vPos, vRad };
      id dests[3] = {
        [NSValue valueWithSize:last.size],
        [NSValue valueWithPoint:NSMakePoint(CGRectGetMidX(last), CGRectGetMidY(last))],
        @(lastRad),
      };

      NSMutableArray<NSString*>* submitted = [NSMutableArray array];
      NSMutableArray<NSString*>* refused   = [NSMutableArray array];
      g_generation++;

      step = "commit";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];

      for (int i = 0; i < 3; i++) {
        @try {
          if (!g_mask) {
            [refused addObject:[NSString stringWithFormat:@"%@ (no mask layer in maskMode `%@`)", keys[i], g_maskMode]];
            continue;
          }
          CAKeyframeAnimation* a = [CAKeyframeAnimation animationWithKeyPath:keys[i]];
          a.values = vals[i];
          a.keyTimes = keyTimes;
          a.timingFunctions = timing;
          a.calculationMode = kCAAnimationLinear;
          a.duration = ms / 1000.0;
          a.removedOnCompletion = YES;
          a.fillMode = kCAFillModeRemoved;
          [g_mask addAnimation:a forKey:keys[i]];
          [submitted addObject:keys[i]];
        } @catch (NSException* e) {
          [refused addObject:[NSString stringWithFormat:@"%@(%@)", keys[i], e.reason ?: e.name]];
        }
        @try {
          if (g_mask) [g_mask setValue:dests[i] forKeyPath:keys[i]];
        } @catch (NSException*) {}
      }

      [CATransaction commit];

      g_shape = last;
      g_radius = lastRad;

      Napi::Object o = Napi::Object::New(env);
      if (submitted.count == 0) {
        o = Fail(env, "animate", [NSString stringWithFormat:
            @"no property accepted an animation (maskMode `%@` has no animatable mask layer)", g_maskMode]);
        SetB(o, "settledToLastFrame", true);
      } else {
        SetB(o, "ok", true);
        SetB(o, "settledToLastFrame", true);
        SetS(o, "verdict", @"SUBMITTED — this does NOT prove motion. Call probe() mid-flight to measure it, and blockMain() to prove the render server owns it.");
      }
      SetN(o, "ms", ms);
      SetN(o, "frameCount", (double)N);
      Napi::Object counts = Napi::Object::New(env);
      SetN(counts, "values", (double)N);
      SetN(counts, "keyTimes", (double)N);
      SetN(counts, "timingFunctions", (double)(N - 1));
      o.Set("counts", counts);
      SetS(o, "calculationMode", @"linear");
      Napi::Array an = Napi::Array::New(env, submitted.count);
      for (NSUInteger i = 0; i < submitted.count; i++) an.Set((uint32_t)i, Napi::String::New(env, submitted[i].UTF8String));
      o.Set("submittedProps", an);
      Napi::Array rf = Napi::Array::New(env, refused.count);
      for (NSUInteger i = 0; i < refused.count; i++) rf.Set((uint32_t)i, Napi::String::New(env, refused[i].UTF8String));
      o.Set("refusedProps", rf);
      Napi::Array kt = Napi::Array::New(env, (uint32_t)N);
      for (size_t i = 0; i < N; i++) kt.Set((uint32_t)i, Napi::Number::New(env, frames[i].at));
      o.Set("keyTimes", kt);
      Napi::Array en = Napi::Array::New(env, easeNames.count);
      for (NSUInteger i = 0; i < easeNames.count; i++) en.Set((uint32_t)i, Napi::String::New(env, easeNames[i].UTF8String));
      o.Set("easingPerInterval", en);
      AddCommon(o, g_container.window, g_container.superview);
      return o;

    } @catch (NSException* e) {
      return Fail(env, step, [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"(no reason)"]);
    } @catch (...) {
      return Fail(env, step, @"C++ exception");
    }
  }
}

// ── reassert() — the highest-value diagnostic in the module ────────────────
static Napi::Value Reassert(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  @autoreleasepool {
    @try {
      if (!g_container) return Fail(env, "attach", @"run attach() first");
      NSWindow* win = g_container.window;
      NSView* content = win ? win.contentView : nil;
      NSMutableArray<NSString*>* repaired = [NSMutableArray array];

      [CATransaction begin];
      [CATransaction setDisableActions:YES];

      if (content && g_container.superview != content) {
        [content addSubview:g_container
                positioned:(g_attachedAbove ? NSWindowAbove : NSWindowBelow)
                relativeTo:nil];
        [repaired addObject:@"superview"];
      }
      if (content && !g_attachedAbove) {
        NSUInteger idx = [content.subviews indexOfObject:g_container];
        if (idx != NSNotFound && idx != 0) {
          [g_container removeFromSuperview];
          [content addSubview:g_container positioned:NSWindowBelow relativeTo:nil];
          [repaired addObject:@"subviewIndex"];
        }
      }
      if (content && !CGRectEqualToRect(g_container.frame, content.bounds)) {
        g_container.frame = content.bounds;
        [repaired addObject:@"frame"];
      }
      if (g_vev && g_vev.superview != g_container) {
        [g_container addSubview:g_vev];
        g_vev.frame = g_container.bounds;
        [repaired addObject:@"effectViewSuperview"];
      }
      if (g_mask) {
        if ([g_maskMode isEqualToString:@"layerMask"] && g_vev && g_vev.layer.mask != g_mask) {
          g_vev.layer.mask = g_mask;
          [repaired addObject:@"maskIdentity"];
        } else if ([g_maskMode isEqualToString:@"containerMask"] && g_container.layer.mask != g_mask) {
          g_container.layer.mask = g_mask;
          [repaired addObject:@"containerMaskIdentity"];
        }
        const CGFloat want = win ? win.backingScaleFactor : 1.0;
        if (g_mask.contentsScale != want) {
          g_mask.contentsScale = want;
          [repaired addObject:@"contentsScale"];
        }
      }
      if (g_vev && g_vev.state != NSVisualEffectStateActive) {
        g_vev.state = NSVisualEffectStateActive;
        [repaired addObject:@"state"];
      }

      [CATransaction commit];

      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      Napi::Array rp = Napi::Array::New(env, repaired.count);
      for (NSUInteger i = 0; i < repaired.count; i++) rp.Set((uint32_t)i, Napi::String::New(env, repaired[i].UTF8String));
      o.Set("repaired", rp);
      if (repaired.count == 0) {
        SetS(o, "note", @"nothing to repair. If the glass is STILL dead, the private backdrop is what broke — only rebuild() cures that, and it is not observable from here.");
      }
      AddCommon(o, win, content);
      return o;
    } @catch (NSException* e) {
      return Fail(env, "reassert", [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, "reassert", @"C++ exception"); }
  }
}

static Napi::Value Rebuild(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  @autoreleasepool {
    @try {
      if (!g_container) return Fail(env, "attach", @"run attach() first");
      if (!g_vev) return Fail(env, "vibrancy", @"no effect view — run useVibrancy() first");
      NSWindow* win = g_container.window;

      const NSVisualEffectMaterial mat = g_vev.material;
      const NSVisualEffectBlendingMode blend = g_vev.blendingMode;
      NSAppearance* app = g_vev.appearance;
      const CGRect shape = CGRectIsNull(g_shape) ? g_container.bounds : g_shape;
      const CGFloat rad = g_radius;

      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      ClearAllMasks();
      [g_vev removeFromSuperview];
      g_vev = nil;

      g_vev = [[NSVisualEffectView alloc] initWithFrame:g_container.bounds];
      g_vev.blendingMode = blend;
      g_vev.material = mat;
      g_vev.state = NSVisualEffectStateActive;
      g_vev.appearance = app;
      g_vev.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      g_vev.wantsLayer = YES;
      [g_container addSubview:g_vev];
      g_vev.frame = g_container.bounds;
      BuildMask(win, shape, rad);
      [CATransaction commit];

      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetS(o, "note", @"fresh effect view, same material/blending/shape. This is the macOS twin of setVibrancy(null) then setVibrancy('hud').");
      AddCommon(o, win, g_container.superview);
      return o;
    } @catch (NSException* e) {
      return Fail(env, "rebuild", [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, "rebuild", @"C++ exception"); }
  }
}

static Napi::Value Probe(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  @autoreleasepool {
    @try {
      if (!g_mask) {
        return Fail(env, "mask", [NSString stringWithFormat:
            @"no mask layer to probe (maskMode `%@`)", g_maskMode]);
      }
      CALayer* pres = (CALayer*)[g_mask presentationLayer];
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetB(o, "hasPresentation", pres != nil);
      if (!pres) {
        SetS(o, "note", @"presentationLayer is nil — the layer is not in a live render tree, so nothing is being drawn. That is itself the finding.");
      }
      CALayer* src = pres ?: g_mask;
      Napi::Object live = Napi::Object::New(env);
      SetN(live, "w", src.bounds.size.width);
      SetN(live, "h", src.bounds.size.height);
      SetN(live, "posX", src.position.x);
      SetN(live, "posY", src.position.y);
      SetN(live, "cornerRadius", src.cornerRadius);
      o.Set("live", live);
      Napi::Object model = Napi::Object::New(env);
      SetN(model, "w", g_mask.bounds.size.width);
      SetN(model, "h", g_mask.bounds.size.height);
      SetN(model, "posX", g_mask.position.x);
      SetN(model, "posY", g_mask.position.y);
      SetN(model, "cornerRadius", g_mask.cornerRadius);
      o.Set("model", model);
      Napi::Array keys = Napi::Array::New(env, g_mask.animationKeys.count);
      for (NSUInteger i = 0; i < g_mask.animationKeys.count; i++) {
        keys.Set((uint32_t)i, Napi::String::New(env, [g_mask.animationKeys[i] UTF8String]));
      }
      o.Set("runningAnimations", keys);
      return o;
    } @catch (NSException* e) {
      return Fail(env, "probe", [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, "probe", @"C++ exception"); }
  }
}

static Napi::Value BlockMain(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  double ms = info.Length() > 0 && info[0].IsNumber() ? info[0].As<Napi::Number>().DoubleValue() : 400;
  if (!std::isfinite(ms) || ms < 0) ms = 0;
  if (ms > 3000) ms = 3000;
  const NSTimeInterval start = [NSDate timeIntervalSinceReferenceDate];
  while ([NSDate timeIntervalSinceReferenceDate] - start < ms / 1000.0) { }
  Napi::Object o = Napi::Object::New(env);
  SetB(o, "ok", true);
  SetN(o, "blockedMs", ([NSDate timeIntervalSinceReferenceDate] - start) * 1000.0);
  SetS(o, "note", @"main thread was frozen for the duration. If the glass kept moving, the RENDER SERVER owns the morph — which is the entire point. If it froze, it does not.");
  return o;
}

static Napi::Value Diagnostics(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  @autoreleasepool {
    @try {
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetB(o, "attached", g_container != nil);
      SetB(o, "hasEffectView", g_vev != nil);
      SetS(o, "osVersion", NSProcessInfo.processInfo.operatingSystemVersionString);
#if defined(__aarch64__)
      SetS(o, "addonArch", @"arm64");
#elif defined(__x86_64__)
      SetS(o, "addonArch", @"x64");
#else
      SetS(o, "addonArch", @"(unknown)");
#endif
      if (g_vev) {
        SetS(o, "materialName", MaterialName(g_vev.material));
        SetS(o, "stateName", g_vev.state == NSVisualEffectStateActive ? @"active"
                           : g_vev.state == NSVisualEffectStateInactive ? @"inactive" : @"follows");
        SetS(o, "appearance", g_vev.effectiveAppearance.name);
      }
      if (g_mask) {
        SetN(o, "maskContentsScale", g_mask.contentsScale);
        SetN(o, "maskAnimationCount", (double)g_mask.animationKeys.count);
      }
      AddCommon(o, g_container ? g_container.window : nil, g_container ? g_container.superview : nil);
      return o;
    } @catch (NSException* e) {
      return Fail(env, "diagnostics", [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, "diagnostics", @"C++ exception"); }
  }
}

static Napi::Value Detach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  @autoreleasepool {
    @try {
      const bool was = (g_container != nil);
      DetachInternal();
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetB(o, "wasAttached", was);
      return o;
    } @catch (NSException* e) {
      return Fail(env, "detach", [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, "detach", @"C++ exception"); }
  }
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("attach",       Napi::Function::New(env, Attach));
  exports.Set("useVibrancy",  Napi::Function::New(env, UseVibrancy));
  exports.Set("paintMagenta", Napi::Function::New(env, PaintMagenta));
  exports.Set("maskMode",     Napi::Function::New(env, MaskMode));
  exports.Set("setShape",     Napi::Function::New(env, SetShape));
  exports.Set("animateShape", Napi::Function::New(env, AnimateShape));
  exports.Set("probe",        Napi::Function::New(env, Probe));
  exports.Set("blockMain",    Napi::Function::New(env, BlockMain));
  exports.Set("reassert",     Napi::Function::New(env, Reassert));
  exports.Set("rebuild",      Napi::Function::New(env, Rebuild));
  exports.Set("diagnostics",  Napi::Function::New(env, Diagnostics));
  exports.Set("detach",       Napi::Function::New(env, Detach));
  return exports;
}

NODE_API_MODULE(vibrancy_spike, Init)
