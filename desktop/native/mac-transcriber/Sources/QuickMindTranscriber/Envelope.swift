import Foundation
import AVFoundation

// EnvelopeMeter — the loudness curve of one channel, streamed to the parent.
//
// ── WHY ─────────────────────────────────────────────────────────────────────
// With speakers instead of headphones the microphone hears the far end, so the
// mic channel transcribes the other people and labels them "Me". The parent's
// echo gate (desktop/lib/echoGate.js) catches that on the AUDIO: it keeps a
// syllable-rate loudness envelope per channel, finds the lag at which the mic's
// follows the far end's, and drops a mic line whose curve tracks the far end
// over its span. That gate ran only for the whisper engine, where both PCM
// feeds pass through Node. On THIS engine the audio never leaves the helper —
// it self-captures and emits text — so the gate had nothing to score, and a
// YouTube video playing through the speakers came out twice: once as "others",
// once, garbled, as "Me".
//
// The gate does not need the audio. It needs the envelope, which is ~50
// numbers a second per channel — so the helper measures it here, on the raw
// capture buffers, with the SAME formula echoGate.js applies to PCM
// (0.5·ln(mean square + EPS2) per 20 ms frame, samples in [-1, 1]), and emits
// it in half-second batches. The parent pads, aligns and high-pass-filters
// exactly as it does for whisper, so one gate — one set of thresholds, one
// test suite — serves both engines. No audio is written anywhere for this.
//
// ── CLOCK ───────────────────────────────────────────────────────────────────
// `t0` on each batch is the process-clock time of its first frame: the wall
// offset of the channel's first capture buffer plus the frames already emitted
// at 20 ms each. Segment times are analyzer-timeline + the analyzer's own start
// offset, stamped moments after that first buffer, so the two clocks agree to
// within a buffer or so; the gate's lag scan (±5 s) absorbs the rest, and the
// scan is what the decision is made against, never the raw offset.
final class EnvelopeMeter {
    static let frameSec = 0.02
    static let batchFrames = 25            // one message per 0.5 s of audio
    static let eps2 = 1e-8                 // echoGate.js EPS2 — amplitude 1e-4 ≈ −80 dBFS

    private let channel: String            // "mic" | "far", the gate's channel names
    private let lock = NSLock()
    // Emission happens OFF the capture thread: JSON + stdout from an audio
    // callback is an allocation and a blocking write in real-time context.
    private let queue = DispatchQueue(label: "qm.envelope", qos: .utility)
    private var sampleRate = 0.0
    private var frameSamples = 0
    private var sumSq = 0.0
    private var count = 0
    private var pending: [Double] = []
    private var framesEmitted = 0
    private var firstSampleAt: Double?

    init(channel: String) { self.channel = channel }

    /// Append one capture buffer in whatever format the source delivers.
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
        // Mono by averaging the channels — the transcriber hears mono too.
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

    /// Emit whatever is pending — the tail of the recording at stop.
    func flush() {
        lock.lock(); defer { lock.unlock() }
        flushLocked()
    }

    // Caller holds `lock`.
    private func push(_ v: Double) {
        sumSq += v * v
        count += 1
        if count < frameSamples { return }
        pending.append(0.5 * log(sumSq / Double(count) + Self.eps2))
        sumSq = 0
        count = 0
        if pending.count >= Self.batchFrames { flushLocked() }
    }

    // Caller holds `lock`.
    private func flushLocked() {
        guard !pending.isEmpty, let start = firstSampleAt else { return }
        let t0 = start + Double(framesEmitted) * Self.frameSec
        // Three decimals of a log-energy is well under the correlation's noise
        // floor and a third of the bytes.
        let e = pending.map { ($0 * 1000).rounded() / 1000 }
        framesEmitted += pending.count
        pending.removeAll(keepingCapacity: true)
        let channel = self.channel
        queue.async { emit(["type": "env", "channel": channel, "t0": t0, "e": e]) }
    }
}
