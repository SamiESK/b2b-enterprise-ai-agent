# ADR 0020 — Liquid Glass on by default on macOS 26

Status: accepted (2026-10-07)

## Context

macOS 26 introduced Liquid Glass (`NSGlassEffectView`). QuickMind tried it
behind an off-by-default switch: the main window through the
`electron-liquid-glass` package, the strip and pill through our own
`qm-backdrop` module hosting the same view under the pill's animated mask.

Turning it on meant editing `config.json` from a terminal. Users should never
have to do that.

The material only looked right after three changes, and they shape the risk:

- **One look whatever has focus.** Out of the box, macOS flattens the glass to
  grey in a window that is not key. So the strip and the app swapped looks on
  every click between them. `qm-backdrop` now tells AppKit those windows always
  have the focused *appearance*, by overriding `_hasActiveAppearance` and its
  siblings. It also skips the glass views' `_windowChangedKeyState`. Real key
  status, `isKeyWindow` outside one forced refresh, and keyboard focus are
  untouched. These are **private AppKit selectors**. Where a selector does not
  exist it is simply not overridden, but a future macOS could change their
  behaviour.
- **One shade on every surface.** `lib/glassShade.js` computes the tint for the
  app, the strip, the pill and the popups from the one slider value.
- **No native rim inside the mask.** The glass view is laid out 32pt past the
  window, so its own rim never shows through the pill or panel shape.

## Decision

Liquid Glass is **automatic**: on wherever it works, unless the user chooses.
`liquidGlass` in the store has three states. **Unset** means automatic: on when
the Mac runs macOS 26+ and the native module loads. **true** and **false** are
the user's explicit choice from Settings, always respected. The strip follows
the main window's decision, so the two are always the same material.

Automatic mode has three safety nets. They never override an explicit choice.

1. **Reduce transparency** (macOS Accessibility) keeps it off.
2. **The glass fails to attach** at launch. The window is created transparent
   for it, so this would be an invisible window. Instead the same launch falls
   back to the vibrancy material and untags the page. Automatic is then turned
   off on this Mac (`liquidGlassAutoBlocked`).
3. **Crash breaker.** Two consecutive unclean shutdowns that ran with it on
   (`liquidGlassInUse`, `lib/crashLog.js` `dirtyStreak`) turn automatic off on
   this Mac. Packaged builds only: in development Ctrl+C is indistinguishable
   from a crash.

Boot logs the decision and its reason. Settings shows the automatic state as
on, and says why when a safety net turned it off.

The trial's per-focus diagnostic logging is removed. The native counters stay,
readable on demand through `glassLookStats`.

## Consequences

- Every macOS 26 user gets it on first launch. Earlier macOS and Windows are
  unchanged.
- We now depend on private AppKit behaviour in production. The crash breaker
  bounds the worst case, a crash, to two launches per Mac. A visual regression,
  such as grey returning after a macOS update, would not trip anything. It
  would show up as reports, and the fix is to drop the overrides on that OS
  version.
- The `electron-liquid-glass` prebuilt must ship in the Mac build. It is an
  optional dependency, which the macOS release runner installs, and its
  `prebuilds/` are in `asarUnpack`. Verify with a Test build on a clean macOS
  26 account before an Auto-update.

## Addendum — the sign-in and onboarding window (2026-10-07)

The sign-in and onboarding screens are one window (`onboarding.html`), and the
first one a new user sees. It now gets Liquid Glass by the same decision as the
main window (`liquidGlass.decide`, safety nets included). The rules are the same
too:
- The window is created transparent and without vibrancy.
- The glass goes in before the page loads.
- If the glass fails to attach, the window falls back to vibrancy in the same
  launch and automatic mode is turned off on this Mac.
- Use is recorded for the crash breaker.

The card's own near-solid fill (`--ob-card`, made for vibrancy) would bury the
glass. Over Liquid Glass the card takes the app's shade at the user's slider
position instead, with the glass's corner radius (`onboardingCardCss`). It is
inserted before the window is first shown.

## Addendum — a calm surface where you read (2026-10-07)

At the default 33% shade, a busy window behind (a chat app, a web page) showed
bright shapes straight through the text. The reading area now carries one more
layer: the main window's content pane (`.main`) and the strip's answer area.
The sidebar, the window edges and the strip's header stay full glass.

At the default slider the reading area totals 62%, the shade the slider itself
gives at 80.

Revised the same day: in the main window the layer now covers the WHOLE window,
sidebar included. On the content pane alone, the sidebar and the content read
as two different tints side by side. The strip keeps it under the answer. The layer scales with the slider below that, down to nothing at 0
and on the frost side, and holds above the default. `lib/glassShade.js`
(`readPlate`) owns the curve. The main window writes it in CSS from
`--bg-alpha`; the strip receives it as `--qm-read-plate`.
