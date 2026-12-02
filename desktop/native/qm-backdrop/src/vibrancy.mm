
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

#include <napi.h>

#include <algorithm>
#include <dlfcn.h>
#include <cmath>
#include <cstring>
#include <map>
#include <string>
#include <vector>

constexpr uint32_t kShapeApiVersion = 2;
constexpr int kMaxKeyFrames = 16;
static const float kMercury[4] = { 0.34f, 1.3f, 0.5f, 1.0f };

@interface QMMaskHost : NSView
@end

@implementation QMMaskHost
- (NSView*)hitTest:(NSPoint)point { return nil; }
- (BOOL)acceptsFirstMouse:(NSEvent*)event { return NO; }
- (BOOL)isFlipped { return NO; }
@end

struct Backdrop {
  QMMaskHost*         container = nil;
  NSVisualEffectView* vev       = nil;
  NSView*             glass     = nil;
  CGFloat             glassTint[4] = {0, 0, 0, 0};
  bool                hasGlassTint = false;
  CALayer*            mask      = nil;
  CGRect              shape     = CGRectNull;
  CGFloat             radius    = 24.0;
  bool                material  = false;
  NSVisualEffectMaterial mat    = NSVisualEffectMaterialHUDWindow;
  bool                maskOnContainer = false;
  bool                glassFit  = false;
  CALayer*            tint      = nil;
  CGFloat             tintRGBA[4] = {0, 0, 0, 0};
  bool                hasTint   = false;
  CALayer*            rim       = nil;
  bool                rimWanted = false;
  float               rimOpacity = 0;
  CALayer*            rimDark   = nil;
  double              rimLight  = 0.36;
  double              rimDarkA  = 0.22;
  double              rimGlow   = 0.9;
  double              rimGlowRadius = 6.0;
  double              rimGlowOffset = 1.0;
};

static std::map<uintptr_t, Backdrop> g_windows;

static void SetS(Napi::Object& o, const char* k, NSString* v) {
  o.Set(k, Napi::String::New(o.Env(), v ? v.UTF8String : ""));
}
static void SetN(Napi::Object& o, const char* k, double v) {
  o.Set(k, Napi::Number::New(o.Env(), v));
}
static void SetB(Napi::Object& o, const char* k, bool v) {
  o.Set(k, Napi::Boolean::New(o.Env(), v));
}
static Napi::Object& Fail(Napi::Object& out, const char* step, const std::string& reason) {
  SetB(out, "ok", false);
  out.Set("failedStep", Napi::String::New(out.Env(), std::string(step)));
  out.Set("reason", Napi::String::New(out.Env(), reason));
  return out;
}
static Napi::Object FailNew(Napi::Env env, const char* step, NSString* reason) {
  Napi::Object o = Napi::Object::New(env);
  return Fail(o, step, reason ? std::string(reason.UTF8String) : std::string("(none)"));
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

static Backdrop* Find(const Napi::Value& handle, NSWindow** winOut, NSString** why) {
  NSView* borrowed = ViewFromBuffer(handle, why);
  if (!borrowed) return nullptr;
  NSWindow* win = borrowed.window;
  if (!win) { *why = @"NSView has no window"; return nullptr; }
  if (winOut) *winOut = win;
  auto it = g_windows.find((uintptr_t)(__bridge void*)win);
  if (it == g_windows.end()) { *why = @"not attached"; return nullptr; }
  return &it->second;
}

static inline CGRect ToAppKit(double x, double y, double w, double h, CGFloat containerH) {
  return CGRectMake(x, containerH - y - h, w, h);
}

static inline CGFloat ClampRadius(CGFloat r, CGSize s) {
  const CGFloat ceiling = MIN(s.width, s.height) / 2.0;
  if (!(r > 0)) return 0;
  return MIN(r, ceiling);
}

struct RadiusSpec {
  double value = 0;
  bool percent = false;
  bool collapsed = false;
  std::string collapseNote;
};

static bool ParseOneRadius(const Napi::Value& v, double* out, bool* percent, std::string* err) {
  if (v.IsNumber()) {
    double d = v.As<Napi::Number>().DoubleValue();
    if (!std::isfinite(d)) { *err = "radius is not finite"; return false; }
    if (d < 0) { *err = "radius is negative"; return false; }
    *out = d; *percent = false; return true;
  }
  if (v.IsString()) {
    std::string s = v.As<Napi::String>().Utf8Value();
    size_t pct = s.find('%');
    if (pct == std::string::npos) { *err = "radius string is not a '50%' form"; return false; }
    try {
      double d = std::stod(s.substr(0, pct));
      if (!std::isfinite(d) || d < 0) { *err = "radius percent is not a non-negative number"; return false; }
      *out = d; *percent = true; return true;
    } catch (...) { *err = "radius string is not a '50%' form"; return false; }
  }
  *err = "radius is not a number or a '50%' string";
  return false;
}

static bool ParseRadius(const Napi::Value& v, RadiusSpec* spec, std::string* err) {
  if (v.IsUndefined() || v.IsNull()) { spec->value = 0; return true; }
  if (v.IsObject() && !v.IsString() && !v.IsNumber() && !v.IsArray()) {
    Napi::Object o = v.As<Napi::Object>();
    const char* corners[4] = { "tl", "tr", "bl", "br" };
    double vals[4] = { 0, 0, 0, 0 };
    bool pcts[4] = { false, false, false, false };
    int seen = 0;
    for (int i = 0; i < 4; i++) {
      if (!o.Has(corners[i])) continue;
      if (!ParseOneRadius(o.Get(corners[i]), &vals[i], &pcts[i], err)) {
        *err = std::string("`radius.") + corners[i] + "`: " + *err;
        return false;
      }
      seen++;
    }
    if (seen == 0) { *err = "`radius` object has none of tl/tr/bl/br"; return false; }
    int best = 0;
    for (int i = 1; i < 4; i++) if (vals[i] > vals[best]) best = i;
    spec->value = vals[best];
    spec->percent = pcts[best];
    bool uniform = true;
    for (int i = 1; i < 4; i++) if (vals[i] != vals[0] || pcts[i] != pcts[0]) uniform = false;
    if (!uniform) {
      spec->collapsed = true;
      spec->collapseNote = "per-corner radii collapsed to the largest — CALayer.cornerRadius is uniform "
                           "(the Windows clip has four; this one does not)";
    }
    return true;
  }
  bool pct = false;
  if (!ParseOneRadius(v, &spec->value, &pct, err)) return false;
  spec->percent = pct;
  return true;
}

static CGFloat ResolveRadius(const RadiusSpec& spec, CGSize size) {
  const CGFloat ceiling = MIN(size.width, size.height) / 2.0;
  const double raw = spec.percent ? (ceiling * 2.0) * (spec.value / 100.0) : spec.value;
  return ClampRadius((CGFloat)raw, size);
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

static void DropTint(Backdrop& b) {
  if (b.tint) { [b.tint removeFromSuperlayer]; b.tint = nil; }
}

static CALayer* RimHost(Backdrop& b) {
  if (b.maskOnContainer) return b.container ? b.container.layer : nil;
  return b.vev ? b.vev.layer : nil;
}

static void DropRim(Backdrop& b) {
  if (b.rim) { [b.rim removeFromSuperlayer]; b.rim = nil; }
  if (b.rimDark) { [b.rimDark removeFromSuperlayer]; b.rimDark = nil; }
}

static inline CGSize RimInsetSize(CGSize s) {
  return CGSizeMake(MAX(s.width - 2.0, 0.0), MAX(s.height - 2.0, 0.0));
}
static inline CGFloat RimInsetRadius(CGFloat r) { return MAX(r - 1.0, 0.0); }

static void SyncRimToMask(Backdrop& b) {
  if (!b.mask) return;
  if (b.rimDark) {
    b.rimDark.bounds = b.mask.bounds;
    b.rimDark.position = b.mask.position;
    b.rimDark.cornerRadius = b.mask.cornerRadius;
  }
  if (b.rim) {
    const CGRect mb = b.mask.bounds;
    b.rim.bounds = CGRectMake(0, 0, RimInsetSize(mb.size).width, RimInsetSize(mb.size).height);
    b.rim.position = b.mask.position;
    b.rim.cornerRadius = RimInsetRadius(b.mask.cornerRadius);
  }
}

static void ApplyRimStyle(Backdrop& b) {
  if (b.rimDark) {
    b.rimDark.borderColor = [NSColor colorWithSRGBRed:0 green:0 blue:0 alpha:b.rimDarkA].CGColor;
  }
  if (b.rim) {
    b.rim.borderColor = [NSColor colorWithSRGBRed:1 green:1 blue:1 alpha:b.rimLight].CGColor;
    b.rim.shadowColor = [NSColor whiteColor].CGColor;
    b.rim.shadowOpacity = (float)b.rimGlow;
    b.rim.shadowRadius = b.rimGlowRadius / 2.0;
    b.rim.shadowOffset = CGSizeMake(0, -b.rimGlowOffset);
  }
}

static CALayer* NewRimLayer(Backdrop& b, CALayer* host) {
  CALayer* l = [CALayer layer];
  l.actions = @{ @"bounds": [NSNull null], @"position": [NSNull null],
                 @"cornerRadius": [NSNull null], @"opacity": [NSNull null],
                 @"borderWidth": [NSNull null], @"borderColor": [NSNull null],
                 @"shadowOpacity": [NSNull null], @"hidden": [NSNull null] };
  l.anchorPoint = CGPointMake(0.5, 0.5);
  l.borderWidth = 1.0;
  l.opacity = b.rimOpacity;
  [host addSublayer:l];
  return l;
}

static void EnsureRimLayer(Backdrop& b, NSWindow* win) {
  if (!b.rimWanted) return;
  CALayer* host = RimHost(b);
  if (!host || !b.mask) { DropRim(b); return; }
  if (!b.rim || !b.rimDark || b.rim.superlayer != host || b.rimDark.superlayer != host) {
    DropRim(b);
    b.rimDark = NewRimLayer(b, host);
    b.rimDark.zPosition = 10001;
    b.rim = NewRimLayer(b, host);
    b.rim.zPosition = 10002;
    ApplyRimStyle(b);
    SyncRimToMask(b);
    for (NSString* key in [b.mask animationKeys] ?: @[]) {
      CAAnimation* a = [b.mask animationForKey:key];
      if (a) [b.rimDark addAnimation:a forKey:key];
    }
  } else {
    SyncRimToMask(b);
  }
  const CGFloat cs = win ? win.backingScaleFactor : 1.0;
  b.rim.contentsScale = cs;
  b.rimDark.contentsScale = cs;
}

static void EnsureTintLayer(Backdrop& b) {
  CALayer* host = b.vev ? b.vev.layer : ((b.glass && b.container) ? b.container.layer : nil);
  if (!host) { return; }
  if (!b.hasTint || b.tintRGBA[3] <= 0.0) {
    DropTint(b);
    return;
  }
  if (!b.tint || b.tint.superlayer != host) {
    if (b.tint) [b.tint removeFromSuperlayer];
    b.tint = [CALayer layer];
    b.tint.actions = @{ @"bounds": [NSNull null], @"position": [NSNull null],
                        @"frame": [NSNull null], @"backgroundColor": [NSNull null],
                        @"hidden": [NSNull null] };
    b.tint.zPosition = 10000;
    b.tint.autoresizingMask = kCALayerWidthSizable | kCALayerHeightSizable;
    [host addSublayer:b.tint];
  }
  b.tint.frame = host.bounds;
  b.tint.backgroundColor = [NSColor colorWithSRGBRed:b.tintRGBA[0]
                                               green:b.tintRGBA[1]
                                                blue:b.tintRGBA[2]
                                               alpha:b.tintRGBA[3]].CGColor;
}

static void ClearMasks(Backdrop& b) {
  if (b.vev) { b.vev.layer.mask = nil; b.vev.maskImage = nil; }
  if (b.container) b.container.layer.mask = nil;
  b.mask = nil;
  b.maskOnContainer = false;
}

static const CGFloat kGlassRimBleed = 32.0;
static CGRect GlassFrame(Backdrop& b) {
  return CGRectInset(b.container.bounds, -kGlassRimBleed, -kGlassRimBleed);
}

static void FitGlass(Backdrop& b) {
  if (!b.glass || !b.container) return;
  const bool fit = b.glassFit && !CGRectIsNull(b.shape) && b.shape.size.width > 1 && b.shape.size.height > 1;
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  const CGRect want = fit ? b.shape : GlassFrame(b);
  if (!CGRectEqualToRect(b.glass.frame, want)) b.glass.frame = want;
  b.glass.autoresizingMask = fit ? NSViewNotSizable : (NSViewWidthSizable | NSViewHeightSizable);
  if ([b.glass respondsToSelector:NSSelectorFromString(@"setCornerRadius:")]) {
    @try { [b.glass setValue:@(fit ? b.radius : 0.0) forKey:@"cornerRadius"]; } @catch (NSException*) {}
  }
  [CATransaction commit];
}

// Apply b.glassTint to the glass view. tintColor is public NSGlassEffectView
static void ApplyGlassTint(Backdrop& b) {
  if (!b.glass) return;
  if (![b.glass respondsToSelector:NSSelectorFromString(@"setTintColor:")]) return;
  NSColor* c = b.hasGlassTint
      ? [NSColor colorWithSRGBRed:b.glassTint[0] green:b.glassTint[1] blue:b.glassTint[2] alpha:b.glassTint[3]]
      : nil;
  [b.glass setValue:c forKey:@"tintColor"];
}

static int SetSDFOpacity(CALayer* l, float op, int depth) {
  if (!l || depth > 10) return 0;
  int n = 0;
  if ([NSStringFromClass(l.class) isEqualToString:@"CASDFLayer"]) {
    [l removeAnimationForKey:@"opacity"];
    l.opacity = op;
    n++;
  }
  for (CALayer* sub in l.sublayers) n += SetSDFOpacity(sub, op, depth + 1);
  return n;
}
struct LookPin {
  id          obs[8]  = {nil, nil, nil, nil, nil, nil, nil, nil};
  NSColor*    savedBg = nil;
  NSView*     dockShot = nil;
  bool        dockShotReady = false;
  bool        miniPending = false;
  float       opacity = 1.0f;
  NSMapTable* snaps   = nil;
  int         captures = 0;
  int         restores = 0;
  bool        activeLook = false;
};
static std::map<uintptr_t, LookPin> g_lookPins;
static NSArray* g_lastRecipe = nil;

static void CollectBackdrops(CALayer* l, NSMutableArray* out, int depth) {
  if (!l || depth > 10) return;
  if ([NSStringFromClass(l.class) isEqualToString:@"CABackdropLayer"]) [out addObject:l];
  for (CALayer* sub in l.sublayers) CollectBackdrops(sub, out, depth + 1);
}
static NSArray* SnapshotFilters(CALayer* l) {
  NSMutableArray* fs = [NSMutableArray array];
  for (id f in l.filters) {
    NSMutableDictionary* d = [NSMutableDictionary dictionary];
    @try {
      if ([f respondsToSelector:NSSelectorFromString(@"inputKeys")]) {
        for (id k in [f valueForKey:@"inputKeys"]) {
          if (![k isKindOfClass:NSString.class]) continue;
          id v = nil;
          @try { v = [f valueForKey:k]; } @catch (NSException*) {}
          if (v) d[k] = v;
        }
      }
    } @catch (NSException*) {}
    [fs addObject:d];
  }
  return fs;
}
static bool RestoreFilters(CALayer* l, NSArray* snap) {
  NSArray* cur = l.filters;
  if (!cur || cur.count != snap.count) return false;
  for (NSString* k in [l.animationKeys copy]) {
    if ([k hasPrefix:@"filters"]) [l removeAnimationForKey:k];
  }
  NSMutableArray* next = [NSMutableArray arrayWithCapacity:cur.count];
  for (NSUInteger i = 0; i < cur.count; i++) {
    id f = cur[i];
    id fc = [f conformsToProtocol:@protocol(NSCopying)] ? [f copy] : f;
    NSDictionary* d = snap[i];
    for (NSString* k in d) {
      @try { [fc setValue:d[k] forKey:k]; } @catch (NSException*) {}
    }
    [next addObject:fc];
  }
  l.filters = next;
  return true;
}

static bool WentFlat(NSArray* bds, NSArray* snap) {
  for (NSUInteger i = 0; i < bds.count && i < snap.count; i++) {
    id f = ((CALayer*)bds[i]).filters.firstObject;
    NSArray* held = snap[i];
    NSDictionary* d = held.count ? held[0] : nil;
    id live = nil;
    @try { live = f ? [f valueForKey:@"inputOuterRefractionAmount"] : nil; } @catch (NSException*) {}
    id want = d[@"inputOuterRefractionAmount"];
    if ([live isKindOfClass:NSNumber.class] && [want isKindOfClass:NSNumber.class]
        && [live doubleValue] == 0 && [want doubleValue] > 0) return true;
  }
  return false;
}

static void LookForGlass(NSView* glass, LookPin& p, bool inDesiredState, bool allowCapture) {
  SetSDFOpacity(glass.layer, p.opacity, 0);
  NSMutableArray* bds = [NSMutableArray array];
  CollectBackdrops(glass.layer, bds, 0);
  if (!bds.count) return;
  if (!p.snaps) p.snaps = [NSMapTable weakToStrongObjectsMapTable];
  if (inDesiredState) {
    if (!allowCapture) return;
    NSMutableArray* snap = [NSMutableArray arrayWithCapacity:bds.count];
    for (CALayer* b in bds) [snap addObject:SnapshotFilters(b)];
    [p.snaps setObject:snap forKey:glass];
    g_lastRecipe = snap;
    p.captures++;
  } else {
    NSArray* snap = [p.snaps objectForKey:glass];
    if (!snap) snap = g_lastRecipe;
    if (!snap || snap.count != bds.count) return;
    if (p.activeLook && !WentFlat(bds, snap)) return;
    for (NSUInteger i = 0; i < bds.count; i++) {
      if (RestoreFilters(bds[i], snap[i])) p.restores++;
    }
  }
}

static int PinLookInView(NSView* v, LookPin& p, bool inDesiredState, bool allowCapture, int depth, int* glassViews) {
  if (!v || depth > 8) return 0;
  Class glassCls = NSClassFromString(@"NSGlassEffectView");
  if (glassCls && [v isKindOfClass:glassCls]) {
    (*glassViews)++;
    LookForGlass(v, p, inDesiredState, allowCapture);
    return 1;
  }
  int n = 0;
  for (NSView* sub in v.subviews) n += PinLookInView(sub, p, inDesiredState, allowCapture, depth + 1, glassViews);
  return n;
}
static int ApplyLook(NSWindow* win, LookPin& p, bool allowCapture, int* glassViews) {
  if (!win) return 0;
  const bool focused = win.isKeyWindow && NSApp.isActive;
  const bool inDesired = p.opacity >= 0.5f ? focused : !focused;
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  int n = PinLookInView(win.contentView, p, inDesired, allowCapture, 0, glassViews);
  [CATransaction commit];
  return n;
}

static void UnwatchLook(uintptr_t key) {
  auto it = g_lookPins.find(key);
  if (it == g_lookPins.end()) return;
  for (auto& o : it->second.obs) {
    if (o) { [NSNotificationCenter.defaultCenter removeObserver:o]; o = nil; }
  }
  g_lookPins.erase(it);
}

static void WatchLook(NSWindow* win, float op) {
  const uintptr_t key = (uintptr_t)(__bridge void*)win;
  LookPin& p = g_lookPins[key];
  p.opacity = op;
  if (!p.obs[0]) {
    __weak NSWindow* weakWin = win;
    void (^repin)(NSNotification*) = ^(NSNotification* note) {
      (void)note;
      void (^pass)(bool) = ^(bool allowCapture) {
        NSWindow* w = weakWin;
        auto it = g_lookPins.find(key);
        if (!w || it == g_lookPins.end()) return;
        int gv = 0;
        ApplyLook(w, it->second, allowCapture, &gv);
      };
      auto later = [](double sec) { return dispatch_time(DISPATCH_TIME_NOW, (int64_t)(sec * NSEC_PER_SEC)); };
      dispatch_async(dispatch_get_main_queue(), ^{ pass(false); });
      dispatch_after(later(0.06), dispatch_get_main_queue(), ^{ pass(false); });
      dispatch_after(later(0.12), dispatch_get_main_queue(), ^{ pass(false); });
      dispatch_after(later(0.20), dispatch_get_main_queue(), ^{ pass(false); });
      dispatch_after(later(0.30), dispatch_get_main_queue(), ^{ pass(false); });
      dispatch_after(later(0.40), dispatch_get_main_queue(), ^{ pass(true); });
      dispatch_after(later(0.60), dispatch_get_main_queue(), ^{ pass(false); });
      dispatch_after(later(1.00), dispatch_get_main_queue(), ^{ pass(false); });
      dispatch_after(later(2.00), dispatch_get_main_queue(), ^{ pass(false); });
    };
    NSNotificationCenter* nc = NSNotificationCenter.defaultCenter;
    p.obs[0] = [nc addObserverForName:NSWindowDidBecomeKeyNotification object:win queue:nil usingBlock:repin];
    p.obs[1] = [nc addObserverForName:NSWindowDidResignKeyNotification object:win queue:nil usingBlock:repin];
    p.obs[2] = [nc addObserverForName:NSApplicationDidBecomeActiveNotification object:nil queue:nil usingBlock:repin];
    p.obs[3] = [nc addObserverForName:NSApplicationDidResignActiveNotification object:nil queue:nil usingBlock:repin];
    p.obs[4] = [nc addObserverForName:NSWindowWillCloseNotification object:win queue:nil usingBlock:^(NSNotification* n) {
      (void)n;
      UnwatchLook(key);
    }];
    p.obs[5] = [nc addObserverForName:NSWindowDidEndLiveResizeNotification object:win queue:nil usingBlock:^(NSNotification* n) {
      (void)n;
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.15 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        NSWindow* w = weakWin;
        auto it = g_lookPins.find(key);
        if (!w || it == g_lookPins.end()) return;
        int gv = 0;
        ApplyLook(w, it->second, false, &gv);
      });
    }];
  }
}

static NSHashTable* g_activeLookWins = nil;
static bool g_bypassKeySkip = false;
struct ImpKey {
  __unsafe_unretained Class c;
  SEL s;
  bool operator<(const ImpKey& o) const {
    const uintptr_t a = (uintptr_t)(__bridge void*)c, b = (uintptr_t)(__bridge void*)o.c;
    return a != b ? a < b : (uintptr_t)(void*)s < (uintptr_t)(void*)o.s;
  }
};
static std::map<ImpKey, IMP> g_origImps;
static std::map<std::string, long> g_activeAsks;
static NSMutableArray* g_activeOverridden = nil;

static bool InActiveLook(NSWindow* w) {
  return w && g_activeLookWins && [g_activeLookWins containsObject:w];
}
static IMP OrigImpFor(id self, SEL sel) {
  for (Class c = object_getClass(self); c; c = class_getSuperclass(c)) {
    auto it = g_origImps.find({c, sel});
    if (it != g_origImps.end()) return it->second;
  }
  return nullptr;
}
static BOOL QMAppearsActive(id self, SEL sel) {
  if (InActiveLook((NSWindow*)self)) {
    g_activeAsks[sel_getName(sel)]++;
    return YES;
  }
  IMP orig = OrigImpFor(self, sel);
  return orig ? ((BOOL (*)(id, SEL))orig)(self, sel) : NO;
}
static bool ReallyFocused(NSWindow* w) { return w.isKeyWindow && NSApp.isActive; }
static void QMWindowChangedKeyState(id self, SEL sel) {
  NSWindow* w = [(NSView*)self window];
  if (!g_bypassKeySkip && InActiveLook(w) && !ReallyFocused(w)) {
    g_activeAsks["skipped _windowChangedKeyState"]++;
    return;
  }
  IMP orig = OrigImpFor(self, sel);
  if (orig) ((void (*)(id, SEL))orig)(self, sel);
}
static bool g_forceFocusedRefresh = false;
static BOOL QMForcedKey(id self, SEL sel) {
  if (g_forceFocusedRefresh && InActiveLook((NSWindow*)self)) {
    g_activeAsks[std::string("refresh ") + sel_getName(sel)]++;
    return YES;
  }
  IMP orig = OrigImpFor(self, sel);
  return orig ? ((BOOL (*)(id, SEL))orig)(self, sel) : NO;
}
static BOOL QMForcedAppActive(id self, SEL sel) {
  if (g_forceFocusedRefresh) {
    g_activeAsks[std::string("refresh NSApp.") + sel_getName(sel)]++;
    return YES;
  }
  IMP orig = OrigImpFor(self, sel);
  return orig ? ((BOOL (*)(id, SEL))orig)(self, sel) : NO;
}
static void OverrideSel(Class c, SEL sel, IMP imp, char want) {
  if (!c || g_origImps.count({c, sel})) return;
  Method m = class_getInstanceMethod(c, sel);
  if (!m) return;
  char rt[8] = {0};
  method_getReturnType(m, rt, sizeof rt);
  const bool ok = want == 'B' ? (rt[0] == 'B' || rt[0] == 'c') : rt[0] == want;
  if (!ok) return;
  IMP cur = method_getImplementation(m);
  if (cur == imp) return;
  if (class_addMethod(c, sel, imp, method_getTypeEncoding(m))) {
    g_origImps[{c, sel}] = cur;
  } else {
    g_origImps[{c, sel}] = method_setImplementation(m, imp);
  }
  if (!g_activeOverridden) g_activeOverridden = [NSMutableArray array];
  [g_activeOverridden addObject:[NSString stringWithFormat:@"%@.%s", NSStringFromClass(c), sel_getName(sel)]];
}
static void CollectGlassViews(NSView* v, NSMutableArray* out, int depth) {
  if (!v || depth > 8) return;
  Class glassCls = NSClassFromString(@"NSGlassEffectView");
  if (glassCls && [v isKindOfClass:glassCls]) { [out addObject:v]; return; }
  for (NSView* sub in v.subviews) CollectGlassViews(sub, out, depth + 1);
}
static void CollectKeyStateViews(NSView* v, NSMutableArray* out, int depth) {
  if (!v || depth > 6) return;
  if ([NSStringFromClass([v class]) containsString:@"GlassEffectView"]
      && [v respondsToSelector:NSSelectorFromString(@"_windowChangedKeyState")]) [out addObject:v];
  for (NSView* sub in v.subviews) CollectKeyStateViews(sub, out, depth + 1);
}
static void HoldActiveLook(NSWindow* win) {
  if (!win) return;
  if (!g_activeLookWins) g_activeLookWins = [NSHashTable weakObjectsHashTable];
  [g_activeLookWins addObject:win];
  for (NSString* s in @[@"_hasActiveAppearance", @"_hasActiveAppearanceIgnoringKeyFocus",
                        @"hasKeyAppearance", @"_hasKeyAppearance",
                        @"hasMainAppearance", @"_hasMainAppearance"]) {
    OverrideSel([win class], NSSelectorFromString(s), (IMP)QMAppearsActive, 'B');
  }
  NSMutableArray* glass = [NSMutableArray array];
  CollectGlassViews(win.contentView, glass, 0);
  NSMutableArray* views = [NSMutableArray array];
  for (NSView* g in glass) CollectKeyStateViews(g, views, 0);
  const SEL kcs = NSSelectorFromString(@"_windowChangedKeyState");
  for (NSView* v in views) OverrideSel([v class], kcs, (IMP)QMWindowChangedKeyState, 'v');
  OverrideSel([win class], @selector(isKeyWindow), (IMP)QMForcedKey, 'B');
  OverrideSel([win class], @selector(isMainWindow), (IMP)QMForcedKey, 'B');
  OverrideSel([NSApp class], @selector(isActive), (IMP)QMForcedAppActive, 'B');
  g_bypassKeySkip = true;
  g_forceFocusedRefresh = true;
  for (NSView* v in views) {
    @try { ((void (*)(id, SEL))objc_msgSend)(v, kcs); } @catch (NSException*) {}
  }
  g_forceFocusedRefresh = false;
  g_bypassKeySkip = false;
}


typedef CGImageRef (*QMWindowListCreateImageFn)(CGRect, uint32_t, uint32_t, uint32_t);
static QMWindowListCreateImageFn WindowListCreateImage() {
  static QMWindowListCreateImageFn fn = (QMWindowListCreateImageFn)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
  return fn;
}
static const uint32_t kQMOnScreenBelowIncluding = (1u << 2) | (1u << 3);
static const uint32_t kQMImageBestResolution = (1u << 3);
static const CGFloat kDockShotRadius = 16.0;
static const CGFloat kDockBacking[4] = {0.07, 0.075, 0.095, 0.62};

static NSImage* CaptureWindowAsSeen(NSWindow* win) {
  QMWindowListCreateImageFn fn = WindowListCreateImage();
  NSScreen* primary = NSScreen.screens.firstObject;
  if (!fn || !primary) return nil;
  const NSRect f = win.frame;
  const CGRect r = CGRectMake(f.origin.x, NSMaxY(primary.frame) - NSMaxY(f), f.size.width, f.size.height);
  CGImageRef img = fn(r, kQMOnScreenBelowIncluding, (uint32_t)win.windowNumber, kQMImageBestResolution);
  if (!img) return nil;
  NSImage* out = (CGImageGetWidth(img) > 0) ? [[NSImage alloc] initWithCGImage:img size:f.size] : nil;
  CGImageRelease(img);
  return out;
}

static void PlaceDockShot(NSWindow* w, LookPin& lp, NSImage* shot) {
  if (lp.dockShot) { [lp.dockShot removeFromSuperview]; lp.dockShot = nil; }
  NSView* host = w.contentView;
  if (!host || !shot) return;
  NSImageView* iv = [[NSImageView alloc] initWithFrame:host.bounds];
  iv.image = shot;
  iv.imageScaling = NSImageScaleAxesIndependently;
  iv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  iv.wantsLayer = YES;
  iv.layer.cornerRadius = kDockShotRadius;
  iv.layer.masksToBounds = YES;
  [host addSubview:iv positioned:NSWindowAbove relativeTo:nil];
  lp.dockShot = iv;
}

static void CaptureScreenAsSeen(NSWindow* w, void (^done)(NSImage*)) API_AVAILABLE(macos(14.0));
static void CaptureScreenAsSeen(NSWindow* w, void (^done)(NSImage*)) {
  NSScreen* scr = w.screen ?: NSScreen.mainScreen;
  NSScreen* primary = NSScreen.screens.firstObject;
  if (!scr || !primary) { done(nil); return; }
  const CGDirectDisplayID did = [scr.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
  const NSRect f = w.frame;
  const CGRect db = CGDisplayBounds(did);
  const CGRect src = CGRectMake(f.origin.x - db.origin.x,
                                (NSMaxY(primary.frame) - NSMaxY(f)) - db.origin.y,
                                f.size.width, f.size.height);
  const CGFloat scale = scr.backingScaleFactor;
  const NSSize size = f.size;
  [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
                                               completionHandler:^(SCShareableContent* content, NSError* err) {
    SCDisplay* disp = nil;
    for (SCDisplay* d in content.displays) { if (d.displayID == did) { disp = d; break; } }
    if (err || !disp) { done(nil); return; }
    SCContentFilter* filter = [[SCContentFilter alloc] initWithDisplay:disp excludingWindows:@[]];
    SCStreamConfiguration* cfg = [[SCStreamConfiguration alloc] init];
    cfg.sourceRect = src;
    cfg.width = (size_t)llround(src.size.width * scale);
    cfg.height = (size_t)llround(src.size.height * scale);
    cfg.showsCursor = NO;
    [SCScreenshotManager captureImageWithFilter:filter configuration:cfg
                              completionHandler:^(CGImageRef img, NSError* e2) {
      done((img && !e2) ? [[NSImage alloc] initWithCGImage:img size:size] : nil);
    }];
  }];
}

static bool g_miniBypass = false;
static void QMMiniaturize(id self, SEL sel, id sender) {
  NSWindow* w = (NSWindow*)self;
  IMP orig = OrigImpFor(self, sel);
  const uintptr_t key = (uintptr_t)(__bridge void*)w;
  auto it = g_lookPins.find(key);
  bool hold = !g_miniBypass && InActiveLook(w) && !w.isMiniaturized && it != g_lookPins.end();
  if (hold) {
    if (@available(macOS 14.0, *)) {
      if (it->second.miniPending) return;
      it->second.miniPending = true;
      __weak NSWindow* weakWin = w;
      __block bool finished = false;
      void (^proceed)(NSImage*) = ^(NSImage* shot) {
        if (finished) return;
        finished = true;
        NSWindow* ww = weakWin;
        if (!ww) return;
        auto it2 = g_lookPins.find(key);
        if (it2 != g_lookPins.end()) {
          it2->second.miniPending = false;
          if (shot) { PlaceDockShot(ww, it2->second, shot); it2->second.dockShotReady = true; }
        }
        [CATransaction flush];
        [ww displayIfNeeded];
        g_miniBypass = true;
        [ww miniaturize:nil];
        g_miniBypass = false;
      };
      CaptureScreenAsSeen(w, ^(NSImage* img) {
        dispatch_async(dispatch_get_main_queue(), ^{ proceed(img); });
      });
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.35 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ proceed(nil); });
      return;
    }
  }
  if (orig) ((void (*)(id, SEL, id))orig)(self, sel, sender);
}

static void WatchMiniaturize(NSWindow* win) {
  const uintptr_t key = (uintptr_t)(__bridge void*)win;
  LookPin& p = g_lookPins[key];
  if (p.obs[6]) return;
  OverrideSel([win class], @selector(miniaturize:), (IMP)QMMiniaturize, 'v');
  __weak NSWindow* weakWin = win;
  NSNotificationCenter* nc = NSNotificationCenter.defaultCenter;
  p.obs[6] = [nc addObserverForName:NSWindowWillMiniaturizeNotification object:win queue:nil usingBlock:^(NSNotification* n) {
    (void)n;
    NSWindow* w = weakWin;
    auto it = g_lookPins.find(key);
    if (!w || it == g_lookPins.end()) return;
    LookPin& lp = it->second;
    if (lp.dockShotReady) {
      lp.dockShotReady = false;
      NSLog(@"[liquid-glass] dock animation: picture of the glass in place (screen capture)");
      [CATransaction flush];
      [w displayIfNeeded];
      return;
    }
    NSView* host = w.contentView;
    NSImage* shot = host ? CaptureWindowAsSeen(w) : nil;
    if (shot) {
      PlaceDockShot(w, lp, shot);
      NSLog(@"[liquid-glass] dock animation: picture of the glass in place (window list, no colour bleed)");
    } else {
      // Fallback: the translucent stand-in, so at least it is not black.
      lp.savedBg = w.backgroundColor;
      w.backgroundColor = [NSColor colorWithSRGBRed:kDockBacking[0] green:kDockBacking[1]
                                               blue:kDockBacking[2] alpha:kDockBacking[3]];
      NSMutableArray* glass = [NSMutableArray array];
      CollectGlassViews(host, glass, 0);
      for (NSView* g in glass) g.hidden = YES;
      NSLog(@"[liquid-glass] dock animation: capture unavailable, translucent stand-in");
    }
    [CATransaction flush];
    [w displayIfNeeded];
  }];
  p.obs[7] = [nc addObserverForName:NSWindowDidDeminiaturizeNotification object:win queue:nil usingBlock:^(NSNotification* n) {
    (void)n;
    NSWindow* w = weakWin;
    auto it = g_lookPins.find(key);
    if (!w || it == g_lookPins.end()) return;
    LookPin& lp = it->second;
    if (lp.dockShot) {
      NSView* shot = lp.dockShot;
      lp.dockShot = nil;
      [NSAnimationContext runAnimationGroup:^(NSAnimationContext* ctx) {
        ctx.duration = 0.2;
        ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.4 :0 :0.2 :1];
        shot.animator.alphaValue = 0;
      } completionHandler:^{ [shot removeFromSuperview]; }];
    }
    if (lp.savedBg) {
      w.backgroundColor = lp.savedBg;
      lp.savedBg = nil;
      NSMutableArray* glass = [NSMutableArray array];
      CollectGlassViews(w.contentView, glass, 0);
      for (NSView* g in glass) {
        g.alphaValue = 0;
        g.hidden = NO;
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext* ctx) {
          ctx.duration = 0.24;
          g.animator.alphaValue = 1;
        } completionHandler:^{ g.alphaValue = 1; }];
      }
    }
  }];
}

static void BuildMask(Backdrop& b, NSWindow* win, CGRect r, CGFloat radius) {
  ClearMasks(b);
  b.mask = NewMaskLayer(win, r, radius);
  if (b.vev) {
    b.vev.layer.mask = b.mask;
  } else if (b.container) {
    b.container.layer.mask = b.mask;
    b.maskOnContainer = true;
  }
  b.shape = r;
  b.radius = radius;
  EnsureRimLayer(b, win);
}

static NSString* ApplyShapeNow(Backdrop& b, CGRect r, CGFloat radius) {
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  const CGFloat rad = ClampRadius(radius, r.size);
  NSString* wroteTo = nil;
  if (b.mask) {
    b.mask.bounds   = CGRectMake(0, 0, r.size.width, r.size.height);
    b.mask.position = CGPointMake(CGRectGetMidX(r), CGRectGetMidY(r));
    b.mask.cornerRadius = rad;
    wroteTo = b.maskOnContainer ? @"container mask" : @"effect view mask";
    SyncRimToMask(b);
  }
  [CATransaction commit];
  b.shape = r;
  b.radius = rad;
  FitGlass(b);
  return wroteTo;
}

static void TeardownInternal(Backdrop& b) {
  DropTint(b);
  DropRim(b);
  b.rimWanted = false;
  if (b.glass) { [b.glass removeFromSuperview]; b.glass = nil; }
  if (b.vev) {
    b.vev.maskImage = nil;
    b.vev.layer.mask = nil;
    [b.vev removeFromSuperview];
  }
  if (b.container) {
    b.container.layer.mask = nil;
    [b.container removeFromSuperview];
  }
  b.vev = nil;
  b.container = nil;
  b.mask = nil;
  b.shape = CGRectNull;
  b.material = false;
  b.maskOnContainer = false;
}

static NSString* GeometryLine(NSWindow* win, NSView* content) {
  return [NSString stringWithFormat:
      @"content %.0fx%.0f pt · window %.0fx%.0f pt · backingScale %.2f",
      content ? content.bounds.size.width : 0,
      content ? content.bounds.size.height : 0,
      win.frame.size.width, win.frame.size.height, win.backingScaleFactor];
}

static void AddCommon(Napi::Object& o, Backdrop& b, NSWindow* win) {
  NSView* content = win ? win.contentView : nil;
  if (win) SetS(o, "geometry", GeometryLine(win, content));
  SetB(o, "hasMask", b.mask != nil);
  SetB(o, "maskOnContainer", b.maskOnContainer);
  SetB(o, "materialLive", b.material);
  SetS(o, "engineInUse", b.glass ? @"NSGlassEffectView" : (b.vev ? @"NSVisualEffectView" : @"none"));
  SetB(o, "reduceTransparency",
       NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceTransparency);
  SetB(o, "reduceMotion",
       NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion);
  if (content && b.container) {
    NSUInteger idx = [content.subviews indexOfObject:b.container];
    SetN(o, "subviewIndex", idx == NSNotFound ? -1 : (double)idx);
  }
}

#define QM_ENTER(env, step0)                                                    \
  const char* step = step0;                                                     \
  if (![NSThread isMainThread]) return FailNew(env, "thread", @"not on the macOS main thread");

#define QM_CATCH(env)                                                           \
  } @catch (NSException* e) {                                                   \
    return FailNew(env, step, [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"(no reason)"]); \
  } @catch (...) {                                                              \
    return FailNew(env, step, @"C++ exception");                                \
  }

static Napi::Value Attach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSView* borrowed = ViewFromBuffer(info[0], &why);
      if (!borrowed) return FailNew(env, step, why);

      step = "window";
      NSWindow* win = borrowed.window;
      if (!win) return FailNew(env, step, @"NSView has no window (attach before the window was shown?)");

      step = "contentView";
      NSView* content = win.contentView;
      if (!content) return FailNew(env, step, @"window has no contentView");

      const uintptr_t key = (uintptr_t)(__bridge void*)win;

      step = "teardown";
      auto existing = g_windows.find(key);
      if (existing != g_windows.end()) TeardownInternal(existing->second);
      Backdrop& b = g_windows[key];

      step = "build";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];

      b.container = [[QMMaskHost alloc] initWithFrame:content.bounds];
      b.container.wantsLayer = YES;
      b.container.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      b.container.layer.backgroundColor = NSColor.clearColor.CGColor;

      [content addSubview:b.container positioned:NSWindowBelow relativeTo:nil];
      b.container.frame = content.bounds;
      BuildMask(b, win, b.container.bounds, b.radius);

      [CATransaction commit];

      step = "result";
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetS(o, "contentViewClass", NSStringFromClass(content.class));
      SetB(o, "contentViewIsVisualEffect", [content isKindOfClass:NSVisualEffectView.class]);
      AddCommon(o, b, win);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value SetMaterial(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Backdrop& b = *bp;

      step = "args";
      std::string kind = "acrylic";
      std::string matName = "hud";
      if (info.Length() > 1) {
        if (info[1].IsString()) kind = info[1].As<Napi::String>().Utf8Value();
        else if (info[1].IsObject()) {
          Napi::Object opts = info[1].As<Napi::Object>();
          if (opts.Has("material")) matName = opts.Get("material").ToString().Utf8Value();
          if (opts.Has("kind")) kind = opts.Get("kind").ToString().Utf8Value();
          if (opts.Has("glassTint") && opts.Get("glassTint").IsObject()) {
            Napi::Object t = opts.Get("glassTint").As<Napi::Object>();
            auto ch = [&](const char* k, double def) {
              double v = t.Has(k) ? t.Get(k).ToNumber().DoubleValue() : def;
              return std::isfinite(v) ? v : def;
            };
            auto c01 = [](double v) { return v < 0 ? 0.0 : (v > 1 ? 1.0 : v); };
            b.glassTint[0] = c01(ch("r", 0) / 255.0);
            b.glassTint[1] = c01(ch("g", 0) / 255.0);
            b.glassTint[2] = c01(ch("b", 0) / 255.0);
            b.glassTint[3] = c01(ch("a", 0));
            b.hasGlassTint = b.glassTint[3] > 0.0;
          }
        }
      }

      step = "apply";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];

      Class glassCls = NSClassFromString(@"NSGlassEffectView");
      if (kind == "none") {
        if (b.glass) { [b.glass removeFromSuperview]; b.glass = nil; }
        if (b.vev) { b.vev.layer.mask = nil; [b.vev removeFromSuperview]; b.vev = nil; }
        DropTint(b);
        b.material = false;
        BuildMask(b, win, CGRectIsNull(b.shape) ? b.container.bounds : b.shape, b.radius);
      } else if (matName == "liquidGlass" && glassCls) {
        if (b.glass && b.glass.superview == b.container) {
          b.material = true;
          ApplyGlassTint(b);
          FitGlass(b);
          [CATransaction commit];
          Napi::Object o = Napi::Object::New(env);
          SetB(o, "ok", true);
          SetS(o, "kind", @"liquidGlass");
          SetB(o, "reused", true);
          AddCommon(o, b, win);
          return o;
        }
        if (b.vev) { b.vev.layer.mask = nil; [b.vev removeFromSuperview]; b.vev = nil; }
        DropTint(b);
        if (b.glass) { [b.glass removeFromSuperview]; b.glass = nil; }
        b.glass = [[glassCls alloc] initWithFrame:GlassFrame(b)];
        b.glass.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        b.glass.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        b.glass.wantsLayer = YES;
        [b.container addSubview:b.glass];
        b.glass.frame = GlassFrame(b);
        FitGlass(b);
        ApplyGlassTint(b);
        b.material = true;
        BuildMask(b, win, CGRectIsNull(b.shape) ? b.container.bounds : b.shape, b.radius);
        EnsureTintLayer(b);
      } else {
        if (b.glass) { DropTint(b); [b.glass removeFromSuperview]; b.glass = nil; }
        // Never a DEPRECATED member: .dark/.light/.appearanceBased still compile
        NSVisualEffectMaterial mat = NSVisualEffectMaterialHUDWindow;
        if (matName == "underWindowBackground") mat = NSVisualEffectMaterialUnderWindowBackground;
        else if (matName == "sidebar")          mat = NSVisualEffectMaterialSidebar;
        else if (matName == "popover")          mat = NSVisualEffectMaterialPopover;
        else if (matName == "menu")             mat = NSVisualEffectMaterialMenu;
        else if (matName == "fullScreenUI")     mat = NSVisualEffectMaterialFullScreenUI;

        if (b.vev && b.vev.superview == b.container && b.vev.material == mat) {
          b.vev.state = NSVisualEffectStateActive;
          b.vev.blendingMode = NSVisualEffectBlendingModeBehindWindow;
          b.material = true;
          [CATransaction commit];
          Napi::Object o = Napi::Object::New(env);
          SetB(o, "ok", true);
          SetS(o, "kind", @"acrylic");
          SetB(o, "reused", true);
          SetN(o, "material", (double)b.vev.material);
          AddCommon(o, b, win);
          return o;
        }
        if (b.vev) { b.vev.layer.mask = nil; [b.vev removeFromSuperview]; b.vev = nil; }
        b.vev = [[NSVisualEffectView alloc] initWithFrame:b.container.bounds];
        b.vev.blendingMode = NSVisualEffectBlendingModeBehindWindow;
        b.vev.material = mat;
        b.vev.state = NSVisualEffectStateActive;
        b.vev.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        b.vev.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        b.vev.wantsLayer = YES;
        [b.container addSubview:b.vev];
        b.vev.frame = b.container.bounds;
        b.mat = mat;
        b.material = true;
        b.tint = nil;
        EnsureTintLayer(b);
        BuildMask(b, win, CGRectIsNull(b.shape) ? b.container.bounds : b.shape, b.radius);
      }

      [CATransaction commit];

      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetS(o, "kind", b.glass ? @"liquidGlass" : [NSString stringWithUTF8String:kind.c_str()]);
      if (matName == "liquidGlass" && !glassCls) SetS(o, "note", @"NSGlassEffectView unavailable (needs macOS 26) — effect view used instead");
      if (b.vev) {
        SetN(o, "material", (double)b.vev.material);
        SetS(o, "stateName", @"active");
        SetS(o, "blendingName", @"behindWindow");
      }
      AddCommon(o, b, win);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value SetShape(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Backdrop& b = *bp;

      step = "args";
      if (info.Length() < 2 || !info[1].IsObject()) return FailNew(env, step, @"setShape needs a shape object");
      Napi::Object s = info[1].As<Napi::Object>();
      const CGRect cb = b.container.bounds;
      const double x = s.Has("x") ? s.Get("x").ToNumber().DoubleValue() : 0;
      const double y = s.Has("y") ? s.Get("y").ToNumber().DoubleValue() : 0;
      const double w = s.Has("w") ? s.Get("w").ToNumber().DoubleValue() : cb.size.width;
      const double h = s.Has("h") ? s.Get("h").ToNumber().DoubleValue() : cb.size.height;
      if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(w) || !std::isfinite(h)) {
        return FailNew(env, step, @"non-finite number in shape");
      }
      if (!(w > 0) || !(h > 0)) return FailNew(env, step, @"width and height must be > 0");

      RadiusSpec rs;
      std::string rerr;
      if (s.Has("radius") && !ParseRadius(s.Get("radius"), &rs, &rerr)) {
        return FailNew(env, "radius", [NSString stringWithUTF8String:rerr.c_str()]);
      } else if (!s.Has("radius")) {
        rs.value = b.radius;
      }

      step = "apply";
      CGRect r = ToAppKit(x, y, w, h, cb.size.height);
      NSString* wroteTo = ApplyShapeNow(b, r, ResolveRadius(rs, r.size));

      Napi::Object o = Napi::Object::New(env);
      if (!wroteTo) {
        Fail(o, "apply", "nothing was written — there is no mask layer to shape");
        AddCommon(o, b, win);
        return o;
      }
      SetB(o, "ok", true);
      SetS(o, "wroteTo", wroteTo);
      SetN(o, "ceiling", MIN(w, h) / 2.0);
      if (rs.collapsed) SetS(o, "radiusCollapsed", [NSString stringWithUTF8String:rs.collapseNote.c_str()]);
      if (info.Length() > 2 && info[2].IsObject()) {
        Napi::Object opts = info[2].As<Napi::Object>();
        if (opts.Has("units") && opts.Get("units").ToString().Utf8Value() == "physical") {
          SetS(o, "unitsIgnored", @"macOS layer geometry is already logical — no DPI scale is applied, and applying one would double the glass on Retina");
        }
      }
      AddCommon(o, b, win);
      return o;
    QM_CATCH(env)
  }
}

struct Frame {
  double at = 0, x = 0, y = 0, w = 0, h = 0;
  RadiusSpec radius;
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
  if (f.hasEasing) {
    const std::string& n = f.easingName;
    if (n == "linear")      return [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionLinear];
    if (n == "ease-in")     return [CAMediaTimingFunction functionWithControlPoints:0.42f :0.0f :1.0f :1.0f];
    if (n == "ease-out")    return [CAMediaTimingFunction functionWithControlPoints:0.0f :0.0f :0.58f :1.0f];
    if (n == "ease-in-out") return [CAMediaTimingFunction functionWithControlPoints:0.42f :0.0f :0.58f :1.0f];
  }
  return [CAMediaTimingFunction functionWithControlPoints:kMercury[0] :kMercury[1]
                                                        :kMercury[2] :kMercury[3]];
}

static Napi::Value AnimateShape(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Backdrop& b = *bp;

      step = "args";
      if (info.Length() < 2 || !info[1].IsObject()) return FailNew(env, step, @"animateShape needs an options object");
      Napi::Object opts = info[1].As<Napi::Object>();

      double ms = opts.Has("ms") ? opts.Get("ms").ToNumber().DoubleValue() : 300;
      if (!std::isfinite(ms) || ms < 0) ms = 0;
      if (ms > 60000) ms = 60000;

      step = "frames";
      if (!opts.Has("frames") || !opts.Get("frames").IsArray()) {
        return FailNew(env, step, @"`frames` must be an array (the {from,to} form is not supported on macOS — send a frame at 0)");
      }
      Napi::Array fa = opts.Get("frames").As<Napi::Array>();
      const uint32_t n = fa.Length();
      if (n < 2) return FailNew(env, step, @"need at least 2 key frames");
      if (n > kMaxKeyFrames) {
        return FailNew(env, step, [NSString stringWithFormat:@"too many key frames (%u > %d)", n, kMaxKeyFrames]);
      }

      std::vector<Frame> frames;
      frames.reserve(n);
      double prevAt = -1.0;
      for (uint32_t i = 0; i < n; i++) {
        Napi::Value ev = fa.Get(i);
        if (!ev.IsObject()) return FailNew(env, step, [NSString stringWithFormat:@"frame %u is not an object", i]);
        Napi::Object fo = ev.As<Napi::Object>();
        Frame f;
        f.at = fo.Has("at") ? fo.Get("at").ToNumber().DoubleValue() : 0;
        if (!std::isfinite(f.at) || f.at < 0 || f.at > 1) {
          return FailNew(env, step, [NSString stringWithFormat:@"frame %u `at` is not in [0,1]", i]);
        }
        if (f.at <= prevAt) {
          return FailNew(env, step, [NSString stringWithFormat:@"frame %u `at` is not strictly increasing", i]);
        }
        prevAt = f.at;
        if (i == 0 && f.at != 0.0) {
          return FailNew(env, step, @"first frame `at` must be exactly 0 — CA has no equivalent of the Windows resume-by-omitting-frame-0; reconstruct it with surfaceGeometry.mercuryAt");
        }
        if (i + 1 == n && f.at != 1.0) return FailNew(env, step, @"last frame `at` must be exactly 1");

        f.x = fo.Has("x") ? fo.Get("x").ToNumber().DoubleValue() : 0;
        f.y = fo.Has("y") ? fo.Get("y").ToNumber().DoubleValue() : 0;
        f.w = fo.Has("w") ? fo.Get("w").ToNumber().DoubleValue() : 0;
        f.h = fo.Has("h") ? fo.Get("h").ToNumber().DoubleValue() : 0;
        if (!std::isfinite(f.x) || !std::isfinite(f.y) || !std::isfinite(f.w) || !std::isfinite(f.h)) {
          return FailNew(env, step, [NSString stringWithFormat:@"frame %u has a non-finite number", i]);
        }
        if (!(f.w > 0) || !(f.h > 0)) {
          return FailNew(env, step, [NSString stringWithFormat:@"frame %u has a zero/negative size", i]);
        }
        std::string rerr;
        if (fo.Has("radius") && !ParseRadius(fo.Get("radius"), &f.radius, &rerr)) {
          return FailNew(env, "radius", [NSString stringWithFormat:@"frame %u %s", i, rerr.c_str()]);
        }
        if (fo.Has("easing")) {
          Napi::Value evv = fo.Get("easing");
          if (evv.IsString()) { f.easingName = evv.ToString().Utf8Value(); f.hasEasing = true; }
          else if (evv.IsArray()) {
            Napi::Array ea = evv.As<Napi::Array>();
            if (ea.Length() >= 4) {
              bool good = true; float cp[4];
              for (uint32_t j = 0; j < 4; j++) {
                Napi::Value nv = ea.Get(j);
                if (!nv.IsNumber()) { good = false; break; }
                double d = nv.ToNumber().DoubleValue();
                if (!std::isfinite(d)) { good = false; break; }
                cp[j] = (float)d;
              }
              if (good) { for (int j = 0; j < 4; j++) f.bezier[j] = cp[j]; f.hasBezier = true; f.hasEasing = true; }
            }
          }
        }
        frames.push_back(f);
      }

      step = "build";
      if (!b.mask) return FailNew(env, step, @"no mask layer to animate");
      const size_t N = frames.size();
      const CGFloat containerH = b.container.bounds.size.height;

      NSMutableArray<NSValue*>*  vBounds  = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<NSValue*>*  vPos     = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<NSNumber*>* vRad     = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<NSValue*>*  vBoundsIn = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<NSNumber*>* vRadIn    = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<NSNumber*>* keyTimes = [NSMutableArray arrayWithCapacity:N];
      NSMutableArray<CAMediaTimingFunction*>* timing = [NSMutableArray arrayWithCapacity:N - 1];

      CGRect last = CGRectZero;
      CGFloat lastRad = 0;
      bool anyCollapsed = false;
      for (size_t i = 0; i < N; i++) {
        const Frame& f = frames[i];
        CGRect r = ToAppKit(f.x, f.y, f.w, f.h, containerH);
        CGFloat rad = ResolveRadius(f.radius, r.size);
        if (f.radius.collapsed) anyCollapsed = true;
        [vBounds addObject:[NSValue valueWithSize:r.size]];
        [vPos addObject:[NSValue valueWithPoint:NSMakePoint(CGRectGetMidX(r), CGRectGetMidY(r))]];
        [vRad addObject:@(rad)];
        [vBoundsIn addObject:[NSValue valueWithSize:RimInsetSize(r.size)]];
        [vRadIn addObject:@(RimInsetRadius(rad))];
        [keyTimes addObject:@(f.at)];
        last = r; lastRad = rad;
      }

      for (size_t i = 0; i + 1 < N; i++) [timing addObject:TimingFor(frames[i + 1])];

      NSString* keys[3] = { @"bounds.size", @"position", @"cornerRadius" };
      NSArray* vals[3]  = { vBounds, vPos, vRad };
      id dests[3] = {
        [NSValue valueWithSize:last.size],
        [NSValue valueWithPoint:NSMakePoint(CGRectGetMidX(last), CGRectGetMidY(last))],
        @(lastRad),
      };
      NSArray* valsIn[3] = { vBoundsIn, vPos, vRadIn };
      id destsIn[3] = { [NSValue valueWithSize:RimInsetSize(last.size)], dests[1], @(RimInsetRadius(lastRad)) };

      NSMutableArray<NSString*>* submitted = [NSMutableArray array];
      NSMutableArray<NSString*>* refused   = [NSMutableArray array];

      step = "commit";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      for (int i = 0; i < 3; i++) {
        @try {
          CAKeyframeAnimation* a = [CAKeyframeAnimation animationWithKeyPath:keys[i]];
          a.values = vals[i];
          a.keyTimes = keyTimes;
          a.timingFunctions = timing;
          a.calculationMode = kCAAnimationLinear;
          a.duration = ms / 1000.0;
          a.removedOnCompletion = YES;
          a.fillMode = kCAFillModeRemoved;
          [b.mask addAnimation:a forKey:keys[i]];
          [submitted addObject:keys[i]];
          if (b.rimDark) { @try { [b.rimDark addAnimation:a forKey:keys[i]]; } @catch (NSException*) {} }
          if (b.rim) {
            @try {
              CAKeyframeAnimation* ai = (CAKeyframeAnimation*)[a copy];
              ai.values = valsIn[i];
              [b.rim addAnimation:ai forKey:keys[i]];
            } @catch (NSException*) {}
          }
        } @catch (NSException* e) {
          [refused addObject:[NSString stringWithFormat:@"%@(%@)", keys[i], e.reason ?: e.name]];
        }
        @try { [b.mask setValue:dests[i] forKeyPath:keys[i]]; } @catch (NSException*) {}
        if (b.rimDark) { @try { [b.rimDark setValue:dests[i] forKeyPath:keys[i]]; } @catch (NSException*) {} }
        if (b.rim) { @try { [b.rim setValue:destsIn[i] forKeyPath:keys[i]]; } @catch (NSException*) {} }
      }
      [CATransaction commit];

      b.shape = last;
      b.radius = lastRad;

      Napi::Object o = Napi::Object::New(env);
      if (submitted.count == 0) {
        Fail(o, "commit", "no property accepted an animation");
        SetB(o, "settledToLastFrame", true);
      } else {
        SetB(o, "ok", true);
        SetB(o, "settledToLastFrame", true);
      }
      SetN(o, "ms", ms);
      SetN(o, "frameCount", (double)N);
      Napi::Array sp = Napi::Array::New(env, submitted.count);
      for (NSUInteger i = 0; i < submitted.count; i++) sp.Set((uint32_t)i, Napi::String::New(env, submitted[i].UTF8String));
      o.Set("submittedProps", sp);
      Napi::Array rf = Napi::Array::New(env, refused.count);
      for (NSUInteger i = 0; i < refused.count; i++) rf.Set((uint32_t)i, Napi::String::New(env, refused[i].UTF8String));
      o.Set("refusedProps", rf);
      Napi::Object counts = Napi::Object::New(env);
      SetN(counts, "values", (double)N);
      SetN(counts, "keyTimes", (double)N);
      SetN(counts, "timingFunctions", (double)(N - 1));
      o.Set("counts", counts);
      if (anyCollapsed) SetS(o, "radiusCollapsed", @"per-corner radii collapsed to the largest — CALayer.cornerRadius is uniform");
      AddCommon(o, b, win);
      return o;
    QM_CATCH(env)
  }
}

// ── reassert ────────────────────────────────────────────────────────────────
static Napi::Value SetTint(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Backdrop& b = *bp;

      step = "args";
      double r = 0, g = 0, bl = 0, a = 0;
      if (info.Length() > 1 && info[1].IsObject()) {
        Napi::Object t = info[1].As<Napi::Object>();
        if (t.Has("r")) r  = t.Get("r").ToNumber().DoubleValue();
        if (t.Has("g")) g  = t.Get("g").ToNumber().DoubleValue();
        if (t.Has("b")) bl = t.Get("b").ToNumber().DoubleValue();
        if (t.Has("a")) a  = t.Get("a").ToNumber().DoubleValue();
      }
      auto clamp01 = [](double v) { return v < 0 ? 0.0 : (v > 1 ? 1.0 : v); };
      b.tintRGBA[0] = clamp01(r / 255.0);
      b.tintRGBA[1] = clamp01(g / 255.0);
      b.tintRGBA[2] = clamp01(bl / 255.0);
      b.tintRGBA[3] = clamp01(a);
      b.hasTint = b.tintRGBA[3] > 0.0;

      step = "apply";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      EnsureTintLayer(b);
      [CATransaction commit];

      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetB(o, "applied", b.hasTint && b.tint != nil);
      SetB(o, "hasView", b.vev != nil || b.glass != nil);
      return o;
    } @catch (NSException* e) {
      return FailNew(env, step, e.reason ?: e.name);
    }
  }
}

static Napi::Value SetEdge(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Backdrop& b = *bp;

      step = "args";
      if (info.Length() < 2 || !info[1].IsObject()) return FailNew(env, step, @"setEdge needs { opacity }");
      Napi::Object o = info[1].As<Napi::Object>();
      auto num = [&](const char* k, double* out) -> bool {
        if (!o.Has(k)) return false;
        Napi::Value v = o.Get(k);
        if (!v.IsNumber()) return false;
        const double d = v.As<Napi::Number>().DoubleValue();
        if (!std::isfinite(d)) return false;
        *out = d;
        return true;
      };
      auto unit = [](double v) { return v < 0 ? 0.0 : (v > 1 ? 1.0 : v); };
      double to = 0, ms = 0, delay = 0, from = 0;
      if (!num("opacity", &to)) return FailNew(env, step, @"`opacity` must be a finite number");
      to = unit(to);
      num("ms", &ms);
      num("delayMs", &delay);
      const bool hasFrom = num("from", &from);
      from = unit(from);
      ms = MIN(MAX(ms, 0.0), 10000.0);
      delay = MIN(MAX(delay, 0.0), 10000.0);
      if (o.Has("style") && o.Get("style").IsObject()) {
        Napi::Object so = o.Get("style").As<Napi::Object>();
        auto snum = [&](const char* k, double* out) -> bool {
          if (!so.Has(k)) return false;
          Napi::Value v = so.Get(k);
          if (!v.IsNumber()) return false;
          const double d = v.As<Napi::Number>().DoubleValue();
          if (!std::isfinite(d)) return false;
          *out = d;
          return true;
        };
        double v = 0;
        if (snum("light", &v)) b.rimLight = unit(v);
        if (snum("dark", &v)) b.rimDarkA = unit(v);
        if (snum("glow", &v)) b.rimGlow = unit(v);
        if (snum("glowRadius", &v)) b.rimGlowRadius = MIN(MAX(v, 0.0), 40.0);
        if (snum("glowOffset", &v)) b.rimGlowOffset = MIN(MAX(v, -10.0), 10.0);
      }

      step = "apply";
      b.rimWanted = true;
      b.rimOpacity = (float)to;
      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      EnsureRimLayer(b, win);
      ApplyRimStyle(b);
      CALayer* rim = b.rim;
      if (rim) {
        CALayer* shown = rim.presentationLayer;
        const float start = hasFrom ? (float)from : (shown ? shown.opacity : rim.opacity);
        for (CALayer* l in @[ rim, b.rimDark ?: rim ]) {
          [l removeAnimationForKey:@"qmEdge"];
          l.opacity = (float)to;
          if (ms > 0 || delay > 0) {
            CABasicAnimation* a = [CABasicAnimation animationWithKeyPath:@"opacity"];
            a.fromValue = @(start);
            a.toValue = @((float)to);
            a.duration = MAX(ms, 1.0) / 1000.0;
            a.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.4f :0.0f :0.2f :1.0f];
            if (delay > 0) {
              a.beginTime = [l convertTime:CACurrentMediaTime() fromLayer:nil] + delay / 1000.0;
              a.fillMode = kCAFillModeBackwards;
            }
            [l addAnimation:a forKey:@"qmEdge"];
          }
        }
      }
      [CATransaction commit];

      Napi::Object out = Napi::Object::New(env);
      if (!rim) {
        Fail(out, "apply", "no mask to draw an edge on yet (it is grown with the next mask)");
        return out;
      }
      SetB(out, "ok", true);
      SetN(out, "opacity", to);
      SetN(out, "ms", ms);
      return out;
    QM_CATCH(env)
  }
}

static Napi::Value SetGlassFit(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Backdrop& b = *bp;
      b.glassFit = info.Length() > 1 && info[1].IsBoolean() && info[1].As<Napi::Boolean>().Value();
      FitGlass(b);
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetB(o, "fitted", b.glass != nil && b.glassFit);
      return o;
    } @catch (NSException* e) {
      return FailNew(env, step, e.reason ?: e.name);
    }
  }
}

static Napi::Value Reassert(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Backdrop& b = *bp;
      NSView* content = win ? win.contentView : nil;
      NSMutableArray<NSString*>* repaired = [NSMutableArray array];

      step = "repair";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];

      if (content && b.container.superview != content) {
        [content addSubview:b.container positioned:NSWindowBelow relativeTo:nil];
        [repaired addObject:@"superview"];
      }
      if (content) {
        NSUInteger idx = [content.subviews indexOfObject:b.container];
        if (idx != NSNotFound && idx != 0) {
          [b.container removeFromSuperview];
          [content addSubview:b.container positioned:NSWindowBelow relativeTo:nil];
          [repaired addObject:@"subviewIndex"];
        }
      }
      if (content && !CGRectEqualToRect(b.container.frame, content.bounds)) {
        b.container.frame = content.bounds;
        [repaired addObject:@"frame"];
      }
      if (b.vev && b.vev.superview != b.container) {
        [b.container addSubview:b.vev];
        b.vev.frame = b.container.bounds;
        [repaired addObject:@"effectViewSuperview"];
      }
      if (b.glass && b.glass.superview != b.container) {
        [b.container addSubview:b.glass];
        b.glass.frame = GlassFrame(b);
        FitGlass(b);
        [repaired addObject:@"glassViewSuperview"];
      }
      if (b.mask) {
        CALayer* host = b.maskOnContainer ? b.container.layer : (b.vev ? b.vev.layer : nil);
        if (host && host.mask != b.mask) { host.mask = b.mask; [repaired addObject:@"maskIdentity"]; }
        const CGFloat want = win ? win.backingScaleFactor : 1.0;
        if (b.mask.contentsScale != want) { b.mask.contentsScale = want; [repaired addObject:@"contentsScale"]; }
      }
      if (b.rimWanted && (!b.rim || !b.rimDark || b.rim.superlayer != RimHost(b)
                          || b.rimDark.superlayer != RimHost(b))) {
        EnsureRimLayer(b, win);
        [repaired addObject:@"edge"];
      }
      if (b.vev && b.vev.state != NSVisualEffectStateActive) {
        b.vev.state = NSVisualEffectStateActive;
        [repaired addObject:@"state"];
      }

      [CATransaction commit];

      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      Napi::Array rp = Napi::Array::New(env, repaired.count);
      for (NSUInteger i = 0; i < repaired.count; i++) rp.Set((uint32_t)i, Napi::String::New(env, repaired[i].UTF8String));
      o.Set("repaired", rp);
      if (repaired.count == 0) {
        SetS(o, "note", @"nothing to repair — if the glass is still dead, the private backdrop broke and only a material rebuild cures it");
      }
      AddCommon(o, b, win);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value Metrics(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      NSView* content = win.contentView;
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetN(o, "clientW", content ? content.bounds.size.width : 0);
      SetN(o, "clientH", content ? content.bounds.size.height : 0);
      SetN(o, "scale", win.backingScaleFactor);
      SetN(o, "dpi", 72.0 * win.backingScaleFactor);
      SetB(o, "logicalGeometry", true);
      AddCommon(o, *bp, win);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value Capabilities(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Object o = Napi::Object::New(env);
  @autoreleasepool {
    SetB(o, "platformSupported", true);
    NSOperatingSystemVersion v = NSProcessInfo.processInfo.operatingSystemVersion;
    SetN(o, "osMajor", (double)v.majorVersion);
    SetN(o, "minMajor", 11);
    SetB(o, "buildOk", v.majorVersion >= 11);
    SetB(o, "compositorCreated", true);
    SetN(o, "attachedWindows", (double)g_windows.size());
    SetN(o, "shapeApi", (double)kShapeApiVersion);
    SetN(o, "maxKeyFrames", (double)kMaxKeyFrames);
    SetS(o, "engine", @"NSVisualEffectView + CALayer mask (Core Animation)");
    SetB(o, "liquidGlass", NSClassFromString(@"NSGlassEffectView") != nil);
    SetB(o, "perCornerRadius", false);
    SetB(o, "animatesCornerRadius", true);
    SetB(o, "logicalGeometry", true);
    SetB(o, "requiresFrameAtZero", true);
    SetB(o, "edge", true);
    SetB(o, "reduceTransparency",
         NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceTransparency);
  }
  return o;
}

static Napi::Value ShapeApiVersion(const Napi::CallbackInfo& info) {
  return Napi::Number::New(info.Env(), (double)kShapeApiVersion);
}

static Napi::Value Detach(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSView* borrowed = ViewFromBuffer(info[0], &why);
      Napi::Object o = Napi::Object::New(env);
      if (!borrowed) { SetB(o, "ok", true); SetB(o, "wasAttached", false); return o; }
      NSWindow* win = borrowed.window;
      bool was = false;
      if (win) {
        auto it = g_windows.find((uintptr_t)(__bridge void*)win);
        if (it != g_windows.end()) { TeardownInternal(it->second); g_windows.erase(it); was = true; }
      }
      SetB(o, "ok", true);
      SetB(o, "wasAttached", was);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value DetachAll(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "detachAll");
  @autoreleasepool {
    @try {
      const size_t n = g_windows.size();
      for (auto& kv : g_windows) TeardownInternal(kv.second);
      g_windows.clear();
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetN(o, "detached", (double)n);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value IsSupportedFn(const Napi::CallbackInfo& info) {
  NSOperatingSystemVersion v = NSProcessInfo.processInfo.operatingSystemVersion;
  return Napi::Boolean::New(info.Env(), v.majorVersion >= 11);
}

static Napi::Value Probe(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      CALayer* mask = bp->mask;
      if (!mask) { SetB(o, "hasMask", false); return o; }
      SetB(o, "hasMask", true);
      CALayer* live = (CALayer*)[mask presentationLayer];
      const bool animating = (live != nil);
      CALayer* read = animating ? live : mask;
      SetB(o, "animating", animating);
      SetB(o, "hasAnim", [mask animationForKey:@"bounds.size"] != nil);
      CGRect b = read.bounds;
      CGPoint p = read.position;
      SetN(o, "w", b.size.width);
      SetN(o, "h", b.size.height);
      SetN(o, "x", p.x);
      SetN(o, "y", p.y);
      SetN(o, "radius", read.cornerRadius);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value Deactivate(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "deactivate");
  @autoreleasepool {
    @try {
      [NSApp deactivate];
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value PinGlassLook(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSView* borrowed = ViewFromBuffer(info[0], &why);
      if (!borrowed) return FailNew(env, step, why);
      NSWindow* win = borrowed.window;
      if (!win) return FailNew(env, "window", @"NSView has no window");
      double op = 1.0;
      if (info.Length() > 1 && info[1].IsNumber()) op = info[1].As<Napi::Number>().DoubleValue();
      if (!(op >= 0)) op = 0;
      if (op > 1) op = 1;
      const bool activeLook = op >= 0.5 && info.Length() > 2 && info[2].IsBoolean() && info[2].As<Napi::Boolean>().Value();
      step = "apply";
      if (activeLook) { HoldActiveLook(win); WatchMiniaturize(win); }
      WatchLook(win, (float)op);
      int glassViews = 0;
      LookPin& p = g_lookPins[(uintptr_t)(__bridge void*)win];
      p.activeLook = InActiveLook(win);
      ApplyLook(win, p, true, &glassViews);
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetN(o, "opacity", op);
      SetB(o, "activeLook", InActiveLook(win));
      SetN(o, "glassViews", glassViews);
      SetN(o, "captures", p.captures);
      SetN(o, "restores", p.restores);
      return o;
    QM_CATCH(env)
  }
}

static Napi::Value GlassLookStats(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSView* borrowed = ViewFromBuffer(info[0], &why);
      if (!borrowed) return FailNew(env, step, why);
      NSWindow* win = borrowed.window;
      if (!win) return FailNew(env, "window", @"NSView has no window");
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetB(o, "key", win.isKeyWindow);
      auto lp = g_lookPins.find((uintptr_t)(__bridge void*)win);
      if (lp != g_lookPins.end()) {
        SetN(o, "captures", lp->second.captures);
        SetN(o, "restores", lp->second.restores);
      }
      SetB(o, "activeLook", InActiveLook(win));
      Napi::Object asks = Napi::Object::New(env);
      for (auto& kv : g_activeAsks) asks.Set(kv.first, Napi::Number::New(env, (double)kv.second));
      o.Set("asks", asks);
      Napi::Array ovr = Napi::Array::New(env);
      uint32_t oi = 0;
      for (NSString* s in g_activeOverridden) ovr.Set(oi++, Napi::String::New(env, s.UTF8String));
      o.Set("overridden", ovr);
      NSMutableArray* glassViews = [NSMutableArray array];
      Class glassCls = NSClassFromString(@"NSGlassEffectView");
      NSMutableArray* stack = [NSMutableArray arrayWithObject:win.contentView];
      while (stack.count && glassViews.count < 4) {
        NSView* v = stack.lastObject; [stack removeLastObject];
        if (glassCls && [v isKindOfClass:glassCls]) { [glassViews addObject:v]; continue; }
        [stack addObjectsFromArray:v.subviews];
      }
      Napi::Array out = Napi::Array::New(env);
      uint32_t i = 0;
      for (NSView* g in glassViews) {
        NSMutableArray* bds = [NSMutableArray array];
        CollectBackdrops(g.layer, bds, 0);
        for (CALayer* b in bds) {
          Napi::Object bo = Napi::Object::New(env);
          id f = b.filters.firstObject;
          for (NSString* k in @[@"inputBleedOpacity", @"inputBleedBlurRadius", @"inputOuterRefractionAmount", @"inputShadowOpacity"]) {
            @try {
              id v = f ? [f valueForKey:k] : nil;
              if ([v isKindOfClass:NSNumber.class]) bo.Set(k.UTF8String, Napi::Number::New(env, [v doubleValue]));
            } @catch (NSException*) {}
          }
          out.Set(i++, bo);
        }
      }
      o.Set("backdrops", out);
      return o;
    QM_CATCH(env)
  }
}

static NSArray<NSString*>* ProbeKeywords() {
  return @[@"ctive", @"Key", @"key", @"ubdue", @"tate", @"ariant", @"crim",
           @"tyle", @"mphas", @"ocus", @"ibran", @"ontrast", @"ighlight"];
}
static void ProbeMethods(Napi::Env env, Napi::Object& into, id obj) {
  for (Class c = object_getClass(obj); c && c != NSView.class && c != NSObject.class
       && c != NSResponder.class && c != CALayer.class; c = class_getSuperclass(c)) {
    unsigned n = 0;
    Method* ms = class_copyMethodList(c, &n);
    for (unsigned i = 0; i < n; i++) {
      SEL sel = method_getName(ms[i]);
      NSString* name = NSStringFromSelector(sel);
      if ([name containsString:@":"] || [name hasPrefix:@"set"] || [name hasPrefix:@"_set"]) continue;
      BOOL hit = NO;
      for (NSString* k in ProbeKeywords()) if ([name containsString:k]) { hit = YES; break; }
      if (!hit || into.Has(name.UTF8String)) continue;
      char rt[32] = {0};
      method_getReturnType(ms[i], rt, sizeof rt);
      NSString* bare = [name hasPrefix:@"_"] ? [name substringFromIndex:1] : name;
      BOOL verb = NO;
      for (NSString* pre in @[@"update", @"invalidate", @"reset", @"perform", @"make", @"become",
                              @"resign", @"remove", @"add", @"apply", @"commit", @"begin", @"end",
                              @"clear", @"reload", @"layout", @"draw", @"display", @"setup", @"tear"]) {
        if ([bare hasPrefix:pre]) { verb = YES; break; }
      }
      if (verb) { into.Set(name.UTF8String, Napi::String::New(env, std::string("(not called) ") + rt)); continue; }
      double v = 0; bool called = true;
      @try {
        switch (rt[0]) {
          case 'B': v = ((bool (*)(id, SEL))objc_msgSend)(obj, sel); break;
          case 'c': v = ((signed char (*)(id, SEL))objc_msgSend)(obj, sel); break;
          case 'i': v = ((int (*)(id, SEL))objc_msgSend)(obj, sel); break;
          case 'I': v = ((unsigned int (*)(id, SEL))objc_msgSend)(obj, sel); break;
          case 'q': case 'l': v = (double)((long long (*)(id, SEL))objc_msgSend)(obj, sel); break;
          case 'Q': case 'L': v = (double)((unsigned long long (*)(id, SEL))objc_msgSend)(obj, sel); break;
          case 'd': v = ((double (*)(id, SEL))objc_msgSend)(obj, sel); break;
          default: called = false;
        }
      } @catch (NSException*) { called = false; }
      if (called) into.Set(name.UTF8String, Napi::Number::New(env, v));
      else into.Set(name.UTF8String, Napi::String::New(env, std::string("(") + rt + ")"));
    }
    free(ms);
  }
}
static void ProbeLayers(Napi::Env env, Napi::Array& out, CALayer* l, int depth, uint32_t* idx) {
  if (!l || depth > 4 || *idx > 40) return;
  Napi::Object o = Napi::Object::New(env);
  o.Set("d", Napi::Number::New(env, depth));
  o.Set("cls", Napi::String::New(env, NSStringFromClass(l.class).UTF8String));
  o.Set("hidden", Napi::Boolean::New(env, l.hidden));
  o.Set("opacity", Napi::Number::New(env, l.opacity));
  o.Set("filters", Napi::Number::New(env, (double)(l.filters ? l.filters.count : 0)));
  if (l.compositingFilter) o.Set("compositing", Napi::String::New(env, [[l.compositingFilter description] UTF8String]));
  if (l.backgroundColor) {
    NSColor* c = [NSColor colorWithCGColor:l.backgroundColor];
    NSColor* s = [c colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
    if (s) o.Set("bg", Napi::String::New(env, [[NSString stringWithFormat:@"%.2f,%.2f,%.2f,%.2f",
        s.redComponent, s.greenComponent, s.blueComponent, s.alphaComponent] UTF8String]));
  }
  // changed with the lens layer held on, so the difference is in here.
  if (l.filters.count) {
    Napi::Array fa = Napi::Array::New(env);
    uint32_t fi = 0;
    for (id f in l.filters) {
      Napi::Object fo = Napi::Object::New(env);
      @try {
        id nm = [f respondsToSelector:NSSelectorFromString(@"name")] ? [f valueForKey:@"name"] : nil;
        id ty = [f respondsToSelector:NSSelectorFromString(@"type")] ? [f valueForKey:@"type"] : nil;
        if (nm) fo.Set("name", Napi::String::New(env, [[nm description] UTF8String]));
        if (ty) fo.Set("type", Napi::String::New(env, [[ty description] UTF8String]));
        if ([f respondsToSelector:NSSelectorFromString(@"inputKeys")]) {
          NSArray* keys = [f valueForKey:@"inputKeys"];
          for (id k in keys) {
            if (![k isKindOfClass:NSString.class]) continue;
            id v = nil;
            @try { v = [f valueForKey:k]; } @catch (NSException*) {}
            NSString* d = v ? [v description] : @"nil";
            if (d.length > 80) d = [d substringToIndex:80];
            fo.Set(((NSString*)k).UTF8String, Napi::String::New(env, d.UTF8String));
          }
        }
      } @catch (NSException*) {}
      fa.Set(fi++, fo);
    }
    o.Set("filterDetail", fa);
  }
  @try {
    CALayer* pres = l.presentationLayer;
    if (pres && pres.opacity != l.opacity) o.Set("presOpacity", Napi::Number::New(env, pres.opacity));
  } @catch (NSException*) {}
  for (NSString* key in @[@"enabled", @"scale", @"groupName"]) {
    @try {
      id v = [l valueForKey:key];
      if (v) o.Set(key.UTF8String, Napi::String::New(env, [[v description] UTF8String]));
    } @catch (NSException*) {}
  }
  out.Set((*idx)++, o);
  for (CALayer* sub in l.sublayers) ProbeLayers(env, out, sub, depth + 1, idx);
}
static Napi::Value GlassProbe(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  QM_ENTER(env, "handle");
  @autoreleasepool {
    @try {
      NSString* why = nil;
      NSWindow* win = nil;
      Backdrop* bp = Find(info[0], &win, &why);
      if (!bp) return FailNew(env, step, why);
      Backdrop& b = *bp;
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      SetB(o, "windowIsKey", win.isKeyWindow);
      SetB(o, "windowIsMain", win.isMainWindow);
      SetB(o, "appIsActive", NSApp.isActive);
      {
        auto lp = g_lookPins.find((uintptr_t)(__bridge void*)win);
        if (lp != g_lookPins.end()) {
          SetN(o, "lookCaptures", lp->second.captures);
          SetN(o, "lookRestores", lp->second.restores);
        }
      }
      if (!b.glass) { SetS(o, "note", @"no glass view"); return o; }
      SetS(o, "glassClass", NSStringFromClass(b.glass.class));
      Napi::Object props = Napi::Object::New(env);
      step = "methods";
      ProbeMethods(env, props, b.glass);
      o.Set("props", props);
      step = "subviews";
      Napi::Array subs = Napi::Array::New(env);
      uint32_t si = 0;
      for (NSView* v in b.glass.subviews) {
        Napi::Object so = Napi::Object::New(env);
        so.Set("cls", Napi::String::New(env, NSStringFromClass(v.class).UTF8String));
        Napi::Object sp = Napi::Object::New(env);
        ProbeMethods(env, sp, v);
        so.Set("props", sp);
        subs.Set(si++, so);
        if (si > 8) break;
      }
      o.Set("subviews", subs);
      step = "layers";
      Napi::Array layers = Napi::Array::New(env);
      uint32_t li = 0;
      ProbeLayers(env, layers, b.glass.layer, 0, &li);
      o.Set("layers", layers);
      return o;
    QM_CATCH(env)
  }
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("capabilities",    Napi::Function::New(env, Capabilities));
  exports.Set("shapeApiVersion", Napi::Function::New(env, ShapeApiVersion));
  exports.Set("isSupported",     Napi::Function::New(env, IsSupportedFn));
  exports.Set("attach",          Napi::Function::New(env, Attach));
  exports.Set("setMaterial",     Napi::Function::New(env, SetMaterial));
  exports.Set("setShape",        Napi::Function::New(env, SetShape));
  exports.Set("animateShape",    Napi::Function::New(env, AnimateShape));
  exports.Set("reassert",        Napi::Function::New(env, Reassert));
  exports.Set("setTint",         Napi::Function::New(env, SetTint));
  exports.Set("setGlassFit",     Napi::Function::New(env, SetGlassFit));
  exports.Set("setEdge",         Napi::Function::New(env, SetEdge));
  exports.Set("metrics",         Napi::Function::New(env, Metrics));
  exports.Set("probe",           Napi::Function::New(env, Probe));
  exports.Set("glassProbe",      Napi::Function::New(env, GlassProbe));
  exports.Set("pinGlassLook",    Napi::Function::New(env, PinGlassLook));
  exports.Set("glassLookStats",  Napi::Function::New(env, GlassLookStats));
  exports.Set("detach",          Napi::Function::New(env, Detach));
  exports.Set("detachAll",       Napi::Function::New(env, DetachAll));
  exports.Set("deactivateApp",   Napi::Function::New(env, Deactivate));
  return exports;
}

NODE_API_MODULE(qm_backdrop, Init)
