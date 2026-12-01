// swift-tools-version: 6.0
//
// QuickMindTranscriber — on-device meeting STT helper for the "Local" toggle.
// Spawned by the Electron main process; streams JSON transcription segments on
// stdout. Uses Apple's SpeechAnalyzer/SpeechTranscriber (macOS 26+). Build:
//
//   cd desktop/native/mac-transcriber
//   swift build -c release
//   .build/release/QuickMindTranscriber          # Milestone 1: mic → live text
//
import PackageDescription

let package = Package(
    name: "QuickMindTranscriber",
    // SpeechAnalyzer requires macOS 26. If your toolchain rejects `.v26`, use
    // `.macOS("26.0")` here instead.
    platforms: [.macOS("26.0")],
    targets: [
        .executableTarget(
            name: "QuickMindTranscriber",
            // Info.plist is embedded into the Mach-O by the linker below, not
            // compiled — tell SwiftPM to leave it alone so it isn't flagged as
            // an unhandled resource.
            exclude: ["Info.plist"],
            linkerSettings: [
                // Embed the usage strings as __TEXT,__info_plist so the helper
                // carries its OWN TCC identity. Without it a spawned CLI inherits
                // the launching process's privacy strings — fine in the signed
                // app, but a SIGABRT under `swift build`/dev Electron, which have
                // none. Path is relative to the package root (the linker's cwd
                // during `swift build`).
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "Sources/QuickMindTranscriber/Info.plist",
                ])
            ]
        )
    ]
)
