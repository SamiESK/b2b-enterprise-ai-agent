# vibrancy-spike

**Throwaway experiment. Not part of the app, not built by `npm start`, safe to
delete.** Nothing in `desktop/` requires this directory.

It answers one question: **can a real `NSVisualEffectView` be clipped to an
arbitrary rounded rect and keyframe-animated on the Core Animation render
server, inside an Electron `BrowserWindow`, behind the web content?**

If yes, macOS gets what Windows already has — `native/qm-backdrop`, whose spike
was `native/acrylic-spike`. Read that spike's README first; several of its
numbered SPIKE FACTs transfer, one transfers **inverted**, and one is expected to
come out the other way entirely.

---

## Why this exists

macOS today has the **identical** problem Windows had. From
`lib/windowManager.js`, on the strip window's creation options:

> macOS vibrancy paints the material across the **WHOLE window rect**, not just
> where CSS content sits — turning it on here made the empty margin around the
> capsule render as a flat gray block. Vibrancy is switched on only while
> expanded.

That is word for word the WCA-acrylic problem `qm-backdrop` solved with a
`CompositionRectangleClip`. Consequences today:

- The **collapsed pill has no real glass at all** on macOS — it is an opaque CSS
  capsule.
- The morph is the **window tween** (`setBounds` per frame), the janky path.
- A permanent 2s `_vibrancyGuard`, a `_hardResetStripVibrancy`, and a
  tear-down/rebuild on every expand and collapse all exist *only* because the
  material cannot be shaped.

---

## Prerequisites

- macOS 11+ (the module targets 11.0; the material enums used are 10.14+)
- Xcode Command Line Tools (`xcode-select --install`)
- Python 3 on `PATH` (node-gyp needs it)

## Run it

```bash
cd desktop/native/vibrancy-spike
npm install          # installs node-addon-api. Does NOT build — see below.
npm run build        # arm64. On an Intel Mac: npm run build:intel
npm run spike
```

`npm install` deliberately does **not** build. npm auto-runs `node-gyp rebuild`
for any package with a `binding.gyp`, which targets the local **Node** headers —
the resulting binary then fails to load in Electron with a
`NODE_MODULE_VERSION` mismatch. The real build targets Electron's headers and
gets its own script.

Two windows open. The **left** one is the subject and holds no controls. The
**right** one is the control panel and the log. *A screenshot of the controls
window plus the terminal output is a complete result.*

---

## What to report, step by step

The author has no Mac. Every branch below leads to a different next move, so
please answer the specific question rather than "it works" / "it doesn't".

### Step 1 — `1. attach (below)`

Expect a **garish magenta slab**. No material is involved at this point on
purpose, so a blank window can only mean the transparency chain is shut, never
that the material is wrong.

| what you see | what it means |
|---|---|
| Magenta slab, pink **`WEB CONTENT`** box still **READABLE** on top | **It works.** Our view is behind the page. Go to step 2. |
| Magenta slab, the marker is **GONE** | We are on top of the page. Click `1b. attach ABOVE` — it should reproduce that deliberately. |
| `1` and `1b` look **identical** | The ordering parameter is not controlling z-order. The result is worthless either way — send both log entries. |
| `ok: true` but **no magenta at all** | A transparency gate is shut. Send `contentViewClass`, `contentViewIsVisualEffect` and `geometry`. |
| `ok: false` | Send `failedStep` + `reason`. That names the exact call. |

Then stress it: open devtools on the subject window, drag it to another display,
toggle fullscreen — and re-read the marker each time. Chromium re-creates its
hosted layer on surface changes, so an ordering that survives all three is real.

**If `contentViewIsVisualEffect` is `true`, stop and say so.** It invalidates
every later result.

### Step 2 — `2. behindWindow + HUD`

The magenta should become **actual desktop blur**. Drag a Finder window behind
the subject window; the blur should change.

| what you see | what it means |
|---|---|
| Real blur that tracks what's behind it | Working. Go to step 3. |
| Nearly clear, or a faint grey wash | You clicked `2b. withinWindow` — it samples *in-window* content, and we are the bottom-most view, so there is nothing to sample. Expected. |
| A flat opaque grey block in the right shape | Check `reduceTransparency` in the result. That is System Settings → Accessibility, not a bug. |

**A judgement only you can make:** try `2c. underWindowBackground` and
`2d. sidebar` too, and say which reads best against QuickMind's dark chrome.

### Step 3 — the central question

**Click `3b. cornerRadius (CONTROL)` FIRST.** If that rounds the vibrancy, the
subtree is clippable at all — which separates "masking doesn't work here" from
"this particular mask API doesn't".

Then `3. layer.mask on effect view`. Three outcomes, and this spike exists to say
which:

| what you see | verdict |
|---|---|
| The frosted material **clips to the rounded rect** | **WIN.** This is the whole thing. |
| The material still paints the **full 900×640**, only subviews clip | The mask is cosmetic. Try `3c. mask on CONTAINER`. |
| The material **collapses to a flat translucent fill** the moment a mask exists | Masking defeats the backdrop allocation. Fall back to `3d. maskImage`, and the payoff claim is in trouble. |

Every result carries `hasMask` and `maskMode`, so "the clip did nothing" is never
confusable with "the clip was never installed".

### Step 4 — geometry

`4c. asymmetric TOP-left` is the **y-flip oracle**. It must hug the **top**-left
of the window. A symmetric full-bleed rect looks perfect even with the flip
inverted, which is why this preset exists. If it hugs the *bottom*-left instead,
`ToAppKit()` is wrong and everything else is untrustworthy.

Drag the radius slider. It should feel **instant**, not smoothly laggy — laggy
means an implicit `CATransaction` animation is firing on every write.

### Step 5 — the morph

Frames come from the **real** `lib/surfaceGeometry.js`: the real Mercury table,
the real 620 ms, the real `[0.34, 1.3, 0.5, 1]` overshoot, and the real
composition-easing convention. A hand-typed table would prove nothing about the
data the app actually sends.

- `5. Mercury expand` — **is it smooth?** Compare honestly against today's
  window tween. Does the neck read as a neck? Do the corners animate cleanly or
  stair-step?
- `5e. expand @1000ms` — **watch the last frame specifically.** A single-frame
  jump back to the pill at the very end is the `removedOnCompletion` trap, and
  620 ms is fast enough to hide it.
- `★ 3-frame LOPSIDED easing` — **say which half accelerates.** The first
  segment should. If the second does, the easing shift is backwards. This is the
  only way to settle it; guessing cost the Windows side a full round.
- `★ radius-only keyframes` — the box never moves, only the corners. Rounded →
  the radius path works. **Square → Core Animation is refusing the property,
  which is exactly what Windows did, and that is the real finding.**
- `5c. resume (drop frame 0)` — **expected to be refused**, with a message saying
  so. Windows resumes an interrupt by *omitting* frame 0; CA requires
  `keyTimes[0] == 0`. `5d` does it the other way. If 5c is refused and 5d is
  smooth, that is a hard API divergence to document at the facade.

### Step 5½ — the measurement (do not skip this)

`animateShape` can only report what it **submitted**. `-addAnimation:forKey:` has
no failure signal — Core Animation stores the animation under the key whether or
not the keyPath resolves, and reading it back returns it either way. So the
result's `submittedProps` means *"we called addAnimation"* and nothing more, which
is why it carries an explicit `verdict` saying so. Believing that field is how
Windows spent several rounds on a log line that read like success and wasn't.

Two buttons turn it into a number:

- **`★ MEASURE`** — fires a real Mercury expand and samples the *presentation
  layer* eight times across the 620 ms. You get a table. The `w`/`h` columns must
  climb from pill to panel, `live` must diverge from `model`, and the
  `cornerRadius` column settles the question Windows answered "no" to. The result
  states its own verdict: `MOVED` / `DID NOT MOVE`, and
  `cornerRadiusAnimates: YES/NO`.
- **`★ BLOCK PROOF`** — fires a 1600 ms morph, waits 200 ms, then **freezes the
  main thread for 900 ms**. Watch the glass *during* the freeze. If it keeps
  morphing while JavaScript and AppKit are wedged, the render server owns it and
  nothing in our process is driving it — the entire economic case for the module.
  If it freezes with the main thread, it is main-thread work in a `CAAnimation`
  costume and the claim is dead. **Please say which.**

A CPU sample says the same thing in a profile, and is worth capturing too:

```bash
sample Electron 2 -file /tmp/spike-sample.txt
```

But the block proof is the one you can report with your eyes.

### Step 6 — the app's real hazards

After each, does the glass survive? Then click `reassert()` and paste
`repaired` — it names which link broke.

- `focusable(false)` / `(true)` — the app toggles this **twice** per open/close
  cycle. If it orphans the view, the glass dies on the first expand.
- `opacity .5` — already recorded as killing Electron's vibrancy path. Does it
  kill ours?
- `resize 1200x800` — the `autoresizingMask` check. The real window is
  fixed-size, which is exactly why this button exists.
- `Electron setVibrancy('hud')` — expected to be **incompatible** (it installs
  its own unmasked full-rect view). Proving it makes the mutual-exclusion gate a
  measured requirement rather than a precaution.
- **Swipe to another Space and back. Sleep and wake. Unplug an external
  display.** Then `reassert()`. If `repaired` is empty and the glass is *still*
  dead, the private backdrop is what broke and only `rebuild()` cures it — that
  determines whether the 2s guard machinery survives into the real module.
- `attach/detach x100` — reports RSS before/after. A few MB of jitter is normal;
  tens of MB is a leak.

---

## Gotchas — each of these would have cost a debugging round

1. **`layer.mask` on `NSVisualEffectView` is undocumented for this class.** The
   material comes from a *private backdrop layer* in the view's subtree, not from
   the view's own layer contents. That `cornerRadius` + `masksToBounds` is known
   to round vibrancy is suggestive but is **not the same mechanism**. This is the
   spike's central unknown, which is why it is a five-way runtime switch instead
   of an assumption.
2. **Name the source `.mm`.** node-gyp picks the compiler by *extension*. A
   `.cpp` plus `OTHER_CFLAGS: ['-x','objective-c++']` also applies that flag to
   node-addon-api's headers.
3. **ARC is OFF by default under node-gyp.** `CLANG_ENABLE_OBJC_ARC: 'YES'` is
   set explicitly. Without it every `alloc/init` is an unbalanced +1 and the
   superview's removal frees a view a static still points at — `EXC_BAD_ACCESS`
   in `objc_msgSend` on the *second* attach.
4. **`getNativeWindowHandle()` is an `NSView*`, not an `NSWindow*`.** Messaging
   NSWindow methods on it raises `NSInvalidArgumentException` → `abort()`: the
   whole main process vanishes with no JS stack. `__bridge` only — the pointer is
   unowned; `__bridge_transfer` consumes a +1 we were never given.
5. **Points, not pixels — the exact INVERSE of the Windows rule.** CALayer and
   NSView geometry is logical, so `surfaceGeometry`'s DIPs pass through with *no*
   `backingScaleFactor` multiply. On Windows the equivalent must not be
   DPI-corrected because `GetClientRect` returns physical pixels. Applying a
   scale here doubles the glass on every Retina display.
6. **Exactly ONE y-flip, in one place** (`ToAppKit`). `surfaceGeometry` emits
   y-from-top; the content view is not flipped, so AppKit counts up from the
   bottom. Symmetric frames look perfect under a flip bug — hence preset `4c`.
7. **Implicit `CATransaction` animations are OFF for view-backed layers and ON
   for layers you allocate yourself.** That asymmetry is the trap: it makes the
   code *look* safe. Every model write here is inside
   `[CATransaction setDisableActions:YES]`.
8. **`CAKeyframeAnimation` has three independent count rules and the compiler
   checks none:** `values` N, `keyTimes` N with `[0]==0` and `[N-1]==1`,
   `timingFunctions` **N-1** (one per interval). Too many and the extra is
   ignored; too few and the remaining segments silently go linear. Both
   "succeed". The counts are printed in every result.
9. **Easing direction is a THIRD convention.** `timingFunctions[i]` governs the
   segment *starting* at frame i — the CSS convention, and the **opposite** of
   Windows Composition, where an easing governs the segment *ending* at its key
   frame. `surfaceGeometry` emits composition easing, so the conversion is
   `timingFunctions[i] = easingOf(glass[i+1])`. Do **not** feed in the
   already-shifted `css` array; applying that shift twice is the bug.
10. **`calculationMode` silently discards your work.** `kCAAnimationPaced` and
    `kCAAnimationRotateAuto` ignore *both* `keyTimes` and `timingFunctions` by
    design. Someone will eventually try `.paced` to "smooth" the morph.
11. **Easings arrive as 4-number ARRAYS as well as strings.** The real `glass`
    table carries `"ease-in"` on the neck, `[0.34, 1.3, 0.5, 1]` on the mid
    frames, and the time-reversed `[0.5, 0, 0.66, -0.3]` on a collapse. A parser
    that only accepted strings would drop every array to the default curve and
    run the collapse on the *forward* curve — plausible-looking, wrong character,
    silent. (Found by testing the harness against the real module before writing
    a line of the Mac side.)
12. **`CAMediaTimingFunction` does NOT validate control points** — Mercury's
    `y1 = 1.3` and the collapse's `y2 = -0.3` are both accepted as authored. This
    is the opposite of the Windows finding, where an out-of-range control point
    was *refused* and took the whole animation down with it. macOS keeps the real
    curve; there is nothing to clamp.
13. **Keep `removedOnCompletion = YES`** and land the destination in the model
    value in the same transaction. On removal a layer reverts to its model value,
    so an animation-only write plays correctly and then snaps back in one frame.
    The tempting fix (`fillMode = forwards`) hides that behind a stack of
    animations whose model value now lies.
14. **One refused property must not cancel the morph**, and `ok` must keep
    meaning "something moved". Windows learned this twice — a malformed easing
    discarded every key frame, then eight `StartAnimation` calls in one `try`
    meant one refusal cancelled the other seven. Both presented as *"the native
    path was never selected"*.
15. **`relativeTo:nil` is load-bearing.** Subview order is the only ordering
    contract AppKit documents. A raw `[content.layer insertSublayer:atIndex:0]`
    renders fine and then flips *above* the page after a devtools open or a
    display change.
16. **`state` defaults to `FollowsWindowActiveState`.** The real strip is
    `focusable:false` and never becomes key, so the material would render
    permanently desaturated — reading as "the material is wrong".
    `NSVisualEffectStateActive` closes the Windows spike's one unanswered
    question ("does the blur survive losing focus?") with a documented property.
17. **`autoresizingMask` defaults to `NSViewNotSizable`** — the glass would
    freeze at its creation frame and a resize would leave bare desktop along the
    new edges.
18. **The backdrop detaches and there is NO getter for its health.** Insertion
    and mask state stay observable and correct while the glass is dead. That is
    why `reassert()` reports `repaired` *and* says so when it has nothing to
    repair.
19. **Teardown on `'closed'`, never `'close'`.** A close can be prevented (the
    app uses hide-on-close for overlay surfaces) and tearing down there leaves a
    re-shown window permanently glassless.
20. **The container view returns `nil` from `-hitTest:`.** An
    `NSVisualEffectView` claims any point inside its frame, and anywhere Chromium
    declines an event we would claim it — the pill's click-through margin is
    exactly such a region.
21. **`[NSValue valueWithCGSize:]` and `valueWithCGPoint:` DO NOT EXIST on
    macOS.** They are `NSValueUIGeometryExtensions` from UIKit's `UIGeometry.h` —
    iOS/tvOS/watchOS/Catalyst only. The build dies with *"no known class method
    for selector 'valueWithCGSize:'"*. Use `valueWithSize:` / `valueWithPoint:`;
    `NSSize` **is** `CGSize` and `NSPoint` **is** `CGPoint` on 64-bit, so what
    Core Animation receives is byte-identical. (The first draft of this file had
    all four sites wrong. It would have cost a build round-trip.)
22. **`-addAnimation:forKey:` has NO failure signal, and reading it back does not
    give you one.** CA stores the animation under the key whether or not the
    keyPath resolves. Any list built at submission time can only mean "we called
    addAnimation" — so it is named `submittedProps`, it ships a `verdict` field
    saying it proves nothing, and motion is measured separately by `probe()`
    sampling the presentation layer. A field called `animatedProps` derived this
    way is the Windows all-or-nothing masquerade in a new costume.
23. **`presentationLayer` is a diagnostic, never a mechanism.** It is a copy as
    of the last commit (up to a frame stale) and is nil for a layer not in a live
    render tree. Both are reported. The resume buttons use
    `surfaceGeometry.mercuryAt` instead, which is what the repo already built for
    exactly this.
24. **An untyped `NSMutableArray` subscripts to `id`, and dot-syntax on `id`
    does not compile** — *"property 'UTF8String' not found on object of type
    'id'"*. Bracket form (`[x UTF8String]`) compiles fine on `id` and hides the
    same mistake, so the fix is the generic parameter
    (`NSMutableArray<NSString*>*`), not the call style. Every array in this file
    is specialized for that reason. Cost one build round-trip.
25. **A per-corner radius object is REFUSED with a reason.** `CALayer.cornerRadius`
    is uniform; `qm-backdrop` accepts four. Coercing the object to `NaN` and
    reporting "non-finite" hides the real limitation, and silently painting a
    uniform radius when four were asked for is a wrong answer that looks right.

---

## Already ruled out — don't retry these

- **Raw `insertSublayer:atIndex:0` on the content view's layer.** Renders, then
  reorders above the page when Chromium re-creates its hosted layer.
- **`view.layer = myLayer`** for a layer-backed view. AppKit owns that layer and
  replaces it; only ever *mutate* `view.layer`.
- **Animating `CAShapeLayer.path`.** Path interpolation is only defined between
  paths with the same number and type of control points, and
  `CGPathCreateWithRoundedRect` emits a plain rectangle at radius 0 and arcs
  above it — so a radius-0 frame and a stadium frame tear.
- **`CGPath`/`CGColor` create functions under ARC.** ARC does not manage CF
  types; they return +1 and leak under a slider drag. A plain `CALayer` with
  `backgroundColor` + `cornerRadius` avoids the lifecycle entirely.
- **`[CATransaction flush]` to "make it land".** The runloop commits right after
  the N-API call returns, and a nested flush can drop an animation just added.

---

## If it works

The productionised module (`native/qm-vibrancy`) drops in behind the *existing*
`lib/backdrop.js` façade — its `IS_WIN` gate becomes a platform switch, and
`_mercurySpec`'s first line (`if (!backdrop.isNativeShape(win)) return _bail(…)`)
stops bailing on darwin. Everything above the native layer is already
platform-neutral and unchanged: `surfaceGeometry.js`, `_mercurySpec`,
`_runMercury`, `_settled`, the renderer's WAAPI twin, and the 386 tests.

Deleted on the macOS side: the expanded-only vibrancy rule, the four
`_setStripVib` call sites, the 2s `_vibrancyGuard`, `_hardResetStripVibrancy` —
and the collapsed pill finally gets real glass.

Still to add, which this spike deliberately does **not** exercise: a universal
`lipo` build (arm64 + x86_64, per `scripts/stage-mac-helper.js`), `build.files` +
`asarUnpack` entries with the `app.asar.unpacked` path rewrite, hardened-runtime
signing of the nested `.node` verified with `codesign -dvvv` / `spctl -a -vvv` /
`xcrun stapler validate`, and honouring `accessibilityDisplayShouldReduceMotion`
by degrading to `ms: 0` (a cut, never a slower morph).

## If it doesn't

The named fallback: a **sibling always-on-top borderless click-through
`NSWindow`** holding the masked effect view, position-synced to the strip. Every
building block above carries over unchanged — the mask, the keyframe animation,
the geometry conversion — which is why it is the fallback and not the first
choice. It costs a second window to keep in sync, and window-level sync is
exactly the per-frame main-thread work this whole exercise exists to remove.
