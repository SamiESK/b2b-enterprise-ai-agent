{
  "targets": [
    {
      "target_name": "acrylic_spike",
      "sources": [ "src/spike.cpp" ],
      "include_dirs": [ "<!@(node -p \"require('node-addon-api').include\")" ],
      "defines": [
        "UNICODE",
        "_UNICODE",
        "WIN32_LEAN_AND_MEAN",
        "NOMINMAX",
        # Target Windows 10+ explicitly. node-gyp's defaults are conservative,
        # and several composition/DWM declarations sit behind these gates — a
        # too-low value makes modern SDK headers silently declare nothing,
        # which surfaces as baffling "undeclared identifier" errors rather
        # than a missing-header message.
        "WINVER=0x0A00",
        "_WIN32_WINNT=0x0A00",
        "NTDDI_VERSION=0x0A000008"
      ],
      "conditions": [
        [ "OS!='win'", {
          # The whole spike is about Windows DWM/composition. Building it
          # anywhere else should fail loudly rather than produce a stub that
          # someone later mistakes for a working cross-platform module.
          "sources": [],
          "sources!": [ "src/spike.cpp" ]
        }]
      ],
      "libraries": [
        "-ldwmapi.lib",
        "-lwindowsapp.lib",     # WinRT (Windows.UI.Composition)
        "-lcoremessaging.lib",  # CreateDispatcherQueueController
        "-luser32.lib"
      ],
      "msvs_settings": {
        "VCCLCompilerTool": {
          # Do NOT pin /std here. node-gyp already passes /std:c++20 for this
          # Electron version; forcing c++17 on top produced a D9025 override
          # warning and would also have made /await wrong (C++20 has native
          # coroutines). C++/WinRT is happy on either, so let the toolchain win.
          "AdditionalOptions": [ "/EHsc", "/bigobj" ],
          "ExceptionHandling": 1
        }
      }
    }
  ]
}
