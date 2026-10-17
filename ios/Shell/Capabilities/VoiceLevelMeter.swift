import Foundation

// Ported from exocortex-phone-client: maps AVAudioRecorder dBFS meters to a
// perceptual 0…1 level with attack/release smoothing.

/// A short history of actual microphone energy, not a decorative sine wave.
struct VoiceLevelMeter {
    static let sampleCount = 36
    private(set) var samples = Array(repeating: Float.zero, count: sampleCount)
    private(set) var level: Float = 0

    static func normalized(average: Float, peak: Float) -> Float {
        guard average.isFinite, peak.isFinite else { return 0 }
        let floor = pow(Float(10), -50 / 20)
        let ceiling = pow(Float(10), -6 / 20)
        let averageAmplitude = pow(Float(10), min(0, average) / 20)
        let peakAmplitude = pow(Float(10), min(0, peak) / 20)
        let amplitude = 0.8 * averageAmplitude + 0.2 * peakAmplitude
        return pow(max(0, min(1, (amplitude - floor) / (ceiling - floor))), 0.55)
    }

    mutating func append(average: Float, peak: Float) {
        let target = Self.normalized(average: average, peak: peak)
        level += (target - level) * (target > level ? 0.72 : 0.30)
        if level < 0.008 { level = 0 }
        samples.removeFirst()
        samples.append(level)
    }
}
