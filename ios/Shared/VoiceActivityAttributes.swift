import ActivityKit
import Foundation

/// The Action Button voice message's Live Activity (docs/ACTION_VOICE.md).
/// Compiled into the app, which runs it, and the widget extension, which draws it.
struct VoiceActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        enum Phase: String, Codable, Hashable { case recording, sending, saved }

        var phase: Phase
        var startedAt: Date
        /// When the recording limit stops it; bounds the running timer.
        var limitAt: Date
    }
}
