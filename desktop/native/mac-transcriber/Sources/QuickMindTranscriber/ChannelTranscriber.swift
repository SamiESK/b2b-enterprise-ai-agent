import Foundation
import AVFoundation
import Speech

// One on-device transcription channel: an audio source (mic or system audio) →
// its own SpeechAnalyzer + SpeechTranscriber → labeled JSON segments. We run TWO
// of these (mic="Me", system="others") so the transcript is speaker-labeled with
// NO diarization model — the channel IS the speaker.
//
// ── TIMESTAMPS ARE NOT OPTIONAL ──────────────────────────────────────────────
// This used to emit {type, speaker, text, final} and nothing else, even though
// it asked for `.audioTimeRange`. The parent coerced the missing values with
// `Number(msg.start) || 0`, so EVERY segment was start=0/end=0, and three
// separate time guards in localMeetingStream.js silently degenerated:
// echo-dedup compared every mic line against every far-end line in the whole
// meeting, fragment-merge glued unrelated turns together, and the sort had
// nothing to sort on. Every result carries `range` (SpeechModuleResult), so
// there was never a reason to guess.
//
// The two channels are separate analyzers with separate input timelines, each
// starting at 0 when ITS analysis starts — which is not the same instant. Each
// channel records how far after the process epoch it started and adds that, so
// both channels land on ONE clock and interleave correctly.
final class ChannelTranscriber {
    let speaker: String
    private let transcriber: SpeechTranscriber
    private let analyzer: SpeechAnalyzer
    private let inputContinuation: AsyncStream<AnalyzerInput>.Continuation
    private let inputSequence: AsyncStream<AnalyzerInput>
    private var resultsTask: Task<Void, Never>?
    /// Seconds between the process epoch and this channel's analyzer starting —
    /// added to every result time so both channels share one timeline.
    private var startOffset: Double = 0

    /// The audio format this channel's analyzer prefers — convert every incoming
    /// buffer to this before `feed(_:)`. Cached at init so capture sources can read
    /// it synchronously from their real-time audio callbacks.
    let targetFormat: AVAudioFormat?

    init(speaker: String, locale: Locale) async throws {
        self.speaker = speaker

        let t = SpeechTranscriber(
            locale: locale,
            transcriptionOptions: [],
            reportingOptions: [.volatileResults],   // live partials (never stored — see start())
            // Timestamps AND per-run confidence: the confidence is what lets the
            // parent apply the same low-confidence floor the whisper engine has
            // always had, instead of trusting every one-word fragment.
            attributeOptions: [.audioTimeRange, .transcriptionConfidence]
        )
        self.transcriber = t

        // First run downloads the on-device language asset; afterwards fully offline.
        if let installRequest = try await AssetInventory.assetInstallationRequest(supporting: [t]) {
            emit(["type": "status", "status": "downloading-model", "channel": speaker])
            try await installRequest.downloadAndInstall()
        }

        self.analyzer = SpeechAnalyzer(modules: [t])
        self.targetFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [t])

        let (seq, cont) = AsyncStream<AnalyzerInput>.makeStream()
        self.inputSequence = seq
        self.inputContinuation = cont
    }

    /// Begin analysis and start streaming results to stdout.
    func start() async throws {
        try await analyzer.start(inputSequence: inputSequence)
        startOffset = Date().timeIntervalSince(processEpoch)
        let offset = startOffset
        resultsTask = Task { [speaker, transcriber, offset] in
            do {
                for try await result in transcriber.results {
                    // `range` is this analyzer's own timeline; + offset puts both
                    // channels on the process clock so the parent can order and
                    // time-window them against each other.
                    emitSegment(
                        speaker: speaker,
                        text: String(result.text.characters),
                        isFinal: result.isFinal,
                        start: result.range.start.seconds + offset,
                        end: result.range.end.seconds + offset,
                        confidence: minConfidence(of: result.text)
                    )
                }
            } catch {
                emit(["type": "error", "error": "\(error)", "channel": speaker, "fatal": false])
            }
        }
    }

    /// Feed one PCM buffer (already converted to `targetFormat`).
    func feed(_ buffer: AVAudioPCMBuffer) {
        inputContinuation.yield(AnalyzerInput(buffer: buffer))
    }

    /// Flush remaining audio, finalize the last segments, and stop.
    func finish() async {
        inputContinuation.finish()
        // Verify against SDK: the call that flushes buffered audio and finalizes.
        try? await analyzer.finalizeAndFinishThroughEndOfInput()
        resultsTask?.cancel()
    }
}

// ── Capture → analyzer format conversion ─────────────────────────────────────
//
// ONE CONVERTER PER CAPTURE SOURCE, FOR THE LIFE OF THE CAPTURE.
//
// This used to be a free function that built a fresh AVAudioConverter for
// every buffer. A sample-rate converter is a filter with state: on each call
// it emits fewer frames than the ratio says and holds the remainder for the
// next call. A converter that is thrown away after one call throws that
// remainder away with it — a fixed number of frames lost per buffer, so a
// fixed FRACTION of the audio. The mic channel (4096-frame taps, 48 kHz →
// the analyzer's rate) lost about 13% of its samples this way, and since the
// analyzer's timeline IS its sample count, the mic clock ran 13% slow: the
// same sentence landed at 00:29 on the mic and 00:33 on the far end, then
// 00:50 vs 00:56, then 01:19 vs 01:30. Every consumer that lines the two
// channels up by time — the echo gate's per-segment score, the stop-time text
// dedup's 4-second window, fragment ordering — drifted off with it, and a
// YouTube video through the speakers came out twice.
//
// Persistent, exactly as PCMDump already does (it noted the click at every
// boundary; this is the same discontinuity, seen as time instead of sound).
// Not thread-safe by design: each capture owns one and calls it from its own
// single callback thread/queue.
final class FormatConverter {
    private var converter: AVAudioConverter?
    private var sourceFormat: AVAudioFormat?

    func convert(_ buffer: AVAudioPCMBuffer, to target: AVAudioFormat) -> AVAudioPCMBuffer? {
        if buffer.format == target { return buffer }
        if converter == nil || sourceFormat != buffer.format {
            sourceFormat = buffer.format
            converter = AVAudioConverter(from: buffer.format, to: target)
        }
        guard let conv = converter else { return nil }
        let ratio = target.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 1024
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return nil }
        var consumed = false
        var error: NSError?
        conv.convert(to: out, error: &error) { _, status in
            if consumed { status.pointee = .noDataNow; return nil }
            consumed = true
            status.pointee = .haveData
            return buffer
        }
        return (error == nil && out.frameLength > 0) ? out : nil
    }
}
