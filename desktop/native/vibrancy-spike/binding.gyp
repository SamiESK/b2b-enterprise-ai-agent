{
  "targets": [
    {
      "target_name": "vibrancy_spike",
      # .mm, NOT .cpp. node-gyp picks the compiler BY EXTENSION: only .mm gets
      # Objective-C++. Do NOT keep a .cpp and add
      # OTHER_CFLAGS ['-x','objective-c++'] instead — that flag also applies to
      # node-addon-api's headers and to any future .cpp added to this target.
      "sources": [ "src/spike.mm" ],
      # Top level ON PURPOSE: gyp does not reliably expand <!@() inside an
      # untaken condition branch.
      "include_dirs": [ "<!@(node -p \"require('node-addon-api').include\")" ],
      "conditions": [
        [ "OS!='mac'", {
          # Mirror acrylic-spike, NOT qm-backdrop: a spike must refuse to build
          # off-platform rather than produce a stub someone later mistakes for a
          # working module. Every call returning ok:false is indistinguishable
          # from a real negative result, which is the one thing this spike is
          # built to avoid.
          #
          # `sources!` is REQUIRED: gyp APPENDS list values from a condition, so
          # a bare "sources": [] leaves src/spike.mm in place and the build
          # proceeds to fail with a wall of missing-header errors instead.
          "sources": [],
          "sources!": [ "src/spike.mm" ]
        }]
      ],
      "link_settings": {
        # Frameworks are NOT implied by #import <Cocoa/Cocoa.h> — the import
        # gives you declarations, the link gives you symbols. CA* classes live in
        # QuartzCore, not AppKit, so omitting it fails at LINK time with
        # "undefined symbol: _OBJC_CLASS_$_CAKeyframeAnimation" long after the
        # compile looked fine.
        "libraries": [
          "-framework AppKit",
          "-framework QuartzCore",
          "-framework Foundation",
          "-framework CoreGraphics"
        ]
      },
      "xcode_settings": {
        # node-gyp does NOT set ARC. Without this, every [[X alloc] init] is a
        # +1 with nothing to balance it and every static is a raw pointer —
        # write ARC-shaped code without this line and the superview's removal
        # frees a view a static still points at (EXC_BAD_ACCESS inside
        # objc_msgSend on the SECOND attach, which reads as a random crash).
        "CLANG_ENABLE_OBJC_ARC": "YES",
        # NSVisualEffectMaterialHUDWindow / .underWindowBackground are 10.14+.
        # node-gyp's default target is conservative, and a too-low value makes
        # them "unavailable" — or silently substitutes a different material at
        # runtime, which is worse than a compile error because it looks like the
        # material choice was wrong.
        "MACOSX_DEPLOYMENT_TARGET": "11.0",
        # node-addon-api's error handling is built on C++ exceptions.
        "GCC_ENABLE_CPP_EXCEPTIONS": "YES"
      }
      # DO NOT set CLANG_CXX_LANGUAGE_STANDARD or pass -std. node-gyp already
      # passes an appropriate standard and libc++ for Electron 33; overriding it
      # is the exact shape of acrylic-spike's D9025 /std lesson
      # (see acrylic-spike/binding.gyp's VCCLCompilerTool comment).
      #
      # DO NOT put the frameworks in OTHER_LDFLAGS. link_settings is the
      # portable place and is what a qm-vibrancy sibling would use.
    }
  ]
}
