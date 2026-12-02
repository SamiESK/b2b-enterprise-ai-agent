{
  "targets": [
    {
      "target_name": "vibrancy_spike",
      "sources": [ "src/spike.mm" ],
      "include_dirs": [ "<!@(node -p \"require('node-addon-api').include\")" ],
      "conditions": [
        [ "OS!='mac'", {
          "sources": [],
          "sources!": [ "src/spike.mm" ]
        }]
      ],
      "link_settings": {
        "libraries": [
          "-framework AppKit",
          "-framework QuartzCore",
          "-framework Foundation",
          "-framework CoreGraphics"
        ]
      },
      "xcode_settings": {
        "CLANG_ENABLE_OBJC_ARC": "YES",
        "MACOSX_DEPLOYMENT_TARGET": "11.0",
        "GCC_ENABLE_CPP_EXCEPTIONS": "YES"
      }
    }
  ]
}
