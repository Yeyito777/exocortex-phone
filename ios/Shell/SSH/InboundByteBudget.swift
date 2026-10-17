import Foundation

/// Event-loop-owned accounting. Pause intake at the high watermark and resume
/// after consumption, rather than dropping any NDJSON bytes/events.
struct InboundByteBudget: Sendable {
    let highWatermark: Int
    let lowWatermark: Int
    private(set) var pendingBytes = 0
    private(set) var isPaused = false
    init(highWatermark: Int = 1_048_576, lowWatermark: Int = 262_144) {
        precondition(highWatermark > lowWatermark && lowWatermark >= 0)
        self.highWatermark = highWatermark; self.lowWatermark = lowWatermark
    }
    mutating func received(_ count: Int) -> Bool {
        pendingBytes += max(0, count)
        guard !isPaused, pendingBytes >= highWatermark else { return false }
        isPaused = true
        return true
    }
    mutating func consumed(_ count: Int) -> Bool {
        pendingBytes = max(0, pendingBytes - max(0, count))
        guard isPaused, pendingBytes <= lowWatermark else { return false }
        isPaused = false
        return true
    }
}
