import Foundation
import AVFoundation
import ScreenCaptureKit

// Audio capture sources. Each grabs one stream and feeds converted PCM buffers
// into a ChannelTranscriber. Mic → "Me"; system audio → "others".

// ── Microphone (the user) ────────────────────────────────────────────────────
final class MicCapture {
    private let engine = AVAudioEngine()
    /// Persistent — see FormatConverter for why a per-buffer one lost 13% of
    /// the mic's samples and ran its clock slow.
    private let converter = FormatConverter()

    /// `meter`: the loudness envelope streamed to the parent's echo gate — the
    /// RAW buffer, before conversion, so the curve is the room's, not the
    /// resampler's. See Envelope.swift.
    func start(feeding channel: ChannelTranscriber, meter: EnvelopeMeter? = nil) throws {
        let input = engine.inputNode
        let micFormat = input.outputFormat(forBus: 0)
        let converter = self.converter
        input.installTap(onBus: 0, bufferSize: 4096, format: micFormat) { buffer, _ in
            meter?.append(buffer)
            guard let target = channel.targetFormat else { channel.feed(buffer); return }
            if let converted = converter.convert(buffer, to: target) { channel.feed(converted) }
        }
        engine.prepare()
        try engine.start()
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

// ── System audio (everyone else in the meeting) ──────────────────────────────
// ScreenCaptureKit captures the system audio mix. Reuses the Screen Recording
// permission the app already holds. We capture a display's audio only (a 1×1
// video config is required by SCStream even when we only want audio).
final class SystemAudioCapture: NSObject, SCStreamOutput {
    private var stream: SCStream?
    private weak var channel: ChannelTranscriber?
    private let sampleQueue = DispatchQueue(label: "qm.system-audio")
    /// Optional far-end audio dump, for diarization. See PCMDump.
    private var dump: PCMDump?
    /// The far-end loudness envelope for the parent's echo gate. See Envelope.swift.
    private var meter: EnvelopeMeter?
    /// Persistent — see FormatConverter. Only ever touched on sampleQueue.
    private let converter = FormatConverter()

    func start(feeding channel: ChannelTranscriber, dump: PCMDump? = nil, meter: EnvelopeMeter? = nil) async throws {
        self.channel = channel
        self.dump = dump
        self.meter = meter

        let content = try await SCShareableContent.current
        guard let display = content.displays.first else {
            emit(["type": "error", "error": "no-display-for-system-audio"])
            return
        }
        let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])

        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true   // don't transcribe our own TTS/read-aloud
        config.sampleRate = 48_000
        config.channelCount = 1
        // SCStream requires a video config even for audio-only; keep it trivially small.
        config.width = 2
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)

        let s = SCStream(filter: filter, configuration: config, delegate: nil)
        try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: sampleQueue)
        try await s.startCapture()
        self.stream = s
    }

    func stop() {
        stream?.stopCapture { _ in }
        stream = nil
    }

    // SCStreamOutput — called on sampleQueue with each audio chunk.
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, let channel, let pcm = Self.pcmBuffer(from: sampleBuffer) else { return }
        // Dump the RAW capture buffer, before the analyzer's own conversion:
        // PCMDump resamples to the 16 kHz mono the embedding model wants, which
        // is not necessarily what SpeechAnalyzer asked for.
        dump?.append(pcm)
        meter?.append(pcm)
        guard let target = channel.targetFormat else { channel.feed(pcm); return }
        if let converted = converter.convert(pcm, to: target) { channel.feed(converted) }
    }

    /// CMSampleBuffer (from ScreenCaptureKit) → AVAudioPCMBuffer.
    static func pcmBuffer(from sampleBuffer: CMSampleBuffer) -> AVAudioPCMBuffer? {
        guard let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc) else {
            return nil
        }
        var asbd = asbdPtr.pointee
        guard let format = AVAudioFormat(streamDescription: &asbd) else { return nil }
        let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return nil }
        buffer.frameLength = frames
        CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer, at: 0, frameCount: Int32(frames), into: buffer.mutableAudioBufferList
        )
        return buffer
    }
}
