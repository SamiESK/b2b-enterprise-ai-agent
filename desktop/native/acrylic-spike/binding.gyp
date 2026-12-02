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
        "WINVER=0x0A00",
        "_WIN32_WINNT=0x0A00",
        "NTDDI_VERSION=0x0A000008"
      ],
      "conditions": [
        [ "OS!='win'", {
          "sources": [],
          "sources!": [ "src/spike.cpp" ]
        }]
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
    }
  ]
}
