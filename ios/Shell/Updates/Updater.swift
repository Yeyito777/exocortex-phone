import Foundation
import os

/// Native hot-update engine (docs/UPDATES.md): long-polls the update server
/// over SSH, stages verified bundles, decides which bundle boots, and guards
/// first boots with a watchdog plus crash and launch-loop rollback.
@MainActor
final class Updater {
    enum Phase: String { case idle, checking, downloading, staged, error }

    static let watchdogSeconds = 15.0
    static let waitTimeout = 50
    static let backgroundApplyAfter: TimeInterval = 10 * 60
    static let crashWindow: TimeInterval = 60
    static let crashLimit = 3
    static let downloadConcurrency = 8

    private let log = Logger(subsystem: "dev.yeyito.exocortex-phone", category: "updates")
    private let ssh: SSHConnection
    private let events: EventHub
    private let store: BundleStore
    let reporter: Reporter
    private var http: UpdateHTTPClient { UpdateHTTPClient(ssh: ssh) }

    private(set) var state: UpdateState
    private let embedded: BundleIdentity
    private(set) var boot: BootBundle
    private(set) var phase: Phase = .idle
    private var lastCheckAt: Date?
    private var lastError: String?

    private var pollTask: Task<Void, Never>?
    private var processChain: Task<Void, Never>?
    private var watchdogTask: Task<Void, Never>?
    private var watchdogArmed = false
    private var readyThisPage = false
    /// Foreground time on the current page, for the watchdog and the launch counter.
    private var bootClock = ForegroundClock()
    /// This process already counted as a launch without `shell.ready`.
    private var countedThisProcess = false
    /// Versions whose retry cool-down expired and were re-checked this process.
    private var retryChecked = Set<String>()
    private var crashTimes: [Date] = []
    private var crashVersion: String?
    /// False until the scene reports active: a background launch must not run the boot clock.
    private var appActive = false
    private var backgroundedAt: Date?

    /// Version that the next page load should report as `launch.rolledBackFrom`.
    private(set) var rolledBackFrom: String?

    /// Installed by the web view host: reload the page from `boot`.
    var reloadPage: () -> Void = {}

    init(ssh: SSHConnection, events: EventHub, appSupport: URL) {
        self.ssh = ssh
        self.events = events
        store = BundleStore(appSupport: appSupport)
        reporter = Reporter(ssh: ssh, appSupport: appSupport)
        state = store.loadStateSync()
        embedded = store.embeddedIdentity()
        boot = BootBundle(version: embedded.version, source: .embedded, root: store.embeddedRoot,
                          entry: "index.html", createdAt: embedded.createdAt, firstBoot: false)
        reporter.bundleVersion = { [weak self] in self?.boot.version ?? "unknown" }
        prepareLaunch()
        ssh.onPhaseChange.append { [weak self] phase in
            guard let self else { return }
            if phase == .connected {
                self.reporter.flush()
                self.startPolling()
                self.check(trigger: "connected")
            } else {
                self.stopPolling()
            }
        }
    }

    // MARK: Boot selection

    /// Cold-launch decisions: activate staged, escape hatch, embedded floor.
    private func prepareLaunch() {
        if let staged = state.staged {
            if store.isComplete(staged.version), LaunchGuard.mayStage(state.record(staged.version), now: Date()) {
                activateStagedInState(reason: "cold_launch")
            } else {
                state.staged = nil
            }
        }
        if let active = LaunchGuard.escapeHatch(&state, now: Date()) {
            // The previous two foreground launches never reached shell.ready.
            log.error("escape hatch: \(active, privacy: .public) never became ready twice; booting embedded")
            rolledBackFrom = active
            var data: [String: JSONValue] = ["from": .string(active), "to": .string(embedded.version), "reason": "escape_hatch"]
            let record = state.record(active)
            if let retryAfter = record.retryAfter {
                data["retryAfter"] = .string(ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: retryAfter)))
                data["rollbacks"] = .int(record.rollbacks ?? 1)
            } else {
                data["rejected"] = .bool(true)
            }
            reporter.report("rollback", message: "escape hatch: two foreground launches without shell.ready", data: .object(data))
        }
        if let active = state.active {
            if !store.isComplete(active) {
                log.error("active bundle \(active, privacy: .public) is incomplete; using embedded")
                state.active = nil
            } else if active < embedded.version {
                // A newer shell build ships a newer embedded bundle: it wins.
                log.info("embedded \(self.embedded.version, privacy: .public) is newer than \(active, privacy: .public)")
                state.active = nil
            }
        }
        store.saveStateSync(state)
        boot = makeBoot()
        enqueue { [weak self] in await self?.collectGarbage() }
    }

    private func makeBoot() -> BootBundle {
        if let active = state.active, let manifest = store.manifestSync(active) {
            return BootBundle(version: active, source: .downloaded, root: store.bundleRoot(active),
                              entry: manifest.entryPath, createdAt: manifest.createdAt,
                              firstBoot: !state.record(active).healthy)
        }
        return BootBundle(version: embedded.version, source: .embedded, root: store.embeddedRoot,
                          entry: "index.html", createdAt: embedded.createdAt,
                          firstBoot: !state.record(embedded.version).healthy)
    }

    private func activateStagedInState(reason: String) {
        guard let staged = state.staged else { return }
        let currentHealthy = state.active.map { state.record($0).healthy } ?? true
        if currentHealthy { state.previousGood = state.active }
        state.active = staged.version
        state.staged = nil
        LaunchGuard.noteReady(&state)
        log.info("activated \(staged.version, privacy: .public) (\(reason, privacy: .public))")
        reporter.report("applied", message: staged.version, data: ["reason": .string(reason)])
    }

    private func persist() {
        let snapshot = state
        enqueue { [store] in await store.saveState(snapshot) }
    }

    // MARK: Page lifecycle (called by the web view host)

    /// Called just before the page for `boot` starts loading.
    func pageWillLoad() {
        readyThisPage = false
        reporter.pageDidReload()
        armBootTimer()
    }

    /// Consumed by `shell.hello`.
    func takeRolledBackFrom() -> String? {
        defer { rolledBackFrom = nil }
        return rolledBackFrom
    }

    func markReady(version: String) {
        guard !readyThisPage else { return }
        readyThisPage = true
        disarmWatchdog()
        if version != boot.version {
            log.error("shell.ready version \(version, privacy: .public) ≠ served \(self.boot.version, privacy: .public)")
        }
        var record = state.record(boot.version)
        record.healthy = true
        record.failedBoots = 0
        record.createdAt = boot.createdAt
        state.records[boot.version] = record
        let wasFirstBoot = boot.firstBoot
        // Later reloads of this bundle are not first boots (no watchdog).
        boot.firstBoot = false
        LaunchGuard.noteReady(&state)
        persist()
        reporter.report("booted", message: boot.version,
                        data: ["source": .string(boot.source.rawValue), "firstBoot": .bool(wasFirstBoot)])
        emitState()
    }

    /// Activates the staged bundle (if any) and reloads. Returns false when
    /// nothing is staged.
    @discardableResult
    func applyStaged(reason: String) -> Bool {
        guard let staged = state.staged, store.isComplete(staged.version) else { return false }
        activateStagedInState(reason: reason)
        persist()
        boot = makeBoot()
        phase = .idle
        emitState()
        reloadPage()
        return true
    }

    /// Reverts to previous-good (or embedded) and reloads. `reject` keeps the
    /// abandoned version from being staged again; without it a once-healthy
    /// bundle is retried after a cool-down (LaunchGuard.strand).
    func rollback(reason: String, reject: Bool = true) {
        let from = boot.version
        if boot.source == .downloaded {
            if reject {
                state.records[from, default: .init()].rejected = true
            } else {
                LaunchGuard.strand(from, in: &state, now: Date())
            }
            var target: String?
            if let previous = state.previousGood, previous != from, store.isComplete(previous),
               state.record(previous).healthy, LaunchGuard.mayStage(state.record(previous), now: Date()),
               previous >= embedded.version {
                target = previous
            }
            state.active = target
            state.previousGood = nil
            LaunchGuard.noteReady(&state)
            rolledBackFrom = from
        }
        persist()
        boot = makeBoot()
        log.error("rollback from \(from, privacy: .public) to \(self.boot.version, privacy: .public): \(reason, privacy: .public)")
        reporter.report("rollback", message: "\(from) → \(boot.version)",
                        data: ["from": .string(from), "to": .string(boot.version), "reason": .string(reason)])
        emitState()
        reloadPage()
    }

    func webContentProcessCrashed() {
        let now = Date()
        if crashVersion != boot.version { crashTimes = []; crashVersion = boot.version }
        crashTimes = crashTimes.filter { now.timeIntervalSince($0) < Self.crashWindow } + [now]
        reporter.report("webview_crash", message: boot.version, data: ["recentCrashes": .int(crashTimes.count)])
        if crashTimes.count >= Self.crashLimit, boot.source == .downloaded {
            crashTimes = []
            rollback(reason: "\(Self.crashLimit) web content crashes within \(Int(Self.crashWindow)) s", reject: false)
        } else {
            reloadPage()
        }
    }

    // MARK: Watchdog

    /// Runs for every downloaded bundle until it calls `shell.ready`. After the
    /// watchdog window of foreground time without it, the launch counts toward
    /// the escape hatch (once per process) and a first boot is rolled back.
    private func armBootTimer() {
        disarmWatchdog()
        bootClock.restart(at: Date())
        guard boot.source == .downloaded else { return }
        watchdogArmed = true
        resumeWatchdogTimer()
    }

    private func resumeWatchdogTimer() {
        watchdogTask?.cancel()
        guard watchdogArmed, appActive else { return }
        let version = boot.version
        let wait = bootClock.remaining(limit: Self.watchdogSeconds, at: Date())
        watchdogTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled, let self, self.watchdogArmed, self.boot.version == version else { return }
            self.watchdogFired()
        }
    }

    private func disarmWatchdog() {
        watchdogArmed = false
        watchdogTask?.cancel()
        watchdogTask = nil
    }

    private func watchdogFired() {
        disarmWatchdog()
        if boot.firstBoot {
            state.records[boot.version, default: .init()].failedBoots += 1
            reporter.report("boot_timeout", message: "\(boot.version) did not call shell.ready within \(Int(Self.watchdogSeconds)) s")
            rollback(reason: "boot_timeout", reject: false)
        } else if !countedThisProcess {
            countedThisProcess = true
            LaunchGuard.noteUnreadyLaunch(&state)
            persist()
            reporter.report("launch_unready", message: boot.version,
                            data: ["count": .int(state.unready), "limit": .int(LaunchGuard.escapeLimit)])
        }
    }

    // MARK: App lifecycle

    func appDidBecomeActive() {
        appActive = true
        // The boot clock only counts foreground time: a launch straight into
        // the background must not fail a healthy-but-suspended bundle.
        bootClock.activate(at: Date())
        resumeWatchdogTimer()
        if let backgroundedAt, Date().timeIntervalSince(backgroundedAt) >= Self.backgroundApplyAfter, state.staged != nil {
            self.backgroundedAt = nil
            applyStaged(reason: "foreground_after_background")
            return
        }
        backgroundedAt = nil
        startPolling()
        check(trigger: "foreground")
    }

    func appDidEnterBackground() {
        appActive = false
        backgroundedAt = Date()
        bootClock.deactivate(at: Date())
        watchdogTask?.cancel()
        stopPolling()
    }

    // MARK: Checking

    private func startPolling() {
        guard pollTask == nil, appActive, ssh.isConnected else { return }
        pollTask = Task { [weak self] in await self?.pollLoop() }
    }

    private func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    private var have: String { state.lastSeen ?? state.active ?? embedded.version }

    private func pollLoop() async {
        var backoff = 2.0
        while !Task.isCancelled, appActive, ssh.isConnected {
            do {
                let path = "/v1/wait?have=\(Self.query(have))&timeout=\(Self.waitTimeout)"
                let response = try await http.get(path, timeout: Double(Self.waitTimeout) + 15)
                guard !Task.isCancelled else { break }
                lastCheckAt = Date()
                switch response.status {
                case 200:
                    let manifest = try JSONDecoder().decode(ReleaseManifest.self, from: response.body)
                    guard await process(manifest) else {
                        throw UpdateHTTPClient.HTTPError(message: lastError ?? "staging failed")
                    }
                case 204:
                    if let due = retryDueVersion(), retryChecked.insert(due).inserted { await checkNow() }
                case 404:
                    // No release published yet: stay on the embedded bundle
                    // and ask again later (never a hot retry loop).
                    noRelease()
                    try? await Task.sleep(for: .seconds(30))
                default:
                    throw UpdateHTTPClient.HTTPError(message: "wait: HTTP \(response.status)")
                }
                if phase == .error { phase = state.staged == nil ? .idle : .staged; lastError = nil; emitState() }
                backoff = 2
            } catch {
                guard !Task.isCancelled else { break }
                noteError(error)
                try? await Task.sleep(for: .seconds(backoff))
                backoff = min(60, backoff * 2)
            }
        }
        if !Task.isCancelled { pollTask = nil }
    }

    /// One immediate `/v1/current` (foreground, connect, `updates.check`).
    func check(trigger: String) {
        guard ssh.isConnected else { return }
        Task { await checkNow() }
    }

    func checkNow() async {
        guard ssh.isConnected else {
            noteError(BridgeError(.notConnected, "SSH is \(ssh.phase.rawValue)"))
            return
        }
        if phase != .downloading { phase = .checking; emitState() }
        do {
            let response = try await http.get("/v1/current", timeout: 20)
            lastCheckAt = Date()
            if response.status == 404 {
                noRelease()
                return
            }
            guard response.status == 200 else {
                throw UpdateHTTPClient.HTTPError(message: "current: HTTP \(response.status)")
            }
            let manifest = try JSONDecoder().decode(ReleaseManifest.self, from: response.body)
            guard await process(manifest) else { return }
            if phase == .checking || phase == .error { phase = state.staged == nil ? .idle : .staged }
            lastError = nil
            emitState()
        } catch {
            noteError(error)
        }
    }

    /// A rolled-back version whose cool-down has passed and that is not
    /// running or staged: ask the server again (it may still be current).
    private func retryDueVersion() -> String? {
        let now = Date().timeIntervalSince1970
        return state.records.first { version, record in
            guard let retryAfter = record.retryAfter, retryAfter <= now, !record.rejected else { return false }
            return version != boot.version && version != state.active && version != state.staged?.version
        }?.key
    }

    /// The server has no current release (404): not an error.
    private func noRelease() {
        lastError = nil
        if phase == .checking || phase == .error { phase = state.staged == nil ? .idle : .staged }
        log.info("no release published yet; staying on \(self.boot.version, privacy: .public)")
        emitState()
    }

    private func noteError(_ error: Error) {
        lastError = SSHConnection.describe(error)
        phase = .error
        log.error("update check failed: \(self.lastError ?? "", privacy: .public)")
        emitState()
    }

    /// Serialises staging work and GC.
    private func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let previous = processChain
        processChain = Task {
            await previous?.value
            await work()
        }
    }

    /// Returns false when staging failed (callers back off).
    private func process(_ manifest: ReleaseManifest) async -> Bool {
        await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            enqueue { [weak self] in
                let ok = await self?.processSerially(manifest) ?? false
                continuation.resume(returning: ok)
            }
        }
    }

    private func processSerially(_ manifest: ReleaseManifest) async -> Bool {
        let version = manifest.version
        var seen = true
        defer {
            // A failed staging is retried: keep polling with the old `have`.
            if seen, state.lastSeen != version { state.lastSeen = version; persist() }
        }
        if version == boot.version || version == state.active {
            // The server points at what we already run (e.g. a publisher
            // rollback to it): a different staged bundle is now stale.
            if let staged = state.staged, staged.version != version {
                state.staged = nil
                persist()
                phase = .idle
                emitState()
            }
            return true
        }
        if state.staged?.version == version, store.isComplete(version) { return true }
        if !LaunchGuard.mayStage(state.record(version), now: Date()) {
            log.info("skipping rejected or cooling-down release \(version, privacy: .public)")
            return true
        }
        if let minShell = manifest.minShellBuild, minShell > DeviceInfo.shellBuild {
            if !state.skippedMinShellReported.contains(version) {
                state.skippedMinShellReported = Array((state.skippedMinShellReported + [version]).suffix(20))
                persist()
                reporter.report("skipped_min_shell", message: version,
                                data: ["minShellBuild": .int(minShell), "shellBuild": .int(DeviceInfo.shellBuild)])
            }
            return true
        }
        if version < embedded.version {
            log.info("skipping \(version, privacy: .public): older than embedded \(self.embedded.version, privacy: .public)")
            return true
        }
        phase = .downloading
        emitState()
        do {
            try await download(manifest)
            try await store.materialise(manifest)
            state.staged = UpdateState.Staged(version: version, createdAt: manifest.createdAt,
                                              notes: manifest.notes, applyImmediately: manifest.applyImmediately)
            let retry = state.record(version).retryAfter != nil
            state.records[version, default: .init()].createdAt = manifest.createdAt
            state.records[version, default: .init()].retryAfter = nil
            persist()
            phase = .staged
            lastError = nil
            log.info("staged \(version, privacy: .public)")
            reporter.report("staged", message: version,
                            data: ["files": .int(manifest.files.count), "retry": .bool(retry)])
            var staged: [String: JSONValue] = ["version": .string(version)]
            if let notes = manifest.notes { staged["notes"] = .string(notes) }
            if let applyImmediately = manifest.applyImmediately { staged["applyImmediately"] = .bool(applyImmediately) }
            events.emit("updates.staged", staged)
            emitState()
            await collectGarbage()
            return true
        } catch {
            noteError(error)
            seen = false
            return false
        }
    }

    private func download(_ manifest: ReleaseManifest) async throws {
        var missing: [ReleaseManifest.File] = []
        var seen = Set<String>()
        for file in manifest.files where seen.insert(file.sha256).inserted {
            if !(await store.hasObject(file)) { missing.append(file) }
        }
        guard !missing.isEmpty else { return }
        // A pool of workers (one SSH channel + request each) keeps several
        // requests in flight; per-object latency is dominated by round trips.
        log.info("downloading \(missing.count) objects for \(manifest.version, privacy: .public)")
        var next = 0
        let workers = (0..<min(Self.downloadConcurrency, missing.count)).map { _ in
            Task { @MainActor in
                while next < missing.count {
                    let file = missing[next]
                    next += 1
                    try await self.fetchObject(file)
                }
            }
        }
        var firstError: Error?
        for worker in workers {
            do { try await worker.value } catch {
                firstError = firstError ?? error
                next = missing.count
            }
        }
        if let firstError { throw firstError }
    }

    private func fetchObject(_ file: ReleaseManifest.File) async throws {
        let response = try await http.get("/v1/objects/\(file.sha256)", timeout: 120)
        guard response.status == 200 else {
            throw UpdateHTTPClient.HTTPError(message: "object \(file.path): HTTP \(response.status)")
        }
        try await store.putObject(file, data: response.body)
    }

    private func collectGarbage() async {
        var keep = Set<String>()
        [state.active, state.previousGood, state.staged?.version].compactMap { $0 }.forEach { keep.insert($0) }
        if boot.source == .downloaded { keep.insert(boot.version) }
        await store.collectGarbage(keep: keep)
    }

    // MARK: Bridge views

    var statusJSON: JSONValue {
        var current: [String: JSONValue] = ["version": .string(boot.version), "source": .string(boot.source.rawValue)]
        if let createdAt = boot.createdAt { current["createdAt"] = .string(createdAt) }
        var status: [String: JSONValue] = [
            "current": .object(current),
            "state": .string(phase.rawValue),
            "shellBuild": .int(DeviceInfo.shellBuild),
        ]
        if let staged = state.staged {
            var value: [String: JSONValue] = ["version": .string(staged.version), "createdAt": .string(staged.createdAt)]
            if let notes = staged.notes { value["notes"] = .string(notes) }
            if let applyImmediately = staged.applyImmediately { value["applyImmediately"] = .bool(applyImmediately) }
            status["staged"] = .object(value)
        }
        if let lastCheckAt { status["lastCheckAt"] = .int(Int(lastCheckAt.timeIntervalSince1970 * 1000)) }
        if let lastError { status["lastError"] = .string(lastError) }
        return .object(status)
    }

    func listJSON() async -> JSONValue {
        var bundles: [JSONValue] = [[
            "version": .string(embedded.version),
            "source": "embedded",
            "createdAt": JSONValue(embedded.createdAt),
            "healthy": true,
            "active": .bool(boot.source == .embedded),
        ]]
        for version in await store.downloadedVersions() {
            let record = state.record(version)
            bundles.append([
                "version": .string(version),
                "source": "downloaded",
                "createdAt": JSONValue(record.createdAt ?? store.manifestSync(version)?.createdAt),
                "healthy": .bool(record.healthy && !record.rejected),
                "active": .bool(boot.source == .downloaded && boot.version == version),
            ])
        }
        return ["bundles": .array(bundles)]
    }

    private func emitState() {
        events.emit("updates.state", statusJSON.objectValue ?? [:])
    }

    private static func query(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.subtracting(CharacterSet(charactersIn: "&=+"))) ?? value
    }
}
