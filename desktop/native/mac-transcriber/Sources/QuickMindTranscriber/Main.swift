import Foundation
import AVFoundation
import Speech

// ─────────────────────────────────────────────────────────────────────────────
// QuickMindTranscriber — on-device meeting STT for the "Local" toggle (macOS 26+).
//
// Captures MIC ("Me") and SYSTEM AUDIO ("others") and transcribes both fully
// on-device with Apple's SpeechAnalyzer — no network, no per-minute cost. Streams
// newline-delimited JSON segments on stdout for the Electron main process to parse
// into the existing MeetingStream segment shape.
//
// Modes:
//   (default)   mic + system audio          ← a full meeting
//   --mic-only  mic only                     ← Milestone-1 spike / no system audio
//
// Control (from the Electron parent):
//   • write "stop\n" to stdin → finalize + exit cleanly
//   • close stdin (EOF) or send SIGTERM → same
//
// Output protocol (one JSON object per line):
//   {"type":"status","status":"listening"|"downloading-model"|"stopped", ...}
//   {"type":"segment","speaker":"Me"|"others","text":"…","final":true|false,
//    "start":<sec>,"end":<sec>,"confidence":<0..1>}
//   {"type":"error","error":"…","fatal":true|false}
//   {"type":"env","channel":"mic"|"far","t0":<sec>,"e":[<log-energy per 20 ms>…]}
//     — the loudness envelope of each capture, for the parent's echo gate
//       (Envelope.swift). Not audio: ~50 numbers a second per channel.
//
// `start`/`end` are seconds from THIS PROCESS's start, shared by both channels —
// see ChannelTranscriber. They are not optional: the parent's echo-dedup,
// fragment-merge and ordering all key off them.
//
// `final` distinguishes a settled result from a volatile (partial) hypothesis.
// Both are emitted — the partials are what make the live transcript feel live —
// but ONLY finals belong in a stored transcript. A consumer that ignores this
// flag will store every growing prefix of every sentence.
// ─────────────────────────────────────────────────────────────────────────────

// `emit`, `processEpoch` and the stdout lock live in Wire.swift — a top-level
// `let` here would be top-level code, which `@main` forbids.

/// Run a block at most once (guards the single-resume continuation in waitForStop).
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
    // Held for the process lifetime so the signal source isn't deallocated mid-await.
    // nonisolated(unsafe): Swift 6 strict concurrency flags a mutable static, but
    // this is written exactly once from main() before any concurrent work starts.
    nonisolated(unsafe) static var signalSource: DispatchSourceSignal?

    static func main() async {
        touchEpoch()   // pin the shared clock before any channel starts
        let micOnly = CommandLine.arguments.contains("--mic-only")

        // --request-auth: onboarding runs this to surface the Speech Recognition
        // consent BEFORE the first meeting, instead of the prompt (or a silent
        // denial) landing mid-recording. The prompt is attributed to the host
        // app via process responsibility. Exits immediately after.
        if CommandLine.arguments.contains("--request-auth") {
            let granted: Bool = await withCheckedContinuation { cont in
                SFSpeechRecognizer.requestAuthorization { @Sendable in cont.resume(returning: $0 == .authorized) }
            }
            emit(["type": "status", "status": granted ? "speech-authorized" : "speech-denied"])
            exit(granted ? 0 : 2)
        }

        // Speech Recognition authorization — on-device, but still TCC-gated
        // (needs NSSpeechRecognitionUsageDescription in the host app's Info.plist).
        //
        // `@Sendable` IS THE WHOLE HELPER. Without it this process died ~50ms
        // after every spawn — SIGTRAP in _dispatch_assert_queue_fail — so every
        // meeting silently fell back to the bundled whisper engine
        // ("mac-native helper exited (code=null)") and SpeechAnalyzer had never
        // once run on this machine. `main()` on a @main type is MainActor-
        // isolated, and requestAuthorization's completion handler is an old
        // Obj-C block imported WITHOUT @Sendable, so Swift 6 infers it as
        // MainActor-isolated too and compiles in a "must be on the main queue"
        // precondition. TCC calls it back on com.apple.root.default-qos. The
        // annotation makes the closure nonisolated, which is what it always
        // was; CheckedContinuation is Sendable, so nothing else changes.
        let authorized: Bool = await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { @Sendable in cont.resume(returning: $0 == .authorized) }
        }
        guard authorized else {
            emit(["type": "error", "error": "speech-not-authorized"])
            exit(2)
        }

        // Locale: `--locale xx-YY` from the parent (which passes the app's own
        // language), falling back to the system locale and then to en-US. It was
        // hard-coded en-US with no way to change it, so a French meeting was
        // transcribed as garbled English and the summary was built on that.
        // Resolved against what this Mac actually supports — asking for an
        // unsupported locale throws, and losing the whole meeting to that is
        // worse than transcribing in the fallback.
        let requested = Self.arg("--locale").map { Locale(identifier: $0) }
            ?? Locale.current
        let locale = await Self.resolveLocale(requested)
        emit(["type": "status", "status": "locale", "locale": locale.identifier(.bcp47),
              "requested": requested.identifier(.bcp47)])

        do {
            // Loudness envelopes for the parent's echo gate — the mic hearing the
            // speakers must not be transcribed as the user. Both channels, so
            // the gate can measure the lag between them. See Envelope.swift.
            let micMeter = EnvelopeMeter(channel: "mic")
            let farMeter = EnvelopeMeter(channel: "far")

            // Mic channel = "Me" (always).
            let me = try await ChannelTranscriber(speaker: "Me", locale: locale)
            let mic = MicCapture()
            try mic.start(feeding: me, meter: micMeter)
            try await me.start()

            // System-audio channel = "others" (unless --mic-only). If it fails
            // (no Screen Recording permission / no display), keep going mic-only.
            var others: ChannelTranscriber?
            var system: SystemAudioCapture?
            // `--audio-dump <path>`: also write the far-end channel as raw
            // 16 kHz mono s16le, so the parent can fingerprint each speaker's
            // voice at stop and split "others" into real people. Only the
            // far end — the mic is already known to be "Me", so dumping it
            // would be recording the user for no reason.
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
                    // NOT just a log line. Without this channel the meeting is
                    // mic-only: everything the other participants said is simply
                    // absent, and the summary is then written from half a
                    // conversation — which reads as "wildly inaccurate" rather
                    // than as "audio failed". `degraded` is what the parent
                    // raises to the UI.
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

            // Graceful teardown: stop capture, flush + finalize, emit last segments.
            mic.stop()
            system?.stop()
            // The last partial envelope batch, so the final mic lines can be
            // scored against the far end's tail too.
            micMeter.flush()
            farMeter.flush()
            await me.finish()
            if let others { await others.finish() }

            // The dump's t=0 is when its FIRST sample landed, which is not the
            // process epoch — segment times are on the process clock, so the
            // parent needs this offset to turn one into a byte offset. Emitted
            // at stop because until then there may have been no audio at all.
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

    /// Value of a `--flag value` argument, or nil.
    static func arg(_ name: String) -> String? {
        let a = CommandLine.arguments
        guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
        let v = a[i + 1]
        return v.hasPrefix("--") ? nil : v
    }

    /// Nearest locale this Mac's SpeechTranscriber actually supports. Prefers an
    /// already-INSTALLED locale (no model download mid-meeting), then any
    /// supported equivalent, then en-US.
    static func resolveLocale(_ requested: Locale) async -> Locale {
        let want = requested.identifier(.bcp47).lowercased()
        let lang = want.split(separator: "-").first.map(String.init) ?? want
        let installed = await SpeechTranscriber.installedLocales
        if let exact = installed.first(where: { $0.identifier(.bcp47).lowercased() == want }) { return exact }
        if let sameLang = installed.first(where: { $0.identifier(.bcp47).lowercased().hasPrefix(lang + "-") }) { return sameLang }
        if let supported = await SpeechTranscriber.supportedLocale(equivalentTo: requested) { return supported }
        return Locale(identifier: "en-US")
    }

    /// Block until the parent asks us to stop: "stop" on stdin, EOF, or SIGTERM.
    static func waitForStop() async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            let once = Once()
            func finish() { once.run { cont.resume() } }

            // SIGTERM (parent killed us gracefully).
            signal(SIGTERM, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
            src.setEventHandler { finish() }
            src.resume()
            signalSource = src

            // stdin: a "stop" line, or EOF when the parent closes the pipe.
            DispatchQueue.global().async {
                while let line = readLine(strippingNewline: true) {
                    if line.trimmingCharacters(in: .whitespaces).lowercased() == "stop" {
                        finish(); return
                    }
                }
                finish() // EOF
            }
        }
    }
}
