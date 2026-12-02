import Foundation
import AVFoundation
import ScreenCaptureKit


final class MicCapture {
    private let engine = AVAudioEngine()
    private let converter = FormatConverter()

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

final class SystemAudioCapture: NSObject, SCStreamOutput {
    private var stream: SCStream?
    private weak var channel: ChannelTranscriber?
    private let sampleQueue = DispatchQueue(label: "qm.system-audio")
    private var dump: PCMDump?
    private var meter: EnvelopeMeter?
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
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48_000
        config.channelCount = 1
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

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, let channel, let pcm = Self.pcmBuffer(from: sampleBuffer) else { return }
        dump?.append(pcm)
        meter?.append(pcm)
        guard let target = channel.targetFormat else { channel.feed(pcm); return }
        if let converted = converter.convert(pcm, to: target) { channel.feed(converted) }
    }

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
