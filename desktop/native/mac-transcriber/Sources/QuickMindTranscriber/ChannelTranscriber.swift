import Foundation
import AVFoundation
import Speech

final class ChannelTranscriber {
    let speaker: String
    private let transcriber: SpeechTranscriber
    private let analyzer: SpeechAnalyzer
    private let inputContinuation: AsyncStream<AnalyzerInput>.Continuation
    private let inputSequence: AsyncStream<AnalyzerInput>
    private var resultsTask: Task<Void, Never>?
    private var startOffset: Double = 0

    let targetFormat: AVAudioFormat?

    init(speaker: String, locale: Locale) async throws {
        self.speaker = speaker

        let t = SpeechTranscriber(
            locale: locale,
            transcriptionOptions: [],
            reportingOptions: [.volatileResults],
            attributeOptions: [.audioTimeRange, .transcriptionConfidence]
        )
        self.transcriber = t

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

    func start() async throws {
        try await analyzer.start(inputSequence: inputSequence)
        startOffset = Date().timeIntervalSince(processEpoch)
        let offset = startOffset
        resultsTask = Task { [speaker, transcriber, offset] in
            do {
                for try await result in transcriber.results {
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

    func feed(_ buffer: AVAudioPCMBuffer) {
        inputContinuation.yield(AnalyzerInput(buffer: buffer))
    }

    func finish() async {
        inputContinuation.finish()
        try? await analyzer.finalizeAndFinishThroughEndOfInput()
        resultsTask?.cancel()
    }
}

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
