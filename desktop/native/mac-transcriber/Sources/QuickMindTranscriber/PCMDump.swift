import Foundation
import AVFoundation

// PCMDump — the far-end audio, kept just long enough to fingerprint voices.
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
// Diarization needs the AUDIO, and on this engine the audio never reaches
// Node: the Swift helper self-captures and hands back only text, so
// desktop/lib/diarize.js — a real WavLM x-vector clusterer — could not run at
// all on the default macOS path. Every remote participant collapsed into the
// single label "others" while the summary prompt asked the model to attribute
// decisions per speaker.
//
// Rather than move the embedder into Swift (no public speaker-embedding API,
// and a CoreML conversion to own), the far-end channel is written to a plain
// file and a Node sidecar embeds each segment at stop, reusing the exact
// embedder the whisper engine already uses.
//
// ── RAW, HEADERLESS, 16 kHz MONO s16le ──────────────────────────────────────
// Not WAV: a WAV header carries byte counts that have to be patched on close,
// which is one more thing to get wrong on a crash. Headerless means
// byte-offset IS time — `offset = seconds * 16000 * 2` — so the sidecar seeks
// to a segment with arithmetic and no parsing. 16 kHz mono is what the
// embedding model wants anyway, and s16le halves the file against Float32.
// ~32 KB/s, so an hour is ~115 MB in the temp directory, deleted at stop.
//
// The file holds meeting audio, so it is created 0600 in the app's own temp
// directory and unlinked as soon as the embeddings are out — see
// localMeetingStream's finally.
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
    /// Seconds after the process epoch at which the FIRST sample was written —
    /// the file's t=0. Segment times are on the process clock, so the sidecar
    /// needs this to turn one into a byte offset.
    private(set) var startOffset: Double?

    /// - Parameter maxSeconds: hard ceiling so a forgotten recording cannot
    ///   fill the disk. Past it the dump simply stops growing; transcription is
    ///   unaffected and diarization just has less material.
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

    /// Append one capture buffer, resampled to 16 kHz mono and narrowed to s16.
    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        if overflowed { return }

        // ONE converter for the whole dump, not one per buffer: a sample-rate
        // converter carries filter state across calls, and rebuilding it per
        // buffer stitches the audio back together with a small discontinuity at
        // every boundary — audible as a click, and noise in a voice fingerprint.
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
                // Clamp before scaling: a sample outside [-1, 1] would wrap
                // around to the opposite polarity as Int16 and put a loud click
                // into the fingerprint.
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
