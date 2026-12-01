# qm-backdrop

Animated Windows acrylic hosted on **our own `Windows.UI.Composition` visual tree
inside an Electron `BrowserWindow`, behind the web content** — with the shape and
per-corner radii animating on the **DWM compositor thread**, while the OS window
never moves or resizes.

Productionised from `desktop/native/acrylic-spike`, which proved the approach on
**Windows 11 10.0.26200, Electron 33, DPI 100%**.

---

## Why this exists

The pill → panel morph used to animate the **OS window bounds** ~30×/second,
because native acrylic paints the whole window rect — so the window had to *be*
the shape. Every frame of that is `SetWindowPos` → `WM_SIZE` → renderer repaint,
with the browser process taking a resize lock and stalling on the renderer. That
is why it felt laggy, and it is **structural, not tunable**.

Acrylic is also available as a **composition brush painted onto a visual**, and
that visual's rounded-rect clip is an ordinary animatable property driven by DWM
at vsync, decoupled from the HWND entirely. That is how the Windows 11 Start menu
does it: the acrylic is on an *element* inside a window that never moves.

**How it can work at all:** Windows allows exactly **two** DirectComposition
targets per HWND — one *topmost*, one not. Chromium takes the topmost one
(`ui/gl/dc_layer_tree.cc` → `CreateTargetForHwnd(window_, TRUE, …)`). The
non-topmost layer sits **below** the web content and **above** anything painted
directly to the HWND. That is exactly where a backdrop belongs, and it is free.

As far as published prior art goes, nobody has done this in Electron. Everything
in the "Gotchas" section at the bottom was learned the hard way; none of it is
documented anywhere else.

---

## Status

| | |
|---|---|
| **Proven** (in the spike, on real hardware) | attaching a non-topmost `DesktopWindowTarget` to Electron's HWND, real host-backdrop acrylic on it, animated `RectangleClip` edges + per-corner radii, all at Windows 11 26200 / Electron 33 / 100% DPI |
| **Written but NOT yet compiled or run** | everything in this directory. It was authored on Linux with no Windows SDK. See "What must be tested on Windows" at the bottom. |

---

## API

```js
const bd = require('./native/qm-backdrop');   // main process only
```

Every function is **safe to call on any platform and in any state**. On macOS and
Linux they no-op and `isSupported()` returns `false` — macOS keeps its existing
`NSVisualEffectView` vibrancy path untouched. Nothing throws for an expected
condition; failures come back as `{ ok: false, reason, … }`.

### `isSupported() → boolean`

`true` when: platform is win32, the addon loaded, the OS build is ≥ 18362, and
the kill switch is off.

> A `true` here is **not** a promise that `attach()` will succeed — a GPU with no
> composition support still fails at `Compositor()` creation. **Always check the
> `ok` on `attach()`'s return** and fall back on `false`.

### `attach(browserWindow, opts?) → { ok, …diagnostics }`

Claims the window's non-topmost composition layer and paints a backdrop on it.

| option | default | meaning |
|---|---|---|
| `material` | `'acrylic'` | `'acrylic'` \| `'none'` |
| `hostBrush` | `true` | `true` = `CreateHostBackdropBrush` (real desktop blur, samples what is behind the window); `false` = `CreateBackdropBrush` (in-window; sharper, but documented as not rendering properly during window state transitions) |
| `tint` | `null` | `{ r, g, b, a }` colour overlay above the blur (`a` is 0–1). Implemented as a second sprite, **not** a composition effect — effect brushes need Win2D/`IGraphicsEffect`, a whole dependency for what a semi-transparent overlay already does. |
| `shape` | full bleed | initial shape, same object as `setShape` |
| `units` | `'logical'` | `'logical'` (DIPs — what `getBounds()`/CSS use) \| `'physical'` (raw pixels) |
| `killSystemBackdrop` | `true` | sets `DWMWA_SYSTEMBACKDROP_TYPE = DWMSBT_NONE`. Mica paints the **whole window rect** underneath our layer, so a clipped pill otherwise sits inside a big pale rectangle (the "white box" — pink on a red-accent desktop). |
| `disableDwmRounding` | `true` | sets `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND`. We own the corners now; DWM's rounding would clip and outline the window rect on top of our shape. |
| `topmost` | `false` | **diagnostic only.** The topmost layer renders *above* the web content, which is not a backdrop. |

Diagnostics on the returned object include `hwnd`, `osBuild`, `apartment`,
`desktopWindowTarget`, the HRESULT of each DWM attribute call, `clientW/clientH/
dpi/scale`, and the resolved `shape` (with the radius `ceiling` and whether it
was `clamped`).

### `setMaterial(browserWindow, 'acrylic' | 'none')`

Also accepts an object `{ material, hostBrush, tint }` for the extended form.

### `setShape(browserWindow, { x, y, w, h, radius })`

Instant. `radius` is a number, a `{ tl, tr, bl, br }`, **or** a `'50%'`-style
string. Omitted `w`/`h` mean "full client area", resolved natively against the
**live** client rect (never from a size supplied by JS — see gotcha 9). Radii
clamp at `min(w,h)/2` exactly like CSS `border-radius`; the ceiling and a
`clamped` flag come back in the result.

A **percentage radius is of the box, resolved natively**, and `50%` is exactly
the clamp ceiling — so `'50%'` is a capsule at every size, and a shape stored
with one re-resolves correctly after a resize or a DPI change instead of being
re-applied as a pixel value computed against the old rect. That is also why
percentages are *not* resolved in JS: the caller holds DIPs, the box is physical
pixels, and for a full-bleed shape the caller does not know the box at all.

### `animateShape(browserWindow, spec)`

**Returns immediately.** Eight key-frame animations (4 edges + 4 radii) are
handed to the DWM compositor thread; nothing in this process runs per frame —
whether the spec has 2 key frames or 16.

Two accepted forms. They normalise into **one** ordered key-frame list natively
and run through one emit loop, so the simple form cannot rot separately:

```js
// simple — two key frames
animateShape(win, { from?, to, ms, easing? })

// key frames — an ordered array, for a character with a shape in the middle
animateShape(win, { frames: [{ at, x?, y?, w?, h?, radius, easing? }, …], ms, easing? })
```

`from` — and, equivalently, a first frame at `at: 0` — is optional and usually
**should be omitted**: with no key frame at 0.0 a composition animation starts
from the property's *current* value, which is what makes an interrupted morph
continue smoothly instead of snapping back to a stale start. Interrupting a
key-frame morph works the same way: drop the frame at 0 and the second leg picks
up mid-neck.

`easing` is a 4-number bezier `[x1,y1,x2,y2]` or one of `'linear'`, `'ease-in'`,
`'ease-out'`, `'ease-in-out'`. Default is `cubic-bezier(.22,1,.36,1)` — the same
curve the surfaces' CSS uses, so a compositor animation and any CSS running
alongside it stay on one curve. A per-frame `easing` overrides it for **that
frame's inbound segment** — see gotcha 15, which is the one thing that will
silently desync a CSS twin. An unrecognised keyword keeps the default and comes
back as `easingIgnored` rather than failing the morph.

`ms: 0` degrades to an instant `setShape` of the **last** key frame.

#### The `frames` contract

| rule | why it is not optional |
|---|---|
| 2–16 frames | 0 builds an empty animation and `StartAnimation` throws `E_INVALIDARG`; 1 frame *is* the `{ to }` form. The 16 cap is not a compositor limit — it stops a generated array costing hundreds of `InsertKeyFrame` calls on the main thread. |
| `at` in `[0,1]`, **strictly ascending** | **The one failure the compositor never reports.** `InsertKeyFrame` is a sorted insert keyed by progress: a duplicate key silently *replaces* the earlier entry and an out-of-order key silently re-sorts. Both "succeed", and a five-frame morph quietly runs as something nobody wrote. |
| last `at` is exactly `1` | Composition holds the final key frame for the rest of the duration, so a list ending at `0.82` rests on the overshoot instead of the target — and it makes the resting shape underivable. |
| `radius` required per frame | An omitted radius parses as 0: square corners for one frame, i.e. a visible corner pop mid-morph. |
| `x/y/w/h` optional, but **never NaN** | Absent keeps the documented default (omitted `w`/`h` = full client area). *Present-but-not-finite* is refused, because natively it would fall through to that same default — one typo becomes a full-window flash of acrylic at 26% progress and back out again. |

Rejections come back as `{ ok:false, reason:'bad-frames', note }` from JS, and
are re-checked independently in native code (it is a public N-API entry). The
result object carries a per-frame `frames[]` with each frame's resolved box,
radii, `ceiling` and `clamped` — the ceiling is `min(w,h)/2` of **that frame's
own box**, which is how you tell "the overshoot didn't read" from "the overshoot
was clamped away because the target radius was already a stadium".

Percentage radii resolve **per key frame, against that frame's own box**, so a
`'50%'` on a frame that necks down to `w*0.44 × h*2.40` is a capsule at that
size, not at the start size.

#### `cornerFrames` — the corner clip (Windows)

The clip's radius cannot animate (gotcha 18) and a radius over half the box
folds it into a lens, so a morph rides one **safe** radius, the smallest box's:
~4.5px for anything that starts or lands on the 9px sliver. The panel was
near-square for the whole open and close ("the borders are sharp and not
rounded").

So the glass has a **second clip**, on a container between the root and the
sprites: `{ frames, cornerFrames, ms }`. `cornerFrames` has one frame per frame,
at the same `at`, sharing its curve; each box is that frame's box inflated about
its centre to at least twice the full radius, and every radius is that full
radius, which is therefore legal at every instant (a box between two boxes no
smaller than 2R is no smaller either). The glass is where the two clips overlap.
Wherever the box is itself at least 2R the corner clip **is** the box, so the
corners are rounded by the full radius. `surfaceGeometry.cornerClipFrames`
builds both lists and splits a frame in exactly where the box crosses 2R (the
bezier is cut there, not restarted, so the box's path does not move). Absent,
or malformed (reported as `cornerFramesIgnored`), the corner clip rides the
box's own frames and the glass is exactly the box clip. At rest `setShape`
writes both clips the same.

### `shapeApiVersion() → number`

`2` = this build accepts `frames`. It is a named export on purpose: it is on
`index.js`'s `REQUIRED` list, so a binary built before the key-frame form fails
to load with *"STALE BINARY — missing shapeApiVersion"* instead of accepting
`{ frames }`, ignoring it, finding no `to`, and animating to a full-bleed
square. `capabilities()` reports the same number as `shapeApi`, plus
`maxKeyFrames`.

### `setEdge(browserWindow, { opacity, ms?, delayMs?, from?, easing? })`

The strip's white hairline, **drawn by the glass itself**. It used to be CSS on
the page (`.bar-edge`), and the page and the compositor never land a frame
together: mid-morph the line trailed the glass by a frame or two, which at
Mercury's speed is tens of pixels ("janky and jittery"). Here it cannot trail,
because one compositor draws both:

- **Windows** — a `ShapeVisual` with a stroked `CompositionRoundedRectangleGeometry`
  inside the clipped root, its `Offset`/`Size`/`CornerRadius` bound to the
  `RectangleClip` by **expression animations**. Every writer of the clip
  (`setShape`, the ladder stepper, `animateShape`'s key frames, a resize
  refresh) moves the line in the same compositor frame, with no call from here.
  The stroke is one DIP around the box pulled in by half a DIP, so the band
  lies wholly inside the glass with its outer edge on the glass's edge,
  corners included, whatever the clips do. The radius is the **corner clip's**
  (see `animateShape`'s `cornerFrames`), from a property set kept in step with
  every write of it (clip radii refuse to animate — gotcha 18 — and an
  expression is not trusted to read them), clamped to `min(w,h)/2` like the clip.
  **The rings read the clip snapped IN to whole pixels** (`Ceil` the left and
  top, `Floor` the right and bottom). At rest the glass sits on whole pixels;
  mid-animation it does not, and a one-pixel line between two pixels draws as
  two paler ones, so the edge used to go soft and light for the length of every
  grow and morph. Snapped, every frame draws it as the resting frame does. If a
  compositor refuses `Ceil`/`Floor`, the same expressions on the raw clip are
  the fallback, and the result's `snapped` says which one it got.
- **macOS** — a `CALayer` with a 1pt white border in the same host the mask
  clips, handed the mask's own values wherever the mask gets them: written with
  it in `setShape`, given the **same key-frame animations in the same
  transaction** in `animateShape` (one begin time), re-seated with it in
  `BuildMask`, repaired with it in `reassert`.

**Two tones and a glow, one recipe for the sliver and the open strip.** A dark
hairline on the glass's outermost DIP (what outlines the glass on a pale
wallpaper, where a light line alone vanishes), a light one just inside it, and
the light one's soft glow inward, a point below it so the edge reads lit from
above. On Windows the dark line is a second stroked ring and the glow is six
more, one DIP apart, each as strong as a blur of the light line is there
(optional; refused, the two rings stand without it). It is **strokes, never a
`DropShadow`** (gotcha 20). On macOS it is a second bordered layer and the light
layer's own `shadow*`. `style: { light, dark, glow, glowRadius, glowOffset }`
sets the look (alphas, DIPs); windowManager's `STRIP_EDGE.style` is the source
and the native defaults match it.

`opacity` is the whole edge's presence (0..1, starts at 0). With `ms`/`delayMs`
it animates there on the compositor, from what is on screen or from `from`;
without, it is written at once. The line is built on first use, so a window that
never asks has none. **Optional** (not in `REQUIRED`): an older binary returns
`unsupported-binary`, and `lib/windowManager.js` keeps the page's CSS line — the
page drops its own line only once the glass has drawn one (`--qm-css-line`).

### `detach(browserWindow)`

Idempotent, and safe on an already-destroyed window.

### Extras

- `detachAll()` — releases every backdrop; wired automatically to `app.on('will-quit')`.
- `metrics(win)` → `{ ok, valid, clientW, clientH, dpi, scale }` (live, physical
  px). `ok` means *the window is alive*; `valid` means *the client rect is
  usable*. A minimised window is `ok:true, valid:false` — conflating the two
  would destroy the backdrop on every minimise.
- `setDisabled(bool)` / `isDisabled()` — **the kill switch, see below**.
- `diagnostics()` → load/capability report worth logging once at startup; it is
  what turns "the backdrop silently did nothing" into a one-line explanation.

### Units

Shapes are in **DIPs by default** and multiplied by the window's *live* DPI scale
in native code. At 100% DPI the two are identical — the configuration the spike
verified — so this can only matter on scaled displays, where passing DIPs
straight through would leave an "expanded" clip short of the window edges.
Pass `units: 'physical'` to bypass the conversion.

**The DPI is not the window's whole scale (Windows' Text size).** Chromium
draws a window at the display's DPI scale *times* Settings › Accessibility ›
Text size, and sizes the window in those pixels; `GetDpiForWindow` knows only
the first. At Text size 117% on a 100% display the 300×300 pill window is
351 px square, and the glass, drawn ×1.00, came out for a 300 px window inside
it: the resting sliver ~50 px above the pill and the open glass above buttons
that floated below it (a tester's video, 2026-11-02). So `index.js` draws every
DIP shape — `setShape`, `animateShape`'s frames, corner frames and `from`/`to`,
the shape at `attach` and every refresh — at `windowScale()`: the window's
client pixels over its content DIPs, divided by the DPI scale. It is exactly 1
wherever the two agree, and the native code is unchanged.

---

## Kill switch

`lib/windowManager.js` guards its koffi glass path with `_glassDisabled`, driven
by `QM_NO_NATIVE_GLASS=1` and the `disableNativeGlass` store key (tray toggle),
forwarded by `main.js` via `windowManager.setGlassDisabled()`.

This module honours **the same switch**:

- `QM_NO_NATIVE_GLASS=1` is read at load time.
- `bd.setDisabled(v)` must be called from the same place `main.js` already calls
  `windowManager.setGlassDisabled(store.get('disableNativeGlass', false))`.

`setDisabled(true)` also detaches everything already attached — otherwise "safe
mode" would leave live composition targets on the very windows it was meant to
strip them from. One toggle has to turn off *all* native window effects; a user
who hit that toggle because the app was crashing must not get half of them back.

---

## Platform matrix

| OS | Result |
|---|---|
| **Windows 11 (22000+)** | Target. Verified on 10.0.26200 in the spike. |
| **Windows 10 1903+ (18362+)** | Expected to work; **untested**. `DWMWA_SYSTEMBACKDROP_TYPE` (38) and `DWMWA_WINDOW_CORNER_PREFERENCE` (33) do not exist and return a failure HRESULT — harmless, and reported in the diagnostics. Win10 has no Mica, so nothing needs removing. |
| **Windows 10 < 18362** | `attach()` returns `{ ok:false, reason:'osBuild …' }`. `RectangleClip`'s per-corner radii are the load-bearing API and are not available. Refused early so the caller gets a clean reason instead of a mid-attach HRESULT. Override the floor only if you have tested it. |
| **macOS / Linux** | Every export no-ops, `isSupported()` is `false`, and **nothing is compiled** — `binding.gyp` makes the target `type: none` off Windows and `scripts/build.js` exits 0 immediately. macOS keeps `NSVisualEffectView` vibrancy. |
| **win32-arm64** | Should build with `QM_BACKDROP_ARCH=arm64` (needs the VS ARM64 build-tools component). Untested; the app currently ships x64 only. |

API floors, for reference: `CreateDispatcherQueueController` 1709 · `CompositorDesktopInterop` 1803 · `CreateHostBackdropBrush` 1803 · `RectangleClip` + per-corner radii 1903.

---

## Build

Prerequisite — the C++ toolchain (this is where the Windows SDK and the
C++/WinRT headers come from):

```powershell
winget install Microsoft.VisualStudio.2022.BuildTools --override "--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

Then:

```powershell
cd desktop\native\qm-backdrop
npm install      # deps only — the auto-build is deliberately a no-op
npm run build    # compiles against ELECTRON's headers, stages prebuilds/
npx electron harness/main.js    # optional: the manual test harness
```

**Why `npm run build` and not plain `node-gyp rebuild`:** npm auto-runs
`node-gyp rebuild` for any package with a `binding.gyp`, and that builds against
the local **Node** headers. The resulting `.node` loads fine in `node` and then
fails in Electron with a `NODE_MODULE_VERSION` mismatch — which presents as *the
backdrop silently doing nothing*, not as an error. So:

- `package.json`'s `install` script is a **deliberate no-op** that prints why.
- `scripts/build.js` resolves the Electron version from
  `desktop/node_modules/electron/package.json` (what will actually run — not the
  `^33.0.0` range, which says nothing about the ABI that ships) and passes
  `--target=<version> --dist-url=https://electronjs.org/headers --arch=<arch>`.
- It then copies `build/Release/qm_backdrop.node` to
  `prebuilds/win32-<arch>/qm_backdrop.node`, the one location packaging knows
  about. `build/` is dev output; `prebuilds/` is the shippable artifact.

`scripts/build.js` env:

| var | effect |
|---|---|
| `QM_SKIP_BACKDROP_BUILD=1` | skip entirely |
| `QM_REQUIRE_BACKDROP=1` | make any failure **fatal** (exit 1). **Set this in release builds** — otherwise a broken toolchain quietly ships an installer with no backdrop. Default is warn-and-continue so a dev machine without VS Build Tools can still run `npm run build:win`. |
| `QM_BACKDROP_ARCH=x64\|arm64` | target arch (default `process.arch`) |
| `QM_BACKDROP_BINARY=<path>` | runtime override: load this `.node` instead of searching |
| `QM_BACKDROP_DEBUG=1` | runtime: log attach/refresh/detach |

**The binary is pinned to one Electron version and one arch.** Bump Electron →
rebuild. `prebuilds/` is gitignored for exactly that reason (same policy as
`native/uia/QuickMindUIA.exe`): a committed binary is a stale binary waiting to
happen.

---

## Packaging (electron-builder) — findings and what still needs wiring

Investigated against `desktop/package.json` as it stands. **These edits are
outside this directory and have not been made** — they need an owner.

### What the app does today

- Native deps that live in `node_modules` (`koffi`, `uiohook-napi`) are listed in
  `build.asarUnpack`. `@napi-rs/canvas` is not, and relies on electron-builder's
  automatic "smart unpack" of `.node` files found under `node_modules`.
- `build.files` includes `node_modules/**/*` but **nothing under `native/`**.
- Native *helpers* (`native/uia/QuickMindUIA.exe`, the whisper stage) ship via
  `win.extraResources`, built by a `scripts/*.js` step in the `build:win` chain.
- `win.signDlls: true` with a custom `scripts/sign-windows.js`.

### Decision 1 — do **not** make this an npm dependency

`node-addon-api` is header-only and build-time only; `index.js` requires only
`path` and `electron`. So the module needs **no** `node_modules` entry, and the
app can `require('./native/qm-backdrop')` by relative path. Keeping it out of
`node_modules` also means a root `npm install` can never trigger the
Node-headers auto-build. It keeps its own `node_modules` for the build, the same
way `native/whisper-transcriber` does.

`electron-rebuild` is therefore **not needed**, and `npmRebuild` is irrelevant —
neither ever sees this module. `scripts/build.js` already does the one thing
`electron-rebuild` would have done (target Electron's headers).

### Decision 2 — ship it inside the asar, **unpacked**

A `.node` cannot be `dlopen`'d from inside `app.asar`; Electron would have to
copy it to a temp dir first, which is both slower at startup and the kind of
thing endpoint-protection software dislikes. electron-builder's smart-unpack
only scans `node_modules`, so a `.node` under `native/` is **not** unpacked
automatically — it must be listed explicitly.

Required edits to `desktop/package.json`:

```jsonc
"build": {
  "files": [
    /* … existing entries … */
    "native/qm-backdrop/index.js",
    "native/qm-backdrop/package.json",
    "native/qm-backdrop/prebuilds/**"
  ],
  "asarUnpack": [
    "node_modules/koffi/**",
    "node_modules/uiohook-napi/**",
    "native/qm-backdrop/prebuilds/**"      // ← REQUIRED, not optional
  ]
}
```

At runtime that lands at
`resources/app.asar.unpacked/native/qm-backdrop/prebuilds/win32-x64/qm_backdrop.node`.
Electron redirects the `app.asar` path to `app.asar.unpacked` transparently;
`index.js` also tries the rewritten path explicitly, so a redirect that does not
happen shows up as "it worked anyway" rather than a silent missing backdrop.

**Alternative (if the asar route misbehaves):** ship via `win.extraResources`
`{ "from": "native/qm-backdrop/prebuilds/win32-x64/qm_backdrop.node", "to": "qm-backdrop/qm_backdrop.node" }`.
`index.js` already probes `process.resourcesPath/qm-backdrop/qm_backdrop.node`,
so this needs **no code change** — only the build config. It matches how
`QuickMindUIA.exe` ships, at the cost of the binary sitting outside the asar.

### Decision 3 — build it in the `build:win` chain

```jsonc
"scripts": {
  "build:backdrop": "node native/qm-backdrop/scripts/build.js",
  "build:win": "npm run build:renderer && npm run build:client-env && npm run stage:server && npm run stage:whisper && npm run build:uia && npm run build:backdrop && electron-builder --win"
}
```

Add `build:backdrop` to `build:all` and `dist` too. It is a **no-op on macOS and
Linux** (exits 0 immediately), so `build:mac` is safe either way — add it or
don't. Set `QM_REQUIRE_BACKDROP=1` on the release runner.

**Native binaries are per-platform: build the Windows installer on Windows.**
The same rule `scripts/stage-whisper-helper.js` documents applies here.

### Open item — code signing

`win.signDlls: true` plus `scripts/sign-windows.js` is what keeps CrowdStrike
quiet about first-party binaries (see the note in `scripts/build-uia-helper.js`).
Whether electron-builder's `signDlls` covers `.node` files (they are DLLs with a
different extension) has **not been confirmed**. After the first packaged build,
run `signtool verify /pa` on the shipped `qm_backdrop.node`; if it is unsigned,
sign it explicitly — either extend `scripts/sign-windows.js` or sign it in
`scripts/build.js` after staging, the way `build-uia-helper.js` signs the UIA
helper.

---

## Degradation

Everything below is a soft failure that returns `{ ok:false, reason }` and leaves
the window perfectly usable:

| condition | reason |
|---|---|
| not win32 | `unsupported-platform` |
| kill switch on | `disabled` |
| `.node` missing / stale / wrong ABI | `addon-not-loaded` (with the exact load errors, and the *names of the missing exports* if it is a stale binary) |
| a malformed `frames` array | `bad-frames` + a `note` naming the frame and the key. Validated in JS *and* re-validated natively |
| a binary older than the key-frame form | `stale-binary` (belt and braces — `shapeApiVersion` is on `REQUIRED`, so such a binary normally fails to load at all) |
| Windows build too old | `osBuild …` |
| no dispatcher queue / no compositor (GPU without composition) | `CreateDispatcherQueueController` / `Compositor()` + HRESULT |
| composition layer already taken | `CreateDesktopWindowTarget` + `0x88000C06 DCOMPOSITION_ERROR_WINDOW_ALREADY_COMPOSED` |
| host-backdrop brush unavailable | automatic fallback to `CreateBackdropBrush`, reported as `hostBackdropFallback` |
| window destroyed mid-flight | `window has been destroyed`, state released |

The caller's fallback is the existing path: CSS + the WCA acrylic in
`lib/windowManager.js`.

**If the whole approach were ever to fail on some machine**, the documented
fallback from the spike still stands: a sibling click-through backdrop window
(`WS_EX_NOREDIRECTIONBITMAP | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE`) beneath the
Electron window holding the same visual tree. Every building block here carries
over unchanged; it costs a two-window position sync, which is why it is the
fallback and not the first choice.

---

## Gotchas — every one of these cost a debugging round

1. **`<Unknwn.h>` MUST precede every `winrt/` header.** C++/WinRT only switches
   on classic-COM interop when it sees `IUnknown` already declared. Without it
   the `ICompositorDesktopInterop` QueryInterface does not compile —
   "undeclared identifier" on the one call this module exists to make.
2. **Do NOT include `windows.ui.composition.interop.h`.** It gates
   `ICompositorDesktopInterop` behind SDK version macros that node-gyp's
   defaults don't satisfy, producing "not a member of global namespace" even
   with the include order right. Declare the interface directly: the UUID
   `29E691FA-4567-4DCA-B319-D0F207EB6807` is stable and public, the vtable is two
   methods, and taking the target back as `void**` means no ABI header either
   (`winrt::put_abi` already hands you a `void**`).
3. **`CreateDesktopWindowTarget(hwnd, isTopmost = FALSE, …)` is the call.**
   `topmost = TRUE` *also* succeeds on Electron's HWND, contrary to expectation
   — but **non-topmost** is the one that renders BEHIND the web content, which is
   the entire point. Don't read a successful `topmost:true` as "either works".
4. **`DWMWA_USE_HOSTBACKDROPBRUSH` (attribute 17) must be set on the top-level
   HWND** or `CreateHostBackdropBrush` renders **solid black**. This is the
   single most commonly reported symptom when people try this and give up.
5. **A `Compositor` needs a `DispatcherQueue` on the calling thread.**
   `CreateDispatcherQueueController` with `DQTAT_COM_NONE` works on Electron's
   main thread. `DQTAT_COM_NONE` matters — anything else fights Electron's
   apartment. (`init_apartment` throwing `RPC_E_CHANGED_MODE` is expected and
   fine: COM is already initialised.)
6. **A `CompositionClip` can be attached to ONE visual only.** Assigning the same
   clip object to a second visual throws `E_INVALIDARG`. We clip the **root** and
   nothing else — the sprites are its children, so clipping the root already
   shapes everything below it. A "belt and braces" change that also set it on the
   sprite is what broke `setRadius` and `animate` in the spike.
7. **`StopAnimation` on a property with no running animation THROWS
   `E_INVALIDARG`.** Always best-effort / try-catch it. In the spike it was the
   *first* thing `setRadius` did, so dragging the slider before ever clicking
   expand aborted the whole call before a single radius was written — and the
   error pointed at the property names, which were fine all along.
   (`StartAnimation` *replaces* a running animation, so `animateShape`
   deliberately does not stop anything first.)
8. **The root visual uses `RelativeSizeAdjustment{1,1}` to fill the window, and
   that does NOT populate `Size`** — the property stays `(0,0)`. Never bind clip
   geometry to `Visual.Size`: an expression bound to it collapses the clip to
   zero and the whole visual disappears, which looks like the acrylic breaking
   and the radius doing nothing, simultaneously.
9. **`GetClientRect` (physical px) and the compositor's coordinate space AGREE.**
   Electron is DPI-aware — do **not** "correct" the compositor for DPI. But DO
   re-read the rect and the DPI on every call rather than caching them; resize
   and monitor changes move both. (This module's `units:'logical'` conversion is a
   separate thing: it converts the *caller's DIPs* into that already-correct
   physical space.)
10. **Re-attaching must tear down the previous target/root/sprite/clip first**,
    or the clip is orphaned against a released root and later animations fail
    with `E_INVALIDARG` — pointing at the animation rather than at the re-attach
    that actually caused it. In the spike the morph worked exactly once per
    launch and then broke.
11. **Radii clamp like CSS `border-radius` at `min(w,h)/2`.** Larger values do
    nothing. This module clamps and reports the ceiling, so it is visible rather
    than something you discover by wondering why 200 looks like 120.
12. **node-gyp auto-builds against NODE headers on `npm install`.** The build
    must target Electron's headers (`--target`, `--dist-url`). The `install`
    script here is a no-op precisely so the wrong build cannot happen by
    accident; see "Build" above.

Two more, learned in `lib/windowManager.js` and carried over:

13. **Mica creeps back.** DWM re-evaluates the system backdrop on every window
    style refresh, so `DWMSBT_NONE` is re-asserted whenever the shape is
    re-applied (resize / DPI / restore / show), not just once at attach.
14. **Teardown happens on `'closed'`, never `'close'`.** A `close` can be
    prevented — the app uses hide-on-close for overlay surfaces — and tearing
    down there would leave a re-shown window with no glass for the rest of the
    session. `'closed'` fires after the HWND is destroyed, which is fine:
    `detach` only releases COM objects and never touches the window.

And one from building the multi-key-frame form:

15. **Composition easing and CSS easing point in OPPOSITE directions.** A
    `CompositionEasingFunction` governs the segment that **ENDS** at the key
    frame it is attached to. A CSS `@keyframes` timing function governs the
    segment that **STARTS** at the key frame it is declared on. They are shifted
    by one. The existing code already proves the composition half: the easing
    has always been attached to the frame at `1.0` and it curves the whole 0→1
    run — if composition used CSS semantics the module's default curve would
    have been a no-op since day one.

    So a frame carrying `easing: 'ease-in'` at `0.26` eases the **climb into**
    `0.26`, and the CSS animation riding the same curve must declare that
    `ease-in` at **0%**, not at 26%. Get it backwards and the glass and the DOM
    diverge in exactly the stretch where the glass is narrowing under content
    that has not been hidden yet — which is the failure the "never reveal
    content into a box that cannot contain it" rule exists to prevent.

    Corollary: a key frame at `0.0` is given **no** easing function at all,
    because there is no segment before it. Every other frame gets one
    explicitly, so the curve is never the compositor's implementation default.

16. **`CreateCubicBezierEasingFunction` is stricter than CSS, and a rejected
    curve used to destroy the whole animation.** The compositor validates the
    control points it is handed. CSS does not: a curve that overshoots
    (`cubic-bezier(.34, 1.3, .5, 1)` — Mercury's expand) or dips below zero
    (`(.5, 0, .66, -.3)` — that same curve time-reversed for the collapse, which
    is its exact mathematical mirror) is perfectly ordinary on the web and can
    be refused here outright.

    The refusal was catastrophic out of proportion to its cause. The create call
    lived inside the per-frame build loop, the loop lived inside the one big
    `try` around the entire animation, and the catch reported
    `"compositor rejected the animation"`. One malformed *preference* discarded
    all five *key frames*. On screen that is indistinguishable from the native
    path never having been selected at all — so several rounds of fixes appeared
    to change nothing, because nothing was ever running.

    Two rules came out of it:

    - **The curve is a preference; the key frames are the animation.** `MakeEase`
      tries the exact curve, then the same curve clamped into the unit box, then
      linear. The morph runs in every case. A degraded curve comes back as
      `easingClamped` / `easingLinearised` so a quietly flattened Mercury is
      visible in the result, not just on screen.
    - **A failure must name its step.** `animateShape` walks a `step` variable
      through `clip → easing → build → commit` and the catch reports where it
      stopped, plus the `HRESULT`. One reason string covering five different
      causes is not a diagnostic.

17. **The eight `StartAnimation` calls are not all-or-nothing — and treating
    them that way lost the whole morph to one refusal.** With gotcha 16 fixed,
    the failure finally named its step, and the step was `commit`:
    `E_INVALIDARG` out of `StartAnimation` itself, on a clip whose properties
    assign perfectly well (the `settledToLastFrame` fallback lands every time).

    The shape of the bug is the same one layer down. All eight calls sat inside
    one `try`, so whichever property the compositor declines takes the other
    seven with it — and the result is a completely motionless clip, which is
    indistinguishable from the native path never having been selected.

    A property that will not **animate** still **sets**. So a refusal is worth
    exactly one property's motion:

    - each call goes through `TryStart` and is judged on its own;
    - a refused property is written straight to its destination value, so it
      cannot sit at its old value under seven animating neighbours (a clip
      part-morphed forever is worse than either extreme);
    - the refused names come back as `refusedProps` — *which* of the eight is
      the entire diagnosis and is not recoverable from the `HRESULT`;
    - if **all** eight refuse, that is `ok: false`. `ok` has to keep meaning
      "something moved", or a motionless morph reports success.

18. **The corner radii are the four that refuse — and they never needed to
    animate.** With gotcha 17 in place the refusal named itself, and it is the
    same four every time:
    `refusedProps: "TopLeftRadius,TopRightRadius,BottomLeftRadius,BottomRightRadius"`,
    `animatedProps: 4`. `CompositionRectangleClip` animates its **edges** and
    not its **corners**. The radii assign perfectly well; only `StartAnimation`
    refuses them.

    This turned out to cost nothing, because `RectangleClip` **already clamps a
    radius to `min(w, h) / 2` at render time** — against the box the four edge
    animations are moving frame by frame. And that clamp is the identical
    expression the authored radius curve is built from (`surfaceGeometry`'s
    `radiusFor` is `min(want, min(w, h) / 2)`). So one constant reproduces the
    entire curve for free:

    | frame  | box      | authored | rendered from a constant 24 |
    |--------|----------|----------|------------------------------|
    | pill   | 48 × 9   | 4.5      | 4.5  (stadium)               |
    | neck   | 21 × 22  | 10.6     | 10.6 (stadium)               |
    | sliver | 34 × 643 | 14.1     | 17   (a truer stadium)       |
    | flood  | 430 × 763| 32       | 24                           |
    | panel  | 413 × 748| 24       | 24                           |

    The only divergence is the deliberate 4 % overshoot frame rendering one
    frame less round than authored. Nobody has ever seen it.

    The constant is **`max(start, dest)` per corner — the roundest endpoint,
    never `dest` alone.** `dest` is right for an expand (24) and badly wrong for
    a collapse (4.5 — a square-cornered panel for the whole morph). The small
    end is stadium-clamped either way, so the large end carries all of the
    information.

    The radius animation is still *attempted* on every morph, so if a future
    Windows build starts accepting it, it simply starts animating.

    **Later, on build 26200: the render-time clamp is not there.** A held 24px
    folded a shrinking clip into a lens, so windowManager now sends one radius
    legal against every frame — the smallest box's — and the round corner rides
    a second clip instead (`cornerFrames`, above).
19. **C++/WinRT defines an interface's methods only in its namespace's
    header.** Calling `IVector::Append` (on `ShapeVisual.Shapes()`, for the
    edge) without `<winrt/Windows.Foundation.Collections.h>` compiles the call
    site and then fails with C3779 *"a function that returns 'auto' cannot be
    used before it is defined"* — the first `setEdge` build died on exactly that.
    Including `Windows.UI.Composition.h` is not enough for a method a Composition
    type inherits from another namespace: include that namespace too.
20. **A `DropShadow` on a `LayerVisual` is the layer's RECTANGLE unless told
    otherwise.** The edge's first glow put the light ring in a `LayerVisual`
    and gave the layer a white `DropShadow`, expecting a shadow of the ring.
    With the default `SourcePolicy` the shadow's source is the layer's whole
    bounds, so it painted a 0.9 white rectangle under the glass, and the strip
    and the silent pill came up solid white. `InheritFromVisualContent` makes it
    follow the content, but the glow does not use a shadow at all now. A layer
    resized on every frame of a morph costs an offscreen surface and a blur
    pass per frame, and stroked rings cost neither and cannot fill the glass. A
    binary from that build reports no `glowRings` capability, and index.js sends
    it `glow: 0`.

---

## Already ruled out — don't retry these

| Approach | Why it's dead |
|---|---|
| `SetWindowRgn` to clip acrylic | Backdrop paints "behind the entire window bounds"; regions also kill DWM rounded corners **and** the shadow |
| `DwmEnableBlurBehindWindow` + `HRGN` | Inert since **Windows 8** — still returns `S_OK`, does nothing |
| Raw DirectComposition for the blur | No host-backdrop brush in DComp; MS said no plans to add one |
| `--enable-transparent-visuals` | Linux-only workaround; nothing for Windows acrylic |
| Electron `backgroundMaterial` | Whole-window, fixed shape, DWM-owned; ongoing black-window bugs |
| `DWMWA_WINDOW_CORNER_PREFERENCE` | Four fixed presets, no arbitrary radius, no animation |

---

## What must be tested on Windows

None of this directory has been compiled or run. In rough priority order:

**Build**
1. `npm install && npm run build` in `desktop/native/qm-backdrop` produces
   `prebuilds/win32-x64/qm_backdrop.node`. The `binding.gyp` is a near-copy of the
   spike's, which compiles cleanly — if it doesn't, diff the two first.
2. `scripts/build.js` correctly resolves the Electron version and passes
   `--target`/`--dist-url` (check the echoed node-gyp line).
3. `npm run build` on macOS exits 0 and compiles nothing.

**Function** (`npx electron harness/main.js` — the control window drives all of it)

4. `attach` on the PANEL window: the backdrop is visible **behind** the page
   content (the dashed window-rect border and the grid must still render on top).
5. It is **real desktop blur** — drag a window behind it. Not solid black
   (gotcha 4) and not just window transparency.
6. `setShape` full / pill / asymmetric corners; radii anti-aliased, clamped
   correctly, and the reported `ceiling` sane.
7. `animateShape` expand/collapse: smooth, corners animate without stair-stepping,
   acrylic stays correct throughout, **and the OS window never moves**.
8. `interrupt mid-morph`: the second animation (no `from`) picks up from where
   the first had got to, rather than snapping back.
8a. **`mercury expand` / `mercury collapse`** — the five-key-frame character.
   Watch for the neck (a capsule column at 26%, from `radius: '50%'` resolved
   against that frame's own box), the climb, the 4% flood past the target at
   82%, and the settle. It must visually match the CSS twin frame for frame —
   if they part company between 0 and 26%, re-read gotcha 15 before touching
   anything.
8b. `interrupt a mercury` — fires a second Mercury 300ms into the first, with
   the frame at 0 dropped. It must continue from mid-neck.
8c. `duplicate offset` and `NaN width` — both must come back
   `{ ok:false, reason:'bad-frames' }`. The duplicate is the important one:
   the compositor accepts it silently, so if it ever *animates* instead of
   being refused, the JS validation has been bypassed.
8d. Confirm the result's per-frame `ceiling`/`clamped` on a collapse-to-pill:
   the flood's `to.radius + 8` is expected to be clamped nearly away there
   (the pill radius is already at the stadium ceiling) and to read clearly on
   the panel. That is correct behaviour, not a bug — but it *will* be
   reported as one.
9. **Multi-window**: attach to PANEL *and* STRIP and animate them independently
   — this is the HWND-keying requirement and the most likely thing to be broken.
10. `re-attach` without detaching first — must not orphan the clip (gotcha 10);
    animate afterwards to confirm.
11. `setMaterial('none')` then `'acrylic'`; and `hostBrush:false` — report which
    looks better and whether the blur survives losing focus (there are community
    reports of host-backdrop pixels going transparent when unfocused; not
    confirmed in the docs, and it matters for the design).

**Robustness**

12. **Resize** the target window: the shape re-reads the client rect and follows.
13. **DPI**: drag the window between a 100% and a 150% monitor; the expanded clip
    must still reach the window edges. Then try `units:'physical'`. This is the
    single largest piece of *new* code relative to the spike (the spike only ran
    at 100%).
14. **Close** the target window with a backdrop attached: no crash, no
    use-after-free, and `diagnostics().attached` drops. Then quit the app.
15. Kill switch: `setDisabled(true)` detaches everything and subsequent calls
    return `{ ok:false, reason:'disabled' }`; `QM_NO_NATIVE_GLASS=1` at launch
    means it never attaches at all.
16. Minimise / restore / maximise, sleep-wake, and a GPU reset
    (`dxdiag`-triggered TDR or driver update) — the existing glass path has a
    history of dying on all three.
17. Windows 10 (if a machine is available): should either work or refuse
    cleanly. It must not crash.
17a. **`setEdge`** on the strip: open and close it (and hover the sliver into the
    pill and back). The white hairline must sit ON the glass's edge in every
    frame — corners too — with no gap or trail at the fastest part of the
    morph. The corners must stay ROUND mid-morph (the corner clip): fully
    round from the first few ms of an open, and through a close until the box
    is nearly the sliver. The morph's log line says `cornerClip: true`. A `setEdge` result of `failedStep: 'build'` means the compositor
    refused the expression binding; the page then keeps its CSS line, so the
    strip still has an edge, just the old one. The glass behind the edge must
    stay CLEAR: a white or milky strip or sliver is gotcha 20 coming back.
    `glowRings: 6` in the result means the glow is drawn. Hover the sliver
    into the pill slowly: mid-grow, the edge must look exactly as it does at
    rest, not paler or softer (`snapped: true`).

**Packaging**

18. Apply the `desktop/package.json` edits above, `npm run build:win`, install the
    output, and confirm the backdrop works from the packaged app — i.e. that the
    `.node` really is at `app.asar.unpacked/…` and loads.
19. `signtool verify /pa` on the shipped `qm_backdrop.node`.
