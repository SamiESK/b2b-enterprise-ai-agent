{
  "targets": [
    {
      "target_name": "qm_backdrop",
      "sources": [],
      "include_dirs": [ "<!@(node -p \"require('node-addon-api').include\")" ],
      "conditions": [
        [ "OS=='win'", {
          "sources": [ "src/backdrop.cpp" ],
          "defines": [
            "UNICODE",
            "_UNICODE",
            "WIN32_LEAN_AND_MEAN",
            "NOMINMAX",
            "WINVER=0x0A00",
            "_WIN32_WINNT=0x0A00",
            "NTDDI_VERSION=0x0A000008"
          ],
          "libraries": [
            "-ldwmapi.lib",
            "-lwindowsapp.lib",
            "-lcoremessaging.lib",
            "-luser32.lib"
          ],
          "msvs_settings": {
            "VCCLCompilerTool": {
              "AdditionalOptions": [ "/EHsc", "/bigobj" ],
              "ExceptionHandling": 1
            }
          }
        } ],
        [ "OS=='mac'", {
          "sources": [ "src/vibrancy.mm" ],
          "link_settings": {
            "libraries": [
              "-framework AppKit",
              "-framework QuartzCore",
              "-framework Foundation",
              "-framework CoreGraphics",
              "-weak_framework ScreenCaptureKit"
            ]
          },
          "xcode_settings": {
            "CLANG_ENABLE_OBJC_ARC": "YES",
            "MACOSX_DEPLOYMENT_TARGET": "11.0",
            "GCC_ENABLE_CPP_EXCEPTIONS": "YES"
          }
        } ],
        [ "OS!='win' and OS!='mac'", {
          "type": "none"
        } ]
      ]
    }
  ]
}
