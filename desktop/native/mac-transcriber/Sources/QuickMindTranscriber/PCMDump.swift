import Foundation
import AVFoundation

final class PCMDump {
    static let sampleRate: Double = 16_000

    private let handle: FileHandle
    private let lock = NSLock()
    private var converter: AVAudioConverter?
    private var sourceFormat: AVAudioFormat?
    private let target: AVAudioFormat
    private var bytesWritten: Int = 0
    private let maxBytes: Int
    private var overflowed = false
    private(set) var startOffset: Double?

    init?(path: String, maxSeconds: Double = 4 * 60 * 60) {
        guard let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32,
                                      sampleRate: PCMDump.sampleRate,
                                      channels: 1,
                                      interleaved: false) else { return nil }
        self.target = fmt
        self.maxBytes = Int(maxSeconds * PCMDump.sampleRate * 2)
        FileManager.default.createFile(atPath: path, contents: nil,
                                       attributes: [.posixPermissions: 0o600])
        guard let h = FileHandle(forWritingAtPath: path) else { return nil }
        self.handle = h
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        if overflowed { return }

        if converter == nil || sourceFormat != buffer.format {
            sourceFormat = buffer.format
            converter = AVAudioConverter(from: buffer.format, to: target)
        }
        guard let conv = converter else { return }

        let ratio = target.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 1024
        guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }

        var consumed = false
        var error: NSError?
        conv.convert(to: out, error: &error) { _, status in
            if consumed { status.pointee = .noDataNow; return nil }
            consumed = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, out.frameLength > 0,
              let src = out.floatChannelData?[0] else { return }

        if startOffset == nil { startOffset = Date().timeIntervalSince(processEpoch) }

        let n = Int(out.frameLength)
        var pcm = Data(count: n * 2)
        pcm.withUnsafeMutableBytes { raw in
            guard let dst = raw.bindMemory(to: Int16.self).baseAddress else { return }
            for i in 0..<n {
                let s = max(-1.0, min(1.0, src[i]))
                dst[i] = Int16(s * 32767.0)
            }
        }
        if bytesWritten + pcm.count > maxBytes {
            overflowed = true
            emit(["type": "status", "status": "audio-dump-capped", "bytes": bytesWritten])
            return
        }
        do { try handle.write(contentsOf: pcm); bytesWritten += pcm.count } catch { overflowed = true }
    }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        try? handle.close()
    }
}
