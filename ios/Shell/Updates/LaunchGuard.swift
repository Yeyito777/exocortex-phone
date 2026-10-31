import Foundation

/// Foreground time since the current page started loading. A bundle can only
/// be blamed for not reaching `shell.ready` while the app is on screen: iOS
/// launching or suspending the app in the background, or the user swiping it
/// away a second into startup, says nothing about the bundle.
struct ForegroundClock: Sendable {
    private var accumulated: TimeInterval = 0
    private var activeSince: Date?

    var isActive: Bool { activeSince != nil }

    mutating func activate(at now: Date) {
        if activeSince == nil { activeSince = now }
    }

    mutating func deactivate(at now: Date) {
        guard let since = activeSince else { return }
        accumulated += max(0, now.timeIntervalSince(since))
        activeSince = nil
    }

    /// A new page load starts counting from zero (still active if it was).
    mutating func restart(at now: Date) {
        accumulated = 0
        if activeSince != nil { activeSince = now }
    }

    func elapsed(at now: Date) -> TimeInterval {
        accumulated + (activeSince.map { max(0, now.timeIntervalSince($0)) } ?? 0)
    }

    func remaining(limit: TimeInterval, at now: Date) -> TimeInterval {
        max(0, limit - elapsed(at: now))
    }
}

/// Launch-loop escape hatch and rollback policy (docs/UPDATES.md "Escape hatch").
///
/// A launch is counted only after a downloaded bundle sat on screen for the
/// watchdog window without calling `shell.ready` (`noteUnreadyLaunch`, once per
/// process). Two such launches in a row make the next cold launch boot the
/// embedded bundle. A bundle that had been healthy is then retried after a
/// growing cool-down instead of being rejected for good; one that never was
/// healthy stays rejected (a newer release replaces it).
enum LaunchGuard {
    static let escapeLimit = 2
    static let baseCooldown: TimeInterval = 30 * 60
    static let maxCooldown: TimeInterval = 24 * 60 * 60

    /// 30 min after the first rollback, then 2 h, 8 h, 24 h.
    static func cooldown(afterRollbacks count: Int) -> TimeInterval {
        min(maxCooldown, baseCooldown * pow(4, Double(max(0, count - 1))))
    }

    /// The app was on screen for the watchdog window and the downloaded bundle
    /// never became ready. Returns whether the launch was counted.
    @discardableResult
    static func noteUnreadyLaunch(_ state: inout UpdateState) -> Bool {
        guard state.active != nil else { return false }
        state.unreadyLaunches = state.unready + 1
        return true
    }

    static func noteReady(_ state: inout UpdateState) { state.unreadyLaunches = nil }

    /// Cold launch: the active bundle failed `escapeLimit` counted launches.
    /// Moves it out of the way and returns its version.
    static func escapeHatch(_ state: inout UpdateState, now: Date) -> String? {
        guard state.unready >= escapeLimit, let active = state.active else { return nil }
        strand(active, in: &state, now: now)
        state.active = nil
        state.unreadyLaunches = nil
        return active
    }

    /// Takes `version` out of rotation after a rollback: a once-healthy bundle
    /// is retried after a cool-down, anything else is rejected.
    static func strand(_ version: String, in state: inout UpdateState, now: Date) {
        var record = state.record(version)
        if record.healthy {
            let count = (record.rollbacks ?? 0) + 1
            record.rollbacks = count
            record.retryAfter = now.addingTimeInterval(cooldown(afterRollbacks: count)).timeIntervalSince1970
        } else {
            record.rejected = true
        }
        state.records[version] = record
    }

    /// May the updater stage `version` now?
    static func mayStage(_ record: UpdateState.Record, now: Date) -> Bool {
        if record.rejected { return false }
        if let retryAfter = record.retryAfter, retryAfter > now.timeIntervalSince1970 { return false }
        return true
    }
}
