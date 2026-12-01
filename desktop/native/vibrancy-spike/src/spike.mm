// vibrancy-spike — a real NSVisualEffectView hosted INSIDE an Electron
// BrowserWindow, behind the web content, clipped to an arbitrary rounded rect
// that animates on the Core Animation render server.
//
// This is the macOS twin of native/acrylic-spike, which proved the same thing on
// Windows with Windows.UI.Composition and became native/qm-backdrop. Read that
// spike's README first: several of its numbered SPIKE FACTs transfer, one
// transfers INVERTED (see ToAppKit), and one is expected to come out the other
// way entirely (the corner radius, which Windows refused to animate).
//
// THREE PHASES, deliberately gated so each only runs if the previous answered
// yes. The gating is the whole point — it is what stops "nothing appeared" from
// having four possible causes at once:
//
//   1  attach + a garish solid MAGENTA fill   -> is our view VISIBLE, and is it
//                                                BEHIND the page? No material
//                                                involved at all.
//   2  useVibrancy(behindWindow)              -> is it REAL desktop blur?
//   3  maskMode + setShape + animateShape     -> does the MATERIAL clip, and
//                                                does the clip animate off the
//                                                main thread?
//
// EVERY entry point reports which call failed rather than throwing. A failure
// here is the RESULT of the experiment, not an error to be swallowed — and an
// uncaught NSException does not become a JS throw, it calls abort() and takes
// the whole Electron process down with no JS stack. In a module whose selling
// point is "a backdrop that cannot be created must never take a window down",
// that is the worst possible outcome.

#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>

#include <napi.h>

#include <cmath>
#include <cstring>   // memcpy, for the handle Buffer — not pulled in by <string>
#include <string>
#include <vector>

// ── our own container view ──────────────────────────────────────────────────
//
// The container earns its place three times, and is the most important single
// decision in this file:
//
//   1. It is the ANCESTOR whose layer.mask clips the entire descendant subtree.
//      If masking the effect view directly turns out not to clip the material,
//      masking an ancestor is the safest fallback — and because both layers
//      exist from attach, switching mask mode at runtime is free and needs no
//      re-parenting.
//   2. It owns the -hitTest: override, which deletes the click-through question.
//   3. Phase 1's garish fill is the container's OWN backgroundColor, with zero
//      material involved. That is the only way to keep "ok:true but nothing
//      appeared" separable from "the material is wrong".
@interface QMMaskHost : NSView
@end

@implementation QMMaskHost
// An NSVisualEffectView is an ordinary view and returns itself from -hitTest:
// for any point inside its frame. It sits below the web contents so Chromium
// normally claims the event first — but ANYWHERE Chromium declines, we would
// claim it instead, and the pill's click-through margin is exactly such a
// region. Returning nil makes the whole subtree transparent to the mouse.
- (NSView*)hitTest:(NSPoint)point { return nil; }
- (BOOL)acceptsFirstMouse:(NSEvent*)event { return NO; }
// NOT flipped, ON PURPOSE. An isFlipped:YES container works but changes
// hit-testing and every child's coordinate space, and layer.geometryFlipped is
// worse still (it double-flips the mask's own coordinate interpretation). There
// is exactly ONE y-flip in this file and it lives in ToAppKit().
- (BOOL)isFlipped { return NO; }
@end

// ── file-scope state — ONE window, exactly like acrylic-spike ───────────────
//
// Under ARC these are __strong by default. We own the container, the effect view
// and the mask layer, and NOTHING else. The NSView* that comes out of
// getNativeWindowHandle() is BORROWED, is not necessarily the content view, and
// is dead once the window closes — so it is never stored, only re-derived.
static QMMaskHost*         g_container = nil;
static NSVisualEffectView* g_vev       = nil;
static CALayer*            g_mask      = nil;
static NSString*           g_maskMode  = @"layerMask";
static NSString*           g_maskFallback = nil;   // set when the mask had to go
                                                   // somewhere other than the mode asked
static CGFloat             g_radius    = 24.0;
static CGRect              g_shape     = CGRectNull;   // AppKit coords, POINTS
static BOOL                g_attachedAbove = NO;       // which ordering was used
static long                g_generation    = 0;        // fence for late callbacks

// ── the failure shape, identical to qm-backdrop's ──────────────────────────
// { ok:false, failedStep, reason } — the same three fields windowManager.js
// already logs, so the spike's output is the production output.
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

// ── the handle: __bridge ONLY, never __bridge_transfer ─────────────────────
static NSView* ViewFromBuffer(const Napi::Value& v, NSString** why) {
  if (!v.IsBuffer()) { *why = @"argument is not a Buffer"; return nil; }
  Napi::Buffer<char> buf = v.As<Napi::Buffer<char>>();
  if (buf.Length() < sizeof(void*)) { *why = @"buffer too small for a pointer"; return nil; }
  void* p = nullptr;
  memcpy(&p, buf.Data(), sizeof(void*));
  if (!p) { *why = @"null pointer in buffer"; return nil; }
  // getNativeWindowHandle() hands back an NSView*, NOT an NSWindow* (Electron
  // documents the return as HWND / NSView* / Window). Messaging NSWindow
  // methods on it raises NSInvalidArgumentException, which calls abort() — the
  // main process is simply gone, with no JS stack to explain it.
  //
  // __bridge ONLY. The pointer is UNOWNED: Chromium owns that view.
  // __bridge_transfer would consume a +1 we were never given and crash later on
  // window close or the next relayout with a retain-count underflow.
  return (__bridge NSView*)p;
}

// ── THE ONLY Y-FLIP IN THIS FILE ───────────────────────────────────────────
//
// surfaceGeometry emits window-relative DIPs with y measured from the TOP (the
// CSS/Electron convention). Our container is not flipped, so AppKit y counts UP
// from the bottom. Symmetric full-bleed frames look perfect under a flip bug,
// which is exactly why the harness has an ASYMMETRIC preset — it is the oracle
// for this line.
//
// POINTS, NOT PIXELS, and this is the exact INVERSE of the Windows rule.
// CALayer and NSView geometry (bounds, position, cornerRadius) is LOGICAL, so
// DIPs pass straight through with NO backingScaleFactor multiply. On Windows the
// equivalent had to NOT be DPI-corrected because GetClientRect returns physical
// pixels; here, applying a scale doubles the glass on every Retina display.
static inline CGRect ToAppKit(double x, double y, double w, double h, CGFloat containerH) {
  return CGRectMake(x, containerH - y - h, w, h);
}

// Radius can never exceed half the shorter side. Doing the clamp here — rather
// than trusting the caller — means the reported ceiling is the truth and
// "why does radius 200 look like 120" is answered in the log.
static inline CGFloat ClampRadius(CGFloat radius, CGSize size) {
  const CGFloat ceiling = MIN(size.width, size.height) / 2.0;
  if (!(radius > 0)) return 0;
  return MIN(radius, ceiling);
}

// ── mask construction ──────────────────────────────────────────────────────
//
// NEVER assign view.layer = myLayer for a layer-backed view — AppKit owns that
// layer and will replace it. Only ever mutate view.layer, and only ever OWN
// layers we allocated ourselves.
static CALayer* NewMaskLayer(NSWindow* win, CGRect r, CGFloat radius) {
  CALayer* m = [CALayer layer];
  // A plain CALayer with backgroundColor + cornerRadius rather than a
  // CAShapeLayer with a path. That choice deletes the CGPath lifecycle
  // entirely: ARC does NOT manage CF types, so CGPathCreateWithRoundedRect
  // returns +1 and leaks a few hundred KB per morph under a slider drag —
  // invisible in a spike, lethal in a long-running app.
  m.backgroundColor = [NSColor blackColor].CGColor;
  m.frame = r;                                  // POINTS
  m.cornerRadius = ClampRadius(radius, r.size);
  m.masksToBounds = YES;
  m.anchorPoint = CGPointMake(0.5, 0.5);        // so `position` IS the centre
  // contentsScale is NOT inherited. AppKit sets it on VIEW-backed layers and
  // keeps it current across backing-property changes; a layer you allocate
  // yourself defaults to 1.0 forever, and the rounded corners come out visibly
  // stair-stepped on Retina while everything Chromium draws is crisp.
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
  // Cap insets + stretch resizing is what makes ONE small image shape any size
  // of view without distorting the corners.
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

// Honours g_maskMode. Caller is responsible for wrapping this in an
// actions-disabled CATransaction.
//
// THE CENTRAL PROBE of the whole spike. Five modes because the question "does a
// CALayer mask clip the frosted MATERIAL" has no API contract:
// NSVisualEffectView does not draw the blur into its own layer's contents — the
// material comes from a PRIVATE backdrop layer somewhere in its subtree. That
// layer.cornerRadius is known to round vibrancy is suggestive, but it is not the
// same mechanism, so this is measured rather than assumed.
static void BuildMask(NSWindow* win, CGRect r, CGFloat radius) {
  ClearAllMasks();
  g_maskFallback = nil;

  if ([g_maskMode isEqualToString:@"layerMask"] && g_vev) {
    // (1) THE WIN, if it works. layer.mask applies to a layer's whole subtree
    // and SHOULD therefore clip the private backdrop with it.
    g_mask = NewMaskLayer(win, r, radius);
    g_vev.layer.mask = g_mask;

  } else if ([g_maskMode isEqualToString:@"cornerRadius"] && g_vev) {
    // (2) THE CONTROL, known-good for static rounding. If this rounds the
    // vibrancy then the subtree IS clippable at all, which separates "masking
    // does not work here" from "this particular mask API does not". Whole-rect
    // only — it cannot express a sub-rect, so it can never be the answer.
    g_vev.layer.cornerRadius = ClampRadius(radius, g_vev.bounds.size);
    g_vev.layer.masksToBounds = YES;

  } else if ([g_maskMode isEqualToString:@"containerMask"] && g_container) {
    // (3) THE SAFEST FALLBACK if (1) fails: masking an ANCESTOR clips the
    // entire descendant subtree, private backdrop layer included.
    g_mask = NewMaskLayer(win, r, radius);
    g_container.layer.mask = g_mask;

  } else if ([g_maskMode isEqualToString:@"maskImage"] && g_vev) {
    // (4) Apple's DOCUMENTED shaping API for this class, and the honest
    // fallback. But it shapes the VIEW'S OWN FRAME, so an arbitrary sub-rect
    // means animating the view frame — AppKit layout, on the main thread, every
    // frame — and maskImage is a discrete property Core Animation cannot
    // interpolate. It would work and would lose the entire payoff. Probed so
    // that is a measured fact rather than an argument.
    g_vev.maskImage = RoundedMaskImage(ClampRadius(radius, r.size));
    g_vev.frame = r;
  }
  // 'none' falls through deliberately: no mask at all, the baseline.

  // NO MASK GOT BUILT, but one was asked for. That happens in every mode whose
  // target is the effect view whenever the effect view does not exist yet —
  // right after attach (phase 1) and after paintMagenta tears it down. The first
  // run of this spike hit exactly that: clicking "back to magenta" silently
  // disarmed the morph, and the next Mercury click failed with a reason that was
  // true but did not say what to click.
  //
  // The container ALWAYS exists, so mask that instead. It is strictly more
  // useful than having no mask: the magenta phase becomes a MASKABLE solid fill,
  // which proves the mask clips *something* before any material is in the
  // picture — the same isolation logic the magenta phase exists for.
  //
  // Reported as `maskFallback` so it is never mistaken for the real layerMask
  // result. The mode the operator chose is still what gets tested once a
  // material is up.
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

// ── shared diagnostics ─────────────────────────────────────────────────────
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

// Reduce Transparency renders the material as a SOLID fill — the right shape,
// no blur, and everything reports ok. Without this field in the result it reads
// as "the blur doesn't work on my machine" and burns a round trip.
static BOOL ReduceTransparency(void) {
  return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceTransparency;
}
static BOOL ReduceMotion(void) {
  return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
}

// Fills in the fields every result carries. `hasMask` + `maskMode` together are
// what make "the clip did nothing" separable from "the clip was never
// installed" — the distinction the Windows side lost several rounds to.
static void AddCommon(Napi::Object& o, NSWindow* win, NSView* content) {
  if (win) SetS(o, "geometry", GeometryLine(win, content));
  SetS(o, "maskMode", g_maskMode);
  // Names the case where the mask exists but not where the mode asked for it,
  // so a container-masked result is never read as a layerMask result.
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

// ── teardown ───────────────────────────────────────────────────────────────
static void DetachInternal(void) {
  g_generation++;                     // invalidate anything still in flight
  if (g_vev) {
    g_vev.maskImage = nil;
    g_vev.layer.mask = nil;
    [g_vev removeFromSuperview];
  }
  if (g_container) {
    g_container.layer.mask = nil;
    [g_container removeFromSuperview];
  }
  // ARC releases what we own the moment the last strong ref goes.
  g_vev = nil;
  g_container = nil;
  g_mask = nil;
  g_shape = CGRectNull;
  g_attachedAbove = NO;
  // NEVER message the borrowed NSView/NSWindow from here. On the JS side
  // teardown runs on 'closed', by which point they are dead — touching them is
  // a use-after-free.
}

// ── THE SKELETON ───────────────────────────────────────────────────────────
//
// Every entry point below is written exactly like Attach. Do not shorten it:
//   · @autoreleasepool bounds memory growth during a continuous slider drag,
//     which is a different load profile from button clicks and finds different
//     bugs;
//   · the @catch stops an ObjC exception from calling abort() across the N-API
//     boundary;
//   · the main-thread assert turns would-be layer-tree corruption into an
//     ok:false. A synchronous N-API call from Electron's main process IS on the
//     macOS main thread — but say so, because anything ever routed through
//     AsyncWorker or ThreadSafeFunction is not.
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
      // GENUINELY nil for a window that has not been ordered in yet — a real
      // early-attach failure mode, not a defensive nicety.
      if (!win) return Fail(env, step, @"NSView has no window (attach before the window was shown?)");

      step = "contentView";
      NSView* content = win.contentView;
      if (!content) return Fail(env, step, @"window has no contentView");

      step = "teardown";
      DetachInternal();   // a re-attach MUST tear down first — acrylic-spike
                          // SPIKE FACT 10: without it the old clip is orphaned
                          // and later animations fail pointing at the wrong
                          // thing entirely.

      step = "build";
      // ONE actions-disabled transaction for insert + frame + mask + unhide, so
      // the whole thing commits as a SINGLE frame. Adding the view first and
      // masking in a later transaction ships one frame of unmasked full-rect
      // material — a grey flash of the entire window, most visible when the
      // correct shape is a small pill.
      [CATransaction begin];
      [CATransaction setDisableActions:YES];

      g_container = [[QMMaskHost alloc] initWithFrame:content.bounds];
      g_container.hidden = YES;
      g_container.wantsLayer = YES;
      // Default is NSViewNotSizable — the glass would freeze at its creation
      // frame and a resize would leave bare desktop along the new edges. This
      // spike's window is deliberately fixed-size, which is precisely why the
      // harness needs an explicit resize button or this ships broken.
      g_container.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      // PHASE 1: a garish solid fill, no material anywhere near it.
      g_container.layer.backgroundColor =
          [NSColor colorWithSRGBRed:0.847 green:0.106 blue:0.376 alpha:1.0].CGColor;

      // relativeTo:nil is LOAD-BEARING. `relativeTo:` must be an existing
      // SIBLING; AppKit treats an unrelated or nil view as "relative to
      // nothing", which for NSWindowBelow means the absolute bottom. Passing
      // the web-contents view fished out of the hierarchy is fragile because
      // Chromium replaces it.
      //
      // Subview order is also the ONLY ordering contract AppKit documents. A
      // raw [content.layer insertSublayer:atIndex:0] renders fine and then
      // flips ABOVE the page after a devtools open or a display change, because
      // Chromium re-creates its hosted layer on surface changes.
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
      // The single most useful field when a positive result on one Electron
      // version becomes a blank window on the next.
      SetS(o, "contentViewClass", NSStringFromClass(content.class));
      // If Electron built the window WITH `vibrancy`, contentView may already BE
      // an NSVisualEffectView — and inserting below it nests us inside an
      // unmasked full-rect material that no mask of ours can ever clip. That
      // invalidates every subsequent result, so it is shouted about, not logged
      // quietly.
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

// PHASE 1 again, on demand — drop back to the solid fill. Being able to return
// to a known-visible state after a confusing material result is what keeps the
// experiment re-runnable without a restart.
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

// ── PHASE 2 — the effect view. PROPERTY ORDER IS STRICT. ───────────────────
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
      // compile and map to something else entirely on modern macOS, which
      // presents as "the material is wrong" with no error.
      NSVisualEffectMaterial mat = NSVisualEffectMaterialHUDWindow;
      if (matS == "underWindowBackground") mat = NSVisualEffectMaterialUnderWindowBackground;
      else if (matS == "sidebar")          mat = NSVisualEffectMaterialSidebar;
      else if (matS == "popover")          mat = NSVisualEffectMaterialPopover;
      else if (matS == "menu")             mat = NSVisualEffectMaterialMenu;
      else if (matS == "fullScreenUI")     mat = NSVisualEffectMaterialFullScreenUI;

      step = "effectView";
      if (g_vev) { [g_vev removeFromSuperview]; g_vev = nil; }
      g_vev = [[NSVisualEffectView alloc] initWithFrame:g_container.bounds];

      // behindWindow samples the DESKTOP. withinWindow samples content drawn
      // behind the view WITHIN THE SAME WINDOW — and we are the bottom-most
      // subview, so there is nothing behind us and it renders essentially
      // nothing. This is the exact twin of Windows'
      // CreateHostBackdropBrush vs CreateBackdropBrush, where the wrong one
      // rendered solid black: same trap, different colour. Both are exposed as
      // separate buttons and the enum is reported back.
      g_vev.blendingMode = (blendS == "withinWindow")
          ? NSVisualEffectBlendingModeWithinWindow
          : NSVisualEffectBlendingModeBehindWindow;
      g_vev.material = mat;
      // `state` defaults to FollowsWindowActiveState. The real strip is
      // focusable:false and essentially never becomes key, so the material
      // would render in its INACTIVE appearance permanently — a flat
      // desaturated grey that reads as "the material is wrong". The app already
      // passes visualEffectState:'active' at construction, but that option
      // configures the effect view ELECTRON creates, not one we insert.
      //
      // This closes the Windows spike's one unanswered question ("does the blur
      // survive losing focus?") with a documented property instead of a guess.
      g_vev.state = (stateS == "follows") ? NSVisualEffectStateFollowsWindowActiveState
                  : (stateS == "inactive") ? NSVisualEffectStateInactive
                                           : NSVisualEffectStateActive;
      // Appearance is INHERITED. QuickMind's chrome is dark unconditionally
      // (light text on rgba(26,26,32,.88)), so an inherited LIGHT appearance is
      // a design break, not a preference — white text on near-white glass.
      if (appS == "dark")       g_vev.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
      else if (appS == "light") g_vev.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
      else                      g_vev.appearance = nil;   // inherit
      g_vev.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
      g_vev.wantsLayer = YES;

      // ORDER IS STRICT: material/blending/state/appearance -> wantsLayer ->
      // addSubview -> frame -> THEN the mask. A view's backing layer is created
      // lazily; touching .layer before wantsLayer, or before the view is in a
      // window, returns nil or a layer AppKit later replaces — and the mask
      // assignment then goes to a discarded object. NSVisualEffectView is
      // inherently layer-backed, which makes getting this wrong LOOK safe.
      step = "insert";
      [g_container addSubview:g_vev];
      g_vev.frame = g_container.bounds;

      step = "mask";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];
      // Drop the phase-1 magenta so what remains is material and nothing else.
      g_container.layer.backgroundColor = NSColor.clearColor.CGColor;
      BuildMask(g_container.window, g_shape.size.width > 0 ? g_shape : g_container.bounds, g_radius);
      [CATransaction commit];

      step = "result";
      Napi::Object o = Napi::Object::New(env);
      SetB(o, "ok", true);
      // Every enum numerically AND by name, so a screenshot is attributable to
      // an exact value rather than to a guess about which button was clicked.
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

// ── PHASE 3a — the mask-mode probe ─────────────────────────────────────────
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

// ── PHASE 3b — instant shape ───────────────────────────────────────────────
// Returns WHAT IT WROTE TO, or nil if it wrote to nothing.
//
// The first run of this spike had this function return void and SetShape report
// ok:true unconditionally — so with no mask layer and mode `layerMask`, no branch
// below matched, nothing was written, and the result still came back ok:true with
// a populated `shape`. That is the same lie `animateShape`'s old `animatedProps`
// told, in the one place it had not been looked for. A write that writes nothing
// must say so.
static NSString* ApplyShapeNow(CGRect r, CGFloat radius) {
  // WRAP EVERY MODEL WRITE. AppKit suppresses implicit animation for
  // VIEW-BACKED layers (NSView returns NSNull from actionForLayer:forKey:
  // outside an NSAnimationContext), which lulls you into believing CALayer
  // implicit animation is simply off. It is NOT off for layers WE allocated:
  // our mask animates bounds/position/cornerRadius with the default 0.25s
  // ease-in-ease-out action. A slider write then feels laggy-smooth instead of
  // instant, and an explicit CAAnimation plus a model write gives you TWO
  // overlapping animations fighting over one property.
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
    g_vev.frame = r;   // maskImage shapes the FRAME — this is the whole problem
    wroteTo = @"effect view maskImage + frame";
  }
  [CATransaction commit];
  // Do NOT call [CATransaction flush] to "make it land". The runloop commits
  // right after the N-API call returns, and a nested flush can drop an
  // animation that was only just added.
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

      // Re-read the container bounds on EVERY call and never cache them: a
      // resize or a display change moves them, and a cached height silently
      // y-flips against the wrong origin.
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
      // ok MEANS SOMETHING WAS WRITTEN. A shape write that matched no branch
      // used to come back ok:true with a fully populated `shape` field, which
      // reads as a success and is not one.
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

// ── PHASE 3c — the morph ───────────────────────────────────────────────────
// Mercury's DEFAULT curve, and the fallback for anything unrecognised. Matches
// surfaceGeometry's MERCURY easing exactly.
static const float kMercury[4] = { 0.34f, 1.3f, 0.5f, 1.0f };

struct Frame {
  double at = 0, x = 0, y = 0, w = 0, h = 0, radius = 0;
  // An easing is EITHER a CSS keyword OR four bezier control points, because
  // surfaceGeometry's `glass` array emits BOTH — verified against the real
  // table: the neck carries the string "ease-in", every mid frame carries the
  // array [0.34, 1.3, 0.5, 1], and a COLLAPSE carries the time-reversed
  // [0.5, 0, 0.66, -0.3]. A parser that only accepted strings would silently
  // drop every array to the default curve and the collapse would run on the
  // forward curve — a plausible-looking animation with the wrong character and
  // nothing in the log to say so.
  std::string easingName;              // set when a keyword was given
  float bezier[4] = { 0.34f, 1.3f, 0.5f, 1.0f };
  bool hasBezier = false;              // ...or four control points
  bool hasEasing = false;              // either form was present
};

static CAMediaTimingFunction* TimingFor(const Frame& f) {
  // CAMediaTimingFunction does NOT validate its control points the way
  // Windows' CreateCubicBezierEasingFunction does. Mercury's y1 = 1.3 overshoot
  // AND the collapse's y2 = -0.3 are both accepted as authored — which is the
  // OPPOSITE of the Windows finding, where an out-of-range control point was
  // refused and took the entire animation down with it (that refusal is what
  // qm-backdrop's MakeEase exists to survive). macOS keeps the real curve, so
  // there is nothing to clamp and nothing to report as clamped.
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
  // Unrecognised keyword keeps the expressive default rather than failing the
  // whole morph — a typo in one key frame must not cost 620ms of animation.
  return [CAMediaTimingFunction functionWithControlPoints:kMercury[0] :kMercury[1]
                                                        :kMercury[2] :kMercury[3]];
}

// What went into timingFunctions[i], as a human-readable string for the log.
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

      // VALIDATE IN NATIVE CODE. Out-of-order or duplicate `at` is the one
      // failure Core Animation will NEVER report: it re-sorts or replaces, both
      // "succeed", and a five-frame Mercury quietly animates as something
      // nobody wrote.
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
        // CAKeyframeAnimation requires keyTimes[0]==0 and keyTimes[N-1]==1 for
        // the linear calculation mode. Windows allowed the frame at 0 to be
        // OMITTED — that absence is how an interrupt resumes from the live
        // value. CA has no documented equivalent, so it is enforced here and
        // the harness probes both resume strategies against it.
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
        // A per-corner radius OBJECT (which qm-backdrop accepts) is refused with
        // a reason that names the limitation, rather than being coerced to NaN
        // and reported as "non-finite". CALayer.cornerRadius is a single scalar:
        // silently painting a uniform radius when four were asked for is a wrong
        // answer that looks right, which is the worst outcome available.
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
        // BOTH forms, because surfaceGeometry emits both. Tolerant on purpose:
        // an easing is a PREFERENCE and the key frames are the animation, so a
        // malformed curve keeps the default rather than failing the morph. That
        // rule is the direct transfer of qm-backdrop's hardest-won lesson.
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

      // TYPE THESE. An untyped NSMutableArray subscripts to `id`, and dot-syntax
      // property access on `id` does not compile: "property 'UTF8String' not
      // found on object of type 'id'". Bracket form ([x UTF8String]) works on
      // `id` and hides the same mistake, so the fix is the generic parameter
      // rather than the call style. Cost one build round-trip on a machine the
      // author cannot reach.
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
        // valueWithSize:/valueWithPoint:, NOT valueWithCGSize:/valueWithCGPoint:.
        // The CG-named pair is NSValueUIGeometryExtensions from UIKit's
        // UIGeometry.h — iOS/tvOS/watchOS/Catalyst only. On macOS they do not
        // exist and the build dies with "no known class method for selector
        // 'valueWithCGSize:'". NSSize IS CGSize and NSPoint IS CGPoint on
        // 64-bit, so what Core Animation receives is byte-identical.
        [vBounds addObject:[NSValue valueWithSize:r.size]];
        [vPos addObject:[NSValue valueWithPoint:NSMakePoint(CGRectGetMidX(r), CGRectGetMidY(r))]];
        [vRad addObject:@(rad)];
        [keyTimes addObject:@(f.at)];
        last = r;
        lastRad = rad;
      }

      // ── THE COUNTS, AND THE EASING SHIFT ───────────────────────────────
      // Three independent rules, and the compiler checks NONE of them:
      //     values           N entries
      //     keyTimes         N entries, [0]==0 and [N-1]==1
      //     timingFunctions  N-1 entries, ONE PER INTERVAL
      // Supply N timing functions and the extra is ignored; supply fewer and
      // the remaining segments silently go LINEAR. Both "work".
      //
      // DIRECTION: timingFunctions[i] governs the segment
      // values[i] -> values[i+1] — the segment STARTING at frame i. That is the
      // CSS @keyframes convention and the OPPOSITE of Windows Composition,
      // where an easing governs the segment ENDING at its key frame. A THIRD
      // convention for the same data, and the class of confusion that cost the
      // Windows side a full debugging round.
      //
      // surfaceGeometry's `glass` array carries COMPOSITION easing (on the frame
      // that ENDS the segment; the frame at 0 carries none). Converting is
      // therefore a shift by one in the OTHER direction from its `css` array:
      //
      //       timingFunctions[i] = easingOf(glass[i + 1])
      //
      // and frame 0's absent easing is naturally correct because there is no
      // interval before it. DO NOT feed in the already-shifted `css` array —
      // that shift is applied once inside mercuryKeyframes, and applying it
      // twice IS the bug. The harness's lopsided isolation test exists to prove
      // this line empirically rather than by argument.
      for (size_t i = 0; i + 1 < N; i++) {
        [timing addObject:TimingFor(frames[i + 1])];
        [easeNames addObject:EasingLabel(frames[i + 1])];
      }

      // Three cleanly interpolatable properties, structurally the same model as
      // Windows' four edges plus radii.
      //
      // Do NOT animate CAShapeLayer.path instead. Path interpolation is only
      // defined between paths with the same number and type of control points,
      // and CGPathCreateWithRoundedRect emits a plain rectangle at radius 0 and
      // arcs above it — so a radius-0 frame and a stadium frame tear.
      NSString* keys[3] = { @"bounds.size", @"position", @"cornerRadius" };
      NSArray* vals[3]  = { vBounds, vPos, vRad };
      id dests[3] = {
        [NSValue valueWithSize:last.size],
        [NSValue valueWithPoint:NSMakePoint(CGRectGetMidX(last), CGRectGetMidY(last))],
        @(lastRad),
      };

      // `submitted`, NOT `animated` — and the distinction is the whole point.
      //
      // -addAnimation:forKey: has NO failure signal. It stores the animation
      // under the key whether or not the keyPath resolves to anything, and
      // reading it back with -animationForKey: returns it either way. So a list
      // built here can only ever mean "we called addAnimation", never "this
      // property moved". Naming it `animatedProps` would recreate the exact
      // Windows masquerade this spike exists to avoid: ok:true, three props
      // listed, and a clip standing perfectly still.
      //
      // Motion is MEASURED, by probe() sampling the presentation layer
      // mid-flight. Nothing in this function is allowed to claim it.
      NSMutableArray<NSString*>* submitted = [NSMutableArray array];
      NSMutableArray<NSString*>* refused   = [NSMutableArray array];
      g_generation++;

      step = "commit";
      [CATransaction begin];
      [CATransaction setDisableActions:YES];

      for (int i = 0; i < 3; i++) {
        // ONE REJECTED PROPERTY MUST NOT CANCEL THE WHOLE MORPH, and `ok` must
        // keep meaning "something moved". Windows learned this twice: a
        // malformed easing threw inside the build loop and discarded every key
        // frame, then the eight StartAnimation calls in one try meant one
        // refused property cancelled the other seven. Both presented as "the
        // native path was never selected". CA's silent refusals differ in
        // KIND — a keyPath typo, a nil mask layer, a layer with no window — but
        // the design rule transfers unchanged.
        @try {
          if (!g_mask) {
            [refused addObject:[NSString stringWithFormat:@"%@ (no mask layer in maskMode `%@`)", keys[i], g_maskMode]];
            continue;
          }
          CAKeyframeAnimation* a = [CAKeyframeAnimation animationWithKeyPath:keys[i]];
          a.values = vals[i];
          a.keyTimes = keyTimes;
          a.timingFunctions = timing;
          // SAY IT even though it is the default. kCAAnimationPaced and
          // kCAAnimationRotateAuto IGNORE both keyTimes AND timingFunctions by
          // design — someone will eventually try .paced to "smooth" the morph
          // and it will silently delete the entire authored timing (the 0.26
          // neck arrives at 0.20 and the flood disappears).
          a.calculationMode = kCAAnimationLinear;
          a.duration = ms / 1000.0;
          // KEEP THE DEFAULTS, and land the destination in the MODEL value in
          // this same transaction. On removal a layer reverts to its model
          // value, so an animation-only write plays 620ms correctly and then
          // snaps back in a single frame. The tempting fix
          // (removedOnCompletion=NO + fillMode=forwards) hides that by leaving
          // a stack of animations whose model value now lies — which breaks
          // interrupt/resume and leaks one animation per morph.
          a.removedOnCompletion = YES;
          a.fillMode = kCAFillModeRemoved;
          [g_mask addAnimation:a forKey:keys[i]];
          [submitted addObject:keys[i]];
        } @catch (NSException* e) {
          [refused addObject:[NSString stringWithFormat:@"%@(%@)", keys[i], e.reason ?: e.name]];
        }
        // LAND THE DESTINATION on every property, refused or not — so a refusal
        // costs that property's MOTION and nothing else, and the model value
        // stays truthful for the next morph.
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
        // ok:true means SUBMITTED, and says so in the result rather than letting
        // the reader assume otherwise. The Windows side spent several rounds on
        // a log line that read like a success and wasn't one.
        SetS(o, "verdict", @"SUBMITTED — this does NOT prove motion. Call probe() mid-flight to measure it, and blockMain() to prove the render server owns it.");
      }
      SetN(o, "ms", ms);
      SetN(o, "frameCount", (double)N);
      // Printing the counts makes an off-by-one a LOG LINE rather than a
      // suspicion inferred from a screenshot.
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
//
// Never assume the insertion is permanent. A style-mask change (setFocusable),
// an appearance change, an active-state change, a Space switch or a wake can
// make AppKit rebuild or re-order the content view's subviews, and
// NSVisualEffectView redoes its internal layer setup on those transitions —
// anything attached to its layer is fair game.
//
// `repaired` is the payoff: it turns "the glass sometimes disappears" into a log
// line that NAMES which link broke.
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
      // POINTER IDENTITY, not just non-nil: AppKit can install its own mask, or
      // replace the layer wholesale, and a non-nil mask that is not OURS clips
      // to the wrong shape while every field still reads plausible.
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
        // THE SHARPEST OBSERVATION IN THE WHOLE DESIGN: insertion and mask state
        // are OBSERVABLE and the backdrop's HEALTH is not. If the glass is dead
        // and `repaired` is empty, the failure is in the private backdrop and
        // only rebuild() can cure it — which is exactly what windowManager.js
        // already records for Electron's own vibrancy path.
        SetS(o, "note", @"nothing to repair. If the glass is STILL dead, the private backdrop is what broke — only rebuild() cures that, and it is not observable from here.");
      }
      AddCommon(o, win, content);
      return o;
    } @catch (NSException* e) {
      return Fail(env, "reassert", [NSString stringWithFormat:@"%@: %@", e.name, e.reason ?: @"?"]);
    } @catch (...) { return Fail(env, "reassert", @"C++ exception"); }
  }
}

// ── rebuild() — the macOS twin of Electron's `null -> hud` ─────────────────
static Napi::Value Rebuild(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  @autoreleasepool {
    @try {
      if (!g_container) return Fail(env, "attach", @"run attach() first");
      if (!g_vev) return Fail(env, "vibrancy", @"no effect view — run useVibrancy() first");
      NSWindow* win = g_container.window;

      // Capture what to restore BEFORE tearing down.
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

// ── probe() — the instrument that MEASURES motion ──────────────────────────
//
// animateShape can only report what it SUBMITTED. This reports what the render
// server is actually drawing, by sampling the presentation layer. Poll it from
// the harness during a morph and the numbers either move or they don't — no
// adjectives, no screenshots, no inference.
//
// The presentation layer is a COPY as of the last commit, so it lags by up to a
// frame, and it is nil for a layer that is not in a live render tree. Both are
// reported. This is a DIAGNOSTIC ONLY — never build interrupt/resume on it (see
// the resume buttons, which use surfaceGeometry.mercuryAt instead).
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
      // The MODEL value alongside it. Mid-flight these should DIFFER; if they
      // are identical throughout a 620ms morph, the animation is not running and
      // `submittedProps` was telling you nothing.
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

// ── blockMain(ms) — the ONLY thing that PROVES the payoff claim ─────────────
//
// Deliberately wedges the main thread with a busy wait. Fire a morph, then call
// this: if the glass KEEPS MOVING while JavaScript, AppKit and the whole main
// thread are frozen, the animation is running on the Core Animation render
// server and nothing in our process is driving it. If it freezes with the main
// thread, it is main-thread work wearing a CAAnimation costume and the entire
// economic case for the module is gone.
//
// A CPU sample tells you the same thing in a profile; this tells you with your
// eyes, which is what a remote operator can actually report.
static Napi::Value BlockMain(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (![NSThread isMainThread]) return Fail(env, "thread", @"not on the macOS main thread");
  double ms = info.Length() > 0 && info[0].IsNumber() ? info[0].As<Napi::Number>().DoubleValue() : 400;
  if (!std::isfinite(ms) || ms < 0) ms = 0;
  if (ms > 3000) ms = 3000;   // do not let a typo hang the app for a minute
  const NSTimeInterval start = [NSDate timeIntervalSinceReferenceDate];
  // A busy wait, NOT usleep and NOT a runloop spin: the point is that the main
  // thread does no work at all, including no runloop turns. Anything that
  // services the runloop would let AppKit keep drawing and invalidate the test.
  while ([NSDate timeIntervalSinceReferenceDate] - start < ms / 1000.0) { /* spin */ }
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

// The export list and harness/main.js's REQUIRED array must stay in step — the
// stale-binary guard is the whole reason a forgotten rebuild is a load-time
// error instead of "the feature silently does nothing".
Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("attach",       Napi::Function::New(env, Attach));
  exports.Set("useVibrancy",  Napi::Function::New(env, UseVibrancy));
  exports.Set("paintMagenta", Napi::Function::New(env, PaintMagenta));
  exports.Set("maskMode",     Napi::Function::New(env, MaskMode));
  exports.Set("setShape",     Napi::Function::New(env, SetShape));
  exports.Set("animateShape", Napi::Function::New(env, AnimateShape));
  // The two instruments. animateShape can only report what it SUBMITTED; these
  // are what turn that into a measurement.
  exports.Set("probe",        Napi::Function::New(env, Probe));
  exports.Set("blockMain",    Napi::Function::New(env, BlockMain));
  exports.Set("reassert",     Napi::Function::New(env, Reassert));
  exports.Set("rebuild",      Napi::Function::New(env, Rebuild));
  exports.Set("diagnostics",  Napi::Function::New(env, Diagnostics));
  exports.Set("detach",       Napi::Function::New(env, Detach));
  return exports;
}

NODE_API_MODULE(vibrancy_spike, Init)
