import Foundation
import AVFoundation

final class EnvelopeMeter {
    static let frameSec = 0.02
    static let batchFrames = 25
    static let eps2 = 1e-8

    private let channel: String
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "qm.envelope", qos: .utility)
    private var sampleRate = 0.0
    private var frameSamples = 0
    private var sumSq = 0.0
    private var count = 0
    private var pending: [Double] = []
    private var framesEmitted = 0
    private var firstSampleAt: Double?

    init(channel: String) { self.channel = channel }

    func append(_ buffer: AVAudioPCMBuffer) {
        let n = Int(buffer.frameLength)
        if n == 0 { return }
        lock.lock(); defer { lock.unlock() }
        let fmt = buffer.format
        if sampleRate != fmt.sampleRate {
            sampleRate = fmt.sampleRate
            frameSamples = max(1, Int((sampleRate * Self.frameSec).rounded()))
        }
        if firstSampleAt == nil { firstSampleAt = Date().timeIntervalSince(processEpoch) }
        let ch = max(1, Int(fmt.channelCount))
        let interleaved = fmt.isInterleaved
        if let f = buffer.floatChannelData {
            for i in 0..<n {
                var v = 0.0
                for c in 0..<ch { v += Double(interleaved ? f[0][i * ch + c] : f[c][i]) }
                push(v / Double(ch))
            }
        } else if let s = buffer.int16ChannelData {
            for i in 0..<n {
                var v = 0.0
                for c in 0..<ch { v += Double(interleaved ? s[0][i * ch + c] : s[c][i]) / 32768.0 }
                push(v / Double(ch))
            }
        } else if let s = buffer.int32ChannelData {
            for i in 0..<n {
                var v = 0.0
                for c in 0..<ch { v += Double(interleaved ? s[0][i * ch + c] : s[c][i]) / 2147483648.0 }
                push(v / Double(ch))
            }
        }
    }

    func flush() {
        lock.lock(); defer { lock.unlock() }
        flushLocked()
    }

    private func push(_ v: Double) {
        sumSq += v * v
        count += 1
        if count < frameSamples { return }
        pending.append(0.5 * log(sumSq / Double(count) + Self.eps2))
        sumSq = 0
        count = 0
        if pending.count >= Self.batchFrames { flushLocked() }
    }

    private func flushLocked() {
        guard !pending.isEmpty, let start = firstSampleAt else { return }
        let t0 = start + Double(framesEmitted) * Self.frameSec
        let e = pending.map { ($0 * 1000).rounded() / 1000 }
        framesEmitted += pending.count
        pending.removeAll(keepingCapacity: true)
        let channel = self.channel
        queue.async { emit(["type": "env", "channel": channel, "t0": t0, "e": e]) }
    }
}
