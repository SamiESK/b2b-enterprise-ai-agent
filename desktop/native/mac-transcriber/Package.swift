// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "QuickMindTranscriber",
    platforms: [.macOS("26.0")],
    targets: [
        .executableTarget(
            name: "QuickMindTranscriber",
            exclude: ["Info.plist"],
            linkerSettings: [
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
