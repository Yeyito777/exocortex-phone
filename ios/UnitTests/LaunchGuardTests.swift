import XCTest

/// Launch counter and rollback policy (LaunchGuard, ForegroundClock). A tiny
/// `Process` stands in for one app launch: the Updater feeds the same clock and
/// calls the same LaunchGuard functions.
final class LaunchGuardTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    private let limit = 15.0
    private let bundle = "20261029.185928-c92d6a0"

    private func at(_ seconds: TimeInterval) -> Date { t0.addingTimeInterval(seconds) }

    private func healthyState() -> UpdateState {
        var state = UpdateState()
        state.active = bundle
        state.records[bundle] = UpdateState.Record(healthy: true)
        return state
    }

    /// One launch of a downloaded bundle that never reaches shell.ready.
    /// `foreground` lists (activate, deactivate) offsets in seconds; nil end = stays active.
    private func launch(_ state: inout UpdateState, foreground: [(TimeInterval, TimeInterval?)], now: Date) {
        var clock = ForegroundClock()
        clock.restart(at: now)
        var counted = false
        for (start, end) in foreground {
            clock.activate(at: now.addingTimeInterval(start))
            let stop = end.map { now.addingTimeInterval($0) } ?? now.addingTimeInterval(start + 3600)
            if clock.remaining(limit: limit, at: stop) == 0, !counted {
                counted = true
                LaunchGuard.noteUnreadyLaunch(&state)
            }
            if end != nil { clock.deactivate(at: stop) }
        }
    }

    func testBackgroundLaunchesNeverCount() {
        var state = healthyState()
        for i in 0..<10 { launch(&state, foreground: [], now: at(Double(i) * 600)) }
        XCTAssertEqual(state.unready, 0)
        XCTAssertNil(LaunchGuard.escapeHatch(&state, now: at(7000)))
        XCTAssertEqual(state.active, bundle)
    }

    func testSwipeAwayDuringBootDoesNotCount() {
        var state = healthyState()
        for i in 0..<10 { launch(&state, foreground: [(0, 4)], now: at(Double(i) * 600)) }
        XCTAssertEqual(state.unready, 0)
        XCTAssertNil(LaunchGuard.escapeHatch(&state, now: at(7000)))
    }

    func testShortForegroundsAccumulateWithinOnePage() {
        var state = healthyState()
        launch(&state, foreground: [(0, 8), (60, 70)], now: t0)
        XCTAssertEqual(state.unready, 1, "8 s + 10 s of foreground on one page is past the 15 s window")
    }

    func testClockIgnoresBackgroundTimeAndRestartsPerPage() {
        var clock = ForegroundClock()
        clock.activate(at: at(0))
        clock.deactivate(at: at(5))
        XCTAssertEqual(clock.elapsed(at: at(500)), 5, accuracy: 0.001)
        clock.activate(at: at(500))
        clock.restart(at: at(502))
        XCTAssertEqual(clock.elapsed(at: at(505)), 3, accuracy: 0.001)
        XCTAssertTrue(clock.isActive)
        XCTAssertEqual(ForegroundClock().remaining(limit: limit, at: at(1000)), limit)
    }

    func testRealFailedBootTriggersEscapeHatchOnThirdLaunch() {
        var state = healthyState()
        launch(&state, foreground: [(0, nil)], now: t0)
        XCTAssertNil(LaunchGuard.escapeHatch(&state, now: at(100)), "one failed boot is not enough")
        launch(&state, foreground: [(0, nil)], now: at(100))
        XCTAssertEqual(state.unready, 2)
        XCTAssertEqual(LaunchGuard.escapeHatch(&state, now: at(200)), bundle)
        XCTAssertNil(state.active)
        XCTAssertEqual(state.unready, 0)
        XCTAssertFalse(state.record(bundle).rejected, "a healthy bundle is cooled down, not rejected")
    }

    func testReadyResetsTheCounter() {
        var state = healthyState()
        launch(&state, foreground: [(0, nil)], now: t0)
        LaunchGuard.noteReady(&state)
        launch(&state, foreground: [(0, nil)], now: at(100))
        XCTAssertNil(LaunchGuard.escapeHatch(&state, now: at(200)))
    }

    func testEmbeddedBootDoesNotCount() {
        var state = UpdateState()
        XCTAssertFalse(LaunchGuard.noteUnreadyLaunch(&state))
        XCTAssertEqual(state.unready, 0)
    }

    func testRolledBackBundleIsRetriedAfterCooldownNotForever() {
        var state = healthyState()
        launch(&state, foreground: [(0, nil)], now: t0)
        launch(&state, foreground: [(0, nil)], now: at(100))
        XCTAssertEqual(LaunchGuard.escapeHatch(&state, now: at(200)), bundle)

        let record = state.record(bundle)
        XCTAssertEqual(record.rollbacks, 1)
        XCTAssertFalse(LaunchGuard.mayStage(record, now: at(200 + 29 * 60)), "still cooling down")
        XCTAssertTrue(LaunchGuard.mayStage(record, now: at(200 + 31 * 60)), "retried after 30 min")
    }

    func testRepeatedFailuresBackOffWithoutRejecting() {
        var state = healthyState()
        var now = t0
        var waits: [TimeInterval] = []
        for _ in 0..<6 {
            state.active = bundle
            state.unreadyLaunches = LaunchGuard.escapeLimit
            XCTAssertEqual(LaunchGuard.escapeHatch(&state, now: now), bundle)
            let record = state.record(bundle)
            waits.append(record.retryAfter! - now.timeIntervalSince1970)
            XCTAssertFalse(record.rejected)
            now = Date(timeIntervalSince1970: record.retryAfter! + 1)
        }
        XCTAssertEqual(waits, [1800, 7200, 28800, 86400, 86400, 86400])
    }

    func testNeverHealthyBundleIsRejected() {
        var state = UpdateState()
        state.active = "bad"
        LaunchGuard.strand("bad", in: &state, now: t0)
        XCTAssertTrue(state.record("bad").rejected)
        XCTAssertFalse(LaunchGuard.mayStage(state.record("bad"), now: at(10 * 86400)))
    }

    func testOldStateFileStillDecodes() throws {
        let json = #"{"active":"a","records":{"a":{"healthy":true,"failedBoots":0,"rejected":false}},"launchesWithoutReady":5,"skippedMinShellReported":[]}"#
        let state = try JSONDecoder().decode(UpdateState.self, from: Data(json.utf8))
        XCTAssertEqual(state.unready, 0, "stale counts from the old launch counter are dropped")
        XCTAssertTrue(LaunchGuard.mayStage(state.record("a"), now: t0))
    }
}
