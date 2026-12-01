{
  # ONE TARGET, TWO PLATFORM SOURCES.
  #   src/backdrop.cpp  — Windows.UI.Composition: a SpriteVisual with a
  #                       host-backdrop acrylic brush, clipped by a
  #                       CompositionRectangleClip on the DWM thread.
  #   src/vibrancy.mm   — NSVisualEffectView inserted below Chromium's content
  #                       view, clipped by a CALayer mask animated on the Core
  #                       Animation render server.
  #
  # They export an IDENTICAL N-API surface, which is what lets index.js,
  # lib/backdrop.js, windowManager's morph and the packaging entries exist exactly
  # ONCE. A second module with its own JS facade was the obvious move and the
  # wrong one — four separate bugs in this subsystem came from two parallel copies
  # of the same thing drifting apart.
  #
  # The Windows half is a near-copy of native/acrylic-spike/binding.gyp and the
  # macOS half of native/vibrancy-spike/binding.gyp. If either stops building,
  # diff it against its spike first.
  "targets": [
    {
      "target_name": "qm_backdrop",
      # EMPTY ON PURPOSE, and load-bearing: gyp APPENDS list values from a
      # condition rather than replacing them, so a default listed here would have
      # to be removed with `sources!` in every other branch. Starting empty and
      # adding exactly one source per platform has no such trap.
      "sources": [],
      # Evaluated on every platform (plain `node -p`, no OS dependency), so it
      # stays at the top level — gyp does not reliably expand <!@() inside an
      # untaken condition branch.
      "include_dirs": [ "<!@(node -p \"require('node-addon-api').include\")" ],
      "conditions": [
        [ "OS=='win'", {
          "sources": [ "src/backdrop.cpp" ],
          "defines": [
            "UNICODE",
            "_UNICODE",
            "WIN32_LEAN_AND_MEAN",
            "NOMINMAX",
            # Target Windows 10+ explicitly. node-gyp's defaults are
            # conservative, and several composition/DWM declarations sit behind
            # these gates — a too-low value makes modern SDK headers silently
            # declare nothing, which surfaces as baffling "undeclared
            # identifier" errors rather than a missing-header message.
            "WINVER=0x0A00",
            "_WIN32_WINNT=0x0A00",
            "NTDDI_VERSION=0x0A000008"
          ],
          "libraries": [
            "-ldwmapi.lib",
            "-lwindowsapp.lib",     # WinRT (Windows.UI.Composition)
            "-lcoremessaging.lib",  # CreateDispatcherQueueController
            "-luser32.lib"
          ],
          "msvs_settings": {
            "VCCLCompilerTool": {
              # Do NOT pin /std here. node-gyp already passes /std:c++20 for
              # this Electron version; forcing c++17 on top produced a D9025
              # override warning. C++/WinRT is happy on either, so let the
              # toolchain win.
              #
              # /EHsc also has a second job: node-addon-api enables its C++
              # exception mode off _CPPUNWIND, and this module's error handling
              # depends on catching winrt::hresult_error rather than letting it
              # cross the N-API boundary.
              "AdditionalOptions": [ "/EHsc", "/bigobj" ],
              "ExceptionHandling": 1
            }
          }
        } ],
        [ "OS=='mac'", {
          # .mm, NOT .cpp — node-gyp picks the compiler BY EXTENSION. A .cpp plus
          # OTHER_CFLAGS ['-x','objective-c++'] would also apply that flag to
          # node-addon-api's headers.
          "sources": [ "src/vibrancy.mm" ],
          "link_settings": {
            # Frameworks are NOT implied by #import <Cocoa/Cocoa.h> — the import
            # gives declarations, the link gives symbols. CA* classes live in
            # QuartzCore, not AppKit, so omitting it fails at LINK time with
            # "undefined symbol: _OBJC_CLASS_$_CAKeyframeAnimation" long after the
            # compile looked fine.
            "libraries": [
              "-framework AppKit",
              "-framework QuartzCore",
              "-framework Foundation",
              "-framework CoreGraphics",
              # Weak: macOS 14+ only (the Dock-animation capture in vibrancy.mm,
              # behind @available); the module still loads on macOS 11-13.
              "-weak_framework ScreenCaptureKit"
            ]
          },
          "xcode_settings": {
            # node-gyp does NOT set ARC. Without it every [[X alloc] init] is an
            # unbalanced +1 and the superview's removal frees a view our map still
            # points at — EXC_BAD_ACCESS inside objc_msgSend on the SECOND attach,
            # which reads as a random crash.
            "CLANG_ENABLE_OBJC_ARC": "YES",
            # The material enums used are 10.14+. node-gyp's default target is
            # conservative, and a too-low value makes them "unavailable" — or
            # silently substitutes a different material at runtime, which is worse
            # than a compile error because it looks like the wrong choice was made.
            "MACOSX_DEPLOYMENT_TARGET": "11.0",
            # node-addon-api's error handling is built on C++ exceptions.
            "GCC_ENABLE_CPP_EXCEPTIONS": "YES"
          }
          # Do NOT set CLANG_CXX_LANGUAGE_STANDARD. node-gyp already passes an
          # appropriate standard and libc++ for this Electron version; overriding
          # it is the same shape of mistake as the /std lesson above.
        } ],
        [ "OS!='win' and OS!='mac'", {
          # Linux and anything else: produce nothing. scripts/build.js also
          # refuses to run there, so in practice gyp is never invoked; this is the
          # second lock on the same door.
          "type": "none"
        } ]
      ]
    }
  ]
}
