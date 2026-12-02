import Foundation
import Speech


let processEpoch = Date()
func touchEpoch() { _ = processEpoch }

private let emitLock = NSLock()

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj),
          let s = String(data: data, encoding: .utf8) else { return }
    emitLock.lock()
    print(s)
    fflush(stdout)
    emitLock.unlock()
}

func emitSegment(speaker: String, text: String, isFinal: Bool,
                 start: Double, end: Double, confidence: Double?) {
    let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if clean.isEmpty { return }
    var msg: [String: Any] = [
        "type": "segment",
        "speaker": speaker,
        "text": clean,
        "final": isFinal,
        "start": start.isFinite ? max(0, start) : 0,
        "end":   end.isFinite   ? max(0, end)   : 0
    ]
    if let c = confidence, c.isFinite { msg["confidence"] = c }
    emit(msg)
}

func minConfidence(of text: AttributedString) -> Double? {
    var lowest: Double?
    for run in text.runs {
        guard let c = run[AttributeScopes.SpeechAttributes.ConfidenceAttribute.self] else { continue }
        lowest = min(lowest ?? c, c)
    }
    return lowest
}
