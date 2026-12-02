import Foundation
import AVFoundation
import Speech



final class Once {
    private var done = false
    private let lock = NSLock()
    func run(_ block: () -> Void) {
        lock.lock(); defer { lock.unlock() }
        if done { return }
        done = true
        block()
    }
}

@main
struct QuickMindTranscriber {
    nonisolated(unsafe) static var signalSource: DispatchSourceSignal?

    static func main() async {
        touchEpoch()
        let micOnly = CommandLine.arguments.contains("--mic-only")

        if CommandLine.arguments.contains("--request-auth") {
            let granted: Bool = await withCheckedContinuation { cont in
                SFSpeechRecognizer.requestAuthorization { @Sendable in cont.resume(returning: $0 == .authorized) }
            }
            emit(["type": "status", "status": granted ? "speech-authorized" : "speech-denied"])
            exit(granted ? 0 : 2)
        }

        let authorized: Bool = await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { @Sendable in cont.resume(returning: $0 == .authorized) }
        }
        guard authorized else {
            emit(["type": "error", "error": "speech-not-authorized"])
            exit(2)
        }

        let requested = Self.arg("--locale").map { Locale(identifier: $0) }
            ?? Locale.current
        let locale = await Self.resolveLocale(requested)
        emit(["type": "status", "status": "locale", "locale": locale.identifier(.bcp47),
              "requested": requested.identifier(.bcp47)])

        do {
            let micMeter = EnvelopeMeter(channel: "mic")
            let farMeter = EnvelopeMeter(channel: "far")

            let me = try await ChannelTranscriber(speaker: "Me", locale: locale)
            let mic = MicCapture()
            try mic.start(feeding: me, meter: micMeter)
            try await me.start()

            var others: ChannelTranscriber?
            var system: SystemAudioCapture?
            var dump: PCMDump?
            if !micOnly, let dumpPath = Self.arg("--audio-dump") {
                dump = PCMDump(path: dumpPath)
                if dump == nil {
                    emit(["type": "error", "error": "audio-dump-open-failed",
                          "degraded": "no-diarization", "fatal": false])
                }
            }
            if !micOnly {
                do {
                    let o = try await ChannelTranscriber(speaker: "others", locale: locale)
                    let s = SystemAudioCapture()
                    try await s.start(feeding: o, dump: dump, meter: farMeter)
                    try await o.start()
                    others = o
                    system = s
                } catch {
                    emit(["type": "error", "error": "system-audio-failed: \(error)",
                          "degraded": "no-system-audio", "fatal": false])
                }
            }
            if !micOnly && system == nil {
                emit(["type": "error", "error": "system-audio-unavailable",
                      "degraded": "no-system-audio", "fatal": false])
            }

            emit(["type": "status", "status": "listening", "system": system != nil])

            await waitForStop()

            mic.stop()
            system?.stop()
            micMeter.flush()
            farMeter.flush()
            await me.finish()
            if let others { await others.finish() }

            if let dump {
                dump.close()
                emit(["type": "status", "status": "audio-dump",
                      "startOffset": dump.startOffset ?? -1,
                      "sampleRate": PCMDump.sampleRate])
            }

            emit(["type": "status", "status": "stopped"])
            exit(0)
        } catch {
            emit(["type": "error", "error": "\(error)"])
            exit(1)
        }
    }

    static func arg(_ name: String) -> String? {
        let a = CommandLine.arguments
        guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
        let v = a[i + 1]
        return v.hasPrefix("--") ? nil : v
    }

    static func resolveLocale(_ requested: Locale) async -> Locale {
        let want = requested.identifier(.bcp47).lowercased()
        let lang = want.split(separator: "-").first.map(String.init) ?? want
        let installed = await SpeechTranscriber.installedLocales
        if let exact = installed.first(where: { $0.identifier(.bcp47).lowercased() == want }) { return exact }
        if let sameLang = installed.first(where: { $0.identifier(.bcp47).lowercased().hasPrefix(lang + "-") }) { return sameLang }
        if let supported = await SpeechTranscriber.supportedLocale(equivalentTo: requested) { return supported }
        return Locale(identifier: "en-US")
    }

    static func waitForStop() async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            let once = Once()
            func finish() { once.run { cont.resume() } }

            signal(SIGTERM, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
            src.setEventHandler { finish() }
            src.resume()
            signalSource = src

            DispatchQueue.global().async {
                while let line = readLine(strippingNewline: true) {
                    if line.trimmingCharacters(in: .whitespaces).lowercased() == "stop" {
                        finish(); return
                    }
                }
                finish()
            }
        }
    }
}
