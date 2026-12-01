# Animated-acrylic spike (Windows only)

Throwaway experiment. **Not part of the app, not built by `npm start`, safe to delete.**

## The question

Today the pill→panel morph animates the **OS window bounds** ~30×/second, because
native acrylic paints the whole window rect — so the window has to *be* the shape.
Every one of those frames is a `SetWindowPos` → resize → renderer repaint, and the
browser process takes a resize lock stalling on the renderer. That is why it feels
laggy, and it is structural, not tunable.

But acrylic is also available as a **composition brush painted onto a visual**, and
that visual's size and rounded-rect clip are ordinary animatable properties driven
by the **DWM compositor thread at vsync** — decoupled from the HWND entirely.
That is how the Windows 11 Start menu and Search do it: the acrylic is on an
*element* inside a window that never moves.

So the question this spike answers is:

> Can Electron host **its own** composition visual, **behind** the web content,
> and animate real desktop acrylic on it, without ever resizing the window?

**Why it might work:** Windows allows exactly **two** DirectComposition targets per
HWND — one *topmost*, one not. Chromium takes the topmost one
(`ui/gl/dc_layer_tree.cc` → `CreateTargetForHwnd(window_, TRUE, ...)`). The
non-topmost layer sits *below* the web content — exactly where a backdrop belongs.

**Nobody has published this for Electron.** That is why it's a spike and not a plan.

## Prerequisites

Windows 11, plus a C++ toolchain for native modules:

```powershell
winget install Microsoft.VisualStudio.2022.BuildTools --override "--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

(The "Desktop development with C++" workload — it brings the Windows SDK, which is
where the C++/WinRT headers live.)

## Build & run

```powershell
cd desktop\native\acrylic-spike
npm install      # deps only — the auto-build is deliberately disabled, see below
npm run build    # compiles against ELECTRON's headers
npx electron harness/main.js
```

**Why `npm run build` and not plain `node-gyp rebuild`:** npm auto-runs
`node-gyp rebuild` for any package with a `binding.gyp`, and that builds against
the local **Node** headers. The resulting `.node` loads fine in Node and then
fails in Electron with a `NODE_MODULE_VERSION` mismatch. The `install` script is
a deliberate no-op so that can't happen; `build` passes
`--target=43.7.7 --dist-url=https://electronjs.org/headers`, which must match
`desktop/package.json`'s electron version.

## What to do, and what to tell me

Click the buttons top to bottom. Everything prints to the terminal **and** into the
window, so a screenshot plus the terminal output is a complete result.

### 1. `attach (non-topmost)` — this is the whole experiment

- **Window turns solid RED** → **it works.** The composition layer is visible
  behind the page. This is the good outcome and it decides the architecture.
- **`ok: true` but no red** → the layer exists but Chromium's surface is painting
  over it. Tell me; it likely means `transparent: true` isn't producing a truly
  alpha-transparent Chromium tree, and the fallback is a sibling backdrop window.
- **`ok: false`** → send me the `failedStep` and `hr`. In particular
  `0x88000C06` (`DCOMPOSITION_ERROR_WINDOW_ALREADY_COMPOSED`) means the layer is
  already taken and this route is dead.

Also click **`attach (topmost)`**. I *expect* that one to fail — if it does, it
confirms Chromium holds the topmost layer and our model of the window is right.
If it *succeeds*, that's genuinely surprising and worth knowing.

### 2. `HostBackdropBrush` — is it real blur?

Only meaningful if step 1 showed red. The red should become **actual desktop
blur** — drag a window behind it and you should see it blur through.

- **Solid black instead** → the `DWMWA_USE_HOSTBACKDROPBRUSH` attribute didn't
  take. Send me the reported HRESULT for it; this is the single most common
  failure mode when people try this.
- Try **`BackdropBrush`** too and tell me which looks better. Host-backdrop is
  documented as lower fidelity but survives window state transitions; plain
  backdrop is sharper but is documented as not rendering properly during them.
- Note whether the blur **survives losing focus** (click another app). There are
  community reports that host-backdrop pixels go transparent when unfocused; I
  could not confirm that in the docs and it matters for the design.

### 3. `animate expand` / `collapse` — the payoff

The clip animates from a bottom-centre pill (132×46, stadium corners) to the full
window with 24px corners, on the same `cubic-bezier(.22,1,.36,1)` the CSS uses.
**Nothing in JS or the main process runs per frame** — the DWM drives it.

Tell me:
- Is it **smooth**? Compare honestly against the current morph.
- Do the **corners animate** cleanly, or do they stair-step? (A GDI region would
  alias badly; a composition clip should be anti-aliased — that difference is one
  of the reasons this approach beats `SetWindowRgn`.)
- Does the acrylic stay correct for the whole animation?

## If it works

The real implementation keeps the window at panel size permanently and animates
this clip instead of `setBounds`. That deletes the content pin, the `--qm-vwb`
freeze, the frame-rate cap, and most of `_tweenWindowBounds` — all of which exist
only because the viewport was moving.

## If it doesn't

Fallback is a sibling click-through backdrop window
(`WS_EX_NOREDIRECTIONBITMAP | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE`) beneath the
Electron window, holding the same animated visual. Every building block there is
already verified working; steps 2 and 3 above carry over unchanged. It costs a
two-window position sync, which is why it's the fallback and not the first choice.

## Already ruled out (don't retry these)

| Approach | Why it's dead |
|---|---|
| `SetWindowRgn` to clip acrylic | Backdrop is documented to paint "behind the entire window bounds"; regions also kill DWM rounded corners **and** the shadow |
| `DwmEnableBlurBehindWindow` + `HRGN` | Inert since **Windows 8** — still returns `S_OK`, does nothing |
| Raw DirectComposition for the blur | No host-backdrop brush in DComp; MS said no plans to add one |
| `--enable-transparent-visuals` | Linux-only workaround; does nothing for Windows acrylic |
| Electron `backgroundMaterial` | Whole-window, fixed shape, DWM-owned; ongoing black-window bugs |
| `DWMWA_WINDOW_CORNER_PREFERENCE` | Four fixed presets, no arbitrary radius, no animation |
