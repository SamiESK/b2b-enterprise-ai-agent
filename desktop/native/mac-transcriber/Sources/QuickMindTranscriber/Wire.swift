import Foundation
import Speech

// The stdout wire protocol, and the two globals behind it.
//
// These live HERE rather than in main.swift because a top-level `let` with an
// initializer in main.swift counts as top-level code, which `@main` forbids.

/// Wall-clock zero for the whole process. Both channels offset their analyzer
/// timelines from this so their segments interleave on one clock.
///
/// Swift globals are lazy, so this would otherwise be stamped at FIRST USE —
/// the first channel's start, not the process's. `touchEpoch()` is called at
/// the top of main() to pin it before anything else runs.
let processEpoch = Date()
func touchEpoch() { _ = processEpoch }

/// Serializes stdout. Two ChannelTranscribers emit from independent Tasks, and
/// `print` is not atomic — concurrent writes could interleave mid-line and hand
/// the parent a JSON fragment that fails to parse. The parser skips unparseable
/// lines, so that loss would be silent: a segment that never existed.
private let emitLock = NSLock()

/// One newline-delimited JSON object on stdout. Shared by all files in the target.
func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj),
          let s = String(data: data, encoding: .utf8) else { return }
    emitLock.lock()
    print(s)
    fflush(stdout)
    emitLock.unlock()
}

/// One transcript segment. A free function rather than a method so the results
/// Task captures nothing but plain values — the region-based isolation checker
/// rejects a closure that reaches back into the actor-unsafe transcriber for a
/// static helper.
///
/// `start`/`end` are seconds on the shared process clock; `isFinal` says whether
/// this is a settled result or a volatile hypothesis. Both are sent — partials
/// drive the live transcript — and the parent stores only the finals.
func emitSegment(speaker: String, text: String, isFinal: Bool,
                 start: Double, end: Double, confidence: Double?) {
    let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if clean.isEmpty { return }
    var msg: [String: Any] = [
        "type": "segment",
        "speaker": speaker,
        "text": clean,
        "final": isFinal,
        // A non-finite CMTime (an un-timed result) must not become NaN in the
        // JSON — JSONSerialization would refuse the whole object and the segment
        // would vanish. Clamp to 0 and let the parent's absent-timestamp guard
        // handle it.
        "start": start.isFinite ? max(0, start) : 0,
        "end":   end.isFinite   ? max(0, end)   : 0
    ]
    if let c = confidence, c.isFinite { msg["confidence"] = c }
    emit(msg)
}

/// Lowest per-run transcription confidence in a result, or nil when the
/// attribute is absent. The MINIMUM (not the mean) on purpose: one garbage word
/// in an otherwise clean run is exactly the case worth flagging, and averaging
/// hides it.
func minConfidence(of text: AttributedString) -> Double? {
    var lowest: Double?
    for run in text.runs {
        guard let c = run[AttributeScopes.SpeechAttributes.ConfidenceAttribute.self] else { continue }
        lowest = min(lowest ?? c, c)
    }
    return lowest
}
